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
import { eq } from "drizzle-orm";
import type { AutomationCondition, AutomationRule } from "@orcy/shared";
import initSqlJs, { type Database } from "sql.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { tasks } from "../db/schema/index.js";
import { logger } from "../lib/logger.js";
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
 * moves on, or make one throw. A held attempt still runs through the real
 * `attemptRuleRun` once released, and `ids` records every attempt's trigger id.
 */
const attempts = vi.hoisted(() => ({
  hold: null as Promise<void> | null,
  ids: [] as string[],
  failNext: null as "before" | "after" | null,
}));
vi.mock("../services/automationAttemptLifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../services/automationAttemptLifecycle.js")
  >();
  return {
    ...actual,
    attemptRuleRun: async (input: Parameters<typeof actual.attemptRuleRun>[0]) => {
      attempts.ids.push(String(input.trigger.triggerEventId));
      const failure = attempts.failNext;
      attempts.failNext = null;
      const hold = attempts.hold;
      attempts.hold = null;
      if (hold) await hold;
      if (failure === "before") throw new Error("injected: the attempt threw before it started");
      const disposition = await actual.attemptRuleRun(input);
      if (failure === "after") throw new Error("injected: the attempt threw after it started");
      return disposition;
    },
  };
});

/**
 * Wraps the real run repository so a test can make one of the run counts a
 * pass takes fail, as a broken database would.
 */
const counts = vi.hoisted(() => ({ failNextBeforeAttempt: false, failNextNewerOccurrence: false }));
vi.mock("../repositories/automationRuleRun.js", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../repositories/automationRuleRun.js")
  >();
  return {
    ...actual,
    countRunsByFingerprint: (habitatId: string, fingerprint: string) => {
      // Only the count before an attempt carries the trigger id a pass gives its attempts.
      const beforeAttempt = fingerprint.includes("scan:overdue_by:");
      if (counts.failNextBeforeAttempt && beforeAttempt) {
        counts.failNextBeforeAttempt = false;
        throw new Error("injected: the run count before the attempt failed");
      }
      if (counts.failNextNewerOccurrence && !beforeAttempt) {
        counts.failNextNewerOccurrence = false;
        throw new Error("injected: the run count for a newer occurrence failed");
      }
      return actual.countRunsByFingerprint(habitatId, fingerprint);
    },
  };
});

/**
 * Wraps the real Task repository so a test can make the next Task read fail.
 * `repositories/task.ts` only re-exports this module, so this is where a read
 * made through either path is intercepted.
 */
const reads = vi.hoisted(() => ({ failNextTask: false }));
vi.mock("../repositories/taskCrud.js", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../repositories/taskCrud.js")
  >();
  return {
    ...actual,
    getTaskById: (id: string) => {
      if (reads.failNextTask) {
        reads.failNextTask = false;
        throw new Error("injected: the Task read failed");
      }
      return actual.getTaskById(id);
    },
  };
});

/** Wraps the real rule repository so a test can make the next rule reads fail, and counts them. */
const ruleReads = vi.hoisted(() => ({ failNext: 0, failed: 0, made: 0 }));
vi.mock("../repositories/automationRule.js", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../repositories/automationRule.js")
  >();
  return {
    ...actual,
    getAutomationRuleById: (id: string) => {
      ruleReads.made += 1;
      if (ruleReads.failNext > 0) {
        ruleReads.failNext -= 1;
        ruleReads.failed += 1;
        throw new Error("injected: the rule read failed");
      }
      return actual.getAutomationRuleById(id);
    },
  };
});

const NOW = new Date("2026-10-17T12:00:00.500Z");
const MINUTE = 60_000;
/** Ten minutes before NOW. */
const DEADLINE = "2026-10-17T11:50:00.000Z";
const OVERDUE_BY_60: AutomationCondition = { type: "overdue_by", minutes: 60 };
const URGENT: AutomationCondition = { type: "label_contains", label: "urgent" };
const NOTHING_DUE = { attempted: 0, executed: 0, failed: 0 };
/** Minutes after NOW at which a rule waiting on `minutes` of a `DEADLINE` Mission is due: the Task is ten minutes overdue at NOW. */
const whenDue = (minutes: number) => minutes - 10;
/** What a pass reports: attempts, how many executed, and how many threw. */
const pass = (attempted: number, executed: number, failed = 0) => ({
  attempted,
  executed,
  failed,
});

