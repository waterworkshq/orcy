/**
 * Event-loop pause reduction and semantic preservation tests for the chunked
 * overdue Automation threshold reconsideration pass.
 *
 * Uses REAL timers (no `vi.useFakeTimers()`) because `setImmediate` yields are
 * under test and fake-timer wrapping would mask or deadlock macrotask scheduling.
 */
import { eq } from "drizzle-orm";
import type { AutomationCondition, AutomationRule } from "@orcy/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { tasks } from "../db/schema/index.js";
import { createAutomationRule, setRuleEnabled, updateAutomationRule } from "../repositories/automationRule.js";
import { listRunsByRule } from "../repositories/automationRuleRun.js";
import { createMission, updateMission } from "../repositories/mission.js";
import { createTask } from "../repositories/task.js";
import {
  clearParkedOverdueThresholds,
  parkOverdueThreshold,
  reconsiderDueOverdueThresholds,
} from "../services/automationThresholdReconsider.js";
import { createHabitat } from "../services/habitatService.js";

const attempts = vi.hoisted(() => ({
  hold: null as Promise<void> | null,
  entered: null as (() => void) | null,
  onAttempt: null as ((count: number) => void) | null,
  ids: [] as string[],
}));
vi.mock("../services/automationAttemptLifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/automationAttemptLifecycle.js")>();
  return {
    ...actual,
    attemptRuleRun: async (input: Parameters<typeof actual.attemptRuleRun>[0]) => {
      attempts.ids.push(String(input.trigger.triggerEventId));
      const onAttempt = attempts.onAttempt;
      if (onAttempt) onAttempt(attempts.ids.length);
      const entered = attempts.entered;
      attempts.entered = null;
      if (entered) entered();
      const hold = attempts.hold;
      attempts.hold = null;
      if (hold) await hold;
      return actual.attemptRuleRun(input);
    },
  };
});

const ruleReads = vi.hoisted(() => ({ failAll: false, calls: 0 }));
vi.mock("../repositories/automationRule.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../repositories/automationRule.js")>();
  return {
    ...actual,
    getAutomationRuleById: (id: string) => {
      ruleReads.calls += 1;
      if (ruleReads.failAll) throw new Error("injected: Rule read failed");
      return actual.getAutomationRuleById(id);
    },
  };
});

const reads = vi.hoisted(() => ({ failTaskId: null as string | null }));
vi.mock("../repositories/taskCrud.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../repositories/taskCrud.js")>();
  return {
    ...actual,
    getTaskById: (id: string) => {
      if (reads.failTaskId === id) {
        reads.failTaskId = null;
        throw new Error("injected: Task read failed");
      }
      return actual.getTaskById(id);
    },
  };
});

const NOW_MS = Date.now();
const MINUTE = 60_000;
/** Ten minutes before real `NOW_MS` so `attemptRuleRun` and `reconsiderDueOverdueThresholds` share one clock. */
const DEADLINE = new Date(NOW_MS - 10 * MINUTE).toISOString();
/** Ninety minutes before real `NOW_MS`, already past the 60m threshold without fake timers. */
const DUE_DEADLINE = new Date(NOW_MS - 90 * MINUTE).toISOString();
const OVERDUE_BY_60: AutomationCondition = { type: "overdue_by", minutes: 60 };
const CHUNK_OVERFLOW_COUNT = 30;
const UNMET_RESULT = {
  matched: false,
  conditionType: "overdue_by" as const,
  reason: "Task is 10m overdue; needs 60m",
  children: [],
};

let owner: { habitatId: string; columnId: string };

beforeEach(async () => {
  await initTestDb();
  clearParkedOverdueThresholds();
  attempts.hold = null;
  attempts.entered = null;
  attempts.onAttempt = null;
  attempts.ids.length = 0;
  reads.failTaskId = null;
  ruleReads.failAll = false;
  ruleReads.calls = 0;
  const { habitat, columns } = createHabitat({ name: "Pause bound", defaultColumns: true });
  owner = { habitatId: habitat.id, columnId: columns[0].id };
});

