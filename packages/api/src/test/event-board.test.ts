import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb, closeDb, initTestDb } from "../db/index.js";
import * as agentRepo from "../repositories/agent.js";
import * as columnRepo from "../repositories/column.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import {
  getEventsByHabitatId,
  getHabitatStats,
  getTaskEventCountsByPeriods,
} from "../repositories/events/event-habitat.js";
import { periodRangeBounds } from "../repositories/events/stats-helpers.js";
import { agents, columns, habitats, missions, taskEvents, tasks } from "../db/schema/index.js";
import Fastify from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import jwt from "jsonwebtoken";
import { habitatAnalyticsRoutes } from "../routes/board-analytics.js";

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function createHabitatFixture(name: string) {
  const habitat = habitatRepo.createHabitat({ name });
  const todo = columnRepo.createColumn({
    habitatId: habitat.id,
    name: `${name} Todo`,
    order: 0,
    requiresClaim: false,
  });
  const done = columnRepo.createColumn({
    habitatId: habitat.id,
    name: `${name} Done`,
    order: 1,
    requiresClaim: false,
    isTerminal: true,
  });
  const mission = missionRepo.createMission({
    habitatId: habitat.id,
    columnId: todo.id,
    title: `${name} Mission`,
    createdBy: "test-user",
  });
  const task = taskRepo.createTask({
    missionId: mission.id,
    title: `${name} Task`,
    createdBy: "test-user",
  });

  return { habitat, todo, done, mission, task };
}

function insertEvent(input: {
  id: string;
  taskId: string;
  actorType?: "human" | "agent" | "system";
  actorId?: string;
  action: "created" | "claimed" | "started" | "approved" | "rejected" | "completed" | "moved" | "updated";
  timestamp: string;
  fromColumnId?: string | null;
  toColumnId?: string | null;
  fromStatus?: string | null;
  toStatus?: string | null;
  metadata?: Record<string, unknown>;
}) {
  getDb()
    .insert(taskEvents)
    .values({
      id: input.id,
      taskId: input.taskId,
      actorType: input.actorType ?? "human",
      actorId: input.actorId ?? "user-1",
      action: input.action,
      fromColumnId: input.fromColumnId ?? null,
      toColumnId: input.toColumnId ?? null,
      fromStatus: input.fromStatus ?? null,
      toStatus: input.toStatus ?? null,
      metadata: input.metadata ?? {},
      timestamp: input.timestamp,
    })
    .run();
}

beforeEach(async () => {
  await initTestDb();
  const db = getDb();
  db.delete(taskEvents).run();
  db.delete(tasks).run();
  db.delete(missions).run();
  db.delete(columns).run();
  db.delete(habitats).run();
  db.delete(agents).run();
});

afterEach(() => {
  closeDb();
});