let owner: { habitatId: string; columnId: string };

async function setupRuleTest() {
  await initTestDb();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  clearParkedOverdueThresholds();
  const { habitat, columns } = createHabitat({ name: "Overdue threshold", defaultColumns: true });
  owner = { habitatId: habitat.id, columnId: columns[0].id };
}

function teardownRuleTest() {
  vi.restoreAllMocks();
  vi.useRealTimers();
  clearParkedOverdueThresholds();
  closeDb();
}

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
function overdueRule(
  condition?: AutomationCondition,
  limits: { cooldownSeconds?: number; maxRunsPerHour?: number } = {},
): AutomationRule {
  return createAutomationRule({
    habitatId: owner.habitatId,
    name: condition ? "Threshold rule" : "Overdue rule",
    priority: 0,
    trigger: { type: "event", eventType: "task.overdue" },
    ...(condition ? { condition } : {}),
    enabled: true,
    cooldownSeconds: limits.cooldownSeconds ?? 0,
    maxRunsPerHour: limits.maxRunsPerHour ?? 100,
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
  let scalarDb: Database | null = null;

  beforeAll(async () => {
    const SQL = await initSqlJs();
    const db = new SQL.Database();
    try {
      db.run("PRAGMA query_only = ON");
    } catch (err) {
      db.close();
      throw err;
    }
    scalarDb = db;
  });

  afterAll(() => {
    scalarDb?.close();
    scalarDb = null;
  });

  // One instant in each form the import routes can store, then text SQLite
  // rejects or reads loosely, rollover, and early years.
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
    "2026-12-31T24:00:00",
    "2026-12-31T24:00:00.000Z",
    "2024-12-31 24:00",
    "2026-01-01T24:00:00",
    "0000-02-29T11:50:00.000Z",
    "0004-02-29",
    "0001-02-29T11:50:00.000Z",
    "0100-02-29T11:50:00.000Z",
    "0096-02-29T24:00:00",
    "0000-12-31T24:00:00",
    "0099-12-31T24:00:00",
    "0000-01-01T00:00:00.000Z",
    "0000-02-30T00:00:00.000Z",
    "0001-02-30T00:00:00.000Z",
    "not a date",
    "",
  ];

  it.each(TEXTS)("reads %j the way the overdue scan does", (text) => {
    // The scan's `julianday()` call gives a trailing `±HHMM` its colon first.
    const withColon = text.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
    if (!scalarDb) throw new Error("scalar SQLite database was not initialized");
    const [{ values }] = scalarDb.exec("SELECT julianday(?) AS jd", [withColon]) as Array<{
      values: Array<[number | null]>;
    }>;
    const jd = values[0][0];
    expect(storedDeadlineEpochMs(text)).toBe(
      jd === null ? null : Math.round((jd - 2440587.5) * 86_400_000),
    );
  });
});