afterEach(() => {
  vi.restoreAllMocks();
  clearParkedOverdueThresholds();
  closeDb();
});

function overdueRule(
  condition: AutomationCondition = OVERDUE_BY_60,
  limits: { cooldownSeconds?: number; maxRunsPerHour?: number } = {},
): AutomationRule {
  return createAutomationRule({
    habitatId: owner.habitatId,
    name: "Threshold rule",
    priority: 0,
    trigger: { type: "event", eventType: "task.overdue" },
    condition,
    enabled: true,
    cooldownSeconds: limits.cooldownSeconds ?? 0,
    maxRunsPerHour: limits.maxRunsPerHour ?? 100,
    actions: [{ type: "notify", recipients: [], template: "Overdue" }],
    createdBy: "system:test",
  });
}

function seedParked(rule: AutomationRule, count: number, dueAt = DEADLINE) {
  const items: Array<{ missionId: string; taskId: string }> = [];
  for (let i = 0; i < count; i++) {
    const mission = createMission({
      habitatId: owner.habitatId,
      columnId: owner.columnId,
      title: `Mission ${i}`,
      createdBy: "test-user",
      dueAt,
    });
    const task = createTask({ missionId: mission.id, title: `Task ${i}`, createdBy: "test-user" });
    parkOverdueThreshold({
      rule,
      habitatId: owner.habitatId,
      taskId: task.id,
      payload: { taskId: task.id, habitatId: owner.habitatId },
      conditionResult: UNMET_RESULT,
    });
    items.push({ missionId: mission.id, taskId: task.id });
  }
  return items;
}

