import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import * as boardRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as ruleRepo from "../repositories/automationRule.js";
import * as runRepo from "../repositories/automationRuleRun.js";
import * as missionRepo from "../repositories/mission.js";
import * as sprintRepo from "../repositories/sprint.js";
import * as taskRepo from "../repositories/task.js";
import * as agentRepo from "../repositories/agent.js";
import * as pulseRepo from "../repositories/pulse.js";
import * as codeEvidenceGapRepo from "../repositories/codeEvidenceGapRepository.js";
import * as sprintService from "../services/sprintService.js";
import { ingestEvent } from "../services/automationEventService.js";
import { runAllScans } from "../services/automationScanService.js";
import { storedDeadlineEpochMs } from "../lib/storedDeadline.js";
import { agents } from "../db/schema/agent.js";
import { missionDependencies } from "../db/schema/habitat.js";

function setupHabitat() {
  const h = boardRepo.createHabitat({ name: "Test Habitat" });
  columnRepo.createColumn({ habitatId: h.id, name: "Backlog", order: 0, requiresClaim: false });
  return h;
}

/** Creates a mission + task owned by the given Habitat (the post-T4 ownership signal). */
function setupTask(habitatId: string) {
  const mission = missionRepo.createMission({
    habitatId,
    title: "Trigger scan mission",
    createdBy: "user-1",
  });
  return taskRepo.createTask({ missionId: mission.id, title: "Trigger scan task", createdBy: "user-1" });
}

function setupMission(habitatId: string) {
  return missionRepo.createMission({
    habitatId,
    title: "Trigger scan mission",
    createdBy: "user-1",
  });
}

function setupSprint(habitatId: string) {
  return sprintRepo.create(habitatId, {
    name: "Sprint",
    startDate: new Date().toISOString(),
    endDate: new Date(Date.now() + 7 * 86400_000).toISOString(),
    createdBy: "user-1",
  });
}

function setupPulse(habitatId: string) {
  const mission = setupMission(habitatId);
  return pulseRepo.createPulse({
    habitatId,
    missionId: mission.id,
    fromType: "system",
    fromId: "test",
    signalType: "context",
    subject: "Trigger scan pulse",
    body: "test",
  });
}

function createEnabledRule(
  habitatId: string,
  triggerType: string,
  overrides?: Partial<{ cooldownSeconds: number; maxRunsPerHour: number; name: string; actions: unknown[] }>,
) {
  const isEvent =
    triggerType.startsWith("task.") ||
    triggerType.startsWith("mission.") ||
    triggerType.startsWith("pulse.") ||
    triggerType.startsWith("sprint.");
  const trigger = (
    isEvent ? { type: "event", eventType: triggerType } : { type: "scan", scanType: triggerType }
  ) as unknown;
  return ruleRepo.createAutomationRule({
    habitatId,
    name: overrides?.name ?? "Test Rule",
    priority: 0,
    trigger: trigger as any,
    enabled: true,
    cooldownSeconds: overrides?.cooldownSeconds ?? 0,
    maxRunsPerHour: overrides?.maxRunsPerHour ?? 100,
    actions:
      (overrides?.actions as never) ??
      ([{ type: "notify", recipients: [{ type: "assignee" }], template: "Test" }] as never),
    createdBy: "system:test",
  }, { approveEvent: true });
}

/** Create a blocked Mission fixture (one blocker + one blocked source). */
function setupBlockedMissionFixture(habitatId: string) {
  const blocker = missionRepo.createMission({
    habitatId,
    title: "Blocker",
    createdBy: "user-1",
  });
  const blocked = missionRepo.createMission({
    habitatId,
    title: "Blocked",
    createdBy: "user-1",
  });
  getDb()
    .insert(missionDependencies)
    .values({ missionId: blocked.id, dependsOnId: blocker.id })
    .run();
  return { blocker, blocked };
}

