import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as taskRepo from "../repositories/task.js";
import * as missionRepo from "../repositories/mission.js";
import * as commentRepo from "../repositories/comment.js";
import * as templateRepo from "../repositories/template.js";
import * as eventRepo from "../repositories/event.js";
import * as savedFilterRepo from "../repositories/savedFilter.js";
import { getWebhookSubscriptions, createWebhookSubscription } from "./webhookDispatcher.js";
import { AppError, badRequest } from "../errors.js";
import { v4 as uuid } from "uuid";
import { getDb } from "../db/index.js";
import { appendGovernanceAuditWithClient } from "../repositories/roleFoundation.js";
import { isGovernorWithClient, casAndBumpScope } from "./localRoleAdministration.js";
import { retireHabitatCustodyWithClient, type CustodyActor } from "./governanceCustody.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import { rebuildCache as rebuildHabitatSecretCache } from "./habitatSecretCache.js";
import * as missionService from "./missionService.js";
import * as skillRepo from "../repositories/habitatSkill.js";
import type {
  Habitat,
  PublicHabitat,
  Column,
  MissionTemplate,
  CodeReviewSettings,
  CiCdSettings,
  Task,
  TaskPriority,
  Mission,
  MissionStatus,
  MissionSummary,
} from "../models/index.js";
import type { UpdateHabitatInput } from "../models/schemas.js";
import { getDefaultAnomalySettings } from "./anomalyService.js";
import { getDefaultAutoAssignSettings } from "./autoAssignService.js";
import {
  DEFAULT_RELEASE_SETTINGS,
  DEFAULT_ROADMAP_SETTINGS,
  DEFAULT_TRIAGE_SETTINGS,
} from "@orcy/shared";

/**
 * Returns a deep-copy of `habitat` with `githubSecret` / `gitlabSecret` stripped from
 * `codeReviewSettings` and `ciCdSettings`, replaced with `hasGithubSecret` / `hasGitlabSecret`
 * booleans. The presence flags let UIs render a "configured" indicator without ever
 * exposing the secret value through GET/PATCH/POST responses or `habitat.created` /
 * `habitat.updated` SSE events. Pure: never mutates the input. Callers handle the
 * `null | undefined` case (this function asserts non-null at the boundary).
 */
/**
 * Heals legacy partial settings blobs (rows persisted verbatim before the
 * {@link updateHabitat} merge fix) by deep-merging each blob over its canonical
 * defaults — mirroring the read-side resolvers (`getAnomalySettings`,
 * `resolveReleaseSettings`, `resolveRoadmapSettings`, `getAutoAssignSettings`),
 * including nested per-field heal via {@link mergeSettingsObjects}. Keys
 * without a default factory are classified safe (see {@link SETTINGS_BLOB_DEFAULTS})
 * and pass through unchanged; null blobs stay null.
 */
function normalizeSettingsBlobs(habitat: Habitat): Habitat {
  const out = { ...habitat } as unknown as Record<string, unknown>;
  const source = habitat as unknown as Record<string, unknown>;
  for (const key of settingsBlobs) {
    const factory = SETTINGS_BLOB_DEFAULTS[key];
    const blob = source[key];
    if (!factory || !isPlainSettingsObject(blob)) continue;
    out[key] = mergeSettingsObjects(factory(), blob);
  }
  return out as unknown as Habitat;
}

export function maskSecretSettings(habitat: Habitat): PublicHabitat {
  const normalized = normalizeSettingsBlobs(habitat);
  return {
    ...normalized,
    codeReviewSettings: normalized.codeReviewSettings
      ? {
          hasGithubSecret: !!normalized.codeReviewSettings.githubSecret,
          hasGitlabSecret: !!normalized.codeReviewSettings.gitlabSecret,
          taskPattern: normalized.codeReviewSettings.taskPattern,
          autoApproveOnMerge: normalized.codeReviewSettings.autoApproveOnMerge,
          githubRepositories: normalized.codeReviewSettings.githubRepositories ?? [],
          gitlabProjects: normalized.codeReviewSettings.gitlabProjects ?? [],
        }
      : null,
    ciCdSettings: normalized.ciCdSettings
      ? {
          hasGithubSecret: !!normalized.ciCdSettings.githubSecret,
          hasGitlabSecret: !!normalized.ciCdSettings.gitlabSecret,
          taskPattern: normalized.ciCdSettings.taskPattern,
        }
      : null,
  };
}

/** Input payload for {@link createHabitat} describing the new board's name, description, team binding, and whether the default column flow should be seeded. */
export interface CreateHabitatInput {
  name: string;
  description?: string;
  defaultColumns?: boolean;
  teamId?: string | null;
  /** Governance expectations for a nonnull teamId binding (administration ticket). */
  actorUserId?: string;
  expectedTeamVersion?: number;
  teamScopeIncarnation?: number;
}

