/**
 * A `task.overdue` rule with an `overdue_by` threshold.
 *
 * The scan reports a Task overdue about a minute after its deadline, so a
 * threshold above one minute is unmet when the event arrives, and the per-Task
 * deduplication keeps that event from coming back. The rule is parked and
 * attempted once the threshold is reached.
 *
 * Runs the real `checkOverdueTasks` scan and the real Automation engine
 * against the disposable test database with a fixed clock. The rules' `notify`
 * has no recipients, so nothing is delivered.
 */
import { eq, sql } from "drizzle-orm";
import type { AutomationCondition, AutomationRule } from "@orcy/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { tasks } from "../db/schema/index.js";
import { storedDeadlineEpochMs } from "../lib/storedDeadline.js";
import { createAutomationRule, setRuleEnabled, updateAutomationRule } from "../repositories/automationRule.js";
import { listRunsByRule } from "../repositories/automationRuleRun.js";
import { createMission, updateMission } from "../repositories/mission.js";
import { createTask } from "../repositories/task.js";
import {
  clearParkedOverdueThresholds,
  reconsiderDueOverdueThresholds,
} from "../services/automationThresholdReconsider.js";
import { createHabitat } from "../services/habitatService.js";
import { checkOverdueTasks } from "../services/scheduler.js";
import { sseBroadcaster } from "../sse/broadcaster.js";

/**
 * Wraps the real lifecycle so a test can hold one attempt while the world
 * moves on. A held attempt still runs through the real `attemptRuleRun` once
 * released, and `ids` records every attempt's trigger id.
 */
const attempts = vi.hoisted(() => ({ hold: null as Promise<void> | null, ids: [] as string[] }));
vi.mock("../services/automationAttemptLifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../services/automationAttemptLifecycle.js")
  >();
  return {
    ...actual,
    attemptRuleRun: (input: Parameters<typeof actual.attemptRuleRun>[0]) => {
      attempts.ids.push(String(input.trigger.triggerEventId));
      const hold = attempts.hold;
      attempts.hold = null;
      return hold ? hold.then(() => actual.attemptRuleRun(input)) : actual.attemptRuleRun(input);
    },
  };
});

const NOW = new Date("2026-10-17T12:00:00.500Z");
const MINUTE = 60_000;
/** Ten minutes before NOW. */
const DEADLINE = "2026-10-17T11:50:00.000Z";
const OVERDUE_BY_60: AutomationCondition = { type: "overdue_by", minutes: 60 };
const URGENT: AutomationCondition = { type: "label_contains", label: "urgent" };
const NOTHING_DUE = { attempted: 0, executed: 0 };
/** Minutes after NOW at which a rule waiting on `minutes` of a `DEADLINE` Mission is due: the Task is ten minutes overdue at NOW. */
const whenDue = (minutes: number) => minutes - 10;

let owner: { habitatId: string; columnId: string };

beforeEach(async () => {
  await initTestDb();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  clearParkedOverdueThresholds();
  const { habitat, columns } = createHabitat({ name: "Overdue threshold", defaultColumns: true });
  owner = { habitatId: habitat.id, columnId: columns[0].id };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  clearParkedOverdueThresholds();
  closeDb();
});

const at = (minutesFromNow: number) => new Date(+NOW + minutesFromNow * MINUTE);

/** Creates an open Task whose Mission carries the given stored deadlines. */
function openTask(deadlines: { dueAt?: string | null; slaDeadlineAt?: string | null }) {
  const mission = createMission({
    habitatId: owner.habitatId,
    columnId: owner.columnId,
    title: "Deadline",
    createdBy: "test-user",
    dueAt: deadlines.dueAt ?? null,
  });
  updateMission(mission.id, { slaDeadlineAt: deadlines.slaDeadlineAt ?? null });
  const task = createTask({ missionId: mission.id, title: "Open task", createdBy: "test-user" });
  return { mission, task };
}

