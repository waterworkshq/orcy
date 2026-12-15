import { CronExpressionParser } from "cron-parser";
import * as scheduledTaskRepo from "../repositories/scheduledTask.js";
import * as auditExportService from "./auditExportService.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import { logger } from "../lib/logger.js";
import { getDb } from "../db/index.js";
import { auditExportSchedules } from "../db/schema/index.js";
import { eq, and, lte, sql } from "drizzle-orm";
import type { ScheduledTask } from "../models/index.js";
import { getMissionById } from "../repositories/mission.js";
import type { ScheduledTaskRunResult } from "@orcy/shared";
import type { AuditExportQuery } from "./auditExportService.js";
import { randomUUID } from "node:crypto";
import { writeFileSync, mkdirSync, renameSync, unlinkSync } from "fs";
import { basename, dirname, join } from "path";
import { reserveScheduledOccurrence, reserveScheduledOccurrenceWithClient, ScheduledOccurrenceAdvanceLostRace } from "../repositories/scheduledOccurrenceReservation.js";
import { publishReservedOccurrence } from "./scheduledOccurrenceExecution.js";

// ---------------------------------------------------------------------------
// Handler registry — MOVED to `repositories/scheduledHandlerRegistry.ts`.
//
// The registry Map + `registerScheduledTaskHandler` + the lookup accessor +
// the handler-contract types (`ScheduledTaskHandlerResult` /
// `ScheduledTaskHandler`) + the `WIKI_CADENCE_HANDLER_KEY` const now live in
// a load-graph-light module with NO SSE / NO logger / NO `getDb()` deps, so
// the new dispatch adapter (`services/scheduledHandlerDispatch.ts`) can look
// up handlers without coupling to this module's load graph. The re-exports
// below preserve the public API: `wikiSchedulerService.initWikiScheduler`
// (the one production registrar) keeps working unchanged via
// `import * as scheduledTaskService`.
//
// The handlerKey branch of `executeScheduledTask` (below) looks up handlers
// via the new `getScheduledTaskHandler` getter — behavior is byte-identical
// (the dispatch decision tree is unchanged; only the lookup source moved).
// ---------------------------------------------------------------------------
export {
  registerScheduledTaskHandler,
  getScheduledTaskHandler,
  WIKI_CADENCE_HANDLER_KEY,
  type ScheduledTaskHandlerResult,
  type ScheduledTaskHandler,
} from "../repositories/scheduledHandlerRegistry.js";
import { getOnceEntitlementWithClient } from "../repositories/scheduledTaskEntitlement.js";
import { getOccurrenceByScheduleAndDueWithClient, getOccurrenceWithClient, type ScheduledOccurrenceRow } from "../repositories/scheduledOccurrences.js";
import { calculateNextUtcCronRun, parseScheduledAt, validateScheduleConfiguration } from "./scheduledTaskConfiguration.js";
import { notFound, conflictWithCode, AppError, isAppError, internalError } from "../errors.js";
import { substituteTokens } from "@orcy/shared";
export { substituteTokens };

/** Computes the next run timestamp for a schedule based on its type (cron, interval, or once). */
export function calculateNextRun(
  scheduleType: string,
  cronExpression: string | null,
  intervalMinutes: number | null,
  timezone: string = "UTC",
  referenceDate?: Date,
): string {
  if (scheduleType === "cron" && cronExpression) {
    const interval = CronExpressionParser.parse(cronExpression, {
      tz: timezone,
      ...(referenceDate ? { currentDate: referenceDate } : {}),
    });
    const next = interval.next();
    return next.toISOString() ?? new Date((referenceDate?.getTime() ?? Date.now()) + 60_000).toISOString();
  }

  if (scheduleType === "interval" && intervalMinutes) {
    return new Date((referenceDate?.getTime() ?? Date.now()) + intervalMinutes * 60_000).toISOString();
  }

  if (scheduleType === "once") {
    return new Date("9999-12-31T23:59:59Z").toISOString();
  }

  return new Date((referenceDate?.getTime() ?? Date.now()) + 60_000).toISOString();
}

class NextRunCalculationError extends Error {
  constructor(cause: unknown) {
    super("Next schedule run calculation failed", { cause });
  }
}