describe("a task.overdue rule", () => {
  beforeEach(setupRuleTest);
  afterEach(teardownRuleTest);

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

    expect(await reconsider(at(whenDue(60)))).toEqual(pass(1, 1));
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
      expect(await reconsider(at(whenDue(60)))).toEqual(pass(1, 1));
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
    expect(await reconsider(at(whenDue(60)))).toEqual(pass(1, 1));
    expect(await reconsider(at(24 * 60))).toEqual(NOTHING_DUE);

    // Each is seen once, at its event: a label no threshold can change does
    // not wait, not on its own and not beside a threshold.
    expect(statusesOf(unlabelled)).toEqual(["skipped"]);
    expect(statusesOf(unlabelledAndLate)).toEqual(["skipped"]);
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
    const nestedAnd = overdueRule({
      type: "and",
      children: [
        { type: "or", children: [{ type: "overdue_by", minutes: 30 }, { type: "overdue_by", minutes: 90 }] },
        OVERDUE_BY_60,
      ],
    });
    const nestedOr = overdueRule({
      type: "or",
      children: [
        { type: "and", children: [{ type: "overdue_by", minutes: 30 }, { type: "overdue_by", minutes: 90 }] },
        { type: "overdue_by", minutes: 45 },
      ],
    });

    expect(scan(NOW)).toBe(1);
    await settled([both, 1], [either, 1], [untilLater, 1], [nestedAnd, 1], [nestedOr, 1]);

    // Only what can hold by thirty minutes overdue is attempted then.
    expect(await reconsider(at(whenDue(30)))).toEqual(NOTHING_DUE);
    // An OR of thresholds waits for the earlier one; an AND for the later one,
    // also when they are nested.
    expect(await reconsider(at(whenDue(45)))).toEqual(pass(1, 1));
    expect(statusesOf(nestedOr)).toEqual(["skipped", "succeeded"]);
    expect(await reconsider(at(whenDue(60)))).toEqual(pass(3, 3));
    expect(statusesOf(both)).toEqual(["skipped"]);
    expect(statusesOf(either)).toEqual(["skipped", "succeeded"]);
    expect(statusesOf(untilLater)).toEqual(["skipped", "succeeded"]);
    expect(statusesOf(nestedAnd)).toEqual(["skipped", "succeeded"]);

    expect(await reconsider(at(whenDue(120)))).toEqual(pass(1, 1));
    expect(statusesOf(both)).toEqual(["skipped", "succeeded"]);
    expect(await reconsider(at(24 * 60))).toEqual(NOTHING_DUE);
  });

  it("does not spend the rule's hourly budget before an AND can hold", async () => {
    openTask({ dueAt: DEADLINE });
    // Two admitted attempts an hour, and the evaluation at the event is one.
    const allThree = overdueRule(
      {
        type: "and",
        children: [
          { type: "overdue_by", minutes: 30 },
          OVERDUE_BY_60,
          { type: "overdue_by", minutes: 90 },
        ],
      },
      { maxRunsPerHour: 2 },
    );
    expect(scan(NOW)).toBe(1);
    await settled([allThree, 1]);

    // An attempt at each earlier threshold would be skipped but admitted, so
    // the rule would be rate limited once all three thresholds are met.
    for (const minutes of [whenDue(30), whenDue(60), whenDue(90) - 1]) {
      expect(await reconsider(at(minutes))).toEqual(NOTHING_DUE);
    }
    expect(listRunsByRule(allThree.id).total).toBe(1);

    expect(await reconsider(at(whenDue(90)))).toEqual(pass(1, 1));
    expect(statusesOf(allThree)).toEqual(["skipped", "succeeded"]);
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
    expect(scan(at(51), notified)).toBe(0);
    expect(await reconsider(at(whenDue(60)))).toEqual(NOTHING_DUE);
    expect(statusesOf(threshold)).toEqual(["skipped"]);

    // Reported overdue again; the wait now belongs to the new deadline.
    expect(scan(at(61), notified)).toBe(1);
    await settled([threshold, 2]);
    expect(await reconsider(at(119))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(120))).toEqual(pass(1, 1));
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "succeeded"]);
  });

  it("drops the wait when the Task is reported overdue again and the newer occurrence needs none", async () => {
    const { mission } = openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    const notified = new Set<string>();
    expect(scan(NOW, notified)).toBe(1);
    await settled([threshold, 1]);

    // The deadline moves away, then to an hour before the clock: reported
    // overdue again and already past the threshold, so the rule runs at once.
    const again = 70;
    updateMission(mission.id, { dueAt: at(again + 10).toISOString() });
    expect(scan(at(again - 1), notified)).toBe(0);
    updateMission(mission.id, { dueAt: at(again - 60).toISOString() });
    expect(scan(at(again), notified)).toBe(1);
    await settled([threshold, 2]);
    expect(statusesOf(threshold)).toEqual(["skipped", "succeeded"]);

    // The first occurrence's wait does not run the rule a second time.
    expect(await reconsider(at(again))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(24 * 60))).toEqual(NOTHING_DUE);
    expect(statusesOf(threshold)).toEqual(["skipped", "succeeded"]);
  });

  it("keeps the newer wait when two overdue events share a timestamp", async () => {
    const { mission } = openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    const notified = new Set<string>();
    expect(scan(NOW, notified)).toBe(1);
    await settled([threshold, 1]);

    // The clock does not move: the Task stops being overdue and is reported
    // overdue again past a new deadline, five minutes before NOW.
    updateMission(mission.id, { dueAt: at(30).toISOString() });
    expect(scan(NOW, notified)).toBe(0);
    updateMission(mission.id, { dueAt: "2026-10-17T11:55:00.000Z" });
    expect(scan(NOW, notified)).toBe(1);
    await settled([threshold, 2]);
    const startedAt = listRunsByRule(threshold.id).runs.map((run) => run.startedAt);
    expect(new Set(startedAt).size).toBe(1);

    // The newer wait belongs to the new deadline, not the first one.
    expect(await reconsider(at(54))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(55))).toEqual(pass(1, 1));
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "succeeded"]);
  });

  it("still drops the older wait when a newer completed occurrence shares its timestamp", async () => {
    const { mission } = openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    const notified = new Set<string>();
    expect(scan(NOW, notified)).toBe(1);
    await settled([threshold, 1]);

    // The same millisecond: reported overdue again, already past the threshold.
    updateMission(mission.id, { dueAt: at(30).toISOString() });
    expect(scan(NOW, notified)).toBe(0);
    updateMission(mission.id, { dueAt: "2026-10-17T10:50:00.000Z" });
    expect(scan(NOW, notified)).toBe(1);
    await settled([threshold, 2]);
    const startedAt = listRunsByRule(threshold.id).runs.map((run) => run.startedAt);
    expect(new Set(startedAt).size).toBe(1);
    expect(statusesOf(threshold)).toEqual(["skipped", "succeeded"]);

    expect(await reconsider(at(1))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(24 * 60))).toEqual(NOTHING_DUE);
    expect(statusesOf(threshold)).toEqual(["skipped", "succeeded"]);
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
    expect(await first).toEqual(pass(2, 2));
    expect(attempts.ids).toHaveLength(2);
    expect(new Set(attempts.ids).size).toBe(2);
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "succeeded", "succeeded"]);
    expect(await reconsider(at(whenDue(60) + 1))).toEqual(NOTHING_DUE);
  });

  it("reads the rule again after an attempt, so one disabled meanwhile is not run for the next wait", async () => {
    openTask({ dueAt: DEADLINE });
    openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    expect(scan(NOW)).toBe(2);
    await settled([threshold, 2]);
    attempts.ids.length = 0;

    // The first wait's attempt is held inside the lifecycle.
    vi.setSystemTime(at(whenDue(60)));
    const release = holdNextAttempt();
    const firstPass = reconsiderDueOverdueThresholds(Date.now());
    await vi.waitFor(() => expect(attempts.ids).toHaveLength(1));

    // Meanwhile the rule is disabled.
    setRuleEnabled(threshold.id, false);
    release();
    expect(await firstPass).toEqual(pass(1, 1));
    await settled([threshold, 3]);

    // The held attempt had already started. The second wait is dropped, not
    // run on the rule as it was before.
    expect(attempts.ids).toHaveLength(1);
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "succeeded"]);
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
    const firstPass = reconsiderDueOverdueThresholds(Date.now());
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
    expect(await firstPass).toEqual(pass(1, 0));
    await settled([threshold, 3]);

    // The newer wait keeps the two-hour threshold.
    expect(await reconsider(at(held + 6 + 120 - 1))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(held + 6 + 120))).toEqual(pass(1, 1));
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "skipped", "succeeded"]);
  });
});

