import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as columnRepo from "../repositories/column.js";
import * as eventRepo from "../repositories/event.js";
import { createMissionEventWithClient } from "../repositories/events/event-feature.js";
import {
  enqueueMissionOutboxWithClient,
  type EnqueuedMissionOutbox,
  type MissionOutboxEventInput,
} from "../repositories/missionOutbox.js";
import { fanOutCommittedMissionEvents } from "./missionOutboxService.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import { emitMissionAuditEvent } from "./auditEventEmitter.js";
import {
  guardMissionDelete,
  guardCorrectiveMissionArchive,
  guardMissionGateEdit,
} from "./findingTriageHistoryGuards.js";
import type { ActorType, Mission, MissionStatus, Task, TaskPriority } from "../models/index.js";
import { sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { retireMissionCustodyWithClient } from "./governanceCustody.js";
import { isSqliteError } from "../errors/sqlite.js";

/** Input payload accepted by {@link createMission} describing the initial fields of a new mission. */
export interface CreateMissionInput {
  habitatId: string;
  columnId?: string;
  title: string;
  description?: string;
  acceptanceCriteria?: string;
  priority?: TaskPriority;
  labels?: string[];
  dependsOn?: string[];
  blocks?: string[];
  dueAt?: string | null;
  slaMinutes?: number | null;
  createdBy: string;
  releaseGateType?: "patch" | "minor" | "major" | null;
  releaseGateVersion?: string | null;
  releaseDeadlineType?: "patch" | "minor" | "major" | null;
  releaseDeadlineVersion?: string | null;
}

/** {@link Mission} enriched with per-status task counts for UI progress display. */
export interface MissionWithProgress extends Mission {
  progress: {
    total: number;
    pending: number;
    claimed: number;
    inProgress: number;
    submitted: number;
    approved: number;
    done: number;
    failed: number;
    rejected: number;
  };
}

/** Derives the {@link MissionStatus} for a mission by inspecting the status of all its tasks, returning `"not_started"` when no tasks exist. */
export function deriveMissionStatus(missionId: string): MissionStatus {
  const tasks = taskRepo.getTasksByMissionId(missionId);

  if (tasks.length === 0) return "not_started";

  const statuses = tasks.map((t) => t.status);

  if (
    statuses.every((s) => s === "done" || s === "approved") &&
    statuses.some((s) => s === "done")
  ) {
    return "done";
  }

  if (statuses.every((s) => s === "submitted" || s === "approved" || s === "done")) {
    return "review";
  }

  if (
    statuses.some((s) => s === "failed") &&
    !statuses.some((s) => ["claimed", "in_progress", "submitted"].includes(s))
  ) {
    return "failed";
  }

  const nonPendingStatuses = [
    "claimed",
    "in_progress",
    "submitted",
    "approved",
    "done",
    "failed",
    "rejected",
  ];
  if (statuses.some((s) => nonPendingStatuses.includes(s))) {
    return "in_progress";
  }

  return "not_started";
}

/** Resolves the column id that should hold a mission in the given {@link MissionStatus} within a habitat's column layout, returning null when no suitable column exists. */
export function resolveTargetColumn(habitatId: string, status: MissionStatus): string | null {
  const habitatColumns = columnRepo.getColumnsByHabitatId(habitatId);
  if (habitatColumns.length === 0) return null;

  const nonTerminal = habitatColumns.filter((c) => !c.isTerminal);
  const terminal = habitatColumns.find((c) => c.isTerminal);

  switch (status) {
    case "not_started":
      return habitatColumns[0]?.id ?? null;
    case "in_progress":
      if (nonTerminal.length < 2) return null;
      return habitatColumns[1]?.id ?? null;
    case "review":
      if (nonTerminal.length < 3) return null;
      return nonTerminal[nonTerminal.length - 1]?.id ?? null;
    case "done":
      return terminal?.id ?? habitatColumns[habitatColumns.length - 1]?.id ?? null;
    case "failed":
      return null;
    default:
      return null;
  }
}

/** Moves a {@link Mission} to the column matching `newStatus` when it differs, with side effects: persists the column move, emits a `moved` mission event, and broadcasts a `mission.moved` SSE event to the habitat. The auto-advance path participates in the same repository optimistic-concurrency contract as explicit moves: it supplies the mission's currently observed {@link Mission.version} as the expected version, so a concurrent manual move that commits first produces a stale-version failure here (no write, no `mission.moved`/`mission.updated` event) rather than a silent overwrite. */
export function autoAdvanceMissionColumn(
  mission: Mission,
  newStatus: MissionStatus,
  extraMetadata?: Record<string, unknown>,
):
  | { mission: Mission; columnChanged: boolean }
  | { staleVersion: true; currentVersion: number }
  | null {
  if (newStatus === "failed") return { mission, columnChanged: false };

  const targetColumnId = resolveTargetColumn(mission.habitatId, newStatus);
  if (!targetColumnId || targetColumnId === mission.columnId) {
    return { mission, columnChanged: false };
  }

  const fromColumnId = mission.columnId;
  let outboxItems: EnqueuedMissionOutbox[] = [];
  const outcome = withImmediateMissionWrite(() => {
    // moveMission and createMissionEvent write through the same connection
    // reserved above, so a history-insert failure rolls back the move.
    const result = missionRepo.moveMission(mission.id, targetColumnId, mission.version);
    if (!result.success) {
      if ("versionMismatch" in result) {
        return { staleVersion: true, currentVersion: result.currentVersion } as const;
      }
      return { mission, columnChanged: false } as const;
    }

    eventRepo.createMissionEvent({
      missionId: mission.id,
      actorType: "system",
      actorId: "status-engine",
      action: "moved",
      fromColumnId,
      toColumnId: targetColumnId,
      metadata: { reason: "auto_advance", derivedStatus: newStatus, ...extraMetadata },
    });
    outboxItems = enqueueMissionOutboxWithClient(getDb(), [
      {
        habitatId: mission.habitatId,
        event: { type: "mission.moved", data: { missionId: mission.id, fromColumnId, toColumnId: targetColumnId } },
      },
    ]);

    return { mission: result.mission, columnChanged: true } as const;
  });

  if (!("columnChanged" in outcome) || !outcome.columnChanged) {
    return outcome;
  }

  fanOutCommittedMissionEvents(mission.habitatId, outboxItems);

  return outcome;
}

/**
 * Commits one automatic Mission transition (derived status, column, version,
 * and `status_changed`/`moved` history) as ONE IMMEDIATE-reserved unit on the
 * singleton connection, reading the current Mission and tasks inside that
 * reservation. Only supplied-client/non-BEGIN primitives run inside the unit
 * so `moved` history or outbox failure rolls back status and column together.
 * Enqueues ordered `mission.status_changed` → `mission.moved` → `mission.progress`
 * outbox rows in that unit, then after commit runs external fanout once
 * (best-effort, never replayed) and kicks the per-Mission FIFO direct-SSE
 * outbox drain; a failed unit enqueues and publishes none of them.
 */
function runAtomicMissionUnit(
  missionId: string,
  claimant?: { actorType: ActorType; actorId: string },
): { mission: Mission; statusChanged: boolean; columnChanged: boolean } | null {
  const initial = missionRepo.getMissionById(missionId);
  if (!initial) return null;

  const eventMetadata = claimant
    ? { claimantType: claimant.actorType, claimantId: claimant.actorId }
    : undefined;

  let outboxItems: EnqueuedMissionOutbox[] = [];
  const outcome = withImmediateMissionWrite(() => {
    const client = getDb();
    const current = missionRepo.getMissionByIdWithClient(client, initial.id);
    if (!current) return null;

    const newStatus = deriveMissionStatus(current.id);
    const statusTransition =
      current.status !== newStatus ? { fromStatus: current.status, toStatus: newStatus } : null;

    let working = current;
    if (statusTransition) {
      const written = missionRepo.updateMissionWithClient(
        client,
        current.id,
        { status: newStatus },
        current.version,
      );
      if (!written.success) {
        throw new Error(`Automatic Mission status update failed for ${current.id}`);
      }
      working = written.mission;
      createMissionEventWithClient(client, {
        missionId: current.id,
        actorType: "system",
        actorId: "status-engine",
        action: "status_changed",
        fromStatus: statusTransition.fromStatus,
        toStatus: statusTransition.toStatus,
        metadata: { reason: "task_state_change", ...eventMetadata },
      });
    }

    let move: { fromColumnId: string; toColumnId: string } | null = null;
    if (newStatus !== "failed") {
      const targetColumnId = resolveTargetColumn(current.habitatId, newStatus);
      if (targetColumnId && targetColumnId !== working.columnId) {
        const fromColumnId = working.columnId;
        const moved = missionRepo.updateMissionWithClient(
          client,
          current.id,
          { columnId: targetColumnId },
          working.version,
        );
        if (!moved.success) {
          throw new Error(`Automatic Mission column move failed for ${current.id}`);
        }
        working = moved.mission;
        createMissionEventWithClient(client, {
          missionId: current.id,
          actorType: "system",
          actorId: "status-engine",
          action: "moved",
          fromColumnId,
          toColumnId: targetColumnId,
          metadata: { reason: "auto_advance", derivedStatus: newStatus, ...eventMetadata },
        });
        move = { fromColumnId, toColumnId: targetColumnId };
      }
    }

    const tasks = taskRepo.getTasksByMissionId(current.id);
    const doneCount = tasks.filter((t) => ["done", "approved"].includes(t.status)).length;
    const outboxEvents: MissionOutboxEventInput[] = [
      ...(statusTransition
        ? [
            {
              type: "mission.status_changed" as const,
              data: {
                missionId: current.id,
                fromStatus: statusTransition.fromStatus,
                toStatus: statusTransition.toStatus,
              },
            },
          ]
        : []),
      ...(move
        ? [
            {
              type: "mission.moved" as const,
              data: { missionId: current.id, fromColumnId: move.fromColumnId, toColumnId: move.toColumnId },
            },
          ]
        : []),
      {
        type: "mission.progress" as const,
        data: { missionId: current.id, completed: doneCount, total: tasks.length },
      },
    ];
    outboxItems = enqueueMissionOutboxWithClient(
      client,
      outboxEvents.map((event) => ({ habitatId: current.habitatId, event })),
    );
    return {
      mission: working,
      statusChanged: statusTransition !== null,
      columnChanged: move !== null,
    };
  });

  if (!outcome) return null;

  fanOutCommittedMissionEvents(outcome.mission.habitatId, outboxItems);

  return outcome;
}

/**
 * Re-derives and commits one Mission's final automatic transition after Task
 * claims commit, attributing status history metadata to `claimant`. Runs the
 * same atomic Mission unit as {@link recalculateMissionStatus}; the optional
 * pre-computed `statusTransition` hint is unused because status is derived
 * inside the Mission unit reservation.
 */
export function reconcileCommittedMissionTransition(
  missionId: string,
  _statusTransition?: { fromStatus: MissionStatus; toStatus: MissionStatus } | null,
  claimant?: { actorType: ActorType; actorId: string },
): { mission: Mission; statusChanged: boolean; columnChanged: boolean } | null {
  return runAtomicMissionUnit(missionId, claimant);
}

/** Recalculates a mission's {@link MissionStatus} from its tasks and auto-advances its column when the derived status changes as one atomic Mission unit; side effects (only after the unit commits): persists status and column updates with `status_changed`/`moved` history events, broadcasts `mission.status_changed` → `mission.moved` (when applicable) → `mission.progress`, and publishes none of them when the unit rolls back. */
export function recalculateMissionStatus(
  missionId: string,
): { mission: Mission; statusChanged: boolean; columnChanged: boolean } | null {
  return runAtomicMissionUnit(missionId);
}

/** Creates a mission from a {@link CreateMissionInput} and persists it; side effects: emits a `created` mission event and broadcasts a `mission.created` SSE event to the habitat. */
export function createMission(input: CreateMissionInput): Mission {
  const mission = missionRepo.createMission(input);

  eventRepo.createMissionEvent({
    missionId: mission.id,
    actorType: "human",
    actorId: input.createdBy,
    action: "created",
    metadata: { title: mission.title },
  });

  sseBroadcaster.publish(mission.habitatId, { type: "mission.created", data: mission });

  return mission;
}

function withImmediateMissionWrite<T>(fn: () => T): T {
  const db = getDb();
  db.run(sql`BEGIN IMMEDIATE`);
  try {
    const result = fn();
    db.run(sql`COMMIT`);
    return result;
  } catch (err) {
    try {
      db.run(sql`ROLLBACK`);
    } catch {
      // already rolled back
    }
    throw err;
  }
}

function isForeignKeyViolation(err: unknown): boolean {
  if (err instanceof Error && /FOREIGN KEY constraint failed/i.test(err.message)) return true;
  const cause = (err as { cause?: unknown } | null)?.cause;
  if (cause instanceof Error && /FOREIGN KEY constraint failed/i.test(cause.message)) return true;
  if (isSqliteError(err) && err.code === "SQLITE_CONSTRAINT_FOREIGNKEY") return true;
  return false;
}

/** Updates editable fields of a mission with optimistic-concurrency version checks; side effects: persists the change, emits an `updated` mission event listing changed fields, and broadcasts a `mission.updated` SSE event. A `status` that differs from the stored one is a transition: it is recorded as one `status_changed` event with `metadata.reason` `manual_edit`, the editor and the from/to statuses, and publishes `mission.status_changed` first, while the other supplied fields keep their `updated` event; both events carry the editor as `actorId` with `actorType` naming the caller kind. A body that only repeats the stored status changes nothing: no write, event or broadcast. Generic gate edits are additionally guarded: clearing the last gate while linked Findings are non-terminal, or adding/replacing a gate while linked Findings are `in_progress`, reject before write (activation owns gate clearing — see `findingTriageHistoryGuards`). */
export function updateMission(
  missionId: string,
  input: Parameters<typeof missionRepo.updateMission>[1] & { version?: number },
  editorId: string,
  actorType: "human" | "agent" = "human",
):
  | { success: true; mission: Mission }
  | {
      success: false;
      notFound?: true;
      versionMismatch?: true;
      currentVersion?: number;
      archived?: true;
      gateGuard?: "gate_clear_blocked" | "gate_change_blocked";
      gateGuardFindingIds?: string[];
    } {
  // Filled inside the write reservation below and read once it has committed.
  const manual: {
    transition: { fromStatus: MissionStatus; toStatus: MissionStatus } | null;
    changed: boolean;
  } = { transition: null, changed: false };
  let outboxItems: EnqueuedMissionOutbox[] = [];
  const result = withImmediateMissionWrite(() => {
    const current = missionRepo.getMissionById(missionId);
    if (!current) return { success: false as const, notFound: true as const };
    if (current.isArchived) return { success: false as const, archived: true as const };

    const gateGuard = guardMissionGateEdit(current.id, current, {
      releaseGateType: input.releaseGateType,
      releaseGateVersion: input.releaseGateVersion,
    });
    if (!gateGuard.allowed) {
      return {
        success: false as const,
        gateGuard: gateGuard.reason,
        gateGuardFindingIds: gateGuard.findingIds,
      };
    }

    const { version, ...updateFields } = input;
    // A supplied `status` is transition history, never a changed field of `updated`.
    const changedFields = Object.keys(input).filter((field) => field !== "status");
    // The body carries a status and nothing but the optional CAS version.
    const statusOnly =
      updateFields.status !== undefined && changedFields.every((field) => field === "version");
    const transition =
      updateFields.status !== undefined && updateFields.status !== current.status
        ? { fromStatus: current.status, toStatus: updateFields.status }
        : null;
    manual.transition = transition;
    if (statusOnly && !transition) {
      // The stored status and nothing else: no write, event or broadcast.
      return version !== undefined && version !== current.version
        ? { success: false as const, versionMismatch: true as const, currentVersion: current.version }
        : { success: true as const, mission: current };
    }

    const written = missionRepo.updateMissionWithClient(
      getDb(),
      current.id,
      updateFields,
      version,
    );
    if (!written.success) return written;
    manual.changed = true;

    const actor = { missionId: current.id, actorType, actorId: editorId };
    if (transition) {
      eventRepo.createMissionEvent({
        ...actor,
        action: "status_changed",
        ...transition,
        metadata: { reason: "manual_edit" },
      });
      outboxItems = enqueueMissionOutboxWithClient(getDb(), [
        {
          habitatId: current.habitatId,
          event: { type: "mission.status_changed", data: { missionId: current.id, ...transition } },
        },
      ]);
    }
    if (!statusOnly) {
      eventRepo.createMissionEvent({ ...actor, action: "updated", metadata: { changedFields } });
    }
    return written;
  });

  if (result.success && manual.changed) {
    if (manual.transition) {
      fanOutCommittedMissionEvents(result.mission.habitatId, outboxItems);
    }
    sseBroadcaster.publish(result.mission.habitatId, {
      type: "mission.updated",
      data: result.mission,
    });
  }
  return result;
}

/** Deletes a mission when no other mission depends on it AND no Finding links it as investigation or corrective work (any Finding state — deletion erases history; archive is the reversible alternative); side effects: emits a `deleted` audit event carrying the prior status and metadata, deletes the row, and broadcasts a `mission.deleted` SSE event to the habitat. */
export function deleteMission(
  missionId: string,
  actorId = "system",
  actorType: "human" | "agent" | "system" = "system",
): { success: true } | { success: false; reason: string } {
  let habitatId: string | null = null;
  let canonicalId: string | null = null;
  try {
    const result = withImmediateMissionWrite(() => {
      const mission = missionRepo.getMissionById(missionId);
      if (!mission) return { success: false as const, reason: "not_found" };
      canonicalId = mission.id;

      const dependents = missionRepo.getMissionsByDependency(mission.id);
      if (dependents.length > 0) {
        return { success: false as const, reason: "has_dependents" };
      }

      const deleteGuard = guardMissionDelete(mission.id);
      if (deleteGuard.blocked) {
        return { success: false as const, reason: "has_finding_links" };
      }

      emitMissionAuditEvent({
        missionId: mission.id,
        actorType,
        actorId,
        action: "deleted",
        fromStatus: mission.status,
        metadata: {
          title: mission.title,
          habitatId: mission.habitatId,
          columnId: mission.columnId,
          labels: mission.labels,
        },
      });

      // Governance custody (administration ticket): retire Mission + child
      // Task ledgers/grants inside this same reservation, before the rows go.
      // The REAL caller (human|agent) is audited; `system` (the historical
      // default for internal callers) does not exist in the audit enum, so
      // it maps to unknown attribution rather than a fabricated identity.
      retireMissionCustodyWithClient(
        getDb(),
        mission.id,
        "mission deleted",
        actorType === "human" || actorType === "agent"
          ? { actorType, actorId }
          : { actorType: "human", actorId: "unknown" },
      );
      missionRepo.deleteMissionWithClient(getDb(), mission.id);
      habitatId = mission.habitatId;
      return { success: true as const };
    });
    if (result.success && habitatId && canonicalId) {
      sseBroadcaster.publish(habitatId, { type: "mission.deleted", data: { missionId: canonicalId } });
    }
    return result;
  } catch (err) {
    if (isForeignKeyViolation(err)) {
      return { success: false, reason: "has_finding_links" };
    }
    throw err;
  }
}

/** Moves a mission to a specific target column; side effects: commits the move and its `moved` history event together, then broadcasts both `mission.moved` and `mission.updated` SSE events to the habitat. The supplied `expectedVersion` is required and passed through to the repository's optimistic-concurrency check; a stale version produces a `{ staleVersion: true }` outcome with no write and no event emission. A target column that does not belong to the mission's habitat is rejected with `{ invalidTarget: true }` by the repository before any write. */
export function moveMissionToColumn(
  missionId: string,
  toColumnId: string,
  actorId: string,
  actorType: "human" | "agent" = "human",
  expectedVersion: number,
):
  | { mission: Mission }
  | { notFound: true }
  | { staleVersion: true; currentVersion: number }
  | { invalidTarget: true } {
  let outboxItems: EnqueuedMissionOutbox[] = [];
  const result = withImmediateMissionWrite(() => {
    const mission = missionRepo.getMissionById(missionId);
    if (!mission) return { notFound: true } as const;

    // moveMission and createMissionEvent write through the same connection
    // reserved above. Read the origin inside that reservation as well.
    const moved = missionRepo.moveMission(mission.id, toColumnId, expectedVersion);
    if (!moved.success) {
      if ("versionMismatch" in moved) {
        return { staleVersion: true, currentVersion: moved.currentVersion } as const;
      }
      if ("invalidTarget" in moved) {
        return { invalidTarget: true } as const;
      }
      return { notFound: true } as const;
    }

    eventRepo.createMissionEvent({
      missionId: mission.id,
      actorType,
      actorId,
      action: "moved",
      fromColumnId: mission.columnId,
      toColumnId,
    });
    outboxItems = enqueueMissionOutboxWithClient(getDb(), [
      {
        habitatId: mission.habitatId,
        event: {
          type: "mission.moved",
          data: { missionId: mission.id, fromColumnId: mission.columnId, toColumnId },
        },
      },
    ]);

    return { mission: moved.mission, fromColumnId: mission.columnId };
  });
  if (!result.mission) return result;

  const { mission } = result;
  fanOutCommittedMissionEvents(mission.habitatId, outboxItems);
  sseBroadcaster.publish(mission.habitatId, { type: "mission.updated", data: mission });

  return { mission };
}

/** Returns the {@link Mission} with the given id, or null when it does not exist. */
export function getMission(missionId: string): Mission | null {
  return missionRepo.getMissionById(missionId);
}

function computeProgress(taskList: Task[]): MissionWithProgress["progress"] {
  return {
    total: taskList.length,
    pending: taskList.filter((t) => t.status === "pending").length,
    claimed: taskList.filter((t) => t.status === "claimed").length,
    inProgress: taskList.filter((t) => t.status === "in_progress").length,
    submitted: taskList.filter((t) => t.status === "submitted").length,
    approved: taskList.filter((t) => t.status === "approved").length,
    done: taskList.filter((t) => t.status === "done").length,
    failed: taskList.filter((t) => t.status === "failed").length,
    rejected: taskList.filter((t) => t.status === "rejected").length,
  };
}

/** Returns the {@link Mission} enriched with per-status task counts as a {@link MissionWithProgress}, or null when the mission does not exist. */
export function getMissionWithProgress(missionId: string): MissionWithProgress | null {
  const mission = missionRepo.getMissionById(missionId);
  if (!mission) return null;

  const tasks = taskRepo.getTasksByExactMissionId(mission.id);
  return { ...mission, progress: computeProgress(tasks) };
}

/** Lists a paginated set of missions for a habitat, defaulting `isArchived` to `false` when unspecified, and decorates each result with aggregated progress to form {@link MissionWithProgress} entries. */
export function listMissions(
  habitatId: string,
  filters?: Parameters<typeof missionRepo.getMissionsByHabitatId>[1],
): { missions: MissionWithProgress[]; total: number } {
  const actualFilters = { ...filters };
  if (actualFilters.isArchived === undefined) {
    actualFilters.isArchived = false;
  }
  const { missions: rawMissions, total } = missionRepo.getMissionsByHabitatId(
    habitatId,
    actualFilters,
  );

  const missionIds = rawMissions.map((f) => f.id);
  const allTasks = taskRepo.getTasksByMissionIds(missionIds);

  const tasksByMission = new Map<string, Task[]>();
  for (const task of allTasks) {
    const list = tasksByMission.get(task.missionId) || [];
    list.push(task);
    tasksByMission.set(task.missionId, list);
  }

  const missionsWithProgress: MissionWithProgress[] = rawMissions.map((mission) => ({
    ...mission,
    progress: computeProgress(tasksByMission.get(mission.id) || []),
  }));

  return { missions: missionsWithProgress, total };
}

/** Archives a mission that is already in the `done` status AND has no non-terminal corrective Finding links (restored lifecycle T5 inverse guard — archive is allowed once every linked Finding is terminal, and the link stays queryable); side effects: flips `isArchived`, emits an `updated` mission event with `archived` reason metadata, and broadcasts a `mission.updated` SSE event. */
export function archiveMission(
  missionId: string,
  actorId: string,
): { success: true; mission: Mission } | { success: false; reason: string } {
  const mission = missionRepo.getMissionById(missionId);
  if (!mission) return { success: false, reason: "not_found" };
  if (mission.status !== "done") return { success: false, reason: "not_done" };
  if (mission.isArchived) return { success: false, reason: "already_archived" };

  // Inverse guard: a corrective Mission with ANY non-terminal linked Finding
  // cannot be archived.
  const archiveGuard = guardCorrectiveMissionArchive(mission.id);
  if (archiveGuard.blocked) {
    return { success: false, reason: archiveGuard.reason };
  }

  const result = missionRepo.updateMission(mission.id, { isArchived: true });
  if (!result.success) return { success: false, reason: "update_failed" };

  eventRepo.createMissionEvent({
    missionId: mission.id,
    actorType: "human",
    actorId,
    action: "updated",
    metadata: { reason: "archived" },
  });

  sseBroadcaster.publish(mission.habitatId, { type: "mission.updated", data: result.mission });
  return { success: true, mission: result.mission };
}

/** Unarchives a previously archived mission; side effects: clears `isArchived`, emits an `updated` mission event with `unarchived` reason metadata, and broadcasts a `mission.updated` SSE event. */
export function unarchiveMission(
  missionId: string,
  actorId: string,
): { success: true; mission: Mission } | { success: false; reason: string } {
  const mission = missionRepo.getMissionById(missionId);
  if (!mission) return { success: false, reason: "not_found" };
  if (!mission.isArchived) return { success: false, reason: "not_archived" };

  const result = missionRepo.updateMission(mission.id, { isArchived: false });
  if (!result.success) return { success: false, reason: "update_failed" };

  eventRepo.createMissionEvent({
    missionId: mission.id,
    actorType: "human",
    actorId,
    action: "updated",
    metadata: { reason: "unarchived" },
  });

  sseBroadcaster.publish(mission.habitatId, { type: "mission.updated", data: result.mission });
  return { success: true, mission: result.mission };
}

/** Completion snapshot for a mission: completed/total counts, percentage, and per-status tallies. */
export interface MissionProgress {
  completed: number;
  total: number;
  percentage: number;
  byStatus: Record<string, number>;
}

/** Computes a {@link MissionProgress} snapshot for a mission containing completion counts, percentage, and per-status tallies, returning null when the mission does not exist. */
export function getMissionProgress(missionId: string): MissionProgress | null {
  const mission = missionRepo.getMissionById(missionId);
  if (!mission) return null;

  const tasks = taskRepo.getTasksByExactMissionId(mission.id);

  const byStatus: Record<string, number> = {};
  for (const t of tasks) {
    byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
  }
  const completed = tasks.filter((t) => ["done", "approved"].includes(t.status)).length;

  return {
    completed,
    total: tasks.length,
    percentage: tasks.length > 0 ? Math.round((completed / tasks.length) * 100) : 0,
    byStatus,
  };
}
