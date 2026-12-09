import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import { getTimeInColumnSummary } from "../services/timeInColumnService.js";
import {
  agents,
  columns,
  habitats,
  missionEvents,
  missions,
  taskEvents,
  tasks,
} from "../db/schema/index.js";

const NOW = "2026-06-05T12:00:00.000Z";

beforeEach(async () => {
  await initTestDb();
  const db = getDb();
  db.delete(taskEvents).run();
  db.delete(missionEvents).run();
  db.delete(tasks).run();
  db.delete(missions).run();
  db.delete(columns).run();
  db.delete(habitats).run();
  db.delete(agents).run();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
  closeDb();
});

function hoursAgo(hours: number): string {
  return new Date(new Date(NOW).getTime() - hours * 60 * 60 * 1000).toISOString();
}

function createFixture() {
  const habitat = habitatRepo.createHabitat({ name: "Habitat" });
  const todo = columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
  const doing = columnRepo.createColumn({ habitatId: habitat.id, name: "Doing", order: 1 });
  const done = columnRepo.createColumn({ habitatId: habitat.id, name: "Done", order: 2 });
  const mission = missionRepo.createMission({
    habitatId: habitat.id,
    columnId: doing.id,
    title: "Mission",
    createdBy: "user-1",
  });
  return { habitat, todo, doing, done, mission };
}

function addMoveEvent(
  id: string,
  missionId: string,
  fromColumnId: string | null,
  toColumnId: string | null,
  timestamp: string,
) {
  getDb()
    .insert(missionEvents)
    .values({
      id,
      missionId,
      actorType: "human",
      actorId: "user-1",
      action: "moved",
      fromColumnId,
      toColumnId,
      fromStatus: null,
      toStatus: null,
      metadata: {},
      timestamp,
    })
    .run();
}

describe("timeInColumnService", () => {
  it("computes average, median, p90, and confidence from completed dwell samples", () => {
    const { habitat, todo, doing, done } = createFixture();
    const durations = [2, 4, 8];
    durations.forEach((duration, index) => {
      const mission = missionRepo.createMission({
        habitatId: habitat.id,
        columnId: done.id,
        title: `Mission ${index}`,
        createdBy: "user-1",
      });
      const enter = hoursAgo(30 - index * 5);
      const leave = new Date(new Date(enter).getTime() + duration * 60 * 60 * 1000).toISOString();
      addMoveEvent(`enter-${index}`, mission.id, todo.id, doing.id, enter);
      addMoveEvent(`leave-${index}`, mission.id, doing.id, done.id, leave);
    });

    const summary = getTimeInColumnSummary(habitat.id, 7);

    expect(summary.columns.find((column) => column.columnId === doing.id)).toMatchObject({
      columnName: "Doing",
      sampleSize: 3,
      averageMinutes: 280,
      medianMinutes: 240,
      p90Minutes: 480,
      confidence: "low",
    });
  });

  it("orders stored instants in UTC and keeps the original entry across a same-column move", () => {
    const { habitat, todo, doing, done, mission } = createFixture();
    addMoveEvent("entry", mission.id, todo.id, doing.id, "2026-06-05T07:00:00-02:00");
    addMoveEvent("no-op", mission.id, doing.id, doing.id, "2026-06-05T10:00:00Z");
    addMoveEvent("exit", mission.id, doing.id, done.id, "2026-06-05 11:00:00");
    addMoveEvent("future-exit", mission.id, done.id, todo.id, "2026-06-05T12:00:00.001Z");

    const summary = getTimeInColumnSummary(habitat.id, 7);
    expect(summary.columns.find((column) => column.columnId === doing.id)).toMatchObject({
      sampleSize: 1,
      averageMinutes: 120,
      confidence: "insufficient_data",
    });
    expect(summary.columns.find((column) => column.columnId === done.id)?.sampleSize).toBe(0);
  });

  it.each([
    ["simultaneous", "2026-05-29T07:00:00-02:00", "done"],
    ["incomplete", "2026-05-29T10:00:00Z", null],
  ])("does not pair across %s movement evidence before the window", (_case, timestamp, destination) => {
    const { habitat, todo, doing, done, mission } = createFixture();
    addMoveEvent("entry", mission.id, todo.id, doing.id, "2026-05-29 09:00:00");
    addMoveEvent("gap", mission.id, doing.id, destination === null ? null : done.id, timestamp);
    addMoveEvent("unpaired-exit", mission.id, doing.id, done.id, "2026-06-05T10:30:00Z");
    addMoveEvent("re-entry", mission.id, done.id, doing.id, "2026-06-05T11:00:00Z");
    addMoveEvent("proven-exit", mission.id, doing.id, done.id, "2026-06-05T11:30:00Z");

    expect(getTimeInColumnSummary(habitat.id, 7).columns.find((column) => column.columnId === doing.id))
      .toMatchObject({ sampleSize: 1, averageMinutes: 30 });
  });

  it("omits a Mission stay when another recorded move has no readable instant", () => {
    const { habitat, todo, doing, done, mission } = createFixture();
    addMoveEvent("entry", mission.id, todo.id, doing.id, hoursAgo(72));
    addMoveEvent("exit", mission.id, doing.id, done.id, hoursAgo(24));
    addMoveEvent("undated", mission.id, done.id, todo.id, "unknown");

    expect(getTimeInColumnSummary(habitat.id, 7).columns.find((column) => column.columnId === doing.id))
      .toMatchObject({ sampleSize: 0, confidence: "insufficient_data" });
  });

  it("marks columns insufficient when there are fewer than three dwell samples", () => {
    const { habitat } = createFixture();

    const summary = getTimeInColumnSummary(habitat.id, 7);

    expect(summary.columns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sampleSize: 0, confidence: "insufficient_data" }),
      ]),
    );
    expect(summary.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "insufficient_data" })]),
    );
  });
});
