/**
 * Reconsideration of `task.overdue` rules whose `overdue_by` threshold had not
 * been reached when the event arrived.
 *
 * The event is evaluated once, when the scan reports the Task overdue, and the
 * per-Task deduplication keeps it from being published again. A rule that is
 * waiting on a threshold is parked here instead, and attempted through the
 * canonical lifecycle once the threshold is reached, without a second event.
 * The registry lives in memory like the scan's notified-ID set: after a
 * restart the scan reports every still-overdue Task again and its rules are
 * evaluated afresh.
 */
import type {
  AutomationConditionResult,
  AutomationRule,
  AutomationRuleRun,
  Task,
} from "@orcy/shared";
import { buildFingerprint } from "@orcy/shared";
import * as missionRepo from "../repositories/mission.js";
import * as ruleRepo from "../repositories/automationRule.js";
import * as runRepo from "../repositories/automationRuleRun.js";
import * as taskRepo from "../repositories/task.js";
import { pendingOverdueByMinutes } from "./automationEvaluator.js";
import { attemptRuleRun } from "./automationAttemptLifecycle.js";
import { storedDeadlineEpochMs } from "../lib/storedDeadline.js";
import { logger } from "../lib/logger.js";

/** Task statuses the overdue scan never reports, so a parked rule must not run for a Task that reached one of them meanwhile. */
export const OVERDUE_TERMINAL_STATUSES = ["done", "approved", "failed"] as const;

interface ParkedThreshold {
  ruleId: string;
  habitatId: string;
  taskId: string;
  /** Minutes of the `overdue_by` leaf the rule is waiting on. */
  minutes: number;
  /** The rule's condition as evaluated for this wait. A pass evaluates the rule again once its condition differs. */
  ruleCondition: string;
  /** The run in which the overdue event evaluated this wait. A newer event run for the same rule and Task makes the wait stale. */
  evaluatedRunId: string;
  /** The `task.overdue` event's payload, replayed so `raw.*` conditions see the same data. */
  payload: Record<string, unknown>;
}

interface PassReport {
  attempted: number;
  executed: number;
  /** Attempts that threw. A wait whose attempt threw before it started is tried again on the next pass. */
  failed: number;
}

const parked = new Map<string, ParkedThreshold>();
const keyOf = (ruleId: string, taskId: string) => `${ruleId} ${taskId}`;
const conditionOf = (rule: AutomationRule) => JSON.stringify(rule.condition);

/** Parks a `task.overdue` rule whose evaluation came back false while an `overdue_by` threshold is still unmet. Never throws: parking is a side effect of ingestion, not part of its result. */
export function parkOverdueThreshold(input: {
  rule: AutomationRule;
  habitatId: string;
  taskId: string | null;
  payload: Record<string, unknown>;
  conditionResult: AutomationConditionResult | null;
  /** The run that produced `conditionResult`. */
  evaluatedRunId: string;
}): void {
  try {
    if (!input.taskId || !input.conditionResult) return;
    const minutes = pendingOverdueByMinutes(input.rule.condition, input.conditionResult);
    if (minutes === null) return;
    // The newest evaluation wins: a Task that stopped being overdue and became overdue again starts a new wait.
    parked.set(keyOf(input.rule.id, input.taskId), {
      ruleId: input.rule.id,
      habitatId: input.habitatId,
      taskId: input.taskId,
      minutes,
      ruleCondition: conditionOf(input.rule),
      evaluatedRunId: input.evaluatedRunId,
      payload: input.payload,
    });
  } catch (err) {
    logger.warn({ err, ruleId: input.rule.id }, "Could not park overdue threshold");
  }
}

/** The newest run an overdue event produced for the entry's rule and Task, or null when none is recorded. */
function newestEventRun(entry: ParkedThreshold): AutomationRuleRun | null {
  const fingerprint = buildFingerprint(
    entry.habitatId,
    entry.ruleId,
    "task.overdue",
    null,
    "task",
    entry.taskId,
  );
  return runRepo.getRunsByFingerprint(entry.habitatId, fingerprint, { limit: 1 })[0] ?? null;
}

/** Whether an overdue event newer than the one that evaluated `entry` was recorded for its rule and Task. */
function supersededByNewerEvent(entry: ParkedThreshold): boolean {
  const newest = newestEventRun(entry);
  return newest !== null && newest.id !== entry.evaluatedRunId;
}

/** Whether a claimed `entry` is still the newest wait of its rule and Task: no newer wait is parked and no newer overdue event was evaluated. */
function stillCurrent(key: string, entry: ParkedThreshold): boolean {
  return !parked.has(key) && !supersededByNewerEvent(entry);
}

/** The parked rule and Task as they are now, or null when either stopped being eligible. */
function parkedTarget(entry: ParkedThreshold): { rule: AutomationRule; task: Task; dueMs: number | null } | null {
  const rule = ruleRepo.getAutomationRuleById(entry.ruleId);
  if (!rule?.enabled || rule.trigger.type !== "event" || rule.trigger.eventType !== "task.overdue") {
    return null;
  }
  const task = taskRepo.getTaskById(entry.taskId);
  if (!task || (OVERDUE_TERMINAL_STATUSES as readonly string[]).includes(task.status)) return null;
  const mission = missionRepo.getMissionById(task.missionId);
  if (mission?.habitatId !== entry.habitatId) return null;
  return { rule, task, dueMs: mission.dueAt === null ? null : storedDeadlineEpochMs(mission.dueAt) };
}