describe("automationEventService", () => {
  beforeEach(async () => {
    await initTestDb();
  });
  afterEach(() => closeDb());

  it("returns empty result for non-allowlisted event", async () => {
    const result = await ingestEvent("hab-1", { type: "unknown.event", data: {} });
    expect(result.eventType).toBe("unknown.event");
    expect(result.matched).toBe(0);
    expect(result.skipped).toBe(0);
  });

  it("returns empty when no matching enabled rules exist", async () => {
    const habitat = setupHabitat();
    const result = await ingestEvent(habitat.id, { type: "task.rejected", data: {} });
    expect(result.eventType).toBe("task.rejected");
    expect(result.matched).toBe(0);
    expect(result.skipped).toBe(0);
  });

  it("task.rejected event triggers a matching rule", async () => {
    const habitat = setupHabitat();
    const task = setupTask(habitat.id);
    createEnabledRule(habitat.id, "task.rejected");

    const result = await ingestEvent(habitat.id, {
      type: "task.rejected",
      data: { taskId: task.id, eventId: "evt-1" },
    });

    expect(result.matched).toBe(1);
    expect(result.skipped).toBe(0);
  });

  it("duplicate event within cooldown records skipped run", async () => {
    const habitat = setupHabitat();
    const task = setupTask(habitat.id);
    createEnabledRule(habitat.id, "task.rejected", { cooldownSeconds: 3600 });

    const data = { taskId: task.id, eventId: "evt-1" };

    const first = await ingestEvent(habitat.id, { type: "task.rejected", data });
    expect(first.matched).toBeGreaterThanOrEqual(1);

    const second = await ingestEvent(habitat.id, { type: "task.rejected", data });
    expect(second.skipped).toBeGreaterThanOrEqual(1);
  });

  it("skips when hourly cap is exceeded", async () => {
    const habitat = setupHabitat();
    const task1 = setupTask(habitat.id);
    const task2 = setupTask(habitat.id);
    createEnabledRule(habitat.id, "task.rejected", { maxRunsPerHour: 1 });

    const data = { taskId: task1.id, eventId: "evt-1" };

    const first = await ingestEvent(habitat.id, { type: "task.rejected", data });
    expect(first.matched).toBe(1);

    const second = await ingestEvent(habitat.id, {
      type: "task.rejected",
      data: { taskId: task2.id, eventId: "evt-2" },
    });
    expect(second.skipped).toBeGreaterThanOrEqual(1);
  });

  // Note: the CS-56 T4 cut-over scopes causal-cycle enforcement to trusted
  // `task.created` envelopes only (server-derived causal context per the
  // technical plan). Non-task.created events no longer carry causalContext
  // forward — the cycle guard lives inside the lifecycle and only sees what
  // task.created forwards. The task.created cycle/depth behavior is covered
  // comprehensively in automationEventService.test.ts.

  it("ingestion is non-throwing on bad data", async () => {
    const habitat = setupHabitat();
    createEnabledRule(habitat.id, "task.rejected");

    const result = await ingestEvent(habitat.id, { type: "task.rejected", data: null as any });
    expect(result.errors).toBeDefined();
  });

  it("event with task target resolves targetType correctly", async () => {
    const habitat = setupHabitat();
    const task = setupTask(habitat.id);
    createEnabledRule(habitat.id, "task.overdue");

    const result = await ingestEvent(habitat.id, {
      type: "task.overdue",
      data: { taskId: task.id, eventId: "evt-1" },
    });
    expect(result.matched).toBe(1);
  });

  it("mission event triggers matching rule", async () => {
    const habitat = setupHabitat();
    const mission = setupMission(habitat.id);
    createEnabledRule(habitat.id, "mission.status_changed");
    const result = await ingestEvent(habitat.id, {
      type: "mission.status_changed",
      data: { missionId: mission.id, eventId: "evt-1" },
    });
    expect(result.matched).toBe(1);
  });

  it("pulse event triggers matching rule", async () => {
    const habitat = setupHabitat();
    const pulse = setupPulse(habitat.id);
    createEnabledRule(habitat.id, "pulse.signal_posted");
    const result = await ingestEvent(habitat.id, {
      type: "pulse.signal_posted",
      data: { pulseId: pulse.id, eventId: "evt-1" },
    });
    expect(result.matched).toBe(1);
  });

  it("sprint event triggers matching rule", async () => {
    const habitat = setupHabitat();
    const sprint = setupSprint(habitat.id);
    createEnabledRule(habitat.id, "sprint.started");
    const result = await ingestEvent(habitat.id, {
      type: "sprint.started",
      data: { sprintId: sprint.id, eventId: "evt-1" },
    });
    expect(result.matched).toBe(1);
  });
});