/** Creates an enabled rule on `task.overdue`, with the given condition or none. */
function overdueRule(condition?: AutomationCondition): AutomationRule {
  return createAutomationRule({
    habitatId: owner.habitatId,
    name: condition ? "Threshold rule" : "Overdue rule",
    priority: 0,
    trigger: { type: "event", eventType: "task.overdue" },
    ...(condition ? { condition } : {}),
    enabled: true,
    cooldownSeconds: 0,
    maxRunsPerHour: 100,
    actions: [{ type: "notify", recipients: [], template: "Overdue" }],
    createdBy: "system:test",
  });
}

/** Runs one real scan at `clock` and returns how many `task.overdue` events it published. */
function scan(clock: Date, notified = new Set<string>()): number {
  vi.setSystemTime(clock);
  const publish = vi.spyOn(sseBroadcaster, "publish");
  const onError = vi.fn();
  checkOverdueTasks(notified, onError);
  const published = publish.mock.calls.filter(([, event]) => event.type === "task.overdue").length;
  publish.mockRestore();
  expect(onError).not.toHaveBeenCalled();
  return published;
}

/** Waits for the event-time attempts of each rule to land; the broadcaster ingests without blocking. */
async function settled(...expected: Array<[rule: AutomationRule, total: number]>) {
  for (const [rule, total] of expected) {
    await vi.waitFor(() => expect(listRunsByRule(rule.id).total).toBe(total));
  }
}

/** Runs the reconsideration pass at `clock`. */
async function reconsider(clock: Date) {
  vi.setSystemTime(clock);
  return reconsiderDueOverdueThresholds(Date.now());
}

/** Holds the next rule attempt before it runs, and returns what releases it. */
function holdNextAttempt() {
  let release!: () => void;
  attempts.hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  return release;
}

/** Run statuses of the rule, sorted so the order of attempts does not matter. */
function statusesOf(rule: AutomationRule): string[] {
  return listRunsByRule(rule.id).runs.map((run) => run.status).sort();
}

describe("storedDeadlineEpochMs", () => {
  // One instant in each form the import routes can store, then text SQLite
  // rejects or reads loosely.
  const TEXTS = [
    "2026-10-17T11:50:00.000Z",
    "2026-10-17T11:50:00Z",
    "2026-10-17T11:50Z",
    "2026-10-17T17:20:00.000+05:30",
    "2026-10-17T17:20:00.000+0530",
    "2026-10-17T17:20:00+0530",
    "2026-10-17 11:50:00.000",
    "2026-10-17 11:50",
    "2026-10-17T11:50:00.000",
    "2026-10-17",
    "2026-10-17T11:50:00.000z",
    "2026-10-17T11:50:00.000+00:00",
    "2026-10-17T11:50:00.000-0000",
    "2026-10-17T11:50:00.000+1400",
    "2026-10-17T24:00:00",
    "2026-02-30T11:50:00.000Z",
    "2026-10-17T11:50:00.1234567",
    "2026-10-17T11:50:00.000 +0530",
    "2026-10-17t11:50:00.000",
    "2026-10-17T11:50:00.000+2400",
    "2026-10-17T11:50:00.000+1460",
    "2026-10-17T11:50:00.000+05",
    "2026-10-17T11:50:00.000+05:30:00",
    "2026-13-01T11:50:00.000Z",
    "2026-10-17T12:60",
    "2026-10-17T12:00:60.000Z",
    " 2026-10-17T11:50:00.000Z ",
    "20261017T115000.000Z",
    "2026-10-17T11:50:00,000",
    "not a date",
    "",
  ];

  it.each(TEXTS)("reads %j the way the overdue scan does", (text) => {
    // The scan's `julianday()` call gives a trailing `±HHMM` its colon first.
    const withColon = text.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
    const { jd } = getDb().all(sql`SELECT julianday(${withColon}) AS jd`)[0] as {
      jd: number | null;
    };
    expect(storedDeadlineEpochMs(text)).toBe(
      jd === null ? null : Math.round((jd - 2440587.5) * 86_400_000),
    );
  });
});

