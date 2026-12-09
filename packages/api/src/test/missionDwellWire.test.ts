import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asc, eq } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { closeDb, getDb, initDb } from "../db/index.js";
import { missionEvents, taskEvents } from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { createColumn } from "../repositories/column.js";
import { createHabitat } from "../repositories/habitat.js";
import { createMission } from "../repositories/mission.js";
import { createTask } from "../repositories/task.js";
import type { BottleneckReport } from "../services/bottleneckService.js";

const NOW = new Date("2026-06-05T12:00:00.000Z");
const HOUR_MS = 3_600_000;
let app: HttpRuntimeHandle | undefined;
let directory: string;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "orcy-mission-dwell-"));
  await initDb(join(directory, "dwell.sqlite"));
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});

afterAll(async () => {
  vi.useRealTimers();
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
