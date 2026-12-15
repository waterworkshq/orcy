import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { v4 as uuid } from "uuid";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { missionEvents, taskEvents } from "../db/schema/index.js";
import * as agentRepo from "../repositories/agent.js";
import * as columnRepo from "../repositories/column.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as taskService from "../services/tasks/index.js";
import { MS_PER_DAY } from "../services/analyticsDate.js";
import { updateTaskFixtureForTests } from "./helpers/taskFixtures.js";

const NOW_MS = Date.parse("2026-06-15T12:00:00.000Z");
const NOW_ISO = new Date(NOW_MS).toISOString();
const WEEK_AGO_MS = NOW_MS - 7 * MS_PER_DAY;
const MONTH_AGO_MS = NOW_MS - 30 * MS_PER_DAY;

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function insertTaskEventsBatch(
  rows: Array<{
    taskId: string;
    action: (typeof taskEvents.$inferInsert)["action"];
    timestamp: string;
    actorId?: string;
    actorType?: (typeof taskEvents.$inferInsert)["actorType"];
  }>,
) {
  const db = getDb();
  const values = rows.map((row) => ({
    id: uuid(),
    taskId: row.taskId,
    actorType: row.actorType ?? ("agent" as const),
    actorId: row.actorId ?? "agent-seed",
    action: row.action,
    metadata: {},
    timestamp: row.timestamp,
  }));
  for (let i = 0; i < values.length; i += 200) {
    db.insert(taskEvents).values(values.slice(i, i + 200)).run();
  }
}

function insertMissionEventsBatch(
  rows: Array<{
    missionId: string;
    action: (typeof missionEvents.$inferInsert)["action"];
    timestamp: string;
    actorId?: string;
    actorType?: (typeof missionEvents.$inferInsert)["actorType"];
    fromStatus?: (typeof missionEvents.$inferInsert)["fromStatus"];
    toStatus?: (typeof missionEvents.$inferInsert)["toStatus"];
  }>,
) {
  const db = getDb();
  const values = rows.map((row) => ({
    id: uuid(),
    missionId: row.missionId,
    actorType: row.actorType ?? ("agent" as const),
    actorId: row.actorId ?? "agent-seed",
    action: row.action,
    fromStatus: row.fromStatus ?? null,
    toStatus: row.toStatus ?? null,
    metadata: {},
    timestamp: row.timestamp,
  }));
  for (let i = 0; i < values.length; i += 200) {
    db.insert(missionEvents).values(values.slice(i, i + 200)).run();
  }
}

