import * as effortRepo from "../repositories/effortEntry.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import { getHabitatIdForTask } from "../repositories/task.js";
import { badRequest, notFound } from "../errors.js";
import { emitTaskAuditEvent } from "./auditEventEmitter.js";
import type {
  EffortEntry,
  EffortEntryWithActor,
  EffortReport,
  MissionEffortReport,
  EffortSource,
  EffortActorType,
  LogEffortRequest,
  CorrectEffortRequest,
} from "../models/index.js";

/** Record an effort entry for a task, recalculate its effort metrics, emit an audit event, and broadcast an `effort.updated` SSE event. */
export function logEffort(
  taskId: string,
  actorType: EffortActorType,
  actorId: string | null,
  input: LogEffortRequest,
): EffortEntry {
  if (!Number.isInteger(input.minutes) || input.minutes <= 0) {
    throw badRequest("minutes must be a positive integer");
  }

  if ((actorType === "human" || actorType === "agent") && !actorId) {
    throw badRequest("actor_id is required for human and agent effort entries");
  }

  const source: EffortSource =
    input.source ?? (actorType === "human" ? "human_manual" : "agent_reported");

  const entry = effortRepo.createTaskEffortEntry({
    taskId,
    actorType,
    actorId: actorId ?? undefined,
    minutes: input.minutes,
    source,
    note: input.note,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
  });
  if (!entry) {
    throw notFound("Task not found");
  }

  emitTaskAuditEvent({
    taskId,
    actorType,
    actorId: actorId ?? "system",
    action: "effort_logged",
    metadata: {
      effortEntryId: entry.id,
      minutes: input.minutes,
      source,
      note: input.note ?? null,
      startedAt: input.startedAt ?? null,
      endedAt: input.endedAt ?? null,
    },
  });

  effortRepo.recalculateTaskEffortMetrics(taskId);

  const habitatId = getHabitatIdForTask(taskId);
  if (habitatId) {
    sseBroadcaster.publish(habitatId, {
      type: "effort.updated",
      data: { taskId, entryId: entry.id, actorType, actorId, source, minutes: input.minutes },
    });
  }

  return entry;
}

/** Return effort entries for a task with joined actor details, optionally including corrections. */
export function listEffortEntries(
  taskId: string,
  options?: { includeCorrections?: boolean; limit?: number; offset?: number },
): EffortEntryWithActor[] {
  return effortRepo.getEffortEntriesWithActorByTask(taskId, options);
}

/** Return the number of effort entries for a task, optionally including corrections. */
export function countEffortEntries(
  taskId: string,
  options?: { includeCorrections?: boolean },
): number {
  return effortRepo.countEffortEntriesByTask(taskId, options);
}

/** Apply a delta correction to an existing effort entry by writing an offsetting correction entry, then recalculates metrics, emits an audit event, and broadcasts `effort.updated`. */
export function correctEffortEntry(
  taskId: string,
  entryId: string,
  actorType: EffortActorType,
  actorId: string | null,
  input: CorrectEffortRequest,
): EffortEntry {
  const existing = effortRepo.getEffortEntryById(entryId);
  if (!existing) {
    throw notFound("Effort entry not found");
  }
  if (existing.taskId !== taskId) {
    throw badRequest("Effort entry does not belong to this task");
  }
  if (input.minutesDelta === 0) {
    throw badRequest("minutesDelta cannot be 0");
  }
  if (!input.correctionReason) {
    throw badRequest("correctionReason is required");
  }

  if ((actorType === "human" || actorType === "agent") && !actorId) {
    throw badRequest("actor_id is required for human and agent effort entries");
  }

  const correction = effortRepo.createEffortCorrection({
    taskId,
    correctsEntryId: entryId,
    actorType,
    actorId: actorId ?? undefined,
    minutesDelta: input.minutesDelta,
    correctionReason: input.correctionReason,
    note: input.note,
  });
  if (!correction) {
    throw notFound("Effort entry not found");
  }

  emitTaskAuditEvent({
    taskId,
    actorType,
    actorId: actorId ?? "system",
    action: "effort_corrected",
    metadata: {
      effortEntryId: correction.id,
      correctsEntryId: entryId,
      minutesDelta: input.minutesDelta,
      correctionReason: input.correctionReason,
      note: input.note ?? null,
    },
  });

  effortRepo.recalculateTaskEffortMetrics(taskId);

  const habitatId = getHabitatIdForTask(taskId);
  if (habitatId) {
    sseBroadcaster.publish(habitatId, {
      type: "effort.updated",
      data: {
        taskId,
        entryId: correction.id,
        actorType,
        actorId,
        source: "correction_adjustment",
        minutes: input.minutesDelta,
      },
    });
  }

  return correction;
}