/** Creates a new {@link Habitat}, seeding builtin saved filters and the default skill and (optionally) a default column flow; side effects: publishes `habitat.created` SSE, fires a plugin `habitat.created` event, and rebuilds the board secret cache. Returns the public (masked) shape so the response and SSE payload never carry webhook secrets.
 *
 * Team binding (administration ticket): a nonnull teamId runs the create in
 * ONE IMMEDIATE reservation that first authorizes the actor as a persisted
 * human team governor (global admin or non-viewer team owner/admin — agents
 * and plain members are refused) and CASes the Team ledger against
 * (teamScopeIncarnation, expectedTeamVersion); the habitat insert, column
 * seed and audit share that reservation, so a failed CAS or an unauthorized
 * actor leaves no partial habitat. Personal creation (null/absent teamId)
 * is unchanged.
 */
export function createHabitat(input: CreateHabitatInput): {
  habitat: PublicHabitat;
  columns: Column[];
} {
  if (input.teamId) {
    return createTeamHabitatGoverned(input as CreateHabitatInput & { teamId: string });
  }

  const habitat = habitatRepo.createHabitat({
    name: input.name,
    description: input.description,
    teamId: input.teamId,
  });

  let columns: Column[] = [];
  if (input.defaultColumns) {
    columns = createDefaultColumns(habitat.id);
  }

  savedFilterRepo.seedBuiltinFilters(habitat.id);
  skillRepo.getOrCreateSkill(habitat.id);

  const masked = maskSecretSettings(habitat);
  sseBroadcaster.publish(habitat.id, { type: "habitat.created", data: masked });
  rebuildHabitatSecretCache();
  return { habitat: masked, columns };
}

function createTeamHabitatGoverned(input: CreateHabitatInput & { teamId: string }): {
  habitat: PublicHabitat;
  columns: Column[];
} {
  if (!input.actorUserId) {
    throw new AppError(403, "AUTHORIZATION_DENIED", "Team habitat creation requires a human governor");
  }
  if (input.expectedTeamVersion === undefined || input.teamScopeIncarnation === undefined) {
    throw new AppError(
      400,
      "VALIDATION_ERROR",
      "Team-bound habitat creation requires expectedTeamVersion and teamScopeIncarnation",
    );
  }
  const db = getDb();
  const result = db.transaction(
    (tx) => {
      if (!isGovernorWithClient(tx, input.actorUserId!, "team", input.teamId)) {
        throw new AppError(403, "AUTHORIZATION_DENIED", "Authorization denied");
      }
      if (
        !casAndBumpScope(tx, "team", input.teamId, {
          incarnation: input.teamScopeIncarnation!,
          version: input.expectedTeamVersion!,
        })
      ) {
        throw new AppError(409, "GOVERNANCE_VERSION_CONFLICT", "Team ledger expectation failed");
      }
      const habitat = habitatRepo.createHabitat({
        name: input.name,
        description: input.description,
        teamId: input.teamId,
      });
      let columns: Column[] = [];
      if (input.defaultColumns) {
        columns = createDefaultColumns(habitat.id);
      }
      savedFilterRepo.seedBuiltinFilters(habitat.id);
      skillRepo.getOrCreateSkill(habitat.id);
      appendGovernanceAuditWithClient(tx, {
        id: uuid(),
        actorType: "human",
        actorId: input.actorUserId!,
        operation: "habitat.team_binding.created",
        scopeKind: "team",
        scopeId: input.teamId,
        scopeIncarnation: input.teamScopeIncarnation!,
        objectKind: "habitat",
        objectId: habitat.id,
        versionBefore: input.expectedTeamVersion!,
        versionAfter: input.expectedTeamVersion! + 1,
        details: { habitatId: habitat.id, name: input.name },
      });
      return { habitat, columns };
    },
    { behavior: "immediate" },
  );

  const masked = maskSecretSettings(result.habitat);
  sseBroadcaster.publish(result.habitat.id, { type: "habitat.created", data: masked });
  rebuildHabitatSecretCache();
  return { habitat: masked, columns: result.columns };
}

/** Returns the {@link Habitat}, its {@link Column}s, and its non-archived missions joined with progress, or null when the habitat does not exist. */
export function getHabitat(habitatId: string): {
  habitat: PublicHabitat;
  columns: Column[];
  missions: missionService.MissionWithProgress[];
} | null {
  const result = habitatRepo.getHabitatWithColumnsAndTasks(habitatId);
  if (!result) return null;

  const { missions: missionList } = missionService.listMissions(habitatId, { isArchived: false });

  return {
    habitat: maskSecretSettings(result.habitat),
    columns: result.columns,
    missions: missionList,
  };
}

/** Returns the list of {@link Habitat}s, optionally filtered by a case-insensitive name match and a set of team ids. */
export function listHabitats(name?: string, teamIds?: string[]): PublicHabitat[] {
  return habitatRepo.listHabitats(name, teamIds).map(maskSecretSettings);
}

/** Masks secrets, rebuilds the secret cache, and broadcasts `habitat.updated` SSE. Returns the masked habitat. All habitat-change paths route through this helper so masking, cache invalidation, and SSE broadcast stay consistent across call sites. */
export function publishHabitatUpdate(habitatId: string, habitat: Habitat): PublicHabitat {
  const masked = maskSecretSettings(habitat);
  rebuildHabitatSecretCache();
  sseBroadcaster.publish(habitatId, { type: "habitat.updated", data: masked });
  return masked;
}

