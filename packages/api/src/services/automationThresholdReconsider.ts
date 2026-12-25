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
import type { AutomationConditionResult, AutomationRule } from "@orcy/shared";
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
  /** Overdue events evaluated for this rule and Task so far, this one included. A larger count means a newer occurrence. */
  eventRuns: number;
  /** The `task.overdue` event's payload, replayed so `raw.*` conditions see the same data. */
  payload: Record<string, unknown>;
}

interface PassReport {
  attempted: number;
  executed: number;
  /**
   * Waits the pass could not carry to a disposition: an attempt that threw, or
   * a wait whose rule, Task or run count could not be read. Only one that
   * applied nothing is looked at again on the next pass.
   */
  failed: number;
}

const parked = new Map<string, ParkedThreshold>();
const keyOf = (ruleId: string, taskId: string) => `${ruleId} ${taskId}`;
const conditionOf = (rule: AutomationRule) => JSON.stringify(rule.condition);

const fingerprintOf = (entry: ParkedThreshold, triggerEventId: string | null) =>
  buildFingerprint(entry.habitatId, entry.ruleId, "task.overdue", triggerEventId, "task", entry.taskId);

/**
 * Runs recorded for the entry's rule and Task under a trigger id. A count,
 * not an ordering: `startedAt` keeps milliseconds only, so two runs of the
 * same tick cannot be told apart by it.
 */
function runsRecorded(entry: ParkedThreshold, triggerEventId: string | null): number {
  return runRepo.countRunsByFingerprint(entry.habitatId, fingerprintOf(entry, triggerEventId));
}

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
    const entry: ParkedThreshold = {
      ruleId: input.rule.id,
      habitatId: input.habitatId,
      taskId: input.taskId,
      minutes,
      ruleCondition: conditionOf(input.rule),
      eventRuns: 0,
      payload: input.payload,
    };
    entry.eventRuns = runsRecorded(entry, null);
    // The newest evaluation wins: a Task that stopped being overdue and became overdue again starts a new wait.
    parked.set(keyOf(input.rule.id, input.taskId), entry);
  } catch (err) {
    logger.warn({ err, ruleId: input.rule.id }, "Could not park overdue threshold");
  }
}

/** Whether an overdue event was evaluated for the entry's rule and Task since the one that evaluated `entry`. */
function supersededByNewerEvent(entry: ParkedThreshold): boolean {
  return runsRecorded(entry, null) > entry.eventRuns;
}

/** Whether a claimed `entry` is still the newest wait of its rule and Task: no newer wait is parked and no newer overdue event was evaluated. */
function stillCurrent(key: string, entry: ParkedThreshold): boolean {
  return !parked.has(key) && !supersededByNewerEvent(entry);
}

/**
 * A rule as read since the last attempt: the rule, null when there is none,
 * or the error of a read that failed, with whether a second read failed too.
 */
type RuleRead = AutomationRule | null | { readError: unknown; repeated: boolean };

/** What a wait cost the pass: which rule and Task, and what went wrong. */
interface WaitFailure {
  ruleId: string;
  taskId: string;
  error: unknown;
}

/** What a pass carries between its waits. */
interface PassState {
  report: PassReport;
  /** Rules read since the last attempt. Many Tasks wait on one rule, and an attempt yields to edits, so the cache is dropped after each. */
  rules: Map<string, RuleRead>;
  /** Waits that could not be read. They stay parked and are looked at again on the next pass. */
  unreadable: WaitFailure[];
  /** Attempts that threw before they began. They are tried again on the next pass. */
  notStarted: WaitFailure[];
}

/**
 * The rule as read since the last attempt. A read that failed is tried once
 * more, for the next Task waiting on the rule, so one failed read does not
 * fail them all. A failure that repeats is remembered until the next attempt:
 * repeating it would fail the same way once per wait, for every Task waiting
 * on the rule.
 */
function ruleAsRead(rules: Map<string, RuleRead>, ruleId: string): AutomationRule | null {
  const read = rules.get(ruleId);
  if (read && "readError" in read && read.repeated) throw read.readError;
  // A rule that was read, and a rule that is gone, serve every wait until the next attempt.
  if (read === null || (read && !("readError" in read))) return read;
  try {
    const rule = ruleRepo.getAutomationRuleById(ruleId);
    rules.set(ruleId, rule);
    return rule;
  } catch (readError) {
    // A failed read was cached, so this was the try made again.
    rules.set(ruleId, { readError, repeated: read !== undefined && read !== null });
    throw readError;
  }
}

/**
 * The rule and due time of a wait this pass should attempt, or null when it is
 * not this pass's to attempt: a newer wait replaced it, it is not due yet, it
 * is no longer eligible and so dropped, or its rule, Task or run count could
 * not be read. A wait that could not be read stays parked and is looked at
 * again on the next pass, since nothing was attempted for it.
 */
function dueTarget(
  key: string,
  entry: ParkedThreshold,
  nowMs: number,
  pass: PassState,
): { rule: AutomationRule; dueMs: number } | null {
  try {
    // A newer wait replaced this one while an earlier attempt ran.
    if (parked.get(key) !== entry) return null;
    const rule = ruleAsRead(pass.rules, entry.ruleId);
    const task =
      !rule?.enabled || rule.trigger.type !== "event" || rule.trigger.eventType !== "task.overdue"
        ? null
        : taskRepo.getTaskById(entry.taskId);
    const mission =
      task && !(OVERDUE_TERMINAL_STATUSES as readonly string[]).includes(task.status)
        ? missionRepo.getMissionById(task.missionId)
        : null;
    const dueMs =
      mission && mission.habitatId === entry.habitatId && mission.dueAt !== null
        ? storedDeadlineEpochMs(mission.dueAt)
        : null;
    // No due time: the rule, the Task or its deadline is gone.
    if (rule === null || dueMs === null) {
      parked.delete(key);
      return null;
    }
    // An edited condition is evaluated against the current rule right away.
    // The lifecycle parks the rule again if it is still waiting on a threshold.
    const edited = conditionOf(rule) !== entry.ruleCondition;
    if (!edited && nowMs < dueMs + entry.minutes * 60_000) return null;
    // A newer overdue occurrence was evaluated since. Its own wait, if it
    // needed one, replaced this one; otherwise this one no longer applies.
    if (supersededByNewerEvent(entry)) {
      parked.delete(key);
      return null;
    }
    return { rule, dueMs };
  } catch (error) {
    pass.report.failed++;
    pass.unreadable.push({ ruleId: entry.ruleId, taskId: entry.taskId, error });
    return null;
  }
}

