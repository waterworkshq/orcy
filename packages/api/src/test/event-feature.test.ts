import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb, closeDb, initTestDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import {
  createMissionEvent,
  getMissionEventById,
  getMissionEventCountsByPeriods,
  getMissionEventsByHabitatId,
  getMissionEventsByMissionId,
} from "../repositories/events/event-feature.js";
import { columns, habitats, missionEvents, missions } from "../db/schema/index.js";
import { setAuditActor, runWithAuditProvenance } from "../services/auditProvenanceContext.js";

beforeEach(async () => {
  await initTestDb();
  const db = getDb();
  db.delete(missionEvents).run();
  db.delete(missions).run();
  db.delete(columns).run();
  db.delete(habitats).run();
});

afterEach(() => {
  vi.useRealTimers();
  closeDb();
});

function createMissionFixture(name: string) {
  const habitat = habitatRepo.createHabitat({ name: `${name} Habitat` });
  const column = columnRepo.createColumn({
    habitatId: habitat.id,
    name: `${name} Todo`,
    order: 0,
    requiresClaim: false,
  });
  const mission = missionRepo.createMission({
    habitatId: habitat.id,
    columnId: column.id,
    title: `${name} Mission`,
    createdBy: "user-1",
  });
  return { habitat, column, mission };
}