/** Settings blob keys managed by {@link updateHabitat}; every entry must be classified in SETTINGS_BLOB_DEFAULTS or individually classified as safe (all-optional declared shape, or a PATCH schema that makes shape-violating partials unrepresentable). */
const settingsBlobs = [
  "retrySettings",
  "anomalySettings",
  "autoAssignSettings",
  "triageSettings",
  "releaseSettings",
  "roadmapSettings",
  "lifecycleSettings",
  "codeReviewSettings",
  "ciCdSettings",
] as const;

/**
 * Canonical default factories for settings blobs whose declared shapes have required fields.
 * Every `settingsBlobs` key absent here must be individually classified as safe:
 * - `retrySettings` — genuinely all-optional declared shape (merges over `{}`).
 * - `ciCdSettings` — its PATCH schema requires the only required declared field
 *   (`taskPattern`), so shape-violating partials are unrepresentable at the Zod boundary.
 * Factories may be partial when the PATCH schema guarantees the remaining required
 * fields (`codeReviewSettings` below: the schema requires `taskPattern`).
 */
const SETTINGS_BLOB_DEFAULTS: Partial<
  Record<(typeof settingsBlobs)[number], () => Record<string, unknown>>
> = {
  anomalySettings: () => getDefaultAnomalySettings() as unknown as Record<string, unknown>,
  triageSettings: () => ({ ...DEFAULT_TRIAGE_SETTINGS }),
  releaseSettings: () => ({ ...DEFAULT_RELEASE_SETTINGS }),
  roadmapSettings: () => ({ ...DEFAULT_ROADMAP_SETTINGS }),
  lifecycleSettings: () => ({ taskTransitionCeiling: null }),
  autoAssignSettings: () => getDefaultAutoAssignSettings() as unknown as Record<string, unknown>,
  // codeReviewSettings: `taskPattern` is guaranteed by the PATCH schema; the
  // allowlist arrays are materialized here so `normalizeSettingsBlobs` heals
  // legacy rows to a DETERMINISTIC empty allowlist (fail-closed refusal),
  // never an undefined-path read.
  codeReviewSettings: () => ({
    autoApproveOnMerge: false,
    githubRepositories: [],
    gitlabProjects: [],
  }),
};

/** Recursively merges a partial settings PATCH over a base: plain-object fields merge per-key, everything else (scalars, arrays, null) replaces. */
function mergeSettingsObjects(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    merged[key] =
      isPlainSettingsObject(value) && isPlainSettingsObject(merged[key])
        ? mergeSettingsObjects(merged[key] as Record<string, unknown>, value)
        : value;
  }
  return merged;
}

function isPlainSettingsObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Applies a partial update to a {@link Habitat}'s editable fields; side effect: rebuilds the board secret cache and publishes `habitat.updated` SSE when the update succeeds. Settings blobs (`retrySettings`, `anomalySettings`, `autoAssignSettings`, `triageSettings`, `releaseSettings`, `roadmapSettings`, `lifecycleSettings`, `codeReviewSettings`, `ciCdSettings`) are deep-merged with existing stored values so a partial PATCH only overwrites the fields the caller explicitly provided — unmentioned fields preserve their current values. */
export function updateHabitat(habitatId: string, input: UpdateHabitatInput): PublicHabitat | null {
  const needsMerge = settingsBlobs.some((key) => input[key] != null);
  if (needsMerge) {
    const current = habitatRepo.getHabitatById(habitatId);
    for (const key of settingsBlobs) {
      if (input[key] != null) {
        // Null-current habitats previously stored the partial PATCH verbatim,
        // persisting blobs that violate their all-required declared shapes (a
        // thresholds-less anomalySettings crashed detectStaleInProgress). Merge
        // over canonical defaults instead; keys without a canonical default
        // (all-optional shapes) keep the historical pass-through base of {}.
        const base =
          (current?.[key] as Record<string, unknown> | null | undefined) ??
          SETTINGS_BLOB_DEFAULTS[key]?.() ??
          {};
        (input as Record<string, unknown>)[key] = mergeSettingsObjects(
          base,
          input[key] as Record<string, unknown>,
        );
      }
    }
  }
  const habitat = habitatRepo.updateHabitat(
    habitatId,
    input as Parameters<typeof habitatRepo.updateHabitat>[1],
  );
  if (!habitat) return null;
  return publishHabitatUpdate(habitatId, habitat);
}

/**
 * Removes a {@link Habitat} and all of its dependents; side effect: rebuilds
 * the board secret cache and publishes `habitat.deleted` SSE.
 *
 * `actor`: the authenticated human/agent driving the deletion, audited
 * on the custody retirement. Omitted → `human`/`unknown` (no fabricated
 * identity; the audit enum has no `system`).
 */