describe("automationScanService", () => {
  beforeEach(async () => {
    await initTestDb();
  });
  afterEach(() => closeDb());

  it("returns empty when no rules match scan types", async () => {
    const habitat = setupHabitat();
    const reports = await runAllScans();
    const habitatReports = reports.filter((r) => r.habitatId === habitat.id);
    for (const r of habitatReports) {
      expect(r.rulesMatched).toBe(0);
    }
  });

  it("mission_blocked scan fires once per actually-blocked Mission", async () => {
    const habitat = setupHabitat();
    setupBlockedMissionFixture(habitat.id);
    createEnabledRule(habitat.id, "mission_blocked");
    const reports = await runAllScans();
    const r = reports.find(
      (x) => x.habitatId === habitat.id && x.scanType === "mission_blocked",
    );
    expect(r!.rulesMatched).toBe(1);
  });

  it("mission_blocked scan does NOT fire when no Mission is blocked (only done/no deps)", async () => {
    const habitat = setupHabitat();
    // Two missions, no dependency edges → no blocked candidates.
    missionRepo.createMission({ habitatId: habitat.id, title: "M1", createdBy: "user-1" });
    missionRepo.createMission({ habitatId: habitat.id, title: "M2", createdBy: "user-1" });
    createEnabledRule(habitat.id, "mission_blocked");
    const reports = await runAllScans();
    const r = reports.find(
      (x) => x.habitatId === habitat.id && x.scanType === "mission_blocked",
    );
    expect(r).toBeDefined();
    expect(r!.rulesMatched).toBe(0);
  });

  it("agent_silent scan fires once per silent Agent with Habitat-scoped active work", async () => {
    const habitat = setupHabitat();
    // Create agent, claim a Task in a Habitat-owned Mission, then backdate
    // the agent's heartbeat to simulate staleness.
    const agent = agentRepo.createAgent({
      name: "silent-agent",
      type: "claude-code",
      domain: "backend",
    }).agent;
    const mission = setupMission(habitat.id);
    const task = taskRepo.createTask({
      missionId: mission.id,
      title: "Active task",
      createdBy: "user-1",
    });
    taskRepo.claimTask(task.id, agent.id);
    agentRepo.updateAgent(agent.id, {
      status: "working",
    });
    // Force heartbeat older than default 15-min threshold.
    const staleHeartbeat = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    getDb()
      .update(agents)
      .set({ lastHeartbeat: staleHeartbeat })
      .where(eq(agents.id, agent.id))
      .run();

    createEnabledRule(habitat.id, "agent_silent");
    const reports = await runAllScans();
    const r = reports.find(
      (x) => x.habitatId === habitat.id && x.scanType === "agent_silent",
    );
    expect(r!.rulesMatched).toBe(1);
  });

  it("evidence_gap_open scan fires once per active Habitat-scoped gap", async () => {
    const habitat = setupHabitat();
    const mission = setupMission(habitat.id);
    const task = taskRepo.createTask({
      missionId: mission.id,
      title: "Task with gap",
      createdBy: "user-1",
    });
    codeEvidenceGapRepo.create({
      targetType: "task",
      targetId: task.id,
      reasonCode: "no_link",
      reportedByType: "system",
      reportedById: "test",
    });

    createEnabledRule(habitat.id, "evidence_gap_open");
    const reports = await runAllScans();
    const r = reports.find(
      (x) => x.habitatId === habitat.id && x.scanType === "evidence_gap_open",
    );
    expect(r!.rulesMatched).toBe(1);
  });

  it("sprint_ending scan runs for an active Sprint in its final day", async () => {
    const habitat = setupHabitat();
    const sprint = sprintRepo.create(habitat.id, {
      name: "Active Sprint",
      startDate: new Date(Date.now() - 86400_000).toISOString(),
      endDate: new Date(Date.now() + 12 * 3600_000).toISOString(),
      createdBy: "user-1",
    });
    sprintService.startSprint(sprint.id);
    createEnabledRule(habitat.id, "sprint_ending");
    const reports = await runAllScans();
    const r = reports.find(
      (x) => x.habitatId === habitat.id && x.scanType === "sprint_ending",
    );
    expect(r).toBeDefined();
    expect(r!.rulesMatched).toBeGreaterThanOrEqual(1);
  });

  it("scan events use deterministic per-candidate trigger_event_id", async () => {
    const habitat = setupHabitat();
    const { blocked } = setupBlockedMissionFixture(habitat.id);
    createEnabledRule(habitat.id, "mission_blocked");
    await runAllScans();
    const { runs } = runRepo.listRunsByHabitat(habitat.id, { limit: 5 });
    expect(runs.length).toBeGreaterThan(0);
    // Deterministic by scan type + candidate identity + habitat.
    expect(runs[0].triggerEventId).toBe(`scan:mission_blocked:${blocked.id}:${habitat.id}`);
  });

  it("disabled rules are not triggered by scans", async () => {
    const habitat = setupHabitat();
    setupBlockedMissionFixture(habitat.id);
    ruleRepo.createAutomationRule({
      habitatId: habitat.id,
      name: "Disabled Rule",
      priority: 0,
      trigger: { type: "scan", scanType: "mission_blocked" } as any,
      enabled: false,
      actions: [{ type: "notify", recipients: [{ type: "assignee" }], template: "Test" }],
      createdBy: "system:test",
    });
    const reports = await runAllScans();
    const r = reports.find(
      (x) => x.habitatId === habitat.id && x.scanType === "mission_blocked",
    );
    // Disabled rules produce no matches.
    expect(r!.rulesMatched).toBe(0);
  });

  it("scan respects cooldown", async () => {
    const habitat = setupHabitat();
    setupBlockedMissionFixture(habitat.id);
    createEnabledRule(habitat.id, "mission_blocked", {
      cooldownSeconds: 3600,
      // mission scans carry no task context, so the notify recipient must not
      // be task-scoped (an assignee recipient now fails MISSING_CONTEXT_TARGET)
      actions: [{ type: "notify", recipients: [], template: "Test" }],
    });
    await runAllScans();
    const second = await runAllScans();
    const r = second.find(
      (x) => x.habitatId === habitat.id && x.scanType === "mission_blocked",
    );
    // With cooldown active, the second pass returns a skipped row but no
    // matched attempt.
    expect(r!.rulesMatched).toBe(0);
    expect(r!.rulesSkipped).toBeGreaterThanOrEqual(1);
  });
});

