import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { asc, eq, sql } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { closeDb, getDb, initDb } from "../db/index.js";
import { missionEvents, taskEvents } from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { createAgent } from "../repositories/agent.js";
import { createColumn } from "../repositories/column.js";
import { createHabitat } from "../repositories/habitat.js";
import { createMission } from "../repositories/mission.js";
import { createTask } from "../repositories/task.js";
import { autoAdvanceMissionColumn } from "../services/missionService.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import type { BottleneckReport } from "../services/bottleneckService.js";

const NOW = new Date("2026-06-05T12:00:00.000Z");
const HOUR_MS = 3_600_000;
let app: HttpRuntimeHandle | undefined;
let directory: string;
let databasePath: string;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "orcy-mission-dwell-"));
  databasePath = join(directory, "dwell.sqlite");
  await initDb(databasePath);
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});

afterEach(() => vi.useRealTimers());

afterAll(async () => {
  await app?.close();
  closeDb();
  rmSync(directory, { recursive: true, force: true });
});

function hoursAgo(hours: number) {
  return new Date(NOW.getTime() - hours * HOUR_MS);
}

function createBoard(name: string) {
  const habitatId = createHabitat({ name }).id;
  const [todo, doing, done] = ["Todo", "Doing", "Done"].map(
    (column, order) => createColumn({ habitatId, name: column, order }).id,
  );
  return { habitatId, todo, doing, done };
}

function expectedAutoMovedEvent(fromColumnId: string, toColumnId: string) {
  return {
    actorType: "system",
    actorId: "status-engine",
    action: "moved",
    fromColumnId,
    toColumnId,
    metadata: expect.objectContaining({ reason: "auto_advance", derivedStatus: "in_progress" }),
  };
}

function readMissionHistory(reader: Database.Database, missionId: string) {
  const mission = reader.prepare(
    "SELECT column_id AS columnId, version, display_order AS displayOrder, updated_at AS updatedAt FROM missions WHERE id = ?",
  ).get(missionId) as { columnId: string; version: number; displayOrder: number; updatedAt: string };
  const movedEvents = reader.prepare(
    `SELECT actor_type AS actorType, actor_id AS actorId, action,
            from_column_id AS fromColumnId, to_column_id AS toColumnId, metadata
     FROM mission_events WHERE mission_id = ? AND action = 'moved'`,
  ).all(missionId).map((row) => {
    const e = row as {
      actorType: string;
      actorId: string;
      action: string;
      fromColumnId: string | null;
      toColumnId: string | null;
      metadata: string;
    };
    return { ...e, metadata: JSON.parse(e.metadata) as Record<string, unknown> };
  });
  return { mission, movedEvents };
}

async function withAutoMoveHarness(
  missionId: string,
  fn: (ctx: {
    read: () => ReturnType<typeof readMissionHistory>;
    publications: Array<{ snapshot: ReturnType<typeof readMissionHistory>; data: unknown }>;
    publish: ReturnType<typeof vi.spyOn>;
    dropTrigger: () => void;
  }) => void | Promise<void>,
) {
  const reader = new Database(databasePath, { readonly: true, fileMustExist: true });
  const read = () => readMissionHistory(reader, missionId);
  const publications: Array<{ snapshot: ReturnType<typeof readMissionHistory>; data: unknown }> = [];
  const recordMoved = (_habitatId: string, event: { type: string; data: unknown }) => {
    if (event.type === "mission.moved") publications.push({ snapshot: read(), data: event.data });
  };
  const publish = vi.spyOn(sseBroadcaster, "publish").mockImplementation(recordMoved);
  const publishToClients = vi.spyOn(sseBroadcaster, "publishToClients").mockImplementation(recordMoved);
  const writer = getDb();
  try {
    writer.run(sql`
      CREATE TEMP TRIGGER reject_moved_history BEFORE INSERT ON mission_events
      WHEN NEW.action = 'moved'
      BEGIN SELECT RAISE(ABORT, 'test history unavailable'); END
    `);
    await fn({ read, publications, publish: publishToClients, dropTrigger: () => writer.run(sql`DROP TRIGGER reject_moved_history`) });
  } finally {
    publish.mockRestore();
    publishToClients.mockRestore();
    reader.close();
    writer.run(sql`DROP TRIGGER IF EXISTS reject_moved_history`);
  }
}