export function deleteHabitat(habitatId: string, actor?: CustodyActor): void {
  // Governance custody (administration ticket): retire Habitat + descendant
  // Mission/Task ledgers, namespace definitions and grants BEFORE the row
  // delete — one reservation, atomic with the deletion.
  const db = getDb();
  db.transaction(
    (tx) => {
      retireHabitatCustodyWithClient(tx, habitatId, "habitat deleted", actor);
      habitatRepo.deleteHabitat(habitatId);
    },
    { behavior: "immediate" },
  );
  rebuildHabitatSecretCache();
  sseBroadcaster.publish(habitatId, { type: "habitat.deleted", data: { habitatId } });
}

/** Computes the authoritative active-Mission summary for a {@link Habitat}. `blocked` counts an active Mission that has at least one dependency edge (resolved from the `mission_dependencies` join, the authoritative source — not the denormalized `dependsOn` JSON column, which diverges when deps are added/removed via the dependency endpoint) whose target Mission is present and whose status is not `done`; deleted dependency targets do not synthesize a block, archived targets participate, and Task completeness is irrelevant. Every `MissionStatus` key is zero-filled. */
export function computeMissionSummary(
  allMissions: Mission[],
  dependencyEdges: { missionId: string; dependsOnId: string }[] = [],
): MissionSummary {
  const byId = new Map(allMissions.map((m) => [m.id, m]));
  const byStatus: Record<MissionStatus, number> = {
    not_started: 0,
    in_progress: 0,
    review: 0,
    done: 0,
    failed: 0,
  };
  for (const m of allMissions) {
    if (!m.isArchived) byStatus[m.status] = (byStatus[m.status] ?? 0) + 1;
  }
  const edgesBySource = new Map<string, string[]>();
  for (const edge of dependencyEdges) {
    const list = edgesBySource.get(edge.missionId);
    if (list) list.push(edge.dependsOnId);
    else edgesBySource.set(edge.missionId, [edge.dependsOnId]);
  }
  let blocked = 0;
  for (const m of allMissions) {
    if (m.isArchived) continue;
    const deps = edgesBySource.get(m.id);
    if (!deps) continue;
    const isBlocked = deps.some((depId) => {
      const dep = byId.get(depId);
      return !!dep && dep.status !== "done";
    });
    if (isBlocked) blocked += 1;
  }
  return {
    total:
      byStatus.not_started +
      byStatus.in_progress +
      byStatus.review +
      byStatus.done +
      byStatus.failed,
    completed: byStatus.done,
    blocked,
    byStatus,
  };
}

/** Returns event-based activity statistics for a {@link Habitat}, augmented with per-column WIP health (`ok` / `warning` / `exceeded`) for every column. */
export function getHabitatStats(habitatId: string): eventRepo.HabitatStats {
  const stats = eventRepo.getHabitatStats(habitatId);

  const columns = columnRepo.getColumnsByHabitatId(habitatId);
  stats.wipHealth = columns.map((col) => {
    const current = missionRepo.getMissionsByHabitatId(habitatId, { columnId: col.id }).total;
    const limit = col.wipLimit;
    let health: "ok" | "warning" | "exceeded" = "ok";
    if (limit !== null) {
      if (current >= limit) health = "exceeded";
      else if (current >= limit * 0.8) health = "warning";
    }
    return {
      columnId: col.id,
      columnName: col.name,
      current,
      limit,
      health,
    };
  });

  const allMissions = missionRepo.getMissionsByHabitatId(habitatId).missions;
  const dependencyEdges = missionRepo.getMissionDependencyEdges(allMissions.map((m) => m.id));
  stats.missionSummary = computeMissionSummary(allMissions, dependencyEdges);

  return stats;
}

function createDefaultColumns(habitatId: string): Column[] {
  const columns = ["Todo", "In Progress", "Review", "Done"];
  const result: Column[] = [];

  for (let i = 0; i < columns.length; i++) {
    const name = columns[i];
    const isLast = i === columns.length - 1;

    const col = columnRepo.createColumn({
      habitatId,
      name,
      order: i,
      requiresClaim: i > 0,
      autoAdvance: isLast,
      isTerminal: isLast,
    });
    result.push(col);
  }

  for (let i = 0; i < result.length - 1; i++) {
    columnRepo.updateColumn(result[i].id, { nextColumnId: result[i + 1].id });
  }

  return result.map((c, i) =>
    i < result.length - 1 ? { ...c, nextColumnId: result[i + 1].id } : c,
  );
}