describe("a rule edited while its wait is parked", () => {
  beforeEach(setupRuleTest);
  afterEach(teardownRuleTest);

  it("waits for a lowered threshold from the edit on", async () => {
    openTask({ dueAt: DEADLINE });
    const threshold = overdueRule({ type: "overdue_by", minutes: 120 });
    const notified = new Set<string>();
    expect(scan(NOW, notified)).toBe(1);
    await settled([threshold, 1]);

    // Twenty minutes overdue when the threshold comes down to thirty.
    updateAutomationRule(threshold.id, { condition: { type: "overdue_by", minutes: 30 } });
    expect(await reconsider(at(10))).toEqual(pass(1, 0));
    await settled([threshold, 2]);
    expect(await reconsider(at(whenDue(30) - 1))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(whenDue(30)))).toEqual(pass(1, 1));
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "succeeded"]);

    // No second event, and nothing left for the threshold it parked with.
    expect(scan(at(whenDue(120)), notified)).toBe(0);
    expect(await reconsider(at(whenDue(120)))).toEqual(NOTHING_DUE);
    expect(statusesOf(threshold)).toHaveLength(3);
  });

  it("runs at the next pass when a lowered threshold is already met", async () => {
    openTask({ dueAt: DEADLINE });
    const threshold = overdueRule({ type: "overdue_by", minutes: 120 });
    const notified = new Set<string>();
    expect(scan(NOW, notified)).toBe(1);
    await settled([threshold, 1]);

    updateAutomationRule(threshold.id, { condition: { type: "overdue_by", minutes: 5 } });
    expect(await reconsider(at(10))).toEqual(pass(1, 1));
    expect(statusesOf(threshold)).toEqual(["skipped", "succeeded"]);
    expect(scan(at(11), notified)).toBe(0);
    expect(await reconsider(at(whenDue(120)))).toEqual(NOTHING_DUE);
  });

  it("waits for a raised threshold", async () => {
    openTask({ dueAt: DEADLINE });
    const threshold = overdueRule({ type: "overdue_by", minutes: 30 });
    expect(scan(NOW)).toBe(1);
    await settled([threshold, 1]);

    // Fifteen minutes overdue when the threshold goes up to two hours.
    updateAutomationRule(threshold.id, { condition: { type: "overdue_by", minutes: 120 } });
    expect(await reconsider(at(5))).toEqual(pass(1, 0));
    await settled([threshold, 2]);
    expect(await reconsider(at(whenDue(30)))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(whenDue(120)))).toEqual(pass(1, 1));
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "succeeded"]);
  });

  it("is evaluated at the next pass, once, when its threshold is removed", async () => {
    openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    const notified = new Set<string>();
    expect(scan(NOW, notified)).toBe(1);
    await settled([threshold, 1]);

    updateAutomationRule(threshold.id, { condition: { type: "always" } });
    expect(await reconsider(at(10))).toEqual(pass(1, 1));
    expect(statusesOf(threshold)).toEqual(["skipped", "succeeded"]);
    expect(scan(at(11), notified)).toBe(0);
    expect(await reconsider(at(11))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(whenDue(60)))).toEqual(NOTHING_DUE);
  });

  it("does not run when its threshold is removed and what is left does not hold", async () => {
    openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    expect(scan(NOW)).toBe(1);
    await settled([threshold, 1]);

    // The Task carries no label.
    updateAutomationRule(threshold.id, { condition: URGENT });
    expect(await reconsider(at(10))).toEqual(pass(1, 0));
    await settled([threshold, 2]);
    expect(await reconsider(at(whenDue(60)))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(24 * 60))).toEqual(NOTHING_DUE);
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped"]);
  });

  it("still needs the rest of the edited condition", async () => {
    openTask({ dueAt: DEADLINE });
    const threshold = overdueRule({ type: "overdue_by", minutes: 120 });
    expect(scan(NOW)).toBe(1);
    await settled([threshold, 1]);

    updateAutomationRule(threshold.id, {
      condition: { type: "and", children: [{ type: "overdue_by", minutes: 30 }, URGENT] },
    });
    expect(await reconsider(at(10))).toEqual(pass(1, 0));
    await settled([threshold, 2]);
    // The label is still missing, so the rule is not parked again: reaching
    // the lowered threshold later would not change that.
    expect(await reconsider(at(whenDue(30)))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(24 * 60))).toEqual(NOTHING_DUE);
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped"]);
  });

  it("is not run again for an occurrence that already ran", async () => {
    openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    expect(scan(NOW)).toBe(1);
    await settled([threshold, 1]);
    expect(await reconsider(at(whenDue(60)))).toEqual(pass(1, 1));

    updateAutomationRule(threshold.id, { condition: { type: "always" } });
    expect(await reconsider(at(whenDue(60) + 1))).toEqual(NOTHING_DUE);
    expect(statusesOf(threshold)).toEqual(["skipped", "succeeded"]);
  });
});

