/**
 * Native v3 Habitat Exporter — `exportHabitatManifest`.
 *
 * Produces a {@link HabitatImportManifest} (version 3) from a live habitat by
 * composing the 8 portable domains. PURE READ: no writes, no SSE, no side
 * effects. The legacy v2 `exportHabitat` (`habitatService.ts:336`) stays
 * byte-identical — this is the native v3 counterpart that emits source IDs
 * + lineage directly (no structural-ID synthesis, no C4 absorption work).
 *
 * # Round-trip contract (load-bearing)
 *
 * `exportHabitatManifest(habitatId)` → `prepareImport({rawManifest, ...})` →
 * `publishImportAggregateWithClient(db, {prepared})` reproduces the original
 * habitat's portable domains in a new habitat (mode:"new",
 * identityPolicy:"remap" by default). Every emitted field MUST satisfy the M3
 * domain handlers' `validate` phase or `prepareImport` rejects the manifest.
 *
 * # Source IDs
 *
 * Native v3 export uses the habitat's existing UUIDs as `sourceId` for every
 * entity. NO structural synthesis (that's the legacy adapter's job for v1/v2
 * inputs). The exporter reads the UUID column directly.
 *
 * # Drift (recorded as findings, NOT silently worked around)
 *
 *   - **ColumnPortable.color** — the `columns` schema has no `color` column.
 *     Emitted as `null` (the type's nullable slot). Round-trips lossy: re-
 *     export of an imported habitat preserves the null (cosmetic; UI color
 *     is a planning-config concern M3/M4 may extend).
 *   - **Mission dependsOn / blocks** — emitted from the `missions.dependsOn`
 *     + `missions.blocks` JSON columns (matches v2 precedent). The
 *     `mission_dependencies` join table is the authoritative source for
 *     runtime stats; the JSON columns are the export-stable source.
 *   - **DependencyPortable.kind** — the `task_dependencies` schema has no
 *     `kind` column (composite PK `(taskId, dependsOnId)`). Emitted as
 *     `"blocks"` (the schema's default semantics).
 *   - **TemplateContentPortable.missions** — v3 synthesizes a single Mission
 *     layout from the template's pattern fields. The importer still sets the
 *     stored title pattern from the template name.
 *   - **CommentPortable.author** — native v3 has a canonical `authorId`,
 *     emitted as both `resolvedActorId` (T10B resolves at apply time) AND
 *     `importedAttribution` (the validator requires a non-empty string).
 *
 * @see packages/api/src/services/importManifest/types.ts for the v3 contract.
 * @see packages/api/src/services/importManifest/domainHandlers/*.ts for the
 *      per-domain validate requirements the emission MUST satisfy.
 */
import { asc, inArray } from "drizzle-orm";

import { unprocessableEntity } from "../errors.js";
import { templateDefinitionSchema } from "./importManifest/templateDefinitionSchema.js";
import { getDb } from "../db/index.js";
import {
  missionComments as missionCommentsTable,
  taskDependencies,
  taskSubtasks as taskSubtasksTable,
} from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as commentRepo from "../repositories/comment.js";
import * as templateRepo from "../repositories/template.js";
import type { Column, Habitat, Mission, MissionTemplate, Task } from "../models/index.js";
import type { Comment as TaskComment } from "../repositories/comment.js";
import type { MissionCommentRow } from "../repositories/featureComment.js";
import type { Subtask as TaskSubtask } from "../repositories/subtask.js";

import { maskSecretSettings } from "./habitatService.js";
import type {
  ColumnPortable,
  CommentPortable,
  DependencyPortable,
  DomainEnvelope,
  HabitatImportManifest,
  HabitatSettingsPortable,
  ManifestLineage,
  MissionPortable,
  SubtaskPortable,
  TaskPortable,
  TemplatePortable,
} from "./importManifest/types.js";

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

/**
 * Options for {@link exportHabitatManifest}. Both fields default to the v3
 * native-export defaults: `mode:"new"` + `identityPolicy:"remap"`. The route
 * layer (M3) may pass through caller overrides; the defaults reproduce the
 * legacy v2 "fresh habitat on import" semantics.
 */