/** Versioned, serializable snapshot of a habitat's columns, missions, tasks, comments, templates, and webhooks, produced by {@link exportHabitat} and consumed by {@link importHabitat}. */
export interface HabitatExportData {
  version: number;
  exportedAt: string;
  habitat: {
    name: string;
    description: string;
    columns: Array<{
      name: string;
      order: number;
      wipLimit: number | null;
      autoAdvance: boolean;
      requiresClaim: boolean;
      nextColumnName: string | null;
      isTerminal: boolean;
    }>;
    missions: Array<{
      title: string;
      description: string;
      acceptanceCriteria: string;
      priority: TaskPriority;
      labels: string[];
      columnName: string;
      status: string;
      dependsOn: string[];
      blocks: string[];
      dueAt: string | null;
      tasks: Array<{
        title: string;
        description: string;
        priority: TaskPriority;
        status: string;
        requiredDomain: string | null;
        requiredCapabilities: string[];
        result: string | null;
        artifacts: Array<{ type: string; url: string; description: string }>;
        createdBy: string;
      }>;
    }>;
    comments: Array<{
      taskTitle: string;
      parentTaskTitle: string | null;
      content: string;
      authorType: "human" | "agent" | "remote_human" | "remote_orcy";
      authorId: string;
    }>;
    templates: Array<{
      name: string;
      titlePattern: string;
      descriptionPattern: string;
      priority: TaskPriority;
      labels: string[];
      requiredDomain: string | null;
      requiredCapabilities: string[];
      isDefault: boolean;
    }>;
    webhooks: Array<{
      name: string;
      url: string;
      events: string[];
      headers: Record<string, string>;
      format: string;
      enabled: boolean;
    }>;
  };
}

/** Outcome of {@link importHabitat}: the reconstructed habitat and columns, per-kind import counts, and any non-fatal warnings collected during reconstruction. */
export interface ImportResult {
  habitat: PublicHabitat;
  columns: Column[];
  imported: {
    missions: number;
    tasks: number;
    comments: number;
    templates: number;
    webhooks: number;
  };
  warnings: string[];
}

const EXPORT_READ_BATCH_SIZE = 500;
// Task lookups can bind both the stored Mission ID and its legacy alias.
const EXPORT_TASK_MISSION_BATCH_SIZE = 250;

function getExportTasksByMission(missionIds: string[]): Map<string, Task[]> {
  const byMission = new Map(missionIds.map((id) => [id, [] as Task[]]));
  for (let i = 0; i < missionIds.length; i += EXPORT_TASK_MISSION_BATCH_SIZE) {
    const batch = missionIds.slice(i, i + EXPORT_TASK_MISSION_BATCH_SIZE);
    const batchIds = new Set(batch);
    for (const task of taskRepo.getTasksByMissionIds(batch)) {
      if (batchIds.has(task.missionId)) byMission.get(task.missionId)!.push(task);
      // Match the single-Mission reader's legacy unprefixed-ID fallback.
      const legacyId = task.missionId.slice(5);
      if (task.missionId.startsWith("miss-") && !legacyId.startsWith("miss-") && batchIds.has(legacyId)) {
        byMission.get(legacyId)!.push(task);
      }
    }
  }
  return byMission;
}

/**
 * Returns a versioned Habitat snapshot or null if the Habitat does not exist.
 * Omit `include` to select every section. An explicit array selects only the
 * named sections, and unselected sections are returned as empty arrays.
 * Webhook URLs and headers are returned as stored. The HTTP route applies redaction.
 */