it("reports completed Mission stays from authenticated board moves on native SQLite", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const actorId = "dwell-editor";
  const token = jwt.sign({ sub: actorId, username: actorId, role: "admin" }, getJwtSecret(), {
    issuer: "orcy",
    noTimestamp: true,
  });
  const headers = { authorization: `Bearer ${token}` };
  const board = createBoard("Primary Habitat");
  const other = createBoard("Other Habitat");

  async function exerciseMission(
    habitatId: string,
    startColumnId: string,
    taskCount: number,
    moves: ReadonlyArray<readonly [hoursBeforeReport: number, columnId: string]>,
    mirror = false,
  ) {
    const mission = createMission({ habitatId, columnId: startColumnId, title: "Mission", createdBy: actorId });
    const tasks = Array.from({ length: taskCount }, (_, index) =>
      createTask({ missionId: mission.id, title: `Task ${index}`, createdBy: actorId }),
    );
    let expectedVersion = mission.version;
    let fromColumnId = startColumnId;
    const expectedEvents = [];
    for (const [hoursBeforeReport, toColumnId] of moves) {
      vi.setSystemTime(hoursAgo(hoursBeforeReport));
      const response = await app!.inject({
        method: "POST",
        url: `/api/v1/missions/${mission.id}/move`,
        headers,
        payload: { columnId: toColumnId, expectedVersion },
      });
      expect(response.statusCode, response.body).toBe(200);
      expectedVersion = response.json().mission.version;
      const event = { fromColumnId, toColumnId, timestamp: hoursAgo(hoursBeforeReport).toISOString() };
      expectedEvents.push(event);
      if (mirror) {
        for (const task of tasks) {
          getDb().insert(taskEvents).values({
            ...event, id: `${task.id}-${hoursBeforeReport}`, taskId: task.id,
            actorId, actorType: "human", action: "moved",
          }).run();
        }
      }
      fromColumnId = toColumnId;
    }
    const recorded = getDb().select().from(missionEvents)
      .where(eq(missionEvents.missionId, mission.id))
      .orderBy(asc(missionEvents.timestamp)).all();
    expect(recorded).toEqual(expectedEvents.map((event) => expect.objectContaining({
      ...event, missionId: mission.id, actorId, actorType: "human", action: "moved",
    })));
  }

  await exerciseMission(board.habitatId, board.todo, 1, [
    [100, board.doing], [52, board.done], [36, board.doing], [6, board.done],
  ], true);
  await exerciseMission(board.habitatId, board.todo, 4, [[500, board.doing], [168, board.done]], true);
  await exerciseMission(board.habitatId, board.todo, 0, [[96, board.doing], [24, board.done]]);
  await exerciseMission(board.habitatId, board.todo, 0, [[150, board.doing]]);
  await exerciseMission(board.habitatId, board.doing, 0, [[48, board.done]]);
  for (const entry of [80, 60, 40]) {
    await exerciseMission(other.habitatId, other.todo, 0, [[entry, other.doing], [entry - 2, other.done]]);
  }
  vi.setSystemTime(NOW);

  async function report(habitatId: string): Promise<BottleneckReport> {
    const response = await app!.inject({
      method: "GET",
      url: `/api/v1/habitats/${habitatId}/bottlenecks?days=7`,
      headers,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  }

  const primary = await report(board.habitatId);
  expect(primary).toMatchObject({ habitatId: board.habitatId, days: 7, generatedAt: NOW.toISOString() });
  expect(primary.bottlenecks.filter((finding) => finding.signal === "dwell_time")).toEqual([
    expect.objectContaining({
      columnId: board.doing,
      severity: "high",
      confidence: "low",
      evidence: { sampleSize: 4, averageMinutes: 7230, medianMinutes: 3600, p90Minutes: 19920 },
    }),
  ]);
  expect(primary.warnings.map((warning) => warning.message)).toEqual([
    expect.stringContaining("Column Todo"), expect.stringContaining("Column Done"),
  ]);

  const secondary = await report(other.habitatId);
  expect(secondary.bottlenecks).toEqual([]);
  expect(secondary.warnings.map((warning) => warning.message)).toEqual([
    expect.stringContaining("Column Todo"), expect.stringContaining("Column Done"),
  ]);
});

it("rolls back a move when history fails and publishes only after a successful retry commits", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const actorId = "move-editor";
  const token = jwt.sign({ sub: actorId, username: actorId, role: "admin" }, getJwtSecret(), {
    issuer: "orcy",
  });
  const { habitatId, todo, doing } = createBoard("Move rollback Habitat");
  const mission = createMission({ habitatId, columnId: todo, title: "Atomic move", createdBy: actorId, displayOrder: 17 });
  const request = () => app!.inject({
    method: "POST",
    url: `/api/v1/missions/${mission.id}/move`,
    headers: { authorization: `Bearer ${token}` },
    payload: { columnId: doing, expectedVersion: mission.version },
  });

  const reader = new Database(databasePath, { readonly: true, fileMustExist: true });
  const readState = () => ({
    mission: reader.prepare(
      'SELECT column_id AS columnId, version, display_order AS displayOrder, updated_at AS updatedAt FROM missions WHERE id = ?',
    ).get(mission.id),
    events: reader.prepare(
      `SELECT actor_type AS actorType, actor_id AS actorId, action,
              from_column_id AS fromColumnId, to_column_id AS toColumnId
       FROM mission_events WHERE mission_id = ?`,
    ).all(mission.id),
  });
  const publications: ReturnType<typeof readState>[] = [];
  const calls: unknown[][] = [];
  const recordPublication = (habitatId: string, event: unknown) => {
    publications.push(readState());
    calls.push([habitatId, event]);
  };
  const publish = vi.spyOn(sseBroadcaster, "publish").mockImplementation(recordPublication);
  const publishToClients = vi.spyOn(sseBroadcaster, "publishToClients").mockImplementation(recordPublication);
  const writer = getDb();
  try {
    const before = readState();
    writer.run(sql`
      CREATE TEMP TRIGGER reject_moved_history BEFORE INSERT ON mission_events
      WHEN NEW.action = 'moved'
      BEGIN SELECT RAISE(ABORT, 'test history unavailable'); END
    `);
    vi.setSystemTime(NOW.getTime() + 1_000);
    const failure = await request();
    expect(failure.statusCode, failure.body).toBe(500);
    expect(publish).not.toHaveBeenCalled();
    expect(publishToClients).not.toHaveBeenCalled();
    expect(readState()).toEqual(before);

    writer.run(sql`DROP TRIGGER reject_moved_history`);
    const retry = await request();
    expect(retry.statusCode, retry.body).toBe(200);
    const moved = retry.json().mission;
    expect(moved).toMatchObject({ id: mission.id, columnId: doing, version: mission.version + 1, displayOrder: mission.displayOrder });
    const committed = {
      mission: { columnId: doing, version: mission.version + 1, displayOrder: mission.displayOrder, updatedAt: moved.updatedAt },
      events: [{ actorType: "human", actorId, action: "moved", fromColumnId: todo, toColumnId: doing }],
    };
    const stale = await request();
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.headers["retry-after"]).toBe("5");
    expect(stale.headers["x-current-version"]).toBe(String(mission.version + 1));
    expect(readState()).toEqual(committed);
    expect(publications).toEqual([committed, committed]);
    expect(calls).toEqual([
      [habitatId, { type: "mission.moved", data: { missionId: mission.id, fromColumnId: todo, toColumnId: doing, eventId: expect.any(String) } }],
      [habitatId, { type: "mission.updated", data: moved }],
    ]);
  } finally {
    publish.mockRestore();
    publishToClients.mockRestore();
    reader.close();
    writer.run(sql`DROP TRIGGER IF EXISTS reject_moved_history`);
  }
});