export interface ExportHabitatManifestOptions {
  /** Import mode the resulting manifest declares. Default: `"new"`. */
  mode?: "new" | "replacement";
  /** Identity policy the resulting manifest declares. Default: `"remap"`. */
  identityPolicy?: "remap" | "restore";
  /** Legacy section names to select. Omit to select every portable domain. */
  include?: readonly string[];
}

/**
 * Produces a {@link HabitatImportManifest} (version 3) from a live habitat.
 * PURE READ — no writes, no SSE, no side effects. Returns `null` when the
 * habitat does not exist.
 *
 * The manifest's `manifestId` is deterministic for a given `(habitatId,
 * exportedAt)` pair: `export:<habitatId>:<exportedAt>`. Re-exporting the
 * same habitat at the same instant produces the same id; the `exportedAt`
 * timestamp makes it unique across time.
 *
 * @param habitatId  the live habitat's server id.
 * @param options    optional mode + identityPolicy overrides.
 */
export function exportHabitatManifest(
  habitatId: string,
  options?: ExportHabitatManifestOptions,
): HabitatImportManifest | null {
  const include = options?.include;
  const selected = (section: string) => include === undefined || include.includes(section);
  const includeMissions = selected("missions");
  const includeComments = selected("comments") || includeMissions;

  // -------- Source reads (PURE — repository composition) ---------------
  const habitatResult = habitatRepo.getHabitatWithColumnsAndTasks(habitatId);
  if (!habitatResult) return null;
  const { habitat, columns } = habitatResult;

  const missionList = includeMissions || includeComments
    ? missionRepo.getMissionsByHabitatId(habitatId).missions
    : [];
  const templates = selected("templates")
    ? templateRepo.getTemplatesByHabitatId(habitatId).filter((t) => t.habitatId === habitatId)
    : [];

  // Index missions + columns by id for cross-reference resolution.
  const columnById = new Map(columns.map((c) => [c.id, c]));
  

  // Read tasks per mission; preserve mission order.
  const tasksByMission = new Map<string, Task[]>();
  for (const mission of missionList) {
    tasksByMission.set(mission.id, taskRepo.getTasksByMissionId(mission.id));
  }
  const allTasks = missionList.flatMap((m) => tasksByMission.get(m.id) ?? []);

  // Read subtasks + comments in bounded batches; preserve per-Task order.
  const taskIds = allTasks.map((task) => task.id);
  const subtasksByTask = new Map<string, TaskSubtask[]>();
  const commentsByTask = new Map<string, TaskComment[]>();
  for (const [taskId, rows] of Map.groupBy(readSubtaskRows(taskIds), (row) => row.taskId)) {
    subtasksByTask.set(taskId, rows);
  }
  for (let i = 0; i < taskIds.length; i += EXPORT_READ_BATCH_SIZE) {
    const rows = commentRepo.getAllCommentsByTaskIds(taskIds.slice(i, i + EXPORT_READ_BATCH_SIZE));
    for (const [taskId, history] of Map.groupBy(rows, (row) => row.taskId)) {
      commentsByTask.set(taskId, history);
    }
  }

  const missionCommentsByMission = new Map<string, MissionCommentRow[]>();
  if (includeComments) {
    for (const [missionId, rows] of Map.groupBy(
      readMissionCommentRows(missionList.map((mission) => mission.id)),
      (row) => row.missionId,
    )) {
      missionCommentsByMission.set(missionId, rows);
    }
  }

  // Read task-level dependency edges directly from the join table. The
  // repository layer exposes no `getAllTaskDependencies` helper; the join
  // is the authoritative source.
  const taskDependencyEdges = readTaskDependencyEdges(allTasks.map((t) => t.id));

  // -------- Envelope + lineage -----------------------------------------
  const exportedAt = new Date().toISOString();
  const mode = options?.mode ?? "new";
  const identityPolicy = options?.identityPolicy ?? "remap";
  const manifestId = `export:${habitatId}:${exportedAt}`;
  const lineage: ManifestLineage = {
    sourceHabitatId: habitatId,
    sourceExportedAt: exportedAt,
    // First export has no chain reference — a subsequent re-import of this
    // manifest fills `sourceManifestId` with this manifest's id.
    sourceManifestId: null,
  };

  // -------- Per-domain emission ----------------------------------------
  const habitatSettings: DomainEnvelope<HabitatSettingsPortable> = {
    disposition: "replace",
    data: emitHabitatSettings(habitat),
  };

  const columnsEnvelope: DomainEnvelope<ColumnPortable[]> = {
    disposition: "replace",
    data: columns.map((c) => emitColumn(c, columnById)),
  };

  const missionsEnvelope: DomainEnvelope<MissionPortable[]> = {
    disposition: "replace",
    data: missionList.map((m) => emitMission(m, columnById)),
  };

  const tasksEnvelope: DomainEnvelope<TaskPortable[]> = {
    disposition: "replace",
    data: allTasks.map((t) => emitTask(t)),
  };

  const subtasksEnvelope: DomainEnvelope<SubtaskPortable[]> = {
    disposition: "replace",
    data: allTasks.flatMap((t) => (subtasksByTask.get(t.id) ?? []).map((s) => emitSubtask(s))),
  };

  const dependenciesEnvelope: DomainEnvelope<DependencyPortable[]> = {
    disposition: "replace",
    data: taskDependencyEdges.map((e) => emitDependency(e)),
  };

  const commentsEnvelope: DomainEnvelope<CommentPortable[]> = {
    disposition: "replace",
    data: [
      ...allTasks.flatMap((t) => (commentsByTask.get(t.id) ?? []).map((c) => emitComment(c))),
      ...missionList.flatMap((mission) =>
        (missionCommentsByMission.get(mission.id) ?? []).map((comment) => emitMissionComment(comment)),
      ),
    ],
  };

  const templatesEnvelope: DomainEnvelope<TemplatePortable[]> = {
    disposition: "replace",
    data: templates.map((t) => emitTemplate(t)),
  };

  return {
    version: 3,
    manifestId,
    generatedAt: exportedAt,
    mode,
    identityPolicy,
    lineage,
    domains: {
      habitatSettings,
      ...(selected("columns") ? { columns: columnsEnvelope } : {}),
      ...(includeMissions
        ? {
            missions: missionsEnvelope,
            tasks: tasksEnvelope,
            subtasks: subtasksEnvelope,
            dependencies: dependenciesEnvelope,
          }
        : {}),
      ...(includeComments ? { comments: commentsEnvelope } : {}),
      ...(selected("templates") ? { templates: templatesEnvelope } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Per-domain emitters
// ---------------------------------------------------------------------------

/**
 * Emits the habitat-level planning settings. The `settings` JSON carries the
 * PUBLIC settings shape (webhook secrets stripped via `maskSecretSettings`)
 * so the manifest is safe to surface through a route boundary without a
 * second masking pass. Round-trips through `habitatSettings.apply`.
 */
function emitHabitatSettings(habitat: Habitat): HabitatSettingsPortable {
  const masked = maskSecretSettings(habitat);
  return {
    sourceId: habitat.id,
    name: habitat.name,
    description: habitat.description,
    settings: {
      retrySettings: masked.retrySettings,
      anomalySettings: masked.anomalySettings,
      autoAssignSettings: masked.autoAssignSettings,
      codeReviewSettings: masked.codeReviewSettings,
      ciCdSettings: masked.ciCdSettings,
      gitWorktreeSettings: masked.gitWorktreeSettings,
      prioritizationSettings: masked.prioritizationSettings,
      automationSettings: masked.automationSettings,
      wikiSettings: masked.wikiSettings,
      triageSettings: masked.triageSettings,
      releaseSettings: masked.releaseSettings,
      roadmapSettings: masked.roadmapSettings,
      eventRetentionDays: masked.eventRetentionDays,
    },
  };
}

/**
 * Emits a single column with both stored policy flags. `color` is `null`
 * because the schema has no color column.
 */
function emitColumn(column: Column, columnById: Map<string, Column>): ColumnPortable {
  const nextColumnName = column.nextColumnId
    ? (columnById.get(column.nextColumnId)?.name ?? null)
    : null;
  return {
    sourceId: column.id,
    name: column.name,
    order: column.order,
    color: null,
    wipLimit: column.wipLimit,
    nextColumnName,
    isTerminal: column.isTerminal,
    autoAdvance: column.autoAdvance,
    requiresClaim: column.requiresClaim,
  };
}

/**
 * Emits a single mission. `columnName` resolves via the column map;
 * `dependsOnSourceIds` / `blocksSourceIds` carry the JSON-column UUIDs
 * directly (no title-keyed resolution — the v0.31 pattern the manifest v3
 * retires).
 */
function emitMission(mission: Mission, columnById: Map<string, Column>): MissionPortable {
  const columnName = columnById.get(mission.columnId)?.name ?? "";
  return {
    sourceId: mission.id,
    title: mission.title,
    description: mission.description,
    acceptanceCriteria: mission.acceptanceCriteria,
    priority: mission.priority,
    labels: mission.labels,
    columnName,
    dependsOnSourceIds: mission.dependsOn,
    blocksSourceIds: mission.blocks,
    dueAt: mission.dueAt,
  };
}

/**
 * Emits a single task. NO execution state (status / result / artifacts /
 * createdBy / etc.) — per C4 absorption, TaskPortable has no slots for them.
 */
function emitTask(task: Task): TaskPortable {
  return {
    sourceId: task.id,
    missionSourceId: task.missionId,
    title: task.title,
    description: task.description,
    priority: task.priority,
    requiredDomain: task.requiredDomain,
    requiredCapabilities: task.requiredCapabilities,
  };
}

/**
 * Emits a single subtask. Every field maps 1:1 except `assigneeId`: the
 * stored id names a source-local agent and an import has no actor mapping,
 * so the artifact carries `null` rather than a reference the destination
 * cannot resolve.
 */
function emitSubtask(subtask: TaskSubtask): SubtaskPortable {
  return {
    sourceId: subtask.id,
    taskSourceId: subtask.taskId,
    title: subtask.title,
    order: subtask.order,
    completed: subtask.completed,
    assigneeId: null,
  };
}

/**
 * Emits a single task-level dependency edge. The `task_dependencies` schema
 * has no `kind` column (composite PK `(taskId, dependsOnId)`) — `kind`
 * defaults to `"blocks"` (recorded drift). The `sourceId` is synthesized
 * deterministically from the composite key.
 */
function emitDependency(edge: { taskId: string; dependsOnId: string }): DependencyPortable {
  return {
    sourceId: `dep:${edge.taskId}:${edge.dependsOnId}`,
    taskSourceId: edge.taskId,
    dependsOnTaskSourceId: edge.dependsOnId,
    kind: "blocks",
  };
}

/**
 * Emits a single comment. Native v3 carries the canonical `authorId` — it
 * flows into BOTH `resolvedActorId` (T10B's resolution key) AND
 * `importedAttribution` (the validator requires a non-empty string; the
 * authorId is the natural documentary attribution).
 */
function emitComment(comment: TaskComment): CommentPortable {
  return {
    sourceId: comment.id,
    taskSourceId: comment.taskId,
    parentRef: { kind: "task", sourceId: comment.taskId },
    parentCommentSourceId: comment.parentId,
    content: comment.content,
    author: {
      resolvedActorId: comment.authorId,
      importedAttribution: comment.authorId,
    },
    authorType: comment.authorType,
    authoredAt: comment.createdAt,
  };
}

/** Emits a Mission comment with an explicit parent, leaving legacy adaptation untouched. */
function emitMissionComment(comment: MissionCommentRow): CommentPortable {
  return {
    sourceId: comment.id,
    taskSourceId: "",
    parentRef: { kind: "mission", sourceId: comment.missionId },
    parentCommentSourceId: comment.parentId,
    content: comment.content,
    author: {
      resolvedActorId: comment.authorId,
      importedAttribution: comment.authorId,
    },
    authorType: comment.authorType,
    authoredAt: comment.createdAt,
  };
}

/**
 * Emits one Mission layout for the template's pattern fields, plus the
 * authored Task and Workflow definitions. The template has no column graph.
 */
function emitTemplate(template: MissionTemplate): TemplatePortable {
  const definition = templateDefinitionSchema.safeParse({
    requiredDomain: template.requiredDomain,
    requiredCapabilities: template.requiredCapabilities,
    tasksTemplate: template.tasksTemplate,
    workflowTemplate: template.workflowTemplate,
  });
  if (!definition.success) {
    throw unprocessableEntity(
      `Template ${template.id} has an invalid definition. Correct it before exporting templates.`,
      "INVALID_TEMPLATE_DEFINITION",
      { field: definition.error.issues[0]?.path.join(".") },
    );
  }
  const { requiredDomain, requiredCapabilities, tasksTemplate, workflowTemplate } = definition.data;
  return {
    sourceId: template.id,
    name: template.name,
    description: template.descriptionPattern,
    content: {
      columns: [],
      labels: template.labels,
      requiredDomain,
      requiredCapabilities,
      ...(tasksTemplate?.length ? { tasksTemplate } : {}),
      ...(workflowTemplate ? { workflowTemplate } : {}),
      missions: [
        {
          title: template.titlePattern,
          description: template.descriptionPattern,
          acceptanceCriteria: "",
          priority: template.priority,
          labels: template.labels,
          dependsOnSourceIds: [],
          blocksSourceIds: [],
          dueAt: null,
        },
      ],
    },
    isDefault: template.isDefault,
  };
}

// ---------------------------------------------------------------------------
// Read helpers
// ---------------------------------------------------------------------------

const EXPORT_READ_BATCH_SIZE = 500;

function readSubtaskRows(taskIds: string[]): TaskSubtask[] {
  const db = getDb();
  const rows: TaskSubtask[] = [];
  for (let i = 0; i < taskIds.length; i += EXPORT_READ_BATCH_SIZE) {
    rows.push(
      ...db
        .select()
        .from(taskSubtasksTable)
        .where(inArray(taskSubtasksTable.taskId, taskIds.slice(i, i + EXPORT_READ_BATCH_SIZE)))
        .orderBy(asc(taskSubtasksTable.taskId), asc(taskSubtasksTable.order))
        .all(),
    );
  }
  return rows;
}

function readMissionCommentRows(missionIds: string[]): MissionCommentRow[] {
  const db = getDb();
  const rows: MissionCommentRow[] = [];
  for (let i = 0; i < missionIds.length; i += EXPORT_READ_BATCH_SIZE) {
    rows.push(
      ...db
        .select()
        .from(missionCommentsTable)
        .where(inArray(missionCommentsTable.missionId, missionIds.slice(i, i + EXPORT_READ_BATCH_SIZE)))
        .all(),
    );
  }
  return rows;
}

/**
 * Reads every task-level dependency edge for the given task ids, directly
 * from the `task_dependencies` join table. Returns `{taskId, dependsOnId}`
 * pairs (the table has no `kind` column — `kind` is defaulted at emission).
 */
function readTaskDependencyEdges(
  taskIds: string[],
): Array<{ taskId: string; dependsOnId: string }> {
  if (taskIds.length === 0) return [];
  const db = getDb();
  const rows = db
    .select({
      taskId: taskDependencies.taskId,
      dependsOnId: taskDependencies.dependsOnId,
    })
    .from(taskDependencies)
    .where(inArray(taskDependencies.taskId, taskIds))
    .all();
  return rows.map((r) => ({ taskId: r.taskId, dependsOnId: r.dependsOnId }));
}