/** Build an {@link EffortReport} aggregating a task's logged, inferred, and corrected effort with estimation accuracy and overlap warnings. */
export function getTaskEffortReport(taskId: string): EffortReport | null {
  const task = taskRepo.getTaskById(taskId);
  if (!task) return null;

  const totals = effortRepo.getEffortTotalsForTask(taskId);
  const bySource = effortRepo.getEffortBySourceForTask(taskId);
  const byActor = effortRepo.getEffortByActorForTask(taskId);
  const entryLimit = 1000;
  const entryPage = effortRepo.getEffortEntriesWithActorByTask(taskId, { limit: entryLimit + 1 });
  const entriesComplete = entryPage.length <= entryLimit;
  const entries = entryPage.slice(0, entryLimit);

  const effortMetrics = effortRepo.getPersistedEffortMetricsForTask(taskId, task.estimatedMinutes);
  const basis: EffortReport["accuracy"]["basis"] = effortMetrics.basis;

  const warnings: string[] = [];
  if (totals.loggedEffortMinutes > 0 && totals.inferredPresenceMinutes > 0) {
    warnings.push("Logged effort and inferred presence may overlap.");
  }

  return {
    target: { type: "task", id: taskId },
    estimate: { plannedMinutes: task.estimatedMinutes ?? null },
    totals,
    elapsed: {
      cycleTimeMinutes: task.cycleTimeMinutes ?? null,
      leadTimeMinutes: task.leadTimeMinutes ?? null,
    },
    accuracy: { estimationAccuracy: effortMetrics.estimationAccuracy, basis },
    bySource,
    byActor,
    entries,
    entriesComplete,
    warnings,
  };
}

/**
 * Resolve the Task rows for a Mission report from both the requested id and the
 * canonical stored id. A legacy `mission-`-prefixed Mission is reachable through
 * its bare UUID, and its Tasks may have been stored under either spelling, so
 * reading only one of them would silently drop work from the aggregate.
 */
function getMissionTasksForReport(missionId: string, canonicalMissionId: string) {
  if (missionId === canonicalMissionId) {
    return taskRepo.getTasksByMissionId(canonicalMissionId);
  }
  const byTaskId = new Map<string, ReturnType<typeof taskRepo.getTasksByMissionId>[number]>();
  for (const task of taskRepo.getTasksByMissionId(missionId)) byTaskId.set(task.id, task);
  for (const task of taskRepo.getTasksByMissionId(canonicalMissionId)) byTaskId.set(task.id, task);
  return [...byTaskId.values()];
}

/**
 * Build a {@link MissionEffortReport} by aggregating per-task effort totals across all tasks in a mission.
 *
 * Returns `null` only when the Mission does not exist. An existing Mission always yields a report —
 * one without Tasks returns the documented empty aggregate (null planned estimate, zero totals, and
 * empty `tasks`/`byActor`/`warnings` arrays) rather than `null`.
 */
export function getMissionEffortReport(missionId: string): MissionEffortReport | null {
  const mission = missionRepo.getMissionById(missionId);
  if (!mission) return null;

  const canonicalMissionId = mission.id;
  const missionTasks = getMissionTasksForReport(missionId, canonicalMissionId);

  const taskReports: MissionEffortReport["tasks"] = [];
  let totalLogged = 0;
  let totalInferred = 0;
  let totalCorrection = 0;
  let totalAccounted = 0;
  const allWarnings: string[] = [];

  const actorMap = new Map<
    string,
    {
      actorType: EffortActorType;
      actorId: string | null;
      actorName: string | null;
      loggedEffortMinutes: number;
      inferredPresenceMinutes: number;
      correctionAdjustmentMinutes: number;
    }
  >();

  for (const task of missionTasks) {
    const totals = effortRepo.getEffortTotalsForTask(task.id);
    taskReports.push({
      taskId: task.id,
      taskTitle: task.title,
      totals,
    });
    totalLogged += totals.loggedEffortMinutes;
    totalInferred += totals.inferredPresenceMinutes;
    totalCorrection += totals.correctionAdjustmentMinutes;
    totalAccounted += totals.totalAccountedMinutes;

    const actors = effortRepo.getEffortByActorForTask(task.id);
    for (const a of actors) {
      const key = `${a.actorType}:${a.actorId ?? "null"}`;
      if (!actorMap.has(key)) {
        actorMap.set(key, { ...a });
      } else {
        const existing = actorMap.get(key)!;
        existing.loggedEffortMinutes += a.loggedEffortMinutes;
        existing.inferredPresenceMinutes += a.inferredPresenceMinutes;
        existing.correctionAdjustmentMinutes += a.correctionAdjustmentMinutes;
      }
    }

    if (totals.loggedEffortMinutes > 0 && totals.inferredPresenceMinutes > 0) {
      allWarnings.push(`Task "${task.title}": Logged effort and inferred presence may overlap.`);
    }
  }

  const plannedMinutes = missionTasks.reduce((s, t) => s + (t.estimatedMinutes ?? 0), 0);

  return {
    target: { type: "mission", id: canonicalMissionId },
    estimate: { plannedMinutes: plannedMinutes > 0 ? plannedMinutes : null },
    totals: {
      loggedEffortMinutes: totalLogged,
      inferredPresenceMinutes: totalInferred,
      correctionAdjustmentMinutes: totalCorrection,
      totalAccountedMinutes: totalAccounted,
    },
    tasks: taskReports,
    byActor: [...actorMap.values()],
    warnings: [...new Set(allWarnings)],
  };
}