const MAX_OCCUPIED_SLOTS_TO_SKIP = 1000;

/**
 * Computes the next future recurring coordinate that has not already been
 * reserved. Advancing from each occupied candidate preserves no-backfill
 * semantics while avoiding a pointer that polling cannot consume again.
 */
export function calculateNextEligibleRun(
  schedule: Pick<ScheduledTask, "id" | "scheduleType" | "cronExpression" | "intervalMinutes" | "timezone">,
  referenceDate = new Date(),
  db: ReturnType<typeof getDb> = getDb(),
): string {
  let reference = referenceDate;
  for (let skipped = 0; skipped <= MAX_OCCUPIED_SLOTS_TO_SKIP; skipped++) {
    let nextRunAt: string;
    try {
      nextRunAt = calculateNextRun(
        schedule.scheduleType,
        schedule.cronExpression,
        schedule.intervalMinutes,
        schedule.timezone,
        reference,
      );
    } catch (error) {
      throw new NextRunCalculationError(error);
    }
    if (schedule.scheduleType === "once" ||
        !getOccurrenceByScheduleAndDueWithClient(db, schedule.id, nextRunAt)) {
      return nextRunAt;
    }
    reference = new Date(nextRunAt);
  }
  throw new AppError(409, "SCHEDULE_SLOTS_EXHAUSTED",
    "Too many consecutive already-reserved schedule slots to compute the next run");
}

/** Atomically claims and runs a scheduled task, creating a mission (and its tasks) from the stored template, then publishes an SSE event. Returns `skipped` when another worker already claimed the run. */
export function executeScheduledTask(id: string): {
  success: boolean;
  missionId?: string;
  error?: string;
  skipped?: boolean;
} {
  const schedule = scheduledTaskRepo.getScheduledTaskById(id);
  if (!schedule) {
    return { success: false, error: "Scheduled task not found" };
  }

  if (!schedule.enabled) {
    return { success: false, error: "Scheduled task is disabled" };
  }

  return executeScheduledTaskViaPublication(schedule);
}

/** Immutable class identity confines legacy envelopes to pre-commit admission. */
export class ManualScheduleAdmissionError extends AppError {
  constructor(error: AppError) {
    super(error.statusCode, error.code, error.message, error.details);
    this.name = "ManualScheduleAdmissionError";
  }
}

export interface ManualScheduledTaskResult extends ScheduledTaskRunResult {
  occurrenceId: string;
  scheduledFor: string;
  occurrenceState: ScheduledOccurrenceRow["state"];
  replayed: boolean;
}

/** Retry guidance for any failure after an occurrence reservation commits. */
function committedManualRunFailure(occurrence: Pick<ScheduledOccurrenceRow, "id" | "scheduledFor">, cause: unknown): AppError {
  const failure = internalError("The occurrence was committed but its result was not confirmed; retry the same occurrence", {
    occurrenceId: occurrence.id, scheduledFor: occurrence.scheduledFor,
  });
  failure.cause = cause;
  return failure;
}

function manualOccurrenceResult(occurrence: ScheduledOccurrenceRow, replayed: boolean): ManualScheduledTaskResult {
  const identity = { occurrenceId: occurrence.id, scheduledFor: occurrence.scheduledFor,
    occurrenceState: occurrence.state, replayed };
  if (occurrence.state === "published") {
    const handlerResult = occurrence.result?.kind === "handler_dispatched" ? occurrence.result.handlerResult : undefined;
    const handlerMissionId = handlerResult && typeof handlerResult === "object" &&
      "success" in handlerResult && handlerResult.success === true &&
      "missionId" in handlerResult && typeof handlerResult.missionId === "string" ? handlerResult.missionId : undefined;
    // Handler metadata can contain a child schedule id (wiki cadence), so
    // expose a handler reference only after resolving an actual Mission.
    const missionId = occurrence.createdMissionId ?? (handlerMissionId ? getMissionById(handlerMissionId)?.id : undefined);
    return { ...identity, success: true, ...(missionId ? { missionId } : {}) };
  }
  if (occurrence.state === "rejected") return { ...identity, success: false,
    error: `Scheduled occurrence rejected (${typeof occurrence.result?.reason === "string" ? occurrence.result.reason : "publication failed"})` };
  return { ...identity, success: true, skipped: true };
}