describe("mission event repository", () => {
  it("creates and retrieves a mission event with defaults and metadata", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-28T10:00:00.000Z"));
    const fixture = createMissionFixture("Create");

    const event = createMissionEvent({
      missionId: fixture.mission.id,
      actorType: "human",
      actorId: "user-1",
      action: "moved",
      fromColumnId: fixture.column.id,
      toColumnId: "next-column",
      fromStatus: "not_started",
      toStatus: "in_progress",
      metadata: { reason: "ready" },
    });

    expect(event).toMatchObject({
      missionId: fixture.mission.id,
      actorType: "human",
      actorId: "user-1",
      action: "moved",
      fromColumnId: fixture.column.id,
      toColumnId: "next-column",
      fromStatus: "not_started",
      toStatus: "in_progress",
      metadata: { reason: "ready" },
      timestamp: "2026-05-28T10:00:00.000Z",
    });
    expect(getMissionEventById(event.id)).toEqual(event);
  });

  it("adds request audit provenance metadata when context is active", () => {
    const fixture = createMissionFixture("Provenance");

    const event = runWithAuditProvenance(
      {
        source: "rest_api",
        requestId: "req-1",
        method: "PATCH",
        route: "/missions/:missionId",
      },
      () => {
        setAuditActor("human", "user-1");
        return createMissionEvent({
          missionId: fixture.mission.id,
          actorType: "human",
          actorId: "user-1",
          action: "updated",
          metadata: { reason: "rename" },
        });
      },
    );

    expect(event.metadata).toMatchObject({
      reason: "rename",
      audit: {
        source: "rest_api",
        requestId: "req-1",
        method: "PATCH",
        route: "/missions/:missionId",
        actorType: "human",
        actorId: "user-1",
      },
    });
  });

  it("returns mission events newest first with independent total count", () => {
    vi.useFakeTimers();
    const fixture = createMissionFixture("Mission List");

    vi.setSystemTime(new Date("2026-05-28T10:00:00.000Z"));
    const oldest = createMissionEvent({
      missionId: fixture.mission.id,
      actorType: "system",
      actorId: "system",
      action: "created",
    });
    vi.setSystemTime(new Date("2026-05-28T10:05:00.000Z"));
    createMissionEvent({
      missionId: fixture.mission.id,
      actorType: "human",
      actorId: "user-1",
      action: "updated",
    });
    vi.setSystemTime(new Date("2026-05-28T10:10:00.000Z"));
    const newest = createMissionEvent({
      missionId: fixture.mission.id,
      actorType: "agent",
      actorId: "agent-1",
      action: "completed",
    });

    const result = getMissionEventsByMissionId(fixture.mission.id, 1, 0);

    expect(result.total).toBe(3);
    expect(result.events.map((event) => event.id)).toEqual([newest.id]);
    expect(
      getMissionEventsByMissionId(fixture.mission.id, 10, 2).events.map((event) => event.id),
    ).toEqual([oldest.id]);
  });

  it("returns only events for missions in the requested habitat", () => {
    vi.useFakeTimers();
    const target = createMissionFixture("Target");
    const other = createMissionFixture("Other");

    vi.setSystemTime(new Date("2026-05-28T10:00:00.000Z"));
    const targetOld = createMissionEvent({
      missionId: target.mission.id,
      actorType: "human",
      actorId: "user-1",
      action: "created",
    });
    vi.setSystemTime(new Date("2026-05-28T10:05:00.000Z"));
    createMissionEvent({
      missionId: other.mission.id,
      actorType: "human",
      actorId: "user-1",
      action: "created",
    });
    vi.setSystemTime(new Date("2026-05-28T10:10:00.000Z"));
    const targetNew = createMissionEvent({
      missionId: target.mission.id,
      actorType: "agent",
      actorId: "agent-1",
      action: "updated",
    });

    const result = getMissionEventsByHabitatId(target.habitat.id, 10, 0);

    expect(result.total).toBe(2);
    expect(result.events.map((event) => event.id)).toEqual([targetNew.id, targetOld.id]);
  });

  it("short-circuits habitat event lookup when the habitat has no missions", () => {
    const habitat = habitatRepo.createHabitat({ name: "Empty Habitat" });

    expect(getMissionEventsByHabitatId(habitat.id)).toEqual({ events: [], total: 0 });
    expect(
      getMissionEventCountsByPeriods(habitat.id, [
        { period: "p1", from: "2026-05-28T00:00:00.000Z", to: "2026-05-29T00:00:00.000Z" },
      ]).get("p1"),
    ).toEqual({ missionsCompleted: 0, missionsCreated: 0 });
  });

  it("filters habitat mission events by since/until and counts periods via SQL aggregation", () => {
    const target = createMissionFixture("Aggregate Target");
    const other = createMissionFixture("Aggregate Other");
    const db = getDb();

    const rows: Array<typeof missionEvents.$inferInsert> = [
      { id: "m-before", missionId: target.mission.id, actorType: "agent", actorId: "a1", action: "completed", metadata: {}, timestamp: "2026-05-01T23:59:59.999Z" },
      { id: "m-old-created", missionId: target.mission.id, actorType: "agent", actorId: "a1", action: "created", metadata: {}, timestamp: "2026-05-02T00:00:00.000Z" },
      { id: "m-old-updated", missionId: target.mission.id, actorType: "agent", actorId: "a1", action: "updated", metadata: {}, timestamp: "2026-05-05T00:00:00.000Z" },
      { id: "m-new-completed", missionId: target.mission.id, actorType: "agent", actorId: "a1", action: "completed", metadata: {}, timestamp: "2026-05-10T00:00:00.000Z" },
      { id: "m-at-end", missionId: target.mission.id, actorType: "agent", actorId: "a1", action: "completed", metadata: {}, timestamp: "2026-05-20T00:00:00.000Z" },
      { id: "m-other", missionId: other.mission.id, actorType: "agent", actorId: "a1", action: "completed", metadata: {}, timestamp: "2026-05-10T00:00:00.000Z" },
      { id: "m-orphan", missionId: "missing-mission", actorType: "agent", actorId: "a1", action: "completed", metadata: {}, timestamp: "2026-05-10T00:00:00.000Z" },
    ];
    db.insert(missionEvents).values(rows).run();

    const filtered = getMissionEventsByHabitatId(target.habitat.id, 10, 0, {
      since: "2026-05-02T00:00:00.000Z",
      until: "2026-05-20T00:00:00.000Z",
    });
    expect(filtered.total).toBe(3);
    expect(filtered.events.map((e) => e.id)).toEqual(["m-new-completed", "m-old-updated", "m-old-created"]);

    const selectSpy = vi.spyOn(getDb(), "select");
    getMissionEventsByHabitatId(target.habitat.id, 2, 0, {
      since: "2026-05-02T00:00:00.000Z",
      until: "2026-05-20T00:00:00.000Z",
    });
    const callsWithTotal = selectSpy.mock.calls.length;
    selectSpy.mockClear();

    const withoutTotal = getMissionEventsByHabitatId(target.habitat.id, 2, 0, {
      since: "2026-05-02T00:00:00.000Z",
      until: "2026-05-20T00:00:00.000Z",
      includeTotal: false,
    });
    const callsWithoutTotal = selectSpy.mock.calls.length;
    selectSpy.mockRestore();

    expect(withoutTotal.total).toBe(0);
    expect(withoutTotal.events.map((e) => e.id)).toEqual(["m-new-completed", "m-old-updated"]);
    expect(callsWithoutTotal).toBe(callsWithTotal - 1);

    const counts = getMissionEventCountsByPeriods(target.habitat.id, [
      { period: "recent", from: "2026-05-10T00:00:00.000Z", to: "2026-05-20T00:00:00.000Z" },
      { period: "older", from: "2026-05-02T00:00:00.000Z", to: "2026-05-10T00:00:00.000Z" },
    ]);
    expect(counts.get("recent")).toEqual({ missionsCompleted: 1, missionsCreated: 0 });
    expect(counts.get("older")).toEqual({ missionsCompleted: 0, missionsCreated: 1 });

    // Also verify space-separated datetime('now') and offset timestamps normalize cleanly
    db.insert(missionEvents)
      .values([
        { id: "m-space-start", missionId: target.mission.id, actorType: "agent", actorId: "a1", action: "created", metadata: {}, timestamp: "2026-05-10 00:00:00" },
        { id: "m-offset-end", missionId: target.mission.id, actorType: "agent", actorId: "a1", action: "completed", metadata: {}, timestamp: "2026-05-20T05:30:00+05:30" },
      ])
      .run();

    const normalizedCounts = getMissionEventCountsByPeriods(target.habitat.id, [
      { period: "recent", from: "2026-05-10T00:00:00.000Z", to: "2026-05-20T00:00:00.000Z" },
      { period: "older", from: "2026-05-02T00:00:00.000Z", to: "2026-05-10T00:00:00.000Z" },
    ]);
    expect(normalizedCounts.get("recent")).toEqual({ missionsCompleted: 1, missionsCreated: 1 });
    expect(normalizedCounts.get("older")).toEqual({ missionsCompleted: 0, missionsCreated: 1 });

    // Noncanonical stored ISO values (24:00 rollover, invalid seconds, non-leap Feb 29) match SQLite strftime semantics
    db.insert(missionEvents)
      .values([
        { id: "m-24h", missionId: target.mission.id, actorType: "agent", actorId: "a1", action: "created", metadata: {}, timestamp: "2025-12-07T24:00:00.000Z" },
        { id: "m-bad-sec", missionId: target.mission.id, actorType: "agent", actorId: "a1", action: "created", metadata: {}, timestamp: "2025-12-07T12:08:99.000Z" },
        { id: "m-canon", missionId: target.mission.id, actorType: "agent", actorId: "a1", action: "created", metadata: {}, timestamp: "2025-12-08T12:08:00.000Z" },
        { id: "m-nonleap", missionId: target.mission.id, actorType: "agent", actorId: "a1", action: "completed", metadata: {}, timestamp: "2025-02-29T12:00:00.000Z" },
      ])
      .run();

    const noncanonicalCounts = getMissionEventCountsByPeriods(target.habitat.id, [
      { period: "older", from: "2025-12-07T00:00:00.000Z", to: "2025-12-08T00:00:00.000Z" },
      { period: "newer", from: "2025-12-08T00:00:00.000Z", to: "2025-12-09T00:00:00.000Z" },
      { period: "feb", from: "2025-02-28T00:00:00.000Z", to: "2025-03-01T00:00:00.000Z" },
      { period: "mar", from: "2025-03-01T00:00:00.000Z", to: "2025-03-02T00:00:00.000Z" },
    ]);
    expect(noncanonicalCounts.get("older")).toEqual({ missionsCompleted: 0, missionsCreated: 0 });
    expect(noncanonicalCounts.get("newer")).toEqual({ missionsCompleted: 0, missionsCreated: 2 });
    expect(noncanonicalCounts.get("feb")).toEqual({ missionsCompleted: 0, missionsCreated: 0 });
    expect(noncanonicalCounts.get("mar")).toEqual({ missionsCompleted: 1, missionsCreated: 0 });
  });
});