export function exportHabitat(habitatId: string, include?: readonly string[]): HabitatExportData | null {
  const selected = (section: string) => include === undefined || include.includes(section);
  const includeMissions = selected("missions");
  const includeComments = selected("comments");
  const result = habitatRepo.getHabitatWithColumnsAndTasks(habitatId);
  if (!result) return null;

  const { habitat, columns: habitatColumns } = result;
  const webhooks = selected("webhooks")
    ? getWebhookSubscriptions(habitatId).filter((w) => w.habitatId === habitatId)
    : [];
  const templates = selected("templates")
    ? templateRepo.getTemplatesByHabitatId(habitatId).filter((t) => t.habitatId !== null)
    : [];
  const missionList = includeMissions || includeComments
    ? missionRepo.getMissionsByHabitatId(habitatId).missions
    : [];
  const tasksByMission = getExportTasksByMission(missionList.map((mission) => mission.id));
  const columnMap = new Map(habitatColumns.map((c) => [c.id, c]));
  const missionMap = new Map(missionList.map((mission) => [mission.id, mission]));
  const dependsOn = new Map<string, string[]>();
  const blocks = new Map<string, string[]>();
  const missionIds = includeMissions ? [...missionMap.keys()] : [];
  // Keep each IN query below SQLite's bind-variable limit, even for large Habitats.
  for (let i = 0; i < missionIds.length; i += EXPORT_READ_BATCH_SIZE) {
    for (const edge of missionRepo.getMissionDependencyEdges(missionIds.slice(i, i + EXPORT_READ_BATCH_SIZE))) {
      const dependent = missionMap.get(edge.missionId);
      const prerequisite = missionMap.get(edge.dependsOnId);
      // Only disclose edges whose two endpoints are in this export.
      if (!dependent || !prerequisite) continue;
      if (!dependsOn.has(edge.missionId)) dependsOn.set(edge.missionId, []);
      if (!blocks.has(edge.dependsOnId)) blocks.set(edge.dependsOnId, []);
      dependsOn.get(edge.missionId)!.push(prerequisite.title);
      blocks.get(edge.dependsOnId)!.push(dependent.title);
    }
  }

  const comments: HabitatExportData["habitat"]["comments"] = [];
  if (includeComments) {
    const orderedTasks = [...tasksByMission.values()].flat();
    const taskIds = [...new Set(orderedTasks.map((task) => task.id))];
    const commentsByTask = new Map<string, commentRepo.Comment[]>();
    for (let i = 0; i < taskIds.length; i += EXPORT_READ_BATCH_SIZE) {
      const rows = commentRepo.getAllCommentsByTaskIds(taskIds.slice(i, i + EXPORT_READ_BATCH_SIZE));
      for (const [taskId, history] of Map.groupBy(rows, (row) => row.taskId)) {
        commentsByTask.set(taskId, history);
      }
    }
    for (const task of orderedTasks) {
      for (const comment of commentsByTask.get(task.id) ?? []) {
        comments.push({
          taskTitle: task.title,
          parentTaskTitle: null,
          content: comment.content,
          authorType: comment.authorType,
          authorId: comment.authorId,
        });
      }
    }
  }

  const exportedMissions: HabitatExportData["habitat"]["missions"] = (includeMissions ? missionList : []).map((mission) => {
    const missionTasks = tasksByMission.get(mission.id) ?? [];
    const columnName = columnMap.get(mission.columnId)?.name ?? "";

    return {
      title: mission.title,
      description: mission.description,
      acceptanceCriteria: mission.acceptanceCriteria,
      priority: mission.priority,
      labels: mission.labels,
      columnName,
      status: mission.status,
      dependsOn: dependsOn.get(mission.id) ?? [],
      blocks: blocks.get(mission.id) ?? [],
      dueAt: mission.dueAt,
      tasks: missionTasks.map((task) => ({
        title: task.title,
        description: task.description,
        priority: task.priority,
        status: task.status,
        requiredDomain: task.requiredDomain,
        requiredCapabilities: task.requiredCapabilities,
        result: task.result,
        artifacts: task.artifacts,
        createdBy: task.createdBy,
      })),
    };
  });

  return {
    version: 2,
    exportedAt: new Date().toISOString(),
    habitat: {
      name: habitat.name,
      description: habitat.description,
      columns: (selected("columns") ? habitatColumns : []).map((col) => ({
        name: col.name,
        order: col.order,
        wipLimit: col.wipLimit,
        autoAdvance: col.autoAdvance,
        requiresClaim: col.requiresClaim,
        nextColumnName: col.nextColumnId ? (columnMap.get(col.nextColumnId)?.name ?? null) : null,
        isTerminal: col.isTerminal,
      })),
      missions: exportedMissions,
      comments,
      templates: templates.map((t) => ({
        name: t.name,
        titlePattern: t.titlePattern,
        descriptionPattern: t.descriptionPattern,
        priority: t.priority,
        labels: t.labels,
        requiredDomain: t.requiredDomain,
        requiredCapabilities: t.requiredCapabilities,
        isDefault: t.isDefault,
      })),
      webhooks: webhooks.map((w) => ({
        name: w.name,
        url: w.url,
        events: w.events,
        headers: w.headers,
        format: w.format,
        enabled: w.enabled === 1,
      })),
    },
  };
}

interface ImportHabitatData extends HabitatExportData {
  habitat: HabitatExportData["habitat"] & {
    tasks?: Array<{
      title: string;
      description: string;
      priority: TaskPriority;
      labels?: string[];
      requiredDomain: string | null;
      requiredCapabilities: string[];
      createdBy: string;
    }>;
  };
}

/**
 * Reconstructs a {@link Habitat} from an import payload (export versions 1
 * and 2 are supported), optionally replacing an existing habitat id; side
 * effect: deletes the existing habitat, persists columns, missions, tasks,
 * comments, templates, and webhooks, and publishes `habitat.created` SSE.
 *
 * `actor`: no live route caller today (the v3 kernel path owns the
 * import routes); kept so a future caller's authenticated identity reaches
 * the custody audit instead of `unknown`.
 */