/** Current authorization and pair selection happen under the same writer lock. */
export function runScheduledTaskNow(
  id: string,
  authorize: (schedule: ScheduledTask) => void,
  request: { expectedScheduledFor?: string; actorId: string },
): ManualScheduledTaskResult {
  const db = getDb();
  db.run(sql`BEGIN IMMEDIATE`);
  let reservation;
  try {
    const schedule = scheduledTaskRepo.getScheduledTaskById(id, db);
    if (!schedule) throw notFound("Scheduled task not found");
    authorize(schedule);
    const scheduledFor = request.expectedScheduledFor ?? schedule.nextRunAt;
    const prior = getOccurrenceByScheduleAndDueWithClient(db, id, scheduledFor);
    if (prior) {
      db.run(sql`COMMIT`);
      try {
        return manualOccurrenceResult(prior, true);
      } catch (error) {
        throw committedManualRunFailure(prior, error);
      }
    }
    if (scheduledFor !== schedule.nextRunAt) throw conflictWithCode("SCHEDULE_RUN_STALE", "The requested occurrence is no longer the current schedule slot");
    if (!schedule.enabled) throw conflictWithCode("SCHEDULE_DISABLED", "Scheduled task is disabled");
    const scheduleError = validateScheduleConfiguration(schedule);
    if (scheduleError) throw new AppError(400, "SCHEDULE_RUN_INVALID", "Invalid schedule configuration", scheduleError);
    if (schedule.scheduleType === "once") {
      const entitlement = getOnceEntitlementWithClient(db, schedule);
      if (entitlement === "consumed") throw conflictWithCode("ONCE_SCHEDULE_CONSUMED", "This one-time schedule was already reserved; create a new schedule");
      if (entitlement === "unknown") throw conflictWithCode("ONCE_SCHEDULE_HISTORY_UNKNOWN", "One-time consumption cannot be established from legacy history; create a new schedule");
    }
    const dueInstant = parseScheduledAt(scheduledFor).getTime();
    if (!Number.isFinite(dueInstant)) throw new AppError(400, "SCHEDULE_RUN_INVALID", "Invalid scheduled occurrence timestamp");
    const requestedAt = new Date().toISOString();
    let nextRunAt: string;
    try {
      nextRunAt = calculateNextEligibleRun(schedule,
        new Date(Math.max(Date.now(), dueInstant)), db);
    } catch (error) {
      if (error instanceof NextRunCalculationError) {
        throw new AppError(400, "SCHEDULE_RUN_INVALID", "The next schedule run is outside the supported date range");
      }
      throw error;
    }
    if (schedule.scheduleType !== "once" &&
        (!Number.isFinite(Date.parse(nextRunAt)) || Date.parse(nextRunAt) <= Math.max(Date.now(), dueInstant))) {
      throw new AppError(400, "SCHEDULE_RUN_INVALID", "The next schedule run must be representable and later than the consumed slot");
    }
    reservation = reserveScheduledOccurrenceWithClient(db, {
      scheduleId: id, admission: "manual", scheduledFor, now: requestedAt,
      manualTrigger: { actorId: request.actorId, requestedAt, scheduledFor },
      nextRunAt,
    });
    if (reservation.outcome === "rejected") throw conflictWithCode("SCHEDULE_RUN_REJECTED", `Scheduled task reservation rejected (${reservation.reason})`);
    if (reservation.outcome === "lost_race") throw conflictWithCode("SCHEDULE_RUN_CONFLICT", "Another reservation changed the schedule slot");
    db.run(sql`COMMIT`);
  } catch (error) {
    try { db.run(sql`ROLLBACK`); } catch { /* Preserve original error. */ }
    if (error instanceof ScheduledOccurrenceAdvanceLostRace) throw new ManualScheduleAdmissionError(conflictWithCode("SCHEDULE_RUN_CONFLICT", "Another reservation changed the schedule slot"));
    if (isAppError(error) && (error.statusCode === 400 || error.statusCode === 409)) throw new ManualScheduleAdmissionError(error);
    throw error;
  }
  try {
    if (reservation.outcome === "created") {
      publishReservedScheduledTask(reservation.occurrence.scheduleRevision as unknown as ScheduledTask, reservation.occurrence.id);
    }
    const occurrence = getOccurrenceWithClient(db, reservation.occurrence.id);
    if (!occurrence) throw new Error("Committed scheduled occurrence disappeared");
    return manualOccurrenceResult(occurrence, reservation.outcome !== "created");
  } catch (error) {
    throw committedManualRunFailure(reservation.occurrence, error);
  }
}