describe("Habitat summary complete period counts", () => {
  let app: HttpRuntimeHandle;
  let apiKey: string;
  let agentId: string;

  beforeEach(async () => {
    await initTestDb();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW_MS);

    app = await createHttpApplication({ logger: false });
    await app.installPluginRoutes([]);
    await app.finalize();

    const createdAgent = agentRepo.createAgent({
      name: "summary-verifier",
      type: "claude-code",
      domain: "backend",
      capabilities: [],
    });
    apiKey = createdAgent.plainApiKey;
    agentId = createdAgent.agent.id;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app?.close();
    closeDb();
  });

  function createHabitatWorkspace(name: string) {
    const habitat = habitatRepo.createHabitat({ name, description: `${name} desc` });
    const todoCol = columnRepo.createColumn({
      habitatId: habitat.id,
      name: "Todo",
      order: 0,
      requiresClaim: false,
      isTerminal: false,
    });
    const doneCol = columnRepo.createColumn({
      habitatId: habitat.id,
      name: "Done",
      order: 1,
      requiresClaim: false,
      isTerminal: true,
    });
    return { habitat, todoCol, doneCol };
  }

  async function fetchSummary(habitatId: string, query = "") {
    const res = await app.inject({
      method: "GET",
      url: `/api/habitats/${habitatId}/summary${query}`,
      headers: { "x-agent-api-key": apiKey },
    });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.body);
  }

  it("enforces authentication and 404 on missing habitat", async () => {
    const { habitat } = createHabitatWorkspace("Auth Check");

    const anon = await app.inject({
      method: "GET",
      url: `/api/habitats/${habitat.id}/summary`,
    });
    expect(anon.statusCode).toBe(401);

    const missing = await app.inject({
      method: "GET",
      url: `/api/habitats/00000000-0000-4000-8000-000000000000/summary`,
      headers: { "x-agent-api-key": apiKey },
    });
    expect(missing.statusCode).toBe(404);
  });

  it("below-cap control: counts mixed qualifying actions, exact end-exclusive boundaries, cycle time, and excludes other habitats", async () => {
    const target = createHabitatWorkspace("Target Below Cap");
    const other = createHabitatWorkspace("Other Habitat");

    const mRecent = missionRepo.createMission({
      habitatId: target.habitat.id,
      columnId: target.doneCol.id,
      title: "Recent Mission",
      priority: "high",
      createdBy: "human-1",
    });
    missionRepo.updateMission(mRecent.id, { status: "done" });
    const mOlder = missionRepo.createMission({
      habitatId: target.habitat.id,
      columnId: target.todoCol.id,
      title: "Older Mission",
      priority: "medium",
      createdBy: "human-1",
    });
    missionRepo.updateMission(mOlder.id, { status: "in_progress" });
    const otherMission = missionRepo.createMission({
      habitatId: other.habitat.id,
      columnId: other.doneCol.id,
      title: "Other Mission",
      priority: "low",
      createdBy: "human-1",
    });
    missionRepo.updateMission(otherMission.id, { status: "done" });

    const tRecentDone = taskRepo.createTask({
      missionId: mRecent.id,
      title: "Recent Done",
      priority: "high",
      createdBy: "human-1",
    });
    updateTaskFixtureForTests(tRecentDone.id, {
      status: "done",
      claimedAt: isoAt(NOW_MS - 90 * 60_000),
      completedAt: isoAt(NOW_MS - 30 * 60_000),
    });

    const tOlderApproved = taskRepo.createTask({
      missionId: mOlder.id,
      title: "Older Approved",
      priority: "medium",
      createdBy: "human-1",
    });
    updateTaskFixtureForTests(tOlderApproved.id, {
      status: "approved",
      claimedAt: isoAt(MONTH_AGO_MS + 10 * 60_000),
      completedAt: isoAt(MONTH_AGO_MS + 130 * 60_000),
    });

    const otherTask = taskRepo.createTask({
      missionId: otherMission.id,
      title: "Other Task",
      priority: "low",
      createdBy: "human-1",
    });

    insertTaskEventsBatch([
      // Outside window (too old and exact upper boundary NOW)
      { taskId: tOlderApproved.id, action: "completed", timestamp: isoAt(MONTH_AGO_MS - 1), actorId: agentId },
      { taskId: tRecentDone.id, action: "completed", timestamp: NOW_ISO, actorId: agentId },
      // Earlier this month: exact from, interior, exact to - 1ms
      { taskId: tOlderApproved.id, action: "approved", timestamp: isoAt(MONTH_AGO_MS), actorId: agentId },
      { taskId: tOlderApproved.id, action: "created", timestamp: isoAt(MONTH_AGO_MS + 5_000), actorId: agentId },
      { taskId: tOlderApproved.id, action: "rejected", timestamp: isoAt(WEEK_AGO_MS - 1), actorId: agentId },
      { taskId: tOlderApproved.id, action: "claimed", timestamp: isoAt(MONTH_AGO_MS + 1_000), actorId: agentId },
      // Last 7 days: exact from (WEEK_AGO_MS), interior completed + approved
      { taskId: tRecentDone.id, action: "created", timestamp: isoAt(WEEK_AGO_MS), actorId: agentId },
      { taskId: tRecentDone.id, action: "completed", timestamp: isoAt(NOW_MS - 60_000), actorId: agentId },
      { taskId: tRecentDone.id, action: "approved", timestamp: isoAt(NOW_MS - 30_000), actorId: agentId },
      // Other habitat noise in both buckets
      { taskId: otherTask.id, action: "completed", timestamp: isoAt(MONTH_AGO_MS + 2_000), actorId: agentId },
      { taskId: otherTask.id, action: "created", timestamp: isoAt(NOW_MS - 10_000), actorId: agentId },
      { taskId: otherTask.id, action: "rejected", timestamp: isoAt(NOW_MS - 5_000), actorId: agentId },
    ]);

    insertMissionEventsBatch([
      { missionId: mOlder.id, action: "completed", timestamp: isoAt(MONTH_AGO_MS - 1), actorId: agentId },
      { missionId: mRecent.id, action: "completed", timestamp: NOW_ISO, actorId: agentId },
      { missionId: mOlder.id, action: "created", timestamp: isoAt(MONTH_AGO_MS), actorId: agentId },
      { missionId: mOlder.id, action: "completed", timestamp: isoAt(WEEK_AGO_MS - 1), actorId: agentId },
      { missionId: mRecent.id, action: "created", timestamp: isoAt(WEEK_AGO_MS), actorId: agentId },
      { missionId: mRecent.id, action: "completed", timestamp: isoAt(NOW_MS - 15_000), actorId: agentId },
      { missionId: otherMission.id, action: "completed", timestamp: isoAt(NOW_MS - 12_000), actorId: agentId },
      { missionId: otherMission.id, action: "created", timestamp: isoAt(MONTH_AGO_MS + 12_000), actorId: agentId },
    ]);

    const summary = await fetchSummary(target.habitat.id, "?since=30d&maxTasks=10");

    expect(summary.habitat).toEqual({
      name: "Target Below Cap",
      description: "Target Below Cap desc",
      columns: [
        { name: "Todo", missionCount: 1, isTerminal: false },
        { name: "Done", missionCount: 1, isTerminal: true },
      ],
      totalMissions: 2,
    });
    expect(summary.snapshot.missionsByStatus).toEqual({ done: 1, in_progress: 1 });
    expect(summary.snapshot.tasksByStatus).toEqual({ done: 1, approved: 1 });
    expect(summary.recentActivity.map((p: any) => p.period)).toEqual([
      "last_7_days",
      "earlier_this_month",
    ]);

    const [last7, earlier] = summary.recentActivity;
    expect(last7.from).toBe(isoAt(WEEK_AGO_MS));
    expect(last7.to).toBe(NOW_ISO);
    expect(last7.metrics).toEqual({
      missionsCompleted: 1,
      missionsCreated: 1,
      tasksCompleted: 2, // completed + approved
      tasksCreated: 1,
      tasksRejected: 0,
      avgCycleTimeMinutes: 60,
    });

    expect(earlier.from).toBe(isoAt(MONTH_AGO_MS));
    expect(earlier.to).toBe(isoAt(WEEK_AGO_MS));
    expect(earlier.metrics).toEqual({
      missionsCompleted: 1,
      missionsCreated: 1,
      tasksCompleted: 1, // approved
      tasksCreated: 1,
      tasksRejected: 1,
      avgCycleTimeMinutes: 120,
    });

    expect(summary.digest).toContain("## Activity: Last 7 Days");
    expect(summary.digest).toContain("## Activity: Earlier This Month");
  });

  it("counts each Mission completion transition across lifecycle, legacy, reopen, and period boundaries", async () => {
    vi.setSystemTime(NOW_MS - 60_000);
    const { habitat, todoCol } = createHabitatWorkspace("Completion Transitions");
    const mission = missionRepo.createMission({
      habitatId: habitat.id,
      columnId: todoCol.id,
      title: "Lifecycle Mission",
      createdBy: "human-1",
    });
    const task = taskRepo.createTask({ missionId: mission.id, title: "Finish", createdBy: "human-1" });
    expect(taskService.claimTask(task.id, agentId).success).toBe(true);
    expect(taskService.startTask(task.id, agentId)).not.toBeNull();
    expect(taskService.submitTask(task.id, agentId, "done", []).task?.status).toBe("submitted");
    expect(taskService.completeTask(task.id, agentId, undefined, undefined, true).task?.status).toBe("done");

    insertMissionEventsBatch([
      { missionId: mission.id, action: "moved", timestamp: isoAt(WEEK_AGO_MS + 3_000), actorId: agentId },
      { missionId: mission.id, action: "status_changed", fromStatus: "in_progress", toStatus: "review", timestamp: isoAt(WEEK_AGO_MS + 4_000), actorId: agentId },
      { missionId: mission.id, action: "status_changed", fromStatus: "done", toStatus: "done", timestamp: isoAt(WEEK_AGO_MS + 5_000), actorId: agentId },
      { missionId: mission.id, action: "status_changed", fromStatus: "done", toStatus: "in_progress", timestamp: isoAt(WEEK_AGO_MS + 1_000), actorId: agentId },
      { missionId: mission.id, action: "status_changed", fromStatus: "in_progress", toStatus: "done", timestamp: isoAt(WEEK_AGO_MS + 2_000), actorId: agentId },
      { missionId: mission.id, action: "status_changed", fromStatus: "not_started", toStatus: "done", timestamp: isoAt(WEEK_AGO_MS), actorId: agentId },
      { missionId: mission.id, action: "status_changed", toStatus: "done", timestamp: isoAt(WEEK_AGO_MS + 500), actorId: agentId },
      { missionId: mission.id, action: "status_changed", fromStatus: "in_progress", toStatus: "done", timestamp: NOW_ISO, actorId: agentId },
      { missionId: mission.id, action: "completed", timestamp: isoAt(MONTH_AGO_MS + 1_000), actorId: agentId },
      { missionId: mission.id, action: "status_changed", fromStatus: "not_started", toStatus: "done", timestamp: isoAt(MONTH_AGO_MS), actorId: agentId },
      { missionId: mission.id, action: "status_changed", fromStatus: "done", toStatus: "in_progress", timestamp: isoAt(MONTH_AGO_MS + 2_000), actorId: agentId },
      { missionId: mission.id, action: "status_changed", fromStatus: "in_progress", toStatus: "done", timestamp: isoAt(MONTH_AGO_MS + 3_000), actorId: agentId },
    ]);

    vi.setSystemTime(NOW_MS);
    const withDigest = await fetchSummary(habitat.id, "?since=30d");
    const [last7, earlier] = withDigest.recentActivity;
    expect(last7.metrics).toMatchObject({ missionsCompleted: 4, missionsCreated: 0 });
    expect(earlier.metrics).toMatchObject({ missionsCompleted: 3, missionsCreated: 0 });
    expect(withDigest.digest).toContain("Missions completed: 4 |");

    const withoutDigest = await fetchSummary(habitat.id, "?since=30d&includeDigest=false");
    expect(withoutDigest.recentActivity.map((p: any) => p.metrics.missionsCompleted)).toEqual([4, 3]);
  });

  it("preserves period labels and end-exclusive boundaries for 24h, 7d, and all", async () => {
    const { habitat, todoCol } = createHabitatWorkspace("All Intervals");
    const mission = missionRepo.createMission({
      habitatId: habitat.id,
      columnId: todoCol.id,
      title: "Boundary Mission",
      createdBy: "human-1",
    });
    const task = taskRepo.createTask({
      missionId: mission.id,
      title: "Boundary Task",
      createdBy: "human-1",
    });

    const todayStartMs = new Date(
      new Date(NOW_MS).getFullYear(),
      new Date(NOW_MS).getMonth(),
      new Date(NOW_MS).getDate(),
    ).getTime();
    const yesterdayStartMs = todayStartMs - MS_PER_DAY;

    insertTaskEventsBatch([
      { taskId: task.id, action: "created", timestamp: isoAt(todayStartMs), actorId: agentId },
      { taskId: task.id, action: "completed", timestamp: isoAt(yesterdayStartMs), actorId: agentId },
      { taskId: task.id, action: "rejected", timestamp: isoAt(WEEK_AGO_MS), actorId: agentId },
      { taskId: task.id, action: "approved", timestamp: isoAt(MONTH_AGO_MS - 10_000), actorId: agentId },
    ]);

    const s24 = await fetchSummary(habitat.id, "?since=24h");
    expect(s24.recentActivity.map((p: any) => p.period)).toEqual(["last_24h"]);
    expect(s24.recentActivity[0].metrics.tasksCreated).toBe(1);

    const s7 = await fetchSummary(habitat.id, "?since=7d");
    expect(s7.recentActivity.map((p: any) => p.period)).toEqual([
      "today",
      "yesterday",
      "earlier_this_week",
    ]);
    expect(s7.recentActivity[0].metrics.tasksCreated).toBe(1);
    expect(s7.recentActivity[1].metrics.tasksCompleted).toBe(1);
    expect(s7.recentActivity[2].metrics.tasksRejected).toBe(1);

    const sAll = await fetchSummary(habitat.id, "?since=all");
    expect(sAll.recentActivity.map((p: any) => p.period)).toEqual([
      "last_7_days",
      "last_30_days",
      "older",
    ]);
    expect(sAll.recentActivity[2].from).toBe("2000-01-01T00:00:00.000Z");
    expect(sAll.recentActivity[2].metrics.tasksCompleted).toBe(1);
  });

  it("counts older and newer qualifying task events past 500 mixed-action events while keeping narratives bounded", async () => {
    const target = createHabitatWorkspace("Task Cap Crossing");
    const other = createHabitatWorkspace("Other Task Cap Noise");

    const missions = Array.from({ length: 8 }, (_, idx) => {
      const m = missionRepo.createMission({
        habitatId: target.habitat.id,
        columnId: idx === 0 ? target.doneCol.id : target.todoCol.id,
        title: `Mission ${idx}`,
        createdBy: "human-1",
      });
      missionRepo.updateMission(m.id, { status: idx === 0 ? "done" : "in_progress" });
      return m;
    });
    const tasks = missions.map((m, idx) =>
      taskRepo.createTask({
        missionId: m.id,
        title: `Task ${idx}`,
        createdBy: "human-1",
      }),
    );
    updateTaskFixtureForTests(tasks[0].id, {
      status: "done",
      claimedAt: isoAt(NOW_MS - 100 * 60_000),
      completedAt: isoAt(NOW_MS - 55 * 60_000),
    });

    const otherMission = missionRepo.createMission({
      habitatId: other.habitat.id,
      columnId: other.todoCol.id,
      title: "Other Mission",
      createdBy: "human-1",
    });
    const otherTask = taskRepo.createTask({
      missionId: otherMission.id,
      title: "Other Task",
      createdBy: "human-1",
    });

    const taskBatch: Parameters<typeof insertTaskEventsBatch>[0] = [];
    // Older in-window rows (1 completed at exact from, 1 approved before weekAgo) + 1 out-of-window
    taskBatch.push(
      { taskId: tasks[7].id, action: "completed", timestamp: isoAt(MONTH_AGO_MS - 1), actorId: agentId },
      { taskId: tasks[7].id, action: "completed", timestamp: isoAt(MONTH_AGO_MS), actorId: agentId },
      { taskId: tasks[7].id, action: "approved", timestamp: isoAt(WEEK_AGO_MS - 1), actorId: agentId },
      { taskId: tasks[7].id, action: "rejected", timestamp: isoAt(MONTH_AGO_MS + 5_000), actorId: agentId },
    );

    // 520 newer mixed-action task events inside last_7_days
    for (let i = 0; i < 200; i++) {
      taskBatch.push({ taskId: tasks[i % 6].id, action: "claimed", timestamp: isoAt(NOW_MS - 1_000 - i), actorId: agentId });
    }
    for (let i = 0; i < 150; i++) {
      taskBatch.push({ taskId: tasks[i % 6].id, action: "started", timestamp: isoAt(NOW_MS - 2_000 - i), actorId: agentId });
    }
    for (let i = 0; i < 80; i++) {
      taskBatch.push({ taskId: tasks[i % 6].id, action: "completed", timestamp: isoAt(NOW_MS - 3_000 - i), actorId: agentId });
    }
    for (let i = 0; i < 40; i++) {
      taskBatch.push({ taskId: tasks[i % 6].id, action: "approved", timestamp: isoAt(NOW_MS - 4_000 - i), actorId: agentId });
    }
    for (let i = 0; i < 30; i++) {
      taskBatch.push({ taskId: tasks[i % 6].id, action: "created", timestamp: isoAt(NOW_MS - 5_000 - i), actorId: agentId });
    }
    for (let i = 0; i < 20; i++) {
      taskBatch.push({ taskId: tasks[i % 6].id, action: "rejected", timestamp: isoAt(NOW_MS - 6_000 - i), actorId: agentId });
    }
    // Exact upper boundary (excluded) + other habitat noise
    taskBatch.push({ taskId: tasks[0].id, action: "completed", timestamp: NOW_ISO, actorId: agentId });
    taskBatch.push({ taskId: otherTask.id, action: "completed", timestamp: isoAt(MONTH_AGO_MS + 1_000), actorId: agentId });

    insertTaskEventsBatch(taskBatch);

    // Below-cap mission events
    insertMissionEventsBatch([
      { missionId: missions[7].id, action: "created", timestamp: isoAt(MONTH_AGO_MS + 1_000), actorId: agentId },
      { missionId: missions[0].id, action: "completed", timestamp: isoAt(NOW_MS - 1_000), actorId: agentId },
    ]);

    const summary = await fetchSummary(target.habitat.id, "?since=30d&maxTasks=4");
    const [last7, earlier] = summary.recentActivity;

    expect(earlier.metrics).toEqual({
      missionsCompleted: 0,
      missionsCreated: 1,
      tasksCompleted: 2,
      tasksCreated: 0,
      tasksRejected: 1,
      avgCycleTimeMinutes: null,
    });
    expect(last7.metrics).toEqual({
      missionsCompleted: 1,
      missionsCreated: 0,
      tasksCompleted: 120,
      tasksCreated: 30,
      tasksRejected: 20,
      avgCycleTimeMinutes: 45,
    });

    const uniqueNarrativeMissions = new Set(
      summary.recentActivity.flatMap((p: any) => p.missionNarratives.map((n: any) => n.missionId)),
    );
    expect(uniqueNarrativeMissions.size).toBeLessThanOrEqual(4);
    expect(last7.missionNarratives.length).toBeLessThanOrEqual(4);
    expect(earlier.missionNarratives).toEqual([]);
    expect(summary.digest).toContain("## Activity: Earlier This Month");
    expect(summary.digest).toContain("Missions completed: 0 | Tasks completed: 2 | Rejected: 1");
  });

  it("counts older and newer qualifying mission events past 500 mixed-action events while keeping narratives bounded", async () => {
    const target = createHabitatWorkspace("Mission Cap Crossing");
    const other = createHabitatWorkspace("Other Mission Cap Noise");

    const missions = Array.from({ length: 8 }, (_, idx) =>
      missionRepo.createMission({
        habitatId: target.habitat.id,
        columnId: target.todoCol.id,
        title: `Mission ${idx}`,
        createdBy: "human-1",
      }),
    );
    const task = taskRepo.createTask({
      missionId: missions[0].id,
      title: "Below Cap Task",
      createdBy: "human-1",
    });

    const otherMission = missionRepo.createMission({
      habitatId: other.habitat.id,
      columnId: other.todoCol.id,
      title: "Other Mission",
      createdBy: "human-1",
    });

    const missionBatch: Parameters<typeof insertMissionEventsBatch>[0] = [
      { missionId: missions[7].id, action: "completed", timestamp: isoAt(MONTH_AGO_MS - 1), actorId: agentId },
      { missionId: missions[7].id, action: "created", timestamp: isoAt(MONTH_AGO_MS), actorId: agentId },
      { missionId: missions[7].id, action: "completed", timestamp: isoAt(WEEK_AGO_MS - 1), actorId: agentId },
    ];

    for (let i = 0; i < 250; i++) {
      missionBatch.push({ missionId: missions[i % 6].id, action: "updated", timestamp: isoAt(NOW_MS - 1_000 - i), actorId: agentId });
    }
    for (let i = 0; i < 150; i++) {
      missionBatch.push({ missionId: missions[i % 6].id, action: "moved", timestamp: isoAt(NOW_MS - 2_000 - i), actorId: agentId });
    }
    for (let i = 0; i < 60; i++) {
      missionBatch.push({ missionId: missions[i % 6].id, action: "status_changed", timestamp: isoAt(NOW_MS - 3_000 - i), actorId: agentId });
    }
    for (let i = 0; i < 40; i++) {
      missionBatch.push({ missionId: missions[i % 6].id, action: "created", timestamp: isoAt(NOW_MS - 4_000 - i), actorId: agentId });
    }
    for (let i = 0; i < 20; i++) {
      missionBatch.push({ missionId: missions[i % 6].id, action: "completed", timestamp: isoAt(NOW_MS - 5_000 - i), actorId: agentId });
    }
    missionBatch.push(
      { missionId: missions[0].id, action: "completed", timestamp: NOW_ISO, actorId: agentId },
      { missionId: otherMission.id, action: "completed", timestamp: isoAt(MONTH_AGO_MS + 1_000), actorId: agentId },
    );

    insertMissionEventsBatch(missionBatch);

    insertTaskEventsBatch([
      { taskId: task.id, action: "created", timestamp: isoAt(MONTH_AGO_MS + 5_000), actorId: agentId },
      { taskId: task.id, action: "completed", timestamp: isoAt(NOW_MS - 1_000), actorId: agentId },
    ]);

    const summary = await fetchSummary(target.habitat.id, "?since=30d&maxTasks=3");
    const [last7, earlier] = summary.recentActivity;

    expect(earlier.metrics).toEqual({
      missionsCompleted: 1,
      missionsCreated: 1,
      tasksCompleted: 0,
      tasksCreated: 1,
      tasksRejected: 0,
      avgCycleTimeMinutes: null,
    });
    expect(last7.metrics).toEqual({
      missionsCompleted: 20,
      missionsCreated: 40,
      tasksCompleted: 1,
      tasksCreated: 0,
      tasksRejected: 0,
      avgCycleTimeMinutes: null,
    });

    const uniqueNarrativeMissions = new Set(
      summary.recentActivity.flatMap((p: any) => p.missionNarratives.map((n: any) => n.missionId)),
    );
    expect(uniqueNarrativeMissions.size).toBeLessThanOrEqual(3);
  });

  it("counts both streams accurately when both exceed 500 events with boundary markers and other-habitat noise", async () => {
    const target = createHabitatWorkspace("Dual Cap Crossing");
    const other = createHabitatWorkspace("Dual Noise Habitat");

    const missions = Array.from({ length: 6 }, (_, idx) =>
      missionRepo.createMission({
        habitatId: target.habitat.id,
        columnId: target.todoCol.id,
        title: `Dual Mission ${idx}`,
        createdBy: "human-1",
      }),
    );
    const tasks = missions.map((m, idx) =>
      taskRepo.createTask({
        missionId: m.id,
        title: `Dual Task ${idx}`,
        createdBy: "human-1",
      }),
    );
    const otherMission = missionRepo.createMission({
      habitatId: other.habitat.id,
      columnId: other.todoCol.id,
      title: "Other Dual Mission",
      createdBy: "human-1",
    });
    const otherTask = taskRepo.createTask({
      missionId: otherMission.id,
      title: "Other Dual Task",
      createdBy: "human-1",
    });

    const taskBatch: Parameters<typeof insertTaskEventsBatch>[0] = [
      { taskId: tasks[5].id, action: "completed", timestamp: isoAt(MONTH_AGO_MS + 10_000), actorId: agentId },
      { taskId: tasks[5].id, action: "created", timestamp: isoAt(WEEK_AGO_MS - 1), actorId: agentId },
    ];
    for (let i = 0; i < 505; i++) {
      taskBatch.push({
        taskId: tasks[i % 5].id,
        action: i % 5 === 0 ? "approved" : "claimed",
        timestamp: isoAt(NOW_MS - 1_000 - i),
        actorId: agentId,
      });
    }
    taskBatch.push({ taskId: otherTask.id, action: "completed", timestamp: isoAt(MONTH_AGO_MS + 10_000), actorId: agentId });
    insertTaskEventsBatch(taskBatch);

    const missionBatch: Parameters<typeof insertMissionEventsBatch>[0] = [
      { missionId: missions[5].id, action: "completed", timestamp: isoAt(MONTH_AGO_MS + 20_000), actorId: agentId },
    ];
    for (let i = 0; i < 505; i++) {
      missionBatch.push({
        missionId: missions[i % 5].id,
        action: i % 5 === 0 ? "created" : "updated",
        timestamp: isoAt(NOW_MS - 1_000 - i),
        actorId: agentId,
      });
    }
    missionBatch.push({ missionId: otherMission.id, action: "completed", timestamp: isoAt(MONTH_AGO_MS + 20_000), actorId: agentId });
    insertMissionEventsBatch(missionBatch);

    const summary = await fetchSummary(target.habitat.id, "?since=30d&maxTasks=5");
    const [last7, earlier] = summary.recentActivity;

    expect(earlier.metrics).toEqual({
      missionsCompleted: 1,
      missionsCreated: 0,
      tasksCompleted: 1,
      tasksCreated: 1,
      tasksRejected: 0,
      avgCycleTimeMinutes: null,
    });
    expect(last7.metrics).toEqual({
      missionsCompleted: 0,
      missionsCreated: 101,
      tasksCompleted: 101,
      tasksCreated: 0,
      tasksRejected: 0,
      avgCycleTimeMinutes: null,
    });
    expect(summary.recentActivity.flatMap((p: any) => p.missionNarratives).length).toBeLessThanOrEqual(5);
  });

  it("compares space-separated datetime('now') defaults and offset timestamps as instants at period boundaries", async () => {
    const { habitat, todoCol } = createHabitatWorkspace("Mixed Timestamp Formats");
    const mission = missionRepo.createMission({
      habitatId: habitat.id,
      columnId: todoCol.id,
      title: "Format Mission",
      createdBy: "human-1",
    });
    const task = taskRepo.createTask({
      missionId: mission.id,
      title: "Format Task",
      createdBy: "human-1",
    });

    // NOW_MS is 2026-06-15T12:00:00.000Z; today starts at 2026-06-15T00:00:00.000Z (in local/UTC check via computeBuckets)
    const nowDate = new Date(NOW_MS);
    const todayStartDate = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
    const spaceUtc = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
    const plus0530 = (d: Date) =>
      new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 19) + "+05:30";

    insertTaskEventsBatch([
      // Space-separated datetime('now') style at exact today start -> belongs in today, NOT yesterday
      { taskId: task.id, action: "created", timestamp: spaceUtc(todayStartDate), actorId: agentId },
      // Space-separated datetime('now') style 1 second before today start -> belongs in yesterday
      { taskId: task.id, action: "rejected", timestamp: spaceUtc(new Date(todayStartDate.getTime() - 1000)), actorId: agentId },
      // Explicit +05:30 offset equal to NOW_ISO -> excluded by end-exclusive upper bound
      { taskId: task.id, action: "completed", timestamp: plus0530(nowDate), actorId: agentId },
    ]);

    insertMissionEventsBatch([
      { missionId: mission.id, action: "created", timestamp: spaceUtc(todayStartDate), actorId: agentId },
      { missionId: mission.id, action: "completed", timestamp: plus0530(nowDate), actorId: agentId },
    ]);

    const summary = await fetchSummary(habitat.id, "?since=7d");
    const [today, yesterday] = summary.recentActivity;
    expect(today.metrics).toMatchObject({
      missionsCreated: 1,
      missionsCompleted: 0,
      tasksCreated: 1,
      tasksCompleted: 0,
      tasksRejected: 0,
    });
    expect(yesterday.metrics).toMatchObject({
      tasksRejected: 1,
    });
    expect(today.missionNarratives).toHaveLength(1);
    expect(today.missionNarratives[0].timeline.some((e: any) => e.action === "task.created")).toBe(true);
  });

  it("handles 24:00 rollover across midnight bucket boundaries and invalid clock values identically to SQLite strftime", async () => {
    vi.stubEnv("TZ", "UTC");
    try {
      const { habitat, todoCol } = createHabitatWorkspace("Noncanonical Served Summary");
      const mission = missionRepo.createMission({
        habitatId: habitat.id,
        columnId: todoCol.id,
        title: "Rollover Mission",
        createdBy: "human-1",
      });
      const task = taskRepo.createTask({
        missionId: mission.id,
        title: "Rollover Task",
        createdBy: "human-1",
      });

      // Under TZ=UTC at NOW_MS=2026-06-15T12:00:00.000Z, since=7d splits at exact UTC midnights:
      //   today:            [2026-06-15T00:00:00.000Z, 2026-06-15T12:00:00.000Z)
      //   yesterday:        [2026-06-14T00:00:00.000Z, 2026-06-15T00:00:00.000Z)
      //   earlier_this_week:[2026-06-08T12:00:00.000Z, 2026-06-14T00:00:00.000Z)
      // 2026-06-14T24:00:00.000Z has raw prefix 2026-06-14 (yesterday), but rolls over to 2026-06-15T00:00:00.000Z (today).
      // 2026-06-13T24:00:00.000Z has raw prefix 2026-06-13 (earlier_this_week), but rolls over to 2026-06-14T00:00:00.000Z (yesterday).
      // 2026-06-15T11:08:99.000Z is inside today's [00:00, 12:00) window, with invalid seconds -> NULL (ignored).
      insertTaskEventsBatch([
        { taskId: task.id, action: "created", timestamp: "2026-06-14T24:00:00.000Z", actorId: agentId },
        { taskId: task.id, action: "completed", timestamp: "2026-06-13T24:00:00.000Z", actorId: agentId },
        { taskId: task.id, action: "rejected", timestamp: "2026-06-15T11:08:99.000Z", actorId: agentId },
        { taskId: task.id, action: "approved", timestamp: "2026-06-15T06:00:00.000Z", actorId: agentId },
      ]);

      const summary = await fetchSummary(habitat.id, "?since=7d");
      const [today, yesterday, earlierThisWeek] = summary.recentActivity;
      expect(today.metrics).toMatchObject({
        tasksCreated: 1,
        tasksCompleted: 1,
        tasksRejected: 0,
      });
      expect(yesterday.metrics).toMatchObject({
        tasksCreated: 0,
        tasksCompleted: 1,
        tasksRejected: 0,
      });
      expect(earlierThisWeek.metrics).toMatchObject({
        tasksCreated: 0,
        tasksCompleted: 0,
        tasksRejected: 0,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