export function importHabitat(
  data: ImportHabitatData,
  existingHabitatId?: string,
  actor?: CustodyActor,
): ImportResult | null {
  const warnings: string[] = [];

  if (data.version !== 1 && data.version !== 2) {
    throw badRequest(`Unsupported export version: ${data.version}`);
  }

  const habitatRaw = data.habitat as Record<string, unknown>;
  if (!habitatRaw.missions && habitatRaw.features) {
    habitatRaw.missions = habitatRaw.features;
  }

  const { habitat: habitatData } = data;
  const missionsData = data.habitat.missions ?? [];
  const tasksData = data.habitat.tasks ?? [];

  // PREFLIGHT (no DB writes): resolve every referenced column against the
  // column set the payload itself declares. The rebuilt habitat's columns are
  // created from `habitatData.columns`, so a mission whose `columnName` is not
  // in that set cannot be reconstructed. Refusing the whole import up front —
  // rather than deleting the target and silently dropping the unimportable
  // rows — is what closes the data-loss path: a malformed-but-nonempty payload
  // never reaches the destructive delete.
  const importableColumnNames = new Set(habitatData.columns.map((c) => c.name));
  for (const missionData of missionsData) {
    if (!importableColumnNames.has(missionData.columnName)) {
      throw badRequest(
        `Import payload cannot be rebuilt: mission "${missionData.title}" references unknown column "${missionData.columnName}"`,
      );
    }
  }

  if (existingHabitatId) {
    const existing = habitatRepo.getHabitatById(existingHabitatId);
    if (!existing) {
      throw badRequest(`Habitat ${existingHabitatId} not found`);
    }
    const standaloneTasks = missionsData.length === 0 ? tasksData.length : 0;
    const hasImportableContent =
      missionsData.length > 0 || (standaloneTasks > 0 && habitatData.columns.length > 0);
    if (!hasImportableContent) {
      throw badRequest(
        "Import payload contains no importable missions or tasks; refusing to replace existing habitat with empty data",
      );
    }
  }

  // BUILD-THEN-SWAP. The replacement habitat is constructed in full BEFORE the
  // existing target is touched. The existing habitat is deleted only after the
  // rebuild has completed without exception, so a malformed payload caught by
  // the preflight above — or a repository failure mid-rebuild below — can never
  // leave the target gone. This closes the data-loss path without relying on
  // nested transactions (the repo functions below each open their own
  // transaction, and the sql.js test driver does not support nesting).
  const habitat = habitatRepo.createHabitat({
    name: habitatData.name,
    description: habitatData.description,
  });
  const habitatId = habitat.id;

  let persistedMissions = 0;
  let taskCount = 0;
  let commentCount = 0;
  let templateCount = 0;
  let webhookCount = 0;

  try {
    skillRepo.getOrCreateSkill(habitatId);

    const columnNameToId = new Map<string, string>();

    for (const colData of [...habitatData.columns].toSorted((a, b) => a.order - b.order)) {
      const col = columnRepo.createColumn({
        habitatId,
        name: colData.name,
        order: colData.order,
        wipLimit: colData.wipLimit,
        autoAdvance: colData.autoAdvance,
        requiresClaim: colData.requiresClaim,
        isTerminal: colData.isTerminal,
      });
      columnNameToId.set(colData.name, col.id);
    }

    for (const colData of [...habitatData.columns].toSorted((a, b) => a.order - b.order)) {
      if (colData.nextColumnName) {
        const colId = columnNameToId.get(colData.name);
        const nextColId = columnNameToId.get(colData.nextColumnName);
        if (colId && nextColId) {
          columnRepo.updateColumn(colId, { nextColumnId: nextColId });
        }
      }
    }

    const missionTitleToId = new Map<string, string>();

    for (const missionData of missionsData) {
      const columnId = columnNameToId.get(missionData.columnName);
      if (!columnId) continue;

      const mission = missionRepo.createMission({
        habitatId,
        columnId,
        title: missionData.title,
        description: missionData.description,
        acceptanceCriteria: missionData.acceptanceCriteria,
        priority: missionData.priority,
        labels: missionData.labels,
        createdBy: "import",
      });

      missionTitleToId.set(missionData.title, mission.id);
      persistedMissions++;

      if (missionData.tasks) {
        for (const taskData of missionData.tasks) {
          taskRepo.createTask({
            missionId: mission.id,
            title: taskData.title,
            description: taskData.description,
            priority: taskData.priority,
            requiredDomain: taskData.requiredDomain,
            requiredCapabilities: taskData.requiredCapabilities,
            createdBy: taskData.createdBy ?? "import",
          });
          taskCount++;
        }
      }
    }

    if (missionsData.length === 0 && tasksData.length > 0) {
      const firstColumnId = columnNameToId.get(habitatData.columns[0]?.name ?? "");
      if (firstColumnId) {
        for (const taskData of tasksData) {
          const mission = missionRepo.createMission({
            habitatId,
            columnId: firstColumnId,
            title: taskData.title,
            description: taskData.description,
            priority: taskData.priority,
            labels: taskData.labels,
            createdBy: taskData.createdBy ?? "import",
          });
          taskRepo.createTask({
            missionId: mission.id,
            title: taskData.title,
            description: taskData.description,
            priority: taskData.priority,
            requiredDomain: taskData.requiredDomain,
            requiredCapabilities: taskData.requiredCapabilities,
            createdBy: taskData.createdBy ?? "import",
          });
          persistedMissions++;
          taskCount++;
        }
      }
    }

    for (const missionData of missionsData) {
      const missionId = missionTitleToId.get(missionData.title);
      if (!missionId) continue;

      const resolvedDependsOn = (missionData.dependsOn || [])
        .map((depTitle: string) => missionTitleToId.get(depTitle))
        .filter((id: string | undefined): id is string => id !== undefined);

      if (resolvedDependsOn.length > 0) {
        missionRepo.updateMission(missionId, { dependsOn: resolvedDependsOn });
      }
    }

    const taskTitleToId = new Map<string, string>();
    const { tasks: allTasks } = taskRepo.getTasksByHabitatId(habitatId);
    for (const task of allTasks) {
      taskTitleToId.set(task.title, task.id);
    }

    const commentsData = data.habitat.comments ?? [];
    for (const commentData of commentsData) {
      const taskId = taskTitleToId.get(commentData.taskTitle);
      if (!taskId) continue;

      commentRepo.createComment({
        taskId,
        authorType: commentData.authorType,
        authorId: commentData.authorId,
        content: commentData.content,
        parentId: null,
      });
      commentCount++;
    }

    for (const tmplData of habitatData.templates) {
      templateRepo.createTemplate({
        habitatId,
        name: tmplData.name,
        titlePattern: tmplData.titlePattern,
        descriptionPattern: tmplData.descriptionPattern,
        priority: tmplData.priority as MissionTemplate["priority"],
        labels: tmplData.labels,
        requiredDomain: tmplData.requiredDomain,
        requiredCapabilities: tmplData.requiredCapabilities,
        isDefault: tmplData.isDefault,
        createdBy: "import",
      });
      templateCount++;
    }

    for (const webhookData of habitatData.webhooks) {
      createWebhookSubscription(
        habitatId,
        webhookData.name,
        webhookData.url,
        webhookData.format as "standard" | "slack" | "discord",
        webhookData.events,
        webhookData.headers,
      );
      webhookCount++;
    }
  } catch (err) {
    // The rebuild failed. The existing target was never touched — it is deleted
    // only after a fully successful rebuild (below). Best-effort cleanup of the
    // partially-built replacement so a failed import leaves no orphan habitat;
    // ON DELETE CASCADE drops its columns/missions/tasks. Cleanup failures are
    // swallowed because the original error is the one that must surface.
    try {
      const db = getDb();
      db.transaction(
        (tx) => {
          retireHabitatCustodyWithClient(tx, habitatId, "import rebuild failed", actor);
          habitatRepo.deleteHabitat(habitatId);
        },
        { behavior: "immediate" },
      );
    } catch {
      /* best-effort; original error is rethrown below */
    }
    throw err;
  }

  // SWAP. The replacement is fully built and validated; only now is the old
  // target retired. No prior step could have removed it, so the target can
  // never be left gone by a malformed or partially-importable payload.
  if (existingHabitatId) {
    const db = getDb();
    db.transaction(
      (tx) => {
        retireHabitatCustodyWithClient(tx, existingHabitatId, "import replaced", actor);
        habitatRepo.deleteHabitat(existingHabitatId);
      },
      { behavior: "immediate" },
    );
  }

  sseBroadcaster.publish(habitat.id, {
    type: "habitat.created",
    data: maskSecretSettings(habitat),
  });

  return {
    habitat: maskSecretSettings(habitat),
    columns: columnRepo.getColumnsByHabitatId(habitatId),
    imported: {
      missions: persistedMissions,
      tasks: taskCount,
      comments: commentCount,
      templates: templateCount,
      webhooks: webhookCount,
    },
    warnings,
  };
}