// ---------------------------------------------------------------------------
// T11 Phase 1B — occurrence-based publication path.
//
// The new path replaces the legacy `claimExecution` + `applyTemplate` /
// `createMissionFromSchedule` / handler-key dispatch with:
//   1. RESERVE the occurrence (`reserveScheduledOccurrence`) — atomically
//      inserts the occurrence record, advances the recurring `nextRunAt`
//      exactly once, disables a one-shot, reserves the coordination attempt.
//      This REPLACES the legacy `claimExecution` advance + the inline
//      one-shot disablement. DO NOT also call `claimExecution` — the
//      reservation owns the advance (double-advancing would skip occurrences).
//   2. ROUTE by schedule shape — preserves the legacy precedence
//      (`handlerKey` > `templateId` > inline) so a schedule declaring both
//      `handlerKey` + `templateId` keeps the established precedence.
//   3. MAP the publication outcome to the legacy return shape + emit the
//      legacy SSE events (UI parity). Resumable outcomes stay `publishing`
//      (T9B's lease-recovery worker picks up the expired lease); mapped to
//      `{success: true, skipped: true}` so `processDueTasks` does not
//      double-count.
// ---------------------------------------------------------------------------

/** Lease duration for the synchronous scheduler publication. Generous for any
 * synchronous publication; T9B's lease-recovery worker reclaims expired leases. */
const SCHEDULER_PUBLICATION_LEASE_MS = 5 * 60_000;
/** Lease owner identity for the synchronous scheduler publication path. */
const SCHEDULER_PUBLICATION_LEASE_OWNER = "scheduler";

/** Return shape of {@link executeScheduledTask}. */
type ExecuteScheduledTaskResult = {
  success: boolean;
  missionId?: string;
  error?: string;
  skipped?: boolean;
};

/**
 * Scheduler routing through the occurrence-based publication kernel
 * (reserve → publish by shape). See the block doc above for the full flow.
 */
function executeScheduledTaskViaPublication(schedule: ScheduledTask): ExecuteScheduledTaskResult {
  const id = schedule.id;

  // 1. Compute the next unconsumed advance target from now (no backfill).
  const advanceTarget = calculateNextEligibleRun(schedule);

  // 2. Reserve the occurrence. This owns the schedule advance + one-shot
  //    disable + occurrence insert + coordination-attempt reservation in
  //    ONE atomic BEGIN IMMEDIATE tx. Replaces the legacy `claimExecution`
  //    + the inline one-shot disable at executeScheduledTask's :240-242.
  //    The reservation's own in-tx validation rejects missing/disabled/not-
  //    due schedules (race-safe authority); the typed `rejected` branch
  //    carries the reason.
  const reservation = reserveScheduledOccurrence({
    scheduleId: id,
    nextRunAt: advanceTarget,
  });

  if (reservation.outcome === "rejected") {
    return {
      success: false,
      error: `Scheduled task reservation rejected (${reservation.reason})`,
    };
  }
  // `lost_race` (a concurrent different-`scheduledFor` reservation won the
  // schedule-advance CAS) + `already_exists` (a concurrent same-`scheduledFor`
  // reservation already committed): another worker owns this occurrence.
  // Map to `skipped` so `processDueTasks` does not double-count.
  if (reservation.outcome === "lost_race" || reservation.outcome === "already_exists") {
    return { success: true, skipped: true };
  }

  return publishReservedScheduledTask(schedule, reservation.occurrence.id);
}