describe("an attempt that throws", () => {
  beforeEach(setupRuleTest);
  afterEach(teardownRuleTest);

  it("is tried on the next pass, and leaves the other waits to this pass", async () => {
    openTask({ dueAt: DEADLINE });
    openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    expect(scan(NOW)).toBe(2);
    await settled([threshold, 2]);
    attempts.ids.length = 0;
    vi.setSystemTime(at(whenDue(60)));

    attempts.failNext = "before";
    expect(await reconsiderDueOverdueThresholds(Date.now())).toEqual(pass(2, 1, 1));
    await settled([threshold, 3]);
    // Each wait was attempted once in that pass; the thrown one was not revisited.
    expect(attempts.ids).toHaveLength(2);
    expect(new Set(attempts.ids).size).toBe(2);
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "succeeded"]);

    expect(await reconsider(at(whenDue(60) + 1))).toEqual(pass(1, 1));
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "succeeded", "succeeded"]);
    expect(await reconsider(at(whenDue(60) + 2))).toEqual(NOTHING_DUE);
  });

  it("is tried on the next pass when the run count before it fails", async () => {
    openTask({ dueAt: DEADLINE });
    openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    expect(scan(NOW)).toBe(2);
    await settled([threshold, 2]);
    attempts.ids.length = 0;
    vi.setSystemTime(at(whenDue(60)));

    counts.failNextBeforeAttempt = true;
    expect(await reconsiderDueOverdueThresholds(Date.now())).toEqual(pass(2, 1, 1));
    await settled([threshold, 3]);
    // The wait whose count failed was not attempted; the other one ran.
    expect(attempts.ids).toHaveLength(1);
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "succeeded"]);

    expect(await reconsider(at(whenDue(60) + 1))).toEqual(pass(1, 1));
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "succeeded", "succeeded"]);
    expect(await reconsider(at(whenDue(60) + 2))).toEqual(NOTHING_DUE);
  });

  it("is not tried again once it had started", async () => {
    openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    expect(scan(NOW)).toBe(1);
    await settled([threshold, 1]);
    attempts.ids.length = 0;
    vi.setSystemTime(at(whenDue(60)));

    // Its actions ran before the failure; the run row is there to show it.
    attempts.failNext = "after";
    expect(await reconsiderDueOverdueThresholds(Date.now())).toEqual(pass(1, 0, 1));
    await settled([threshold, 2]);
    expect(statusesOf(threshold)).toEqual(["skipped", "succeeded"]);

    expect(await reconsider(at(whenDue(60) + 1))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(24 * 60))).toEqual(NOTHING_DUE);
    expect(attempts.ids).toHaveLength(1);
    expect(statusesOf(threshold)).toEqual(["skipped", "succeeded"]);
  });

  it("does not bring its wait back over a newer occurrence", async () => {
    const { mission } = openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    const notified = new Set<string>();
    expect(scan(NOW, notified)).toBe(1);
    await settled([threshold, 1]);
    attempts.ids.length = 0;
    const held = whenDue(60);

    // The pass claims the wait and its attempt is held.
    attempts.failNext = "before";
    const release = holdNextAttempt();
    expect(scan(at(held), notified)).toBe(0);
    const firstPass = reconsiderDueOverdueThresholds(Date.now());
    await vi.waitFor(() => expect(attempts.ids).toHaveLength(1));

    // Meanwhile the Task is reported overdue again, already past its
    // threshold, so the rule runs at that event and no wait is parked.
    updateMission(mission.id, { dueAt: at(held + 30).toISOString() });
    expect(scan(at(held + 11), notified)).toBe(0);
    updateMission(mission.id, { dueAt: at(held - 49).toISOString() });
    expect(scan(at(held + 11), notified)).toBe(1);
    await settled([threshold, 2]);

    // Released, the held attempt throws before it starts.
    release();
    expect(await firstPass).toEqual(pass(1, 0, 1));
    expect(await reconsider(at(held + 12))).toEqual(NOTHING_DUE);
    expect(await reconsider(at(24 * 60))).toEqual(NOTHING_DUE);
    expect(statusesOf(threshold)).toEqual(["skipped", "succeeded"]);
    // One attempt by a pass in all: the newer occurrence ran at its own event.
    expect(attempts.ids.filter((id) => id !== "null")).toHaveLength(1);
  });
});