/**
 * Whether the lifecycle reserved a run row for an attempt: one more run is
 * recorded for its trigger than when it began. Only one pass runs at a time
 * and it attempts a wait once, so no other attempt could have added that run.
 * Unknown counts as reserved, so a wait is never retried on a guess.
 */
function attemptReserved(entry: ParkedThreshold, triggerEventId: string, runsBefore: number): boolean {
  try {
    return runsRecorded(entry, triggerEventId) > runsBefore;
  } catch {
    return true;
  }
}

/**
 * One line per pass for waits that failed the same way, with what went wrong
 * first and how many were hit: a broken repository fails every wait, and one
 * line per wait would flood the log.
 */
function logFailures(failures: WaitFailure[], level: "error" | "warn", message: string): void {
  const first = failures[0];
  if (!first) return;
  logger[level](
    {
      err: first.error,
      waits: failures.length,
      rules: new Set(failures.map((failure) => failure.ruleId)).size,
      firstRuleId: first.ruleId,
      firstTaskId: first.taskId,
    },
    message,
  );
}

/**
 * Number of parked waits inspected before yielding to the event loop's
 * macrotask queue. On better-sqlite3 each idle wait takes ~0.25–0.30 ms, so
 * 25 waits keeps each contiguous synchronous slice under ~10 ms while adding
 * minimal yield overhead on large backlogs.
 */
const RECONSIDER_CHUNK_SIZE = 25;

/** Yields once to the macrotask queue so timers, requests, and edits can run between chunks. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Drops successful and null cached rule reads after a yield so the next chunk
 * observes committed edits, while keeping `readError` entries so a failing
 * rule read stays capped at one retry per pass.
 */
function clearFreshRuleReads(rules: Map<string, RuleRead>): void {
  for (const [ruleId, read] of rules) {
    if (!(read && "readError" in read)) rules.delete(ruleId);
  }
}

async function runPass(nowMs: number): Promise<PassReport> {
  const pass: PassState = {
    report: { attempted: 0, executed: 0, failed: 0 },
    rules: new Map(),
    unreadable: [],
    notStarted: [],
  };
  // Only the waits parked when the pass began. One parked or parked again
  // while the pass runs, a requeued wait included, is left for the next pass.
  const waits = [...parked];
  const requeued: Array<[key: string, entry: ParkedThreshold]> = [];
  let inspectedInChunk = 0;
  for (const [key, entry] of waits) {
    if (inspectedInChunk >= RECONSIDER_CHUNK_SIZE) {
      inspectedInChunk = 0;
      await yieldToEventLoop();
      clearFreshRuleReads(pass.rules);
    }
    inspectedInChunk++;
    const target = dueTarget(key, entry, nowMs, pass);
    if (!target) continue;

    const { report } = pass;
    parked.delete(key);
    report.attempted++;
    const triggerEventId = `scan:overdue_by:${entry.taskId}:${entry.habitatId}`;
    // Null until the runs recorded before the attempt were counted.
    let runsBefore: number | null = null;
    try {
      runsBefore = runsRecorded(entry, triggerEventId);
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
      });
      if (disposition.kind === "executed") report.executed++;
      // A later threshold in the same condition parks the rule again, unless a
      // newer overdue occurrence was evaluated while this attempt ran. The
      // pass gives a threshold one evaluation, so any other skip is final.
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
        });
      }
    } catch (err) {
      report.failed++;
      // Actions run only after the lifecycle reserves a run row for the
      // attempt, so one more run than before means this failure may have
      // left effects behind. That wait is left alone, and each is its own
      // incident. Any other threw before the attempt began and is tried again
      // on the next pass.
      if (runsBefore !== null && attemptReserved(entry, triggerEventId, runsBefore)) {
        logger.error(
          { err, ruleId: entry.ruleId, taskId: entry.taskId },
          "Overdue threshold attempt failed after it started; it is not retried",
        );
      } else {
        pass.notStarted.push({ ruleId: entry.ruleId, taskId: entry.taskId, error: err });
        requeued.push([key, entry]);
      }
    }
    // The attempt yielded, and the rule may have been disabled, edited or
    // deleted meanwhile. Later waits read it again.
    pass.rules.clear();
    // Force a macrotask yield before the next wait so consecutive due attempts
    // cannot starve timers or requests.
    inspectedInChunk = RECONSIDER_CHUNK_SIZE;
  }
  // A newer wait for the same rule and Task always wins. A requeued wait that
  // a newer occurrence superseded meanwhile is dropped by the next pass.
  for (const [key, entry] of requeued) {
    if (!parked.has(key)) parked.set(key, entry);
  }
  logFailures(
    pass.notStarted,
    "warn",
    "Overdue threshold attempts failed before they started; they are retried on the next pass",
  );
  logFailures(
    pass.unreadable,
    "error",
    "Could not read parked overdue threshold waits; they are looked at again on the next pass",
  );
  return pass.report;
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