describe("a task.overdue rule", () => {
  it("without a threshold runs once, at its event", async () => {
    openTask({ dueAt: DEADLINE });
    const ordinary = overdueRule();
    const notified = new Set<string>();

    expect(scan(NOW, notified)).toBe(1);
    await settled([ordinary, 1]);
    expect(scan(at(30), notified)).toBe(0);
    expect(await reconsider(at(30))).toEqual(NOTHING_DUE);
    expect(scan(at(24 * 60), notified)).toBe(0);
    expect(await reconsider(at(24 * 60))).toEqual(NOTHING_DUE);
    expect(statusesOf(ordinary)).toEqual(["succeeded"]);
  });

  it("with a threshold runs once when the threshold is reached, and never before", async () => {
    const { task } = openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    const notified = new Set<string>();

    expect(scan(NOW, notified)).toBe(1);
    await settled([threshold, 1]);
    expect(statusesOf(threshold)).toEqual(["skipped"]);

    for (const minutes of [1, 25, whenDue(60) - 1]) {
      expect(scan(at(minutes), notified)).toBe(0);
      expect(await reconsider(at(minutes))).toEqual(NOTHING_DUE);
    }
    expect(statusesOf(threshold)).toEqual(["skipped"]);

    expect(await reconsider(at(whenDue(60)))).toEqual({ attempted: 1, executed: 1 });
    expect(statusesOf(threshold)).toEqual(["skipped", "succeeded"]);
    const runs = listRunsByRule(threshold.id).runs;
    expect(runs.map((run) => run.triggerEventId).sort()).toEqual(
      [null, `scan:overdue_by:${task.id}:${owner.habitatId}`].sort(),
    );
    expect(runs.map((run) => run.triggerType)).toEqual(["task.overdue", "task.overdue"]);

    for (const minutes of [whenDue(60) + 1, 60, 24 * 60]) {
      expect(scan(at(minutes), notified)).toBe(0);
      expect(await reconsider(at(minutes))).toEqual(NOTHING_DUE);
    }
    expect(statusesOf(threshold)).toEqual(["skipped", "succeeded"]);
  });

  describe.each([
    ["canonical", "2026-10-17T11:50:00.000Z"],
    ["colon offset", "2026-10-17T17:20:00.000+05:30"],
    ["compact offset", "2026-10-17T17:20:00.000+0530"],
    ["legacy SQLite text", "2026-10-17 11:50:00.000"],
    ["naive timestamp", "2026-10-17T11:50:00.000"],
  ])("with a %s deadline", (_form, stored) => {
    // Read on a host east of UTC, where a timestamp without an offset would
    // otherwise be an instant apart if it were read as local time.
    const hostTz = process.env.TZ;
    beforeEach(() => {
      process.env.TZ = "Asia/Kolkata";
    });
    afterEach(() => {
      if (hostTz === undefined) delete process.env.TZ;
      else process.env.TZ = hostTz;
    });

    it("measures the threshold from the stored instant", async () => {
      openTask({ dueAt: stored });
      const already = overdueRule({ type: "overdue_by", minutes: 5 });
      const later = overdueRule(OVERDUE_BY_60);

      expect(scan(NOW)).toBe(1);
      await settled([already, 1], [later, 1]);
      // Ten minutes overdue when reported.
      expect(statusesOf(already)).toEqual(["succeeded"]);
      expect(statusesOf(later)).toEqual(["skipped"]);

      expect(await reconsider(at(whenDue(60) - 1))).toEqual(NOTHING_DUE);
      expect(statusesOf(later)).toEqual(["skipped"]);
      expect(await reconsider(at(whenDue(60)))).toEqual({ attempted: 1, executed: 1 });
      expect(statusesOf(later)).toEqual(["skipped", "succeeded"]);
    });
  });

  it("is reconsidered only for a wait a threshold can end", async () => {
    openTask({ dueAt: DEADLINE });
    const unlabelled = overdueRule(URGENT);
    const unlabelledAndLate = overdueRule({ type: "and", children: [OVERDUE_BY_60, URGENT] });
    const lateWithPayload = overdueRule({
      type: "and",
      children: [
        OVERDUE_BY_60,
        { type: "field", field: "raw.taskId", operator: "exists", value: null },
      ],
    });

    expect(scan(NOW)).toBe(1);
    await settled([unlabelled, 1], [unlabelledAndLate, 1], [lateWithPayload, 1]);
    expect(await reconsider(at(whenDue(60)))).toEqual({ attempted: 2, executed: 1 });
    expect(await reconsider(at(24 * 60))).toEqual(NOTHING_DUE);

    // Seen once, at its event.
    expect(statusesOf(unlabelled)).toEqual(["skipped"]);
    // Seen once more at the threshold; the label still did not match.
    expect(statusesOf(unlabelledAndLate)).toEqual(["skipped", "skipped"]);
    // The event's payload is replayed, so its `raw` fields are still there.
    expect(statusesOf(lateWithPayload)).toEqual(["skipped", "succeeded"]);
  });

  it("waits for every threshold an AND needs and for one of an OR", async () => {
    openTask({ dueAt: DEADLINE });
    const both = overdueRule({
      type: "and",
      children: [OVERDUE_BY_60, { type: "overdue_by", minutes: 120 }],
    });
    const either = overdueRule({ type: "or", children: [OVERDUE_BY_60, URGENT] });
    const untilLater = overdueRule({
      type: "and",
      children: [OVERDUE_BY_60, { type: "not", child: { type: "overdue_by", minutes: 120 } }],
    });

    expect(scan(NOW)).toBe(1);
    await settled([both, 1], [either, 1], [untilLater, 1]);
    expect(await reconsider(at(whenDue(60)))).toEqual({ attempted: 3, executed: 2 });
    expect(statusesOf(both)).toEqual(["skipped", "skipped"]);
    expect(statusesOf(either)).toEqual(["skipped", "succeeded"]);
    expect(statusesOf(untilLater)).toEqual(["skipped", "succeeded"]);

    expect(await reconsider(at(whenDue(120)))).toEqual({ attempted: 1, executed: 1 });
    expect(statusesOf(both)).toEqual(["skipped", "skipped", "succeeded"]);
    expect(await reconsider(at(24 * 60))).toEqual(NOTHING_DUE);
  });

  it.each(["done", "approved", "failed"] as const)(
    "does not run for a Task marked %s while waiting",
    async (status) => {
      const { task } = openTask({ dueAt: DEADLINE });
      const threshold = overdueRule(OVERDUE_BY_60);
      expect(scan(NOW)).toBe(1);
      await settled([threshold, 1]);

      getDb().update(tasks).set({ status }).where(eq(tasks.id, task.id)).run();
      expect(await reconsider(at(whenDue(60)))).toEqual(NOTHING_DUE);
      expect(await reconsider(at(24 * 60))).toEqual(NOTHING_DUE);
      expect(statusesOf(threshold)).toEqual(["skipped"]);
    },
  );

  it("does not run for a Task deleted while waiting", async () => {
    const { task } = openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    expect(scan(NOW)).toBe(1);
    await settled([threshold, 1]);

    getDb().delete(tasks).where(eq(tasks.id, task.id)).run();
    expect(await reconsider(at(whenDue(60)))).toEqual(NOTHING_DUE);
    expect(statusesOf(threshold)).toEqual(["skipped"]);
  });

  it("follows a moved deadline, and runs again when the Task is reported overdue again", async () => {
    const { mission } = openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    const notified = new Set<string>();
    expect(scan(NOW, notified)).toBe(1);
    await settled([threshold, 1]);

    // An hour from now: the Task stops being overdue, so the first threshold time passes unused.
    updateMission(mission.id, { dueAt: at(60).toISOString() });
    expect(scan(at(61 - 10), notified)).toBe(0);
    expect(await reconsider(at(whenDue(60)))).toEqual(NOTHING_DUE);
    expect(statusesOf(threshold)).toEqual(["skipped"]);

    // Reported overdue again; the wait now belongs to the new deadline.
    expect(scan(at(61), notified)).toBe(1);
    await settled([threshold, 2]);
    expect(await reconsider(at(60 + 60 - 1))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(60 + 60))).toEqual({ attempted: 1, executed: 1 });
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "succeeded"]);
  });

  it("does not run for a rule disabled while waiting", async () => {
    openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    expect(scan(NOW)).toBe(1);
    await settled([threshold, 1]);

    setRuleEnabled(threshold.id, false);
    expect(await reconsider(at(20))).toEqual(NOTHING_DUE);
    setRuleEnabled(threshold.id, true);
    expect(await reconsider(at(whenDue(60)))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(24 * 60))).toEqual(NOTHING_DUE);
    expect(statusesOf(threshold)).toEqual(["skipped"]);
  });

  it("keeps its condition on the Mission due date when the Task is overdue by its SLA deadline", async () => {
    openTask({ dueAt: null, slaDeadlineAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);

    expect(scan(NOW)).toBe(1);
    await settled([threshold, 1]);
    expect(listRunsByRule(threshold.id).runs[0].conditionResult?.reason).toBe("Mission has no dueAt");
    expect(await reconsider(at(whenDue(60)))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(24 * 60))).toEqual(NOTHING_DUE);
    expect(statusesOf(threshold)).toEqual(["skipped"]);
  });

  it("attempts each due rule once when passes overlap", async () => {
    openTask({ dueAt: DEADLINE });
    openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    expect(scan(NOW)).toBe(2);
    await settled([threshold, 2]);
    attempts.ids.length = 0;

    // The first pass claims the first wait and is held inside its attempt.
    vi.setSystemTime(at(whenDue(60)));
    const release = holdNextAttempt();
    const first = reconsiderDueOverdueThresholds(Date.now());
    await vi.waitFor(() => expect(attempts.ids).toHaveLength(1));

    // A pass started meanwhile joins the one in flight instead of claiming either wait again.
    expect(reconsiderDueOverdueThresholds(Date.now())).toBe(first);

    release();
    expect(await first).toEqual({ attempted: 2, executed: 2 });
    expect(attempts.ids).toHaveLength(2);
    expect(new Set(attempts.ids).size).toBe(2);
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "succeeded", "succeeded"]);
    expect(await reconsider(at(whenDue(60) + 1))).toEqual(NOTHING_DUE);
  });

  it("does not let an attempt already in flight overwrite a newer wait", async () => {
    const { mission } = openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    const notified = new Set<string>();
    expect(scan(NOW, notified)).toBe(1);
    await settled([threshold, 1]);
    attempts.ids.length = 0;
    const held = whenDue(60);

    // The pass claims the wait for the first deadline and is held inside its attempt.
    expect(scan(at(held), notified)).toBe(0);
    const release = holdNextAttempt();
    const pass = reconsiderDueOverdueThresholds(Date.now());
    await vi.waitFor(() => expect(attempts.ids).toHaveLength(1));

    // Meanwhile the rule's threshold is raised, the deadline moves away, and
    // the Task is reported overdue again five minutes past a new deadline.
    updateAutomationRule(threshold.id, { condition: { type: "overdue_by", minutes: 120 } });
    updateMission(mission.id, { dueAt: at(held + 30).toISOString() });
    expect(scan(at(held + 11), notified)).toBe(0);
    updateMission(mission.id, { dueAt: at(held + 6).toISOString() });
    expect(scan(at(held + 11), notified)).toBe(1);
    await settled([threshold, 2]);

    // Released, the held attempt finds five minutes overdue and skips.
    release();
    expect(await pass).toEqual({ attempted: 1, executed: 0 });
    await settled([threshold, 3]);

    // The newer wait keeps the two-hour threshold.
    expect(await reconsider(at(held + 6 + 120 - 1))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(held + 6 + 120))).toEqual({ attempted: 1, executed: 1 });
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "skipped", "succeeded"]);
  });
});