/**
 * The `sprint_ending` window: an active Sprint is only a candidate in
 * `[end - 24h, end)`. `Date` is frozen (timers are left real) so every
 * boundary is exact, and the stored-date contract is pinned independently of
 * the host timezone.
 */
describe("sprint_ending scan window", () => {
  const NOW = new Date("2026-06-15T12:00:00.000Z");
  const HOUR_MS = 60 * 60 * 1000;
  const EVENT_ONLY = {
    actions: [{ type: "notify", recipients: [] as unknown[], template: "Test" }],
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    await initTestDb();
  });
  afterEach(() => {
    vi.useRealTimers();
    closeDb();
  });

  function seedSprint(habitatId: string, endDate: string, status: "planning" | "active") {
    const sprint = sprintRepo.create(habitatId, {
      name: "Windowed Sprint",
      startDate: new Date(NOW.getTime() - 7 * 24 * HOUR_MS).toISOString(),
      endDate,
      createdBy: "user-1",
    });
    if (status === "active") sprintService.startSprint(sprint.id);
    return sprintRepo.getById(sprint.id)!;
  }

  function sprintRuns(habitatId: string) {
    const { runs } = runRepo.listRunsByHabitat(habitatId, { limit: 50 });
    return runs.filter((run) => run.triggerEventId?.startsWith("scan:sprint_ending:"));
  }

  /**
   * Runs `fn` with the host zone pinned so an offsetless reading differs from
   * UTC even on a UTC worker; otherwise the contract tests below cannot tell
   * the two apart.
   */
  async function withHostZone<T>(timeZone: string, fn: () => Promise<T>): Promise<T> {
    vi.stubEnv("TZ", timeZone);
    try {
      return await fn();
    } finally {
      vi.unstubAllEnvs();
    }
  }

  async function runWindow(offsetMs: number) {
    const habitat = setupHabitat();
    seedSprint(habitat.id, new Date(NOW.getTime() + offsetMs).toISOString(), "active");
    createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);
    const reports = await runAllScans();
    return {
      habitatId: habitat.id,
      runs: sprintRuns(habitat.id),
      report: reports.find(
        (r) => r.habitatId === habitat.id && r.scanType === "sprint_ending",
      ),
    };
  }

  it("runs a normal pass when the active Sprint ends inside the final day", async () => {
    const habitat = setupHabitat();
    const sprint = seedSprint(
      habitat.id,
      new Date(NOW.getTime() + 12 * HOUR_MS).toISOString(),
      "active",
    );
    createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

    const reports = await runAllScans();
    const report = reports.find(
      (r) => r.habitatId === habitat.id && r.scanType === "sprint_ending",
    );

    expect(report).toBeDefined();
    expect(report!.rulesMatched).toBe(1);
    expect(sprintRuns(habitat.id)).toHaveLength(1);
    expect(sprintRuns(habitat.id)[0].triggerEventId).toBe(
      `scan:sprint_ending:${sprint.id}:${habitat.id}`,
    );
  });

  it("does not run just outside the lower bound", async () => {
    const out = await runWindow(24 * HOUR_MS + 1);
    expect(out.runs).toHaveLength(0);
    expect(out.report).toBeUndefined();
  });

  it("runs exactly at the inclusive lower bound", async () => {
    const out = await runWindow(24 * HOUR_MS);
    expect(out.runs).toHaveLength(1);
    expect(out.report!.rulesMatched).toBe(1);
  });

  it("runs inside the window one millisecond before the end", async () => {
    const out = await runWindow(1);
    expect(out.runs).toHaveLength(1);
  });

  it("does not run exactly at the end (upper bound exclusive)", async () => {
    const out = await runWindow(0);
    expect(out.runs).toHaveLength(0);
  });

  it("does not run an overdue Sprint", async () => {
    const out = await runWindow(-HOUR_MS);
    expect(out.runs).toHaveLength(0);
  });

  it("reads a date-only end as UTC", async () => {
    // 23:00 UTC the day before a date-only end is inside the window only when
    // the date is read as UTC; a host-offset reading would already be overdue.
    vi.setSystemTime(new Date("2026-06-15T23:00:00.000Z"));
    const habitat = setupHabitat();
    seedSprint(habitat.id, "2026-06-16", "active");
    createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

    await runAllScans();

    expect(sprintRuns(habitat.id)).toHaveLength(1);
    expect(storedDeadlineEpochMs("2026-06-16")).toBe(Date.UTC(2026, 5, 16));
  });

  it("reads a datetime without an offset as UTC", async () => {
    await withHostZone("Asia/Kolkata", async () => {
      // Kolkata reads this offsetless datetime as 2026-06-15T23:30Z, which is
      // already overdue at 00:30Z; only the UTC reading stays in the window.
      vi.setSystemTime(new Date("2026-06-16T00:30:00.000Z"));
      const habitat = setupHabitat();
      seedSprint(habitat.id, "2026-06-16T05:00:00", "active");
      createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

      await runAllScans();

      expect(sprintRuns(habitat.id)).toHaveLength(1);
      expect(storedDeadlineEpochMs("2026-06-16T05:00:00")).toBe(Date.UTC(2026, 5, 16, 5));
    });
  });

  it("reads a non-ISO offsetless date as UTC", async () => {
    await withHostZone("Asia/Kolkata", async () => {
      // Kolkata midnight is 2026-06-15T18:30Z, so only the UTC reading keeps
      // this end inside the window at 23:00Z; a local reading is overdue.
      vi.setSystemTime(new Date("2026-06-15T23:00:00.000Z"));
      const habitat = setupHabitat();
      seedSprint(habitat.id, "June 16, 2026", "active");
      createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

      await runAllScans();

      expect(sprintRuns(habitat.id)).toHaveLength(1);
    });
  });

  it("keeps the instant of a non-ISO value with an explicit offset", async () => {
    const habitat = setupHabitat();
    // RFC 2822 text with GMT: 2026-06-16T00:00Z, inside the window.
    seedSprint(habitat.id, "Tue, 16 Jun 2026 00:00:00 GMT", "active");
    createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

    await runAllScans();

    expect(sprintRuns(habitat.id)).toHaveLength(1);
  });

  it("keeps the offset before a Date.toString zone comment", async () => {
    // End is 2026-06-15T18:30Z, overdue at 22:00Z. A comment-blind read would
    // drop the offset, treat the value as 00:00Z, and fire the rule.
    vi.setSystemTime(new Date("2026-06-15T22:00:00.000Z"));
    const habitat = setupHabitat();
    seedSprint(habitat.id, "Tue Jun 16 2026 00:00:00 GMT+0530 (India Standard Time)", "active");
    createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

    await runAllScans();

    expect(sprintRuns(habitat.id)).toHaveLength(0);
  });

  it("keeps a named zone before a trailing zone comment", async () => {
    // End is 2026-06-16T05:00Z, inside the window at 02:00Z. A comment-blind
    // read would treat it as 00:00Z, already overdue.
    vi.setSystemTime(new Date("2026-06-16T02:00:00.000Z"));
    const habitat = setupHabitat();
    seedSprint(habitat.id, "Tue, 16 Jun 2026 00:00:00 EST (Eastern Standard Time)", "active");
    createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

    await runAllScans();

    expect(sprintRuns(habitat.id)).toHaveLength(1);
  });

  it("keeps the offset before a nested trailing comment", async () => {
    // Balanced comment removal keeps the offset readable even when the zone
    // comment itself contains parentheses.
    vi.setSystemTime(new Date("2026-06-15T22:00:00.000Z"));
    const habitat = setupHabitat();
    seedSprint(
      habitat.id,
      "Tue Jun 16 2026 00:00:00 GMT+0530 (India Standard Time (IST))",
      "active",
    );
    createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

    await runAllScans();

    expect(sprintRuns(habitat.id)).toHaveLength(0);
  });

  it("reads an offsetless value with a zone comment as UTC", async () => {
    await withHostZone("Asia/Kolkata", async () => {
      // A comment names a zone but is not an explicit offset: the value is
      // 00:00Z, inside at 23:00Z the previous day, while a local reading
      // would already be overdue.
      vi.setSystemTime(new Date("2026-06-15T23:00:00.000Z"));
      const habitat = setupHabitat();
      seedSprint(habitat.id, "Tue Jun 16 2026 00:00:00 (India Standard Time)", "active");
      createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

      await runAllScans();

      expect(sprintRuns(habitat.id)).toHaveLength(1);
    });
  });

  it("reads a dashed date with a trailing year as UTC", async () => {
    await withHostZone("Asia/Kolkata", async () => {
      // The trailing `-2026` is a year, not a UTC offset: 00:00Z is inside at
      // 23:00Z the previous day, while a local reading would be overdue.
      vi.setSystemTime(new Date("2026-06-15T23:00:00.000Z"));
      const habitat = setupHabitat();
      seedSprint(habitat.id, "06-16-2026", "active");
      createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

      await runAllScans();

      expect(sprintRuns(habitat.id)).toHaveLength(1);
    });
  });

  it.each(["10:00 06-16-2026", "10:00 2026-06-16", "10:00 06/16-2026", "2026-06-16t10:00:00"])(
    "reads a legacy date as UTC (%s)",
    async (endDate) => {
      await withHostZone("Asia/Kolkata", async () => {
        vi.setSystemTime(new Date("2026-06-16T09:00:00.000Z"));
        const habitat = setupHabitat();
        seedSprint(habitat.id, endDate, "active");
        createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

        await runAllScans();

        expect(sprintRuns(habitat.id)).toHaveLength(1);
      });
    },
  );

  it.each([
    ["GMT-5", "16:59", 1],
    ["GMT+5:30", "06:30", 0],
  ])("uses the named numeric offset at the ending cutoff (%s)", async (zone, now, expectedRuns) => {
    vi.setSystemTime(new Date(`2026-06-16T${now}:00.000Z`));
    const habitat = setupHabitat();
    seedSprint(habitat.id, `Tue Jun 16 2026 12:00:00 ${zone}`, "active");
    createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

    await runAllScans();

    expect(sprintRuns(habitat.id)).toHaveLength(expectedRuns);
  });

  it("keeps a standalone numeric offset after a time-first date", async () => {
    await withHostZone("Asia/Kolkata", async () => {
      // 10:00-0500 is 15:00Z, so it is still ending at 14:00Z.
      vi.setSystemTime(new Date("2026-06-16T14:00:00.000Z"));
      const habitat = setupHabitat();
      seedSprint(habitat.id, "10:00 06-16-2026 -0500", "active");
      createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

      await runAllScans();

      expect(sprintRuns(habitat.id)).toHaveLength(1);
    });
  });

  it("keeps a numeric offset that follows a time component", async () => {
    await withHostZone("Asia/Kolkata", async () => {
      // The offset yields 2026-06-16T05:30Z, inside the window at 04:00Z.
      // Dropping it yields 00:00Z (or 18:30Z in the host zone), outside.
      vi.setSystemTime(new Date("2026-06-16T04:00:00.000Z"));
      const habitat = setupHabitat();
      seedSprint(habitat.id, "Tue Jun 16 2026 00:00:00 -0530", "active");
      createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

      await runAllScans();

      expect(sprintRuns(habitat.id)).toHaveLength(1);
    });
  });

  it("keeps an hour-only offset that follows a time component", async () => {
    await withHostZone("Asia/Kolkata", async () => {
      // +05 makes the end 2026-06-15T19:00Z, inside the window at 20:00Z the
      // previous day. Dropping the offset reads 2026-06-16T00:00Z, whose
      // window has not opened yet, and an unreadable value has no window, so
      // both alternatives yield zero runs.
      vi.setSystemTime(new Date("2026-06-14T20:00:00.000Z"));
      const habitat = setupHabitat();
      seedSprint(habitat.id, "Tue Jun 16 2026 00:00:00 +05", "active");
      createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

      await runAllScans();

      expect(sprintRuns(habitat.id)).toHaveLength(1);
    });
  });

  it("keeps the instant of a named US zone", async () => {
    const habitat = setupHabitat();
    // RFC 2822 with EST: 2026-06-16T05:00Z, inside the window.
    seedSprint(habitat.id, "Tue, 16 Jun 2026 00:00:00 EST", "active");
    createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

    await runAllScans();

    expect(sprintRuns(habitat.id)).toHaveLength(1);
  });

  it("keeps the instant of a named daylight zone", async () => {
    const habitat = setupHabitat();
    // RFC 2822 with PDT: 2026-06-16T07:00Z, inside the window.
    seedSprint(habitat.id, "Tue, 16 Jun 2026 00:00:00 PDT", "active");
    createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

    await runAllScans();

    expect(sprintRuns(habitat.id)).toHaveLength(1);
  });

  it("keeps the instant of an explicit offset", async () => {
    const habitat = setupHabitat();
    // 18:00+05:30 is 12:30Z — half an hour after NOW, inside the window.
    seedSprint(habitat.id, "2026-06-15T18:00:00+05:30", "active");
    createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

    await runAllScans();

    expect(sprintRuns(habitat.id)).toHaveLength(1);
  });

  it("keeps the instant of a compact offset", async () => {
    const habitat = setupHabitat();
    seedSprint(habitat.id, "2026-06-15T18:00:00+0530", "active");
    createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

    await runAllScans();

    expect(sprintRuns(habitat.id)).toHaveLength(1);
  });

  it("ignores an active Sprint with an unreadable end", async () => {
    const habitat = setupHabitat();
    seedSprint(habitat.id, "not-a-date", "active");
    createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

    const reports = await runAllScans();

    expect(sprintRuns(habitat.id)).toHaveLength(0);
    expect(
      reports.find((r) => r.habitatId === habitat.id && r.scanType === "sprint_ending"),
    ).toBeUndefined();
  });

  it("preserves the planning control", async () => {
    const habitat = setupHabitat();
    seedSprint(
      habitat.id,
      new Date(NOW.getTime() + 12 * HOUR_MS).toISOString(),
      "planning",
    );
    createEnabledRule(habitat.id, "sprint_ending", EVENT_ONLY);

    await runAllScans();

    expect(sprintRuns(habitat.id)).toHaveLength(0);
  });

  it("keeps cooldown semantics inside the window", async () => {
    const habitat = setupHabitat();
    seedSprint(
      habitat.id,
      new Date(NOW.getTime() + 12 * HOUR_MS).toISOString(),
      "active",
    );
    createEnabledRule(habitat.id, "sprint_ending", {
      ...EVENT_ONLY,
      cooldownSeconds: 3600,
    });

    await runAllScans();
    const second = await runAllScans();
    const report = second.find(
      (r) => r.habitatId === habitat.id && r.scanType === "sprint_ending",
    );

    expect(report!.rulesMatched).toBe(0);
    expect(report!.rulesSkipped).toBeGreaterThanOrEqual(1);
    // The cooldown pass records a skipped run; only the first pass executed.
    const runs = sprintRuns(habitat.id);
    expect(runs.filter((run) => run.status === "succeeded")).toHaveLength(1);
    expect(runs.some((run) => run.status === "skipped")).toBe(true);
  });
});