it("rolls back an automatic move when history fails and publishes only after a successful retry commits", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const { habitatId, todo, doing } = createBoard("Auto-advance rollback Habitat");
  const mission = createMission({
    habitatId, columnId: todo, title: "Atomic auto-advance", createdBy: "move-editor", displayOrder: 17,
  });

  await withAutoMoveHarness(mission.id, ({ read, publications, publish, dropTrigger }) => {
    const before = read();
    vi.setSystemTime(NOW.getTime() + 1_000);
    expect(() => autoAdvanceMissionColumn(mission, "in_progress")).toThrow("Failed to create missionEvent");
    expect(publish).not.toHaveBeenCalled();
    expect(read()).toEqual(before);

    dropTrigger();
    const retry = autoAdvanceMissionColumn(mission, "in_progress");
    expect(retry).toMatchObject({
      columnChanged: true,
      mission: { id: mission.id, columnId: doing, version: mission.version + 1, displayOrder: mission.displayOrder },
    });
    const moved = (retry as { mission: typeof mission }).mission;
    const committed = {
      mission: { columnId: doing, version: mission.version + 1, displayOrder: mission.displayOrder, updatedAt: moved.updatedAt },
      movedEvents: [expectedAutoMovedEvent(todo, doing)],
    };
    expect(read()).toEqual(committed);
    expect(publications).toEqual([
      { snapshot: committed, data: { missionId: mission.id, fromColumnId: todo, toColumnId: doing, eventId: expect.any(String) } },
    ]);
    expect(publish.mock.calls).toEqual([
      [habitatId, { type: "mission.moved", data: { missionId: mission.id, fromColumnId: todo, toColumnId: doing, eventId: expect.any(String) } }],
    ]);

    expect(autoAdvanceMissionColumn(mission, "in_progress")).toEqual({
      staleVersion: true,
      currentVersion: mission.version + 1,
    });
    expect(read()).toEqual(committed);
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

it("rolls back an automatic task-transition move when history fails and advances on a later transition", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const { habitatId, todo, doing } = createBoard("Task-transition auto-advance Habitat");
  const agent = createAgent({ name: "auto-advance-agent", type: "claude-code", domain: "fullstack" });
  const headers = { "x-agent-api-key": agent.plainApiKey };
  const mission = createMission({ habitatId, columnId: todo, title: "Faulted transition", createdBy: "task-driver" });
  const task = createTask({ missionId: mission.id, title: "Claim then start", createdBy: "task-driver" });

  await withAutoMoveHarness(mission.id, async ({ read, publications, dropTrigger }) => {
    const claimRes = await app!.inject({ method: "POST", url: `/api/v1/tasks/${task.id}/claim`, headers, payload: {} });
    expect(claimRes.statusCode, claimRes.body).toBe(200);
    expect(read().mission.columnId).toBe(todo);
    expect(read().movedEvents).toEqual([]);
    expect(publications).toEqual([]);

    dropTrigger();
    const { executionToken } = claimRes.json().task as { executionToken: string };
    const startRes = await app!.inject({
      method: "POST", url: `/api/v1/tasks/${task.id}/start`, headers, payload: { executionToken },
    });
    expect(startRes.statusCode, startRes.body).toBe(200);
    expect(read().mission.columnId).toBe(doing);
    expect(read().movedEvents).toEqual([expectedAutoMovedEvent(todo, doing)]);
    expect(publications.map((entry) => entry.data)).toEqual([
      { missionId: mission.id, fromColumnId: todo, toColumnId: doing, eventId: expect.any(String) },
    ]);
  });
});