/** Publish a committed reservation and preserve the initial-only Scheduled Task effects. */
function publishReservedScheduledTask(schedule: ScheduledTask, occurrenceId: string): ExecuteScheduledTaskResult {
  const { projection } = publishReservedOccurrence({
    scheduleId: schedule.id,
    occurrenceId,
    leaseOwner: SCHEDULER_PUBLICATION_LEASE_OWNER,
    leaseExpiresAt: new Date(Date.now() + SCHEDULER_PUBLICATION_LEASE_MS).toISOString(),
    shapeSource: schedule,
  });
  if (!projection.success) {
    sseBroadcaster.publish(schedule.habitatId, {
      type: "scheduled_task.failed",
      data: { scheduleId: schedule.id, error: projection.error! },
    });
  } else if (!projection.skipped) {
    sseBroadcaster.publish(schedule.habitatId, {
      type: "scheduled_task.executed",
      data: { scheduleId: schedule.id, ...(projection.missionId ? { missionId: projection.missionId } : {}) },
    });
  }
  return projection;
}

/** Keep per-pass operator diagnostics bounded; publication state stays authoritative. */
function schedulerErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 512) : "Unknown scheduler failure";
}

/** Runs every due scheduled task in a single pass and returns the count of executed and failed runs. */
export function processDueTasks(): { executed: number; failed: number } {
  const dueTasks = scheduledTaskRepo.getDueScheduledTasks();
  let executed = 0;
  let failed = 0;

  for (const task of dueTasks) {
    try {
      const result = executeScheduledTask(task.id);
      if (result.skipped) continue;
      if (result.success) {
        executed++;
      } else {
        failed++;
      }
    } catch (error) {
      failed++;
      logger.error({ scheduleId: task.id, error: schedulerErrorMessage(error) }, "Error executing scheduled task");
    }
  }

  return { executed, failed };
}

function writeFileAtomically(exportDir: string, filePath: string, content: string): void {
  const tempPath = join(exportDir, `.tmp-${randomUUID()}`);
  try {
    writeFileSync(tempPath, content, "utf-8");
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup when staging file could not be renamed.
    }
    throw error;
  }
}

/** Generates and writes audit export files for every due audit export schedule, debounced to at most once per minute per schedule. */
export function processDueAuditExports(): { executed: number; failed: number } {
  const db = getDb();
  const nowDate = new Date();
  const now = nowDate.toISOString();

  const dueSchedules = db
    .select()
    .from(auditExportSchedules)
    .where(and(eq(auditExportSchedules.enabled, true), lte(auditExportSchedules.nextRunAt, now)))
    .all() as any[];

  let executed = 0;
  let failed = 0;

  for (const schedule of dueSchedules) {
    const habitatId = schedule.habitat_id ?? schedule.habitatId;
    const scheduledFor = schedule.next_run_at ?? schedule.nextRunAt;
    try {
      const rawLastRunAt = schedule.lastRunAt ?? schedule.last_run_at;
      if (rawLastRunAt) {
        const lastRun = new Date(rawLastRunAt).getTime();
        const oneMinuteAgo = nowDate.getTime() - 60_000;
        if (Number.isFinite(lastRun) && lastRun > oneMinuteAgo) {
          continue;
        }
      }

      if (typeof habitatId !== "string" || !habitatId.trim()) {
        throw new Error("Audit export schedule has missing habitatId");
      }
      if (typeof scheduledFor !== "string" || !scheduledFor.trim()) {
        throw new Error("Audit export schedule has missing nextRunAt due occurrence");
      }

      const format = schedule.format;
      if (format !== "csv" && format !== "json" && format !== "jsonl") {
        throw new Error(`Unsupported audit export format: ${String(format)}`);
      }

      const cronExpression = typeof schedule.schedule === "string" ? schedule.schedule : "";
      // Validate and resolve the next UTC occurrence before generating or touching any export files.
      const nextRunAt = calculateNextUtcCronRun(cronExpression, nowDate);

      const rawFilters =
        typeof schedule.filters === "string"
          ? JSON.parse(schedule.filters)
          : (schedule.filters ?? {});
      if (rawFilters !== null && (typeof rawFilters !== "object" || Array.isArray(rawFilters))) {
        throw new Error("Audit export schedule filters must be an object");
      }
      const filters = (rawFilters ?? {}) as Record<string, unknown>;

      const since = new Date(nowDate.getTime() - 24 * 60 * 60_000).toISOString();
      const query = buildAuditExportQuery(format, since, filters);

      const artifactPath = auditExportService.getScheduledExportRelativePath(
        habitatId,
        schedule.id,
        scheduledFor,
        format,
      );
      const filename = basename(artifactPath);
      const filePath = join(process.cwd(), artifactPath);
      const exportDir = dirname(filePath);

      const { content, warnings } = auditExportService.generateAuditExport(habitatId, query, true);

      mkdirSync(exportDir, { recursive: true });
      writeFileAtomically(exportDir, filePath, content);

      db.update(auditExportSchedules)
        .set({
          lastRunAt: now,
          lastScheduledFor: scheduledFor,
          lastExportPath: artifactPath,
          nextRunAt,
        })
        .where(eq(auditExportSchedules.id, schedule.id))
        .run();

      executed++;
      const warningSummary = auditExportService.summarizeExportWarnings(warnings);
      const details = {
        scheduleId: schedule.id,
        habitatId,
        scheduledFor,
        filename,
        artifactPath,
        filePath,
        ...warningSummary,
      };
      if (warningSummary.truncated || warningSummary.partial) {
        logger.warn(details, "Audit export schedule executed with incomplete results");
      } else {
        logger.info(details, "Audit export schedule executed");
      }
    } catch (err) {
      failed++;
      logger.error(
        {
          err,
          scheduleId: schedule.id,
          ...(typeof habitatId === "string" ? { habitatId } : {}),
          ...(typeof scheduledFor === "string" ? { scheduledFor } : {}),
          error: schedulerErrorMessage(err),
        },
        "Error executing audit export schedule",
      );
    }
  }

  return { executed, failed };
}