describe("event-board repository", () => {
  describe("getEventsByHabitatId", () => {
    it("returns an empty page when the habitat has no missions", () => {
      const habitat = habitatRepo.createHabitat({ name: "Empty Habitat" });

      const result = getEventsByHabitatId(habitat.id, 10, 0);

      expect(result).toEqual({ events: [], total: 0 });
    });

    it("returns enriched events scoped to the requested habitat", () => {
      const { agent } = agentRepo.createAgent({
        name: "event-agent",
        type: "claude-code",
        domain: "backend",
      });
      const target = createHabitatFixture("Target");
      const other = createHabitatFixture("Other");

      insertEvent({
        id: "target-event",
        taskId: target.task.id,
        actorType: "agent",
        actorId: agent.id,
        action: "moved",
        fromColumnId: target.todo.id,
        toColumnId: target.done.id,
        fromStatus: "pending",
        toStatus: "done",
        metadata: { reason: "finished" },
        timestamp: "2026-01-02T00:00:00.000Z",
      });
      insertEvent({
        id: "other-event",
        taskId: other.task.id,
        action: "updated",
        timestamp: "2026-01-03T00:00:00.000Z",
      });

      const result = getEventsByHabitatId(target.habitat.id, 10, 0);

      expect(result.total).toBe(1);
      expect(result.events).toHaveLength(1);
      expect(result.events[0]).toMatchObject({
        id: "target-event",
        taskId: target.task.id,
        taskTitle: target.task.title,
        habitatId: target.habitat.id,
        actorType: "agent",
        actorId: agent.id,
        actorName: "event-agent",
        action: "moved",
        fromColumnId: target.todo.id,
        toColumnId: target.done.id,
        fromColumnName: "Target Todo",
        toColumnName: "Target Done",
        fromStatus: "pending",
        toStatus: "done",
        metadata: { reason: "finished" },
        timestamp: "2026-01-02T00:00:00.000Z",
      });
    });

    it("applies action and actor filters while preserving the total across pagination", () => {
      const { agent } = agentRepo.createAgent({
        name: "filter-agent",
        type: "codex",
        domain: "backend",
      });
      const fixture = createHabitatFixture("Filtered");

      insertEvent({
        id: "match-newer",
        taskId: fixture.task.id,
        actorType: "agent",
        actorId: agent.id,
        action: "completed",
        timestamp: "2026-01-04T00:00:00.000Z",
      });
      insertEvent({
        id: "match-older",
        taskId: fixture.task.id,
        actorType: "agent",
        actorId: agent.id,
        action: "claimed",
        timestamp: "2026-01-03T00:00:00.000Z",
      });
      insertEvent({
        id: "wrong-action",
        taskId: fixture.task.id,
        actorType: "agent",
        actorId: agent.id,
        action: "updated",
        timestamp: "2026-01-02T00:00:00.000Z",
      });
      insertEvent({
        id: "wrong-actor",
        taskId: fixture.task.id,
        actorType: "human",
        actorId: "user-1",
        action: "completed",
        timestamp: "2026-01-01T00:00:00.000Z",
      });

      const result = getEventsByHabitatId(fixture.habitat.id, 1, 1, {
        action: ["claimed", "completed"],
        actorType: "agent",
        actorId: agent.id,
      });

      expect(result.total).toBe(2);
      expect(result.events.map((event) => event.id)).toEqual(["match-older"]);
    });

    it("applies the since filter", () => {
      const fixture = createHabitatFixture("Since");
      insertEvent({
        id: "old-event",
        taskId: fixture.task.id,
        action: "created",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      insertEvent({
        id: "new-event",
        taskId: fixture.task.id,
        action: "updated",
        timestamp: "2026-01-03T00:00:00.000Z",
      });

      const result = getEventsByHabitatId(fixture.habitat.id, 10, 0, {
        since: "2026-01-02T00:00:00.000Z",
      });

      expect(result.total).toBe(1);
      expect(result.events.map((event) => event.id)).toEqual(["new-event"]);
    });

    it("applies the end-exclusive until filter", () => {
      const fixture = createHabitatFixture("Until");
      insertEvent({
        id: "in-window",
        taskId: fixture.task.id,
        action: "created",
        timestamp: "2026-01-01T12:00:00.000Z",
      });
      insertEvent({
        id: "at-boundary",
        taskId: fixture.task.id,
        action: "updated",
        timestamp: "2026-01-02T00:00:00.000Z",
      });

      const result = getEventsByHabitatId(fixture.habitat.id, 10, 0, {
        since: "2026-01-01T00:00:00.000Z",
        until: "2026-01-02T00:00:00.000Z",
      });

      expect(result.total).toBe(1);
      expect(result.events.map((event) => event.id)).toEqual(["in-window"]);
    });

    it("skips the total count query when includeTotal is false while preserving page order and default totals", () => {
      const fixture = createHabitatFixture("Skip Total");
      insertEvent({ id: "e1", taskId: fixture.task.id, action: "created", timestamp: "2026-01-01T00:00:00.000Z" });
      insertEvent({ id: "e2", taskId: fixture.task.id, action: "claimed", timestamp: "2026-01-02T00:00:00.000Z" });
      insertEvent({ id: "e3", taskId: fixture.task.id, action: "completed", timestamp: "2026-01-03T00:00:00.000Z" });

      const selectSpy = vi.spyOn(getDb(), "select");
      const withTotal = getEventsByHabitatId(fixture.habitat.id, 2, 0);
      const callsWithTotal = selectSpy.mock.calls.length;
      selectSpy.mockClear();

      const withoutTotal = getEventsByHabitatId(fixture.habitat.id, 2, 0, { includeTotal: false });
      const callsWithoutTotal = selectSpy.mock.calls.length;
      selectSpy.mockRestore();

      expect(withTotal.total).toBe(3);
      expect(withTotal.events.map((e) => e.id)).toEqual(["e3", "e2"]);
      expect(withoutTotal.total).toBe(0);
      expect(withoutTotal.events.map((e) => e.id)).toEqual(["e3", "e2"]);
      expect(callsWithoutTotal).toBe(callsWithTotal - 1);
    });

    it("orders mixed-format timestamps by instant across pages through the activity route", async () => {
      const fx = createHabitatFixture("Mixed Formats");
      const rows: Array<[string, string]> = [
        ["evt-iso", "2026-05-27T05:00:00.000Z"],
        ["evt-space", "2026-05-27 06:30:00"],
        ["evt-tie-a", "2026-05-27T07:00:00.000Z"],
        ["evt-tie-b", "2026-05-27T12:30:00+05:30"],
      ];
      for (const [id, timestamp] of rows) insertEvent({ id, taskId: fx.task.id, action: "created", timestamp });
      const app = Fastify({ logger: false });
      app.setValidatorCompiler(validatorCompiler);
      app.setSerializerCompiler(serializerCompiler);
      await app.register(habitatAnalyticsRoutes, { prefix: "/api" });
      await app.ready();
      const token = jwt.sign({ sub: "user-1", username: "user-1", role: "admin" }, "dev-secret-change-in-production", { issuer: "orcy" });
      const get = async (q: string) => {
        const r = await app.inject({ method: "GET", url: `/api/habitats/${fx.habitat.id}/events?${q}`, headers: { authorization: `Bearer ${token}` } });
        expect(r.statusCode).toBe(200);
        return r.json() as { events: Array<{ id: string; timestamp: string }>; total: number };
      };
      const expected = ["evt-tie-b", "evt-tie-a", "evt-space", "evt-iso"];
      const p1 = await get("limit=2&offset=0");
      const p2 = await get("limit=2&offset=2");
      const joined = [...p1.events, ...p2.events];
      expect(joined.map((e) => e.id)).toEqual(expected);
      expect(joined.map((e) => e.timestamp)).toEqual(["2026-05-27T12:30:00+05:30", "2026-05-27T07:00:00.000Z", "2026-05-27 06:30:00", "2026-05-27T05:00:00.000Z"]);
      expect(p1.total).toBe(4);
      const since = await get(`limit=10&since=${encodeURIComponent("2026-05-27T06:00:00.000Z")}`);
      expect(since.events.map((e) => e.id)).toEqual(["evt-tie-b", "evt-tie-a", "evt-space"]);
      expect(since.total).toBe(3);
      expect(getEventsByHabitatId(fx.habitat.id, 500, 0, { since: "2026-05-27T00:00:00.000Z", until: "2026-05-28T00:00:00.000Z", includeTotal: false }).events.map((e) => e.id)).toEqual(expected);
      await app.close();
    });
  });

  describe("getTaskEventCountsByPeriods", () => {
    it("short-circuits to zero counts when the habitat has no missions", () => {
      const habitat = habitatRepo.createHabitat({ name: "No Missions" });
      const counts = getTaskEventCountsByPeriods(habitat.id, [
        { period: "p1", from: "2026-01-01T00:00:00.000Z", to: "2026-01-08T00:00:00.000Z" },
      ]);

      expect(counts.get("p1")).toEqual({ tasksCompleted: 0, tasksCreated: 0, tasksRejected: 0 });
    });

    it("counts completed, approved, created, and rejected actions per end-exclusive period within the habitat", () => {
      const target = createHabitatFixture("Target Counts");
      const other = createHabitatFixture("Other Counts");
      const periods = [
        { period: "recent", from: "2026-01-08T00:00:00.000Z", to: "2026-01-15T00:00:00.000Z" },
        { period: "older", from: "2026-01-01T00:00:00.000Z", to: "2026-01-08T00:00:00.000Z" },
      ];

      insertEvent({ id: "t-before", taskId: target.task.id, action: "completed", timestamp: "2025-12-31T23:59:59.999Z" });
      insertEvent({ id: "t-old-approved", taskId: target.task.id, action: "approved", timestamp: "2026-01-01T00:00:00.000Z" });
      insertEvent({ id: "t-old-rejected", taskId: target.task.id, action: "rejected", timestamp: "2026-01-07T23:59:59.999Z" });
      insertEvent({ id: "t-old-claimed", taskId: target.task.id, action: "claimed", timestamp: "2026-01-05T00:00:00.000Z" });
      insertEvent({ id: "t-recent-created", taskId: target.task.id, action: "created", timestamp: "2026-01-08T00:00:00.000Z" });
      insertEvent({ id: "t-recent-completed", taskId: target.task.id, action: "completed", timestamp: "2026-01-10T00:00:00.000Z" });
      insertEvent({ id: "t-at-end", taskId: target.task.id, action: "completed", timestamp: "2026-01-15T00:00:00.000Z" });
      insertEvent({ id: "t-other", taskId: other.task.id, action: "completed", timestamp: "2026-01-10T00:00:00.000Z" });

      const counts = getTaskEventCountsByPeriods(target.habitat.id, periods);

      expect(counts.get("recent")).toEqual({ tasksCompleted: 1, tasksCreated: 1, tasksRejected: 0 });
      expect(counts.get("older")).toEqual({ tasksCompleted: 1, tasksCreated: 0, tasksRejected: 1 });
    });

    it("normalizes space-separated datetime('now') and offset task timestamps against ISO period bounds", () => {
      const target = createHabitatFixture("Normalized Task Format");
      const periods = [
        { period: "recent", from: "2026-01-08T00:00:00.000Z", to: "2026-01-15T00:00:00.000Z" },
        { period: "older", from: "2026-01-01T00:00:00.000Z", to: "2026-01-08T00:00:00.000Z" },
      ];

      insertEvent({ id: "space-at-start", taskId: target.task.id, action: "created", timestamp: "2026-01-08 00:00:00" });
      insertEvent({ id: "offset-in-older", taskId: target.task.id, action: "approved", timestamp: "2026-01-08T05:29:59+05:30" });
      insertEvent({ id: "space-at-end", taskId: target.task.id, action: "completed", timestamp: "2026-01-15 00:00:00" });

      const counts = getTaskEventCountsByPeriods(target.habitat.id, periods);
      expect(counts.get("recent")).toEqual({ tasksCompleted: 0, tasksCreated: 1, tasksRejected: 0 });
      expect(counts.get("older")).toEqual({ tasksCompleted: 1, tasksCreated: 0, tasksRejected: 0 });
    });

    it("guards empty period lists in periodRangeBounds and aggregate queries", () => {
      const target = createHabitatFixture("Empty Periods");
      expect(() => periodRangeBounds([])).toThrow("periodRangeBounds requires at least one period");
      expect(getTaskEventCountsByPeriods(target.habitat.id, []).size).toBe(0);
    });

    it("normalizes noncanonical stored ISO values equivalently to SQLite strftime", () => {
      const target = createHabitatFixture("Noncanonical ISO Task");
      const periods = [
        { period: "older", from: "2025-12-07T00:00:00.000Z", to: "2025-12-08T00:00:00.000Z" },
        { period: "newer", from: "2025-12-08T00:00:00.000Z", to: "2025-12-09T00:00:00.000Z" },
        { period: "feb", from: "2025-02-28T00:00:00.000Z", to: "2025-03-01T00:00:00.000Z" },
        { period: "mar", from: "2025-03-01T00:00:00.000Z", to: "2025-03-02T00:00:00.000Z" },
      ];

      insertEvent({ id: "t-24h", taskId: target.task.id, action: "created", timestamp: "2025-12-07T24:00:00.000Z" });
      insertEvent({ id: "t-bad-sec", taskId: target.task.id, action: "created", timestamp: "2025-12-07T12:08:99.000Z" });
      insertEvent({ id: "t-canon", taskId: target.task.id, action: "created", timestamp: "2025-12-08T12:08:00.000Z" });
      insertEvent({ id: "t-nonleap", taskId: target.task.id, action: "completed", timestamp: "2025-02-29T12:00:00.000Z" });

      const counts = getTaskEventCountsByPeriods(target.habitat.id, periods);
      expect(counts.get("older")).toEqual({ tasksCompleted: 0, tasksCreated: 0, tasksRejected: 0 });
      expect(counts.get("newer")).toEqual({ tasksCompleted: 0, tasksCreated: 2, tasksRejected: 0 });
      expect(counts.get("feb")).toEqual({ tasksCompleted: 0, tasksCreated: 0, tasksRejected: 0 });
      expect(counts.get("mar")).toEqual({ tasksCompleted: 1, tasksCreated: 0, tasksRejected: 0 });

      const febPage = getEventsByHabitatId(target.habitat.id, 10, 0, {
        since: "2025-02-28T00:00:00.000Z",
        until: "2025-03-01T00:00:00.000Z",
      });
      expect(febPage.events).toEqual([]);
      const marPage = getEventsByHabitatId(target.habitat.id, 10, 0, {
        since: "2025-03-01T00:00:00.000Z",
        until: "2025-03-02T00:00:00.000Z",
      });
      expect(marPage.events.map((e) => e.id)).toEqual(["t-nonleap"]);
    });
  });

  describe("getHabitatStats", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-15T12:00:00.000Z"));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("returns zero stats when the habitat has no missions", () => {
      const habitat = habitatRepo.createHabitat({ name: "Stats Empty" });

      const result = getHabitatStats(habitat.id);

      expect(result).toEqual({
        cycleTime: { averageMinutes: 0, medianMinutes: 0, count: 0 },
        throughput: { today: 0, thisWeek: 0, thisMonth: 0 },
        wipHealth: [],
        missionSummary: {
          total: 0,
          completed: 0,
          blocked: 0,
          byStatus: { not_started: 0, in_progress: 0, review: 0, done: 0, failed: 0 },
        },
      });
    });

    it("computes cycle time and throughput for completed task events", () => {
      const fixture = createHabitatFixture("Stats");
      insertEvent({
        id: "claimed-event",
        taskId: fixture.task.id,
        action: "claimed",
        timestamp: minutesAgo(90),
      });
      insertEvent({
        id: "completed-event",
        taskId: fixture.task.id,
        action: "completed",
        timestamp: minutesAgo(30),
      });

      const result = getHabitatStats(fixture.habitat.id);

      expect(result).toEqual({
        cycleTime: { averageMinutes: 60, medianMinutes: 60, count: 1 },
        throughput: { today: 1, thisWeek: 1, thisMonth: 1 },
        wipHealth: [],
        missionSummary: {
          total: 0,
          completed: 0,
          blocked: 0,
          byStatus: { not_started: 0, in_progress: 0, review: 0, done: 0, failed: 0 },
        },
      });
    });
  });
});