/** Settings bag for {@link setWebhookSecrets}. Either field may be set, omitted (no change), or explicitly `null` to clear. */
export interface WebhookSecretsInput {
  githubSecret?: string | null;
  gitlabSecret?: string | null;
}

/** Identifies which settings block the secret write targets. */
export type WebhookSecretProvider = "code_review" | "ci_cd";

/**
 * Write-only entrypoint for HMAC webhook secrets on a habitat. Reads the current
 * settings JSON, merges the supplied secret fields (preserving non-secret fields
 * like `taskPattern` and `autoApproveOnMerge`), writes the merged value back, and
 * rebuilds the in-memory secret cache. Returns ONLY the masked public shape —
 * the raw secrets never appear in the response.
 */
export function setWebhookSecrets(
  habitatId: string,
  provider: WebhookSecretProvider,
  input: WebhookSecretsInput,
): PublicHabitat | null {
  const habitat = habitatRepo.getHabitatById(habitatId);
  if (!habitat) return null;

  if (provider === "code_review") {
    const existing: CodeReviewSettings = habitat.codeReviewSettings ?? {
      autoApproveOnMerge: false,
      githubSecret: null,
      gitlabSecret: null,
      taskPattern: "",
    };
    const merged: CodeReviewSettings = {
      autoApproveOnMerge: existing.autoApproveOnMerge,
      taskPattern: existing.taskPattern,
      githubSecret: input.githubSecret === undefined ? existing.githubSecret : input.githubSecret,
      gitlabSecret: input.gitlabSecret === undefined ? existing.gitlabSecret : input.gitlabSecret,
    };
    habitatRepo.updateHabitat(habitatId, { codeReviewSettings: merged });
  } else {
    const existing: CiCdSettings = habitat.ciCdSettings ?? {
      githubSecret: null,
      gitlabSecret: null,
      taskPattern: "",
    };
    const merged: CiCdSettings = {
      taskPattern: existing.taskPattern,
      githubSecret: input.githubSecret === undefined ? existing.githubSecret : input.githubSecret,
      gitlabSecret: input.gitlabSecret === undefined ? existing.gitlabSecret : input.gitlabSecret,
    };
    habitatRepo.updateHabitat(habitatId, { ciCdSettings: merged });
  }

  rebuildHabitatSecretCache();
  const updated = habitatRepo.getHabitatById(habitatId);
  if (!updated) return null;
  return maskSecretSettings(updated);
}