describe("a guard that skips the attempt at the threshold", () => {
  beforeEach(setupRuleTest);
  afterEach(teardownRuleTest);

  /** Why each run stopped; `ran` for a run that reached its actions. */
  const outcomesOf = (rule: AutomationRule) =>
    listRunsByRule(rule.id).runs.map((run) => run.skipReason ?? "ran").sort();

  it("rate limit: the wait is final, not retried once budget frees", async () => {
    openTask({ dueAt: DEADLINE });
    // The evaluation at the event is the one admitted attempt of the hour.
    const threshold = overdueRule(OVERDUE_BY_60, { maxRunsPerHour: 1 });
    expect(scan(NOW)).toBe(1);
    await settled([threshold, 1]);

    expect(await reconsider(at(whenDue(60)))).toEqual(pass(1, 0));
    await settled([threshold, 2]);
    expect(outcomesOf(threshold)).toEqual(["condition_false", "rate_limited"]);

    // More than an hour after the event, with budget to spare.
    expect(await reconsider(at(whenDue(60) + 61))).toEqual(NOTHING_DUE);
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped"]);
  });

  it("action kill switch: the wait is final, not retried once actions are back on", async () => {
    openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    expect(scan(NOW)).toBe(1);
    await settled([threshold, 1]);

    const before = process.env.ORCY_AUTOMATION_EXECUTE_ACTIONS;
    process.env.ORCY_AUTOMATION_EXECUTE_ACTIONS = "false";
    try {
      expect(await reconsider(at(whenDue(60)))).toEqual(pass(1, 0));
      await settled([threshold, 2]);
    } finally {
      if (before === undefined) delete process.env.ORCY_AUTOMATION_EXECUTE_ACTIONS;
      else process.env.ORCY_AUTOMATION_EXECUTE_ACTIONS = before;
    }
    expect(outcomesOf(threshold)).toEqual(["condition_false", "disabled"]);

    expect(await reconsider(at(whenDue(60) + 1))).toEqual(NOTHING_DUE);
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped"]);
  });

  it("cooldown: the wait is final, not retried once the cooldown ends", async () => {
    const { mission } = openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60, { cooldownSeconds: 2 * 60 * 60 });
    const notified = new Set<string>();
    expect(scan(NOW, notified)).toBe(1);
    await settled([threshold, 1]);
    const first = whenDue(60);
    expect(await reconsider(at(first))).toEqual(pass(1, 1));

    // Reported overdue again five minutes past a new deadline, so its
    // threshold falls one hour and six minutes after that run.
    updateMission(mission.id, { dueAt: at(first + 30).toISOString() });
    expect(scan(at(first + 11), notified)).toBe(0);
    updateMission(mission.id, { dueAt: at(first + 6).toISOString() });
    expect(scan(at(first + 11), notified)).toBe(1);
    await settled([threshold, 3]);

    expect(await reconsider(at(first + 6 + 60))).toEqual(pass(1, 0));
    await settled([threshold, 4]);
    expect(outcomesOf(threshold)).toEqual(["condition_false", "condition_false", "cooldown", "ran"]);

    // Two hours after the first run the cooldown has ended.
    expect(await reconsider(at(first + 121))).toEqual(NOTHING_DUE);
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "skipped", "succeeded"]);
  });
});

