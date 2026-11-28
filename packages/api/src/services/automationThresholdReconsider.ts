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
import type { AutomationConditionResult, AutomationRule, Task } from "@orcy/shared";
import * as missionRepo from "../repositories/mission.js";
import * as ruleRepo from "../repositories/automationRule.js";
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
  /** The `task.overdue` event's payload, replayed so `raw.*` conditions see the same data. */
  payload: Record<string, unknown>;
}

interface PassReport {
  attempted: number;
  executed: number;
}

const parked = new Map<string, ParkedThreshold>();
const keyOf = (ruleId: string, taskId: string) => `${ruleId} ${taskId}`;

/** Parks a `task.overdue` rule whose evaluation came back false while an `overdue_by` threshold is still unmet. Never throws: parking is a side effect of ingestion, not part of its result. */
export function parkOverdueThreshold(input: {
  rule: AutomationRule;
  habitatId: string;
  taskId: string | null;
  payload: Record<string, unknown>;
  conditionResult: AutomationConditionResult | null;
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
      payload: input.payload,
    });
  } catch (err) {
    logger.warn({ err, ruleId: input.rule.id }, "Could not park overdue threshold");
  }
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

async function runPass(nowMs: number): Promise<PassReport> {
  const report: PassReport = { attempted: 0, executed: 0 };
  for (const [key, entry] of parked) {
    const target = parkedTarget(entry);
    // No due time: the rule, the Task or its deadline is gone.
    if (!target || target.dueMs === null) {
      parked.delete(key);
      continue;
    }
    if (nowMs < target.dueMs + entry.minutes * 60_000) continue;

    parked.delete(key);
    report.attempted++;
    const disposition = await attemptRuleRun({
      rule: target.rule,
      source: "scan",
      trigger: {
        triggerType: "task.overdue",
        triggerEventId: `scan:overdue_by:${entry.taskId}:${entry.habitatId}`,
        habitatId: entry.habitatId,
        targetType: "task",
        targetId: entry.taskId,
        payload: entry.payload,
      },
    });
    if (disposition.kind === "executed") report.executed++;
    // A later threshold in the same condition parks the rule again, unless a
    // newer overdue occurrence parked its own wait while this attempt ran.
    if (
      disposition.kind === "skipped" &&
      disposition.reason === "condition_false" &&
      !parked.has(key)
    ) {
      parkOverdueThreshold({
        rule: target.rule,
        habitatId: entry.habitatId,
        taskId: entry.taskId,
        payload: entry.payload,
        conditionResult: disposition.run.conditionResult,
      });
    }
  }
  return report;
}

/** The pass in flight, if any: a second call joins it instead of claiming the same wait twice. */
let passInFlight: Promise<PassReport> | null = null;

/**
 * Attempts every parked rule whose threshold the clock has reached, through the
 * canonical lifecycle and without publishing `task.overdue` again. A parked
 * rule whose rule, Task or deadline is no longer eligible is dropped. Only one
 * pass runs at a time.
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