function buildAuditExportQuery(
  format: AuditExportQuery["format"],
  since: string,
  filters: Record<string, unknown>,
): AuditExportQuery {
  const query: AuditExportQuery = { format, since };
  const stringFilters: Array<keyof Omit<AuditExportQuery, "format">> = [
    "until",
    "actions",
    "actorType",
    "actorId",
    "entityTypes",
    "entityType",
    "entityId",
    "taskId",
    "missionId",
    "source",
    "provider",
    "preset",
    "includeMetadata",
    "includeProvenance",
    "includeIntegrity",
    "includeHealthSnapshots",
  ];

  for (const key of stringFilters) {
    const value = filters[key];
    if (typeof value === "string" && value.length > 0) {
      // The actorType filter is narrowed to a fixed union; only assign
      // if the value matches one of the allowed values.
      if (key === "actorType") {
        const allowed = [
          "human",
          "agent",
          "system",
          "remote_human",
          "remote_orcy",
          "remote_pod",
        ] as const;
        if ((allowed as readonly string[]).includes(value)) {
          query.actorType = value as (typeof allowed)[number];
        }
        continue;
      }
      query[key] = value;
    }
  }

  return query;
}

/** Convenience wrapper that runs both due scheduled tasks and due audit exports in a single pass. */
export function processDueScheduledTasks(): {
  tasks: { executed: number; failed: number; error?: string };
  audit: { executed: number; failed: number };
} {
  let tasks: { executed: number; failed: number; error?: string };
  try {
    tasks = processDueTasks();
  } catch (error) {
    const message = schedulerErrorMessage(error);
    // The scan did not yield a per-row result; do not invent a failed row.
    tasks = { executed: 0, failed: 0, error: message };
    logger.error({ error: message }, "Error processing scheduled task stage");
  }
  const audit = processDueAuditExports();
  return { tasks, audit };
}

/** Starts a recurring interval that polls for and executes due scheduled tasks and audit exports. Returns the handle so the caller can stop it. */
export function startScheduledTaskProcessor(intervalMs: number = 60_000): NodeJS.Timeout {
  return setInterval(() => {
    try {
      const result = processDueScheduledTasks();
      if (
        result.tasks.executed > 0 ||
        result.tasks.failed > 0 ||
        result.audit.executed > 0 ||
        result.audit.failed > 0
      ) {
        logger.info(result, "Scheduled task processor completed");
      }
    } catch (err) {
      logger.error({ err }, "Error processing scheduled tasks");
    }
  }, intervalMs);
}