/**
 * Whether the lifecycle reserved a run row for the attempt that started at
 * `startedAt`. Unknown counts as reserved, so a wait is never retried on a guess.
 */
function attemptReserved(entry: ParkedThreshold, triggerEventId: string, startedAt: string): boolean {
  try {
    const fingerprint = buildFingerprint(
      entry.habitatId,
      entry.ruleId,
      "task.overdue",
      triggerEventId,
      "task",
      entry.taskId,
    );
    return runRepo.getRunsByFingerprint(entry.habitatId, fingerprint).some(
      (run) => run.startedAt === startedAt,
    );
  } catch {
    return true;
  }
}

async function runPass(nowMs: number): Promise<PassReport> {
  const report: PassReport = { attempted: 0, executed: 0, failed: 0 };
  // Only the waits parked when the pass began. One parked or parked again
  // while the pass runs, a requeued wait included, is left for the next pass.
  const waits = [...parked];
  const requeued: Array<[key: string, entry: ParkedThreshold]> = [];
  for (const [key, entry] of waits) {
    // A newer wait replaced this one while an earlier attempt ran.
    if (parked.get(key) !== entry) continue;
    // A newer overdue occurrence was evaluated since. Its own wait, if it
    // needed one, replaced this one; otherwise this one no longer applies.
    if (supersededByNewerEvent(entry)) {
      parked.delete(key);
      continue;
    }
    const target = parkedTarget(entry);
    // No due time: the rule, the Task or its deadline is gone.
    if (!target || target.dueMs === null) {
      parked.delete(key);
      continue;
    }
    // An edited condition is evaluated against the current rule right away.
    // The lifecycle parks the rule again if it is still waiting on a threshold.
    const edited = conditionOf(target.rule) !== entry.ruleCondition;
    if (!edited && nowMs < target.dueMs + entry.minutes * 60_000) continue;

    parked.delete(key);
    report.attempted++;
    const triggerEventId = `scan:overdue_by:${entry.taskId}:${entry.habitatId}`;
    const startedAt = new Date().toISOString();
    try {
      const disposition = await attemptRuleRun({
        rule: target.rule,
        source: "scan",
        trigger: {
          triggerType: "task.overdue",
          triggerEventId,
          habitatId: entry.habitatId,
          targetType: "task",
          targetId: entry.taskId,
          payload: entry.payload,
        },
        now: startedAt,
      });
      if (disposition.kind === "executed") report.executed++;
      // A later threshold in the same condition parks the rule again, unless a
      // newer overdue occurrence was evaluated while this attempt ran.
      if (
        disposition.kind === "skipped" &&
        disposition.reason === "condition_false" &&
        stillCurrent(key, entry)
      ) {
        parkOverdueThreshold({
          rule: target.rule,
          habitatId: entry.habitatId,
          taskId: entry.taskId,
          payload: entry.payload,
          conditionResult: disposition.run.conditionResult,
          evaluatedRunId: newestEventRun(entry)?.id ?? entry.evaluatedRunId,
        });
      }
    } catch (err) {
      report.failed++;
      // Actions run only after the lifecycle reserves a run row for the
      // attempt, so a row started at `startedAt` means this failure may have
      // left effects behind. That wait is left alone; any other threw before
      // it began and is tried again on the next pass.
      if (attemptReserved(entry, triggerEventId, startedAt)) {
        logger.error(
          { err, ruleId: entry.ruleId, taskId: entry.taskId },
          "Overdue threshold attempt failed after it started; it is not retried",
        );
      } else {
        logger.warn(
          { err, ruleId: entry.ruleId, taskId: entry.taskId },
          "Overdue threshold attempt failed before it started; it is retried on the next pass",
        );
        requeued.push([key, entry]);
      }
    }
  }
  // A newer wait for the same rule and Task always wins. A requeued wait that
  // a newer occurrence superseded meanwhile is dropped by the next pass.
  for (const [key, entry] of requeued) {
    if (!parked.has(key)) parked.set(key, entry);
  }
  return report;
}

/** The pass in flight, if any: a second call joins it instead of claiming the same wait twice. */
let passInFlight: Promise<PassReport> | null = null;

/**
 * Attempts every parked rule whose threshold the clock has reached, or whose
 * condition was edited since, through the canonical lifecycle and without
 * publishing `task.overdue` again. A parked rule whose rule, Task or deadline
 * is no longer eligible, or whose Task was reported overdue again, is dropped.
 * Only one pass runs at a time, and a thrown attempt leaves the other waits
 * untouched.
 */
export function reconsiderDueOverdueThresholds(nowMs: number = Date.now()): Promise<PassReport> {
  if (!passInFlight) {
    passInFlight = runPass(nowMs).finally(() => {
      passInFlight = null;
    });
  }
  return passInFlight;
}

/** Forgets every parked rule. */
export function clearParkedOverdueThresholds(): void {
  parked.clear();
}