describe("a read that fails before an attempt", () => {
  beforeEach(setupRuleTest);
  afterEach(teardownRuleTest);

  /** Two due waits on one rule; `breakFirstRead` makes the pass's read for the first of them fail. */
  async function firstReadFailing(breakFirstRead: () => void) {
    openTask({ dueAt: DEADLINE });
    openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    expect(scan(NOW)).toBe(2);
    await settled([threshold, 2]);
    attempts.ids.length = 0;
    vi.setSystemTime(at(whenDue(60)));

    breakFirstRead();
    expect(await reconsiderDueOverdueThresholds(Date.now())).toEqual(pass(1, 1, 1));
    await settled([threshold, 3]);
    // The healthy wait ran in that pass. The other was not attempted, so it is
    // not counted as one, and it stays parked.
    expect(attempts.ids).toHaveLength(1);
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "succeeded"]);

    expect(await reconsider(at(whenDue(60) + 1))).toEqual(pass(1, 1));
    expect(statusesOf(threshold)).toEqual(["skipped", "skipped", "succeeded", "succeeded"]);
    expect(await reconsider(at(whenDue(60) + 2))).toEqual(NOTHING_DUE);
  }

  it("of the Task does not stop the pass, and the wait is looked at again", async () => {
    await firstReadFailing(() => {
      reads.failNextTask = true;
    });
  });

  it("for a newer occurrence does not stop the pass, and the wait is looked at again", async () => {
    await firstReadFailing(() => {
      counts.failNextNewerOccurrence = true;
    });
  });

  it("of the rule does not stop the pass, and the wait is looked at again", async () => {
    await firstReadFailing(() => {
      ruleReads.failNext = 1;
    });
  });

  it("does not read a rule again between attempts, however many waits sit on it", async () => {
    for (let i = 0; i < 3; i++) openTask({ dueAt: DEADLINE });
    const threshold = overdueRule(OVERDUE_BY_60);
    expect(scan(NOW)).toBe(3);
    await settled([threshold, 3]);
    ruleReads.made = 0;

    // Not due yet: every wait reads the rule and none is attempted, so nothing
    // drops what an earlier wait read.
    expect(await reconsider(at(whenDue(60) - 1))).toEqual(NOTHING_DUE);
    expect(ruleReads.made).toBe(1);
  });

  it("of one rule is tried once more per pass and logged once, however many waits sit on it", async () => {
    for (let i = 0; i < 3; i++) openTask({ dueAt: DEADLINE });
    const first = overdueRule(OVERDUE_BY_60);
    const second = overdueRule({ type: "overdue_by", minutes: 60 });
    expect(scan(NOW)).toBe(3);
    await settled([first, 3], [second, 3]);
    vi.setSystemTime(at(whenDue(60)));

    const errors = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    try {
      // Enough failures for every wait on the first rule, were each to read it
      // for itself, and two for the second rule: one, then the try again.
      ruleReads.failed = 0;
      ruleReads.failNext = 4;
      expect(await reconsiderDueOverdueThresholds(Date.now())).toEqual({
        attempted: 0,
        executed: 0,
        failed: 6,
      });
      // A broken repository fails every wait the same way: a rule is read at
      // most twice in a pass, and the pass logs one line.
      expect(ruleReads.failed).toBe(4);
      expect(errors).toHaveBeenCalledTimes(1);
      expect(errors.mock.calls[0][0]).toMatchObject({ waits: 6, rules: 2 });
      expect(statusesOf(first)).toEqual(["skipped", "skipped", "skipped"]);
      expect(statusesOf(second)).toEqual(["skipped", "skipped", "skipped"]);

      // Reads work again: every wait runs once.
      ruleReads.failNext = 0;
      expect(await reconsider(at(whenDue(60) + 1))).toEqual(pass(6, 6));
      const ran = ["skipped", "skipped", "skipped", "succeeded", "succeeded", "succeeded"];
      expect(statusesOf(first)).toEqual(ran);
      expect(statusesOf(second)).toEqual(ran);
    } finally {
      errors.mockRestore();
    }
  });
});
