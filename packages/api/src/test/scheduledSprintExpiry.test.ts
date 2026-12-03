import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { createColumn } from "../repositories/column.js";
import { createHabitat } from "../repositories/habitat.js";
import { createMission, getMissionById, updateMission } from "../repositories/mission.js";
import { create, getById } from "../repositories/sprint.js";
import { startAllSchedulers } from "../services/scheduler.js";
import { addMissionToSprint, startSprint } from "../services/sprintService.js";
import { sseBroadcaster } from "../sse/broadcaster.js";

const NOW = "2026-06-16T13:00:00.000Z";
const ENDS_BEFORE_NOW = [
  ["UTC ISO", "2026-06-16T12:00:00.000Z"],
  ["SQLite datetime", "2026-06-16 12:00:00"],
  ["offsetless ISO datetime", "2026-06-16T12:00:00"],
  ["lowercase ISO separator", "2026-06-16t12:00:00"],
  ["explicit offset", "2026-06-16T17:30:00+05:30"],
  ["legacy non-ISO", "June 16, 2026 12:00:00"],
] as const;

function runRegisteredExpiryJob(): void {
  const timer = vi.spyOn(globalThis, "setInterval");
  const log = { error: vi.fn(), info: vi.fn() };
  const schedulers = startAllSchedulers(log as unknown as FastifyBaseLogger);
  try {
    // Invoke the real registered callback in isolation from the other jobs.
    const jobs = timer.mock.calls.filter(
      ([callback, delay]) => delay === 5 * 60_000 && String(callback).includes("autoCompleteSprints"),
    );
    expect(jobs).toHaveLength(1);
    jobs[0][0]();
    expect(log.error).not.toHaveBeenCalled();
  } finally {
    schedulers.stop();
    timer.mockRestore();
  }
}

beforeEach(async () => {
  await initTestDb();
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse(NOW));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  closeDb();
});

function createSprints(endDate: string) {
  const { id: habitatId } = createHabitat({ name: "Expiry habitat" });
  const sprint = create(habitatId, {
    name: "Current",
    startDate: "2026-06-15",
    endDate,
    createdBy: "test",
  });
  const successor = create(habitatId, {
    name: "Successor",
    startDate: "2026-06-17",
    endDate: "2026-06-30",
    createdBy: "test",
  });
  return { habitatId, sprint, successor };
}

describe("scheduled Sprint completion", () => {
  it.each(ENDS_BEFORE_NOW)("completes a past active Sprint (%s) and frees the successor", (_, end) => {
    const { habitatId, sprint, successor } = createSprints(end);
    const column = createColumn({ habitatId, name: "Backlog", order: 0, requiresClaim: false });
    const done = createMission({ habitatId, columnId: column.id, title: "Done", createdBy: "test" });
    const open = createMission({ habitatId, columnId: column.id, title: "Open", createdBy: "test" });
    addMissionToSprint(sprint.id, done.id);
    addMissionToSprint(sprint.id, open.id);
    updateMission(done.id, { status: "done" });
    startSprint(sprint.id);
    expect(() => startSprint(successor.id)).toThrow("Habitat already has an active sprint");

    // Establish that the SQL.js clock used by the old predicate reads the same instant.
    expect(getDb().get(sql`SELECT datetime('now') AS now`)).toEqual({ now: "2026-06-16 13:00:00" });
    const publish = vi.spyOn(sseBroadcaster, "publish");
    runRegisteredExpiryJob();
    expect(getById(sprint.id)).toMatchObject({
      status: "completed",
      completedMissionIds: [done.id],
      committedMissionIds: [done.id],
    });
    expect(getMissionById(open.id)?.sprintId).toBeNull();
    expect(publish).toHaveBeenCalledWith(habitatId, {
      type: "sprint.completed",
      data: { sprintId: sprint.id, habitatId, completedMissions: 1, carriedOver: 1 },
    });
    expect(startSprint(successor.id).status).toBe("active");
    runRegisteredExpiryJob();
    expect(publish.mock.calls.filter(([, event]) => event.type === "sprint.completed")).toHaveLength(1);
  });

  it.each([
    ["exact cutoff", "2026-06-16 13:00:00"],
    ["future", "2026-06-16 08:00:00.001-05:00"],
    ["future time-first legacy date", "14:00 06-16-2026"],
    ["unreadable", "!"],
    ["unreadable date with an unclosed comment", "June 16 2026 10:00(open"],
    ["unreadable date with a balanced comment", "June 16 2026 10:00(closed)"],
  ])("retains the active Sprint at the %s and still blocks the successor", (_, end) => {
    const { sprint, successor } = createSprints(end);
    startSprint(sprint.id);
    runRegisteredExpiryJob();
    expect(getById(sprint.id)?.status).toBe("active");
    expect(() => startSprint(successor.id)).toThrow("Habitat already has an active sprint");
  });

  it.each([
    ["date only", "2026-06-16", "00:00:00"],
    ["named terminal hour offset", "June 16 2026 10:00 GMT-5", "15:00:00"],
    ["named terminal half-hour offset", "June 16 2026 10:00 GMT+5:30", "04:30:00"],
    ["named interior offset", "10:00 GMT-5 06-16-2026", "15:00:00"],
    ["bare interior offset", "10:00-0500 06-16-2026", "15:00:00"],
    ["admitted unclosed comment", "June 16 2026 10:00 (open", "10:00:00"],
    ["admitted unclosed comment with an offset", "10:00 GMT-5 06-16-2026 (open", "15:00:00"],
  ])("expires a Sprint strictly after the stored instant (%s)", (_, endDate, utcTime) => {
    const { sprint, successor } = createSprints(endDate);
    startSprint(sprint.id);
    const cutoff = Date.parse(`2026-06-16T${utcTime}Z`);
    vi.setSystemTime(cutoff);
    runRegisteredExpiryJob();
    expect(getById(sprint.id)?.status).toBe("active");
    expect(() => startSprint(successor.id)).toThrow("Habitat already has an active sprint");

    vi.setSystemTime(cutoff + 1);
    runRegisteredExpiryJob();
    expect(getById(sprint.id)?.status).toBe("completed");
    expect(startSprint(successor.id).status).toBe("active");
  });

  it("can complete an expired Sprint without decoding future Sprint details", () => {
    const future = createSprints("2026-06-17T00:00:00Z").sprint;
    const expired = createSprints("2026-06-16T12:00:00Z").sprint;
    startSprint(future.id);
    startSprint(expired.id);
    getDb().run(sql`UPDATE sprints SET committed_mission_ids = 'invalid-json' WHERE id = ${future.id}`);

    runRegisteredExpiryJob();

    expect(getById(expired.id)?.status).toBe("completed");
  });

  it("leaves expired planning Sprints eligible for a manual start", () => {
    const { sprint } = createSprints("2026-06-16 12:00:00");
    runRegisteredExpiryJob();
    expect(getById(sprint.id)?.status).toBe("planning");
    expect(startSprint(sprint.id).status).toBe("active");
  });
});