describe("overdue threshold reconsideration pause bound", () => {
  it("yields to the event loop between chunks on a large idle backlog", { timeout: 20_000 }, async () => {
    const rule = overdueRule();
    seedParked(rule, CHUNK_OVERFLOW_COUNT);
    const events: string[] = [];

    const timerPromise = new Promise<void>((resolve) => {
      setImmediate(() => {
        events.push("timer-fired");
        resolve();
      });
    });
    const passPromise = reconsiderDueOverdueThresholds(NOW_MS).then((report) => {
      events.push("pass-done");
      return report;
    });

    const [report] = await Promise.all([passPromise, timerPromise]);
    expect(report).toEqual({ attempted: 0, executed: 0, failed: 0 });
    expect(events).toEqual(["timer-fired", "pass-done"]);
  });

  it("yields to the event loop between consecutive due attempts", { timeout: 20_000 }, async () => {
    const rule = overdueRule(OVERDUE_BY_60);
    seedParked(rule, 5, DUE_DEADLINE);
    const events: string[] = [];

    const prevKill = process.env.ORCY_AUTOMATION_EXECUTE_ACTIONS;
    process.env.ORCY_AUTOMATION_EXECUTE_ACTIONS = "false";
    try {
      const timerPromise = new Promise<void>((resolve) => {
        setImmediate(() => {
          events.push("timer-fired");
          resolve();
        });
      });
      const passPromise = reconsiderDueOverdueThresholds(NOW_MS).then((report) => {
        events.push("pass-done");
        return report;
      });

      const [report] = await Promise.all([passPromise, timerPromise]);
      expect(report).toEqual({ attempted: 5, executed: 0, failed: 0 });
      expect(events).toEqual(["timer-fired", "pass-done"]);
    } finally {
      if (prevKill === undefined) delete process.env.ORCY_AUTOMATION_EXECUTE_ACTIONS;
      else process.env.ORCY_AUTOMATION_EXECUTE_ACTIONS = prevKill;
    }
  });

  it("preserves the per-pass rule read-error retry guard across chunk yields", { timeout: 20_000 }, async () => {
    const rule = overdueRule(OVERDUE_BY_60);
    seedParked(rule, CHUNK_OVERFLOW_COUNT);
    ruleReads.failAll = true;
    ruleReads.calls = 0;

    const report = await reconsiderDueOverdueThresholds(NOW_MS);
    expect(report).toEqual({ attempted: 0, executed: 0, failed: CHUNK_OVERFLOW_COUNT });
    expect(ruleReads.calls).toBe(2);
  });

  it("recognizes a rule edit made during a yield for not-yet-processed waits", { timeout: 20_000 }, async () => {
    const rule = overdueRule(OVERDUE_BY_60);
    const items = seedParked(rule, CHUNK_OVERFLOW_COUNT);
    const moved = items[items.length - 1];

    // Runs in the check phase between chunk 1 (first 25 waits) and chunk 2 (last 5 waits).
    setImmediate(() => {
      updateAutomationRule(rule.id, { condition: { type: "overdue_by", minutes: 5 } });
      // Move the very last wait's deadline into the future during the same yield:
      // the edited rule re-evaluates it, sees it is not overdue, and skips instead of executing.
      updateMission(moved.missionId, {
        dueAt: new Date(NOW_MS + 60 * MINUTE).toISOString(),
      });
    });

    const report = await reconsiderDueOverdueThresholds(NOW_MS);
    expect(report).toEqual({ attempted: 5, executed: 4, failed: 0 });
    const movedRuns = listRunsByRule(rule.id).runs.filter((r) => r.targetId === moved.taskId);
    expect(movedRuns.every((r) => r.status === "skipped")).toBe(true);
  });

  it("respects task eligibility and moved-deadline changes made before an item's turn", { timeout: 20_000 }, async () => {
    const rule = overdueRule(OVERDUE_BY_60);
    const items = seedParked(rule, CHUNK_OVERFLOW_COUNT, DUE_DEADLINE);
    const doneTask = items[items.length - 1];
    const movedMission = items[items.length - 2];

    attempts.onAttempt = (count) => {
      if (count !== 1) return;
      getDb().update(tasks).set({ status: "done" }).where(eq(tasks.id, doneTask.taskId)).run();
      updateMission(movedMission.missionId, { dueAt: new Date(NOW_MS + 60 * MINUTE).toISOString() });
    };

    const report = await reconsiderDueOverdueThresholds(NOW_MS);
    expect(report).toEqual({ attempted: CHUNK_OVERFLOW_COUNT - 2, executed: CHUNK_OVERFLOW_COUNT - 2, failed: 0 });
    expect(attempts.ids).not.toContain(`scan:overdue_by:${doneTask.taskId}:${owner.habitatId}`);
    expect(attempts.ids).not.toContain(`scan:overdue_by:${movedMission.taskId}:${owner.habitatId}`);
  });

  it("isolates a single wait's read failure so later waits proceed and retries it next pass", { timeout: 20_000 }, async () => {
    const rule = overdueRule(OVERDUE_BY_60);
    const items = seedParked(rule, CHUNK_OVERFLOW_COUNT, DUE_DEADLINE);
    reads.failTaskId = items[2].taskId;

    const first = await reconsiderDueOverdueThresholds(NOW_MS);
    expect(first).toEqual({ attempted: CHUNK_OVERFLOW_COUNT - 1, executed: CHUNK_OVERFLOW_COUNT - 1, failed: 1 });
    expect(attempts.ids).not.toContain(`scan:overdue_by:${items[2].taskId}:${owner.habitatId}`);

    const second = await reconsiderDueOverdueThresholds(NOW_MS + MINUTE);
    expect(second).toEqual({ attempted: 1, executed: 1, failed: 0 });
    expect(attempts.ids.filter((id) => id === `scan:overdue_by:${items[2].taskId}:${owner.habitatId}`)).toHaveLength(1);
  });

  it.each(["rate_limited", "disabled", "cooldown"] as const)(
    "preserves final %s skip outcome without retrying on the next pass",
    { timeout: 20_000 },
    async (kind) => {
      const rule = overdueRule(
        OVERDUE_BY_60,
        kind === "rate_limited"
          ? { maxRunsPerHour: 1 }
          : kind === "cooldown"
            ? { cooldownSeconds: 2 * 3600 }
            : {},
      );
      const [item] = seedParked(rule, 1, DUE_DEADLINE);

      const nowIso = new Date(NOW_MS).toISOString();
      const prevKill = process.env.ORCY_AUTOMATION_EXECUTE_ACTIONS;
      try {
        if (kind === "rate_limited" || kind === "cooldown") {
          const { startRuleRun, terminalizeRuleRun } = await import("../repositories/automationRuleRun.js");
          const started = startRuleRun({
            ruleId: rule.id,
            habitatId: owner.habitatId,
            triggerType: "task.overdue",
            triggerEventId: kind === "cooldown" ? `scan:overdue_by:${item.taskId}:${owner.habitatId}` : "prior-run",
            targetType: "task",
            targetId: item.taskId,
            eventDedupeKey: null,
            now: nowIso,
          });
          terminalizeRuleRun({ runId: started.run.id, status: "succeeded", finishedAt: nowIso });
        } else {
          process.env.ORCY_AUTOMATION_EXECUTE_ACTIONS = "false";
        }

        const dueReport = await reconsiderDueOverdueThresholds(NOW_MS);
        expect(dueReport).toEqual({ attempted: 1, executed: 0, failed: 0 });
      } finally {
        if (prevKill === undefined) delete process.env.ORCY_AUTOMATION_EXECUTE_ACTIONS;
        else process.env.ORCY_AUTOMATION_EXECUTE_ACTIONS = prevKill;
      }

      expect(listRunsByRule(rule.id).runs.some((r) => r.skipReason === kind)).toBe(true);
      expect(await reconsiderDueOverdueThresholds(NOW_MS + 3 * 3600 * 1000)).toEqual({
        attempted: 0,
        executed: 0,
        failed: 0,
      });
    },
  );

  it("serializes overlapping invocations so each wait is processed exactly once", { timeout: 20_000 }, async () => {
    const rule = overdueRule(OVERDUE_BY_60);
    seedParked(rule, CHUNK_OVERFLOW_COUNT, DUE_DEADLINE);

    let release!: () => void;
    attempts.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const enteredFirst = new Promise<void>((resolve) => {
      attempts.entered = resolve;
    });

    const first = reconsiderDueOverdueThresholds(NOW_MS);
    await enteredFirst;

    const overlapping = reconsiderDueOverdueThresholds(NOW_MS);
    expect(overlapping).toBe(first);

    release();
    const [r1, r2] = await Promise.all([first, overlapping]);
    expect(r1).toEqual({ attempted: CHUNK_OVERFLOW_COUNT, executed: CHUNK_OVERFLOW_COUNT, failed: 0 });
    expect(r2).toEqual(r1);
    expect(attempts.ids).toHaveLength(CHUNK_OVERFLOW_COUNT);
    expect(new Set(attempts.ids).size).toBe(CHUNK_OVERFLOW_COUNT);

    // Confirm passInFlight was released after completion.
    expect(await reconsiderDueOverdueThresholds(NOW_MS + MINUTE)).toEqual({
      attempted: 0,
      executed: 0,
      failed: 0,
    });
  });
});

describe("rule disable during yield", () => {
  it("drops remaining waits when the rule is disabled during a yield", { timeout: 20_000 }, async () => {
    const rule = overdueRule(OVERDUE_BY_60);
    seedParked(rule, CHUNK_OVERFLOW_COUNT, DUE_DEADLINE);

    // Gate the disable on the 1st attempt deterministically instead of racing setImmediate.
    attempts.onAttempt = (count) => {
      if (count === 1) setRuleEnabled(rule.id, false);
    };

    const report = await reconsiderDueOverdueThresholds(NOW_MS);
    expect(report).toEqual({ attempted: 1, executed: 1, failed: 0 });
    expect(attempts.ids).toHaveLength(1);
  });
});
