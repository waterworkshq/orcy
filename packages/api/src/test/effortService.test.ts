import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { missions } from "../db/schema/index.js";
import * as taskRepo from "../repositories/task.js";
import * as missionRepo from "../repositories/mission.js";
import * as habitatService from "../services/habitatService.js";
import * as agentRepo from "../repositories/agent.js";
import * as effortRepo from "../repositories/effortEntry.js";
import * as timeRepo from "../repositories/timeTracking.js";
import * as eventRepo from "../repositories/events/index.js";

vi.mock("../sse/broadcaster.js", () => ({
  sseBroadcaster: { publish: vi.fn() },
}));

import * as effortService from "../services/effortService.js";
import { sseBroadcaster } from "../sse/broadcaster.js";

let habitatId: string;
let columnId: string;
let missionId: string;
let agentId: string;

function setupHabitat() {
  const { habitat, columns } = habitatService.createHabitat({
    name: "Service Test Habitat",
    defaultColumns: true,
  });
  habitatId = habitat.id;
  columnId = columns[0].id;

  const mission = missionRepo.createMission({
    habitatId,
    columnId,
    title: "Service Test Mission",
    createdBy: "test-user",
  });
  missionId = mission.id;

  const { agent } = agentRepo.createAgent({
    name: `service-agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    type: "claude-code",
    domain: "fullstack",
    capabilities: ["typescript"],
  });
  agentId = agent.id;
}

beforeEach(async () => {
  await initTestDb();
  setupHabitat();
  vi.clearAllMocks();
});

afterEach(() => {
  closeDb();
});

describe("logEffort", () => {
  it("creates entry with human_manual source for human actor", () => {
    const task = taskRepo.createTask({
      missionId,
      title: "Log human task",
      createdBy: "test-user",
    });
    const entry = effortService.logEffort(task.id, "human", "user-1", {
      minutes: 30,
      note: "Did stuff",
    });

    expect(entry.actorType).toBe("human");
    expect(entry.source).toBe("human_manual");
    expect(entry.minutes).toBe(30);
  });

  it("creates entry with agent_reported source for agent actor", () => {
    const task = taskRepo.createTask({
      missionId,
      title: "Log agent task",
      createdBy: "test-user",
    });
    const entry = effortService.logEffort(task.id, "agent", agentId, { minutes: 45 });

    expect(entry.actorType).toBe("agent");
    expect(entry.source).toBe("agent_reported");
    expect(entry.minutes).toBe(45);
  });

  it("throws if minutes is not a positive integer", () => {
    const task = taskRepo.createTask({
      missionId,
      title: "Invalid minutes task",
      createdBy: "test-user",
    });

    expect(() => effortService.logEffort(task.id, "human", null, { minutes: 0 })).toThrow(
      "minutes must be a positive integer",
    );
    expect(() => effortService.logEffort(task.id, "human", null, { minutes: -5 })).toThrow(
      "minutes must be a positive integer",
    );
    expect(() => effortService.logEffort(task.id, "human", null, { minutes: 1.5 })).toThrow(
      "minutes must be a positive integer",
    );
  });

  it("throws if actor_id is missing for human or agent entries", () => {
    const task = taskRepo.createTask({
      missionId,
      title: "Missing actor task",
      createdBy: "test-user",
    });

    expect(() => effortService.logEffort(task.id, "human", null, { minutes: 10 })).toThrow(
      "actor_id is required for human and agent effort entries",
    );
    expect(() => effortService.logEffort(task.id, "agent", null, { minutes: 10 })).toThrow(
      "actor_id is required for human and agent effort entries",
    );
  });

  it("recalculates task metrics after logging", () => {
    const task = taskRepo.createTask({
      missionId,
      title: "Recalc after log task",
      createdBy: "test-user",
    });
    effortService.logEffort(task.id, "human", "user-1", { minutes: 60 });

    const updated = taskRepo.getTaskById(task.id);
    expect(updated?.actualMinutes).toBe(60);
  });

  it("publishes SSE event", () => {
    const task = taskRepo.createTask({ missionId, title: "SSE task", createdBy: "test-user" });
    effortService.logEffort(task.id, "human", "user-1", { minutes: 15 });

    expect(sseBroadcaster.publish).toHaveBeenCalledOnce();
    const call = vi.mocked(sseBroadcaster.publish).mock.calls[0];
    expect(call[1].type).toBe("effort.updated");
    expect(call[1].data).toMatchObject({ minutes: 15, actorType: "human" });
  });

  it("records an audit-visible task event", () => {
    const task = taskRepo.createTask({
      missionId,
      title: "Audit log task",
      createdBy: "test-user",
    });

    const entry = effortService.logEffort(task.id, "human", "user-1", {
      minutes: 25,
      source: "human_manual",
      note: "Audit note",
    });

    const events = eventRepo.getEventsByTaskId(task.id).events;
    const event = events.find((e) => e.action === "effort_logged");
    expect(event).toMatchObject({
      taskId: task.id,
      actorType: "human",
      actorId: "user-1",
      action: "effort_logged",
    });
    expect(event?.metadata).toMatchObject({
      effortEntryId: entry.id,
      minutes: 25,
      source: "human_manual",
      note: "Audit note",
    });
  });
});

describe("correctEffortEntry", () => {
  it("creates correction_adjustment entry with correctsEntryId", () => {
    const task = taskRepo.createTask({ missionId, title: "Correct task", createdBy: "test-user" });
    const original = effortRepo.createEffortEntry({
      taskId: task.id,
      actorType: "human",
      minutes: 60,
      source: "human_manual",
    });

    const correction = effortService.correctEffortEntry(task.id, original.id, "human", "user-1", {
      minutesDelta: -10,
      correctionReason: "Overcounted",
    });

    expect(correction.source).toBe("correction_adjustment");
    expect(correction.correctsEntryId).toBe(original.id);
    expect(correction.minutes).toBe(-10);
  });

  it("throws if entry not found", () => {
    const task = taskRepo.createTask({ missionId, title: "No entry task", createdBy: "test-user" });

    expect(() =>
      effortService.correctEffortEntry(task.id, "nonexistent", "human", "user-1", {
        minutesDelta: -5,
        correctionReason: "reason",
      }),
    ).toThrow("Effort entry not found");
  });

  it("throws if minutesDelta is 0", () => {
    const task = taskRepo.createTask({
      missionId,
      title: "Zero delta task",
      createdBy: "test-user",
    });
    const entry = effortRepo.createEffortEntry({
      taskId: task.id,
      actorType: "human",
      minutes: 30,
      source: "human_manual",
    });

    expect(() =>
      effortService.correctEffortEntry(task.id, entry.id, "human", null, {
        minutesDelta: 0,
        correctionReason: "reason",
      }),
    ).toThrow("minutesDelta cannot be 0");
  });

  it("throws if correctionReason is empty", () => {
    const task = taskRepo.createTask({
      missionId,
      title: "Empty reason task",
      createdBy: "test-user",
    });
    const entry = effortRepo.createEffortEntry({
      taskId: task.id,
      actorType: "human",
      minutes: 30,
      source: "human_manual",
    });

    expect(() =>
      effortService.correctEffortEntry(task.id, entry.id, "human", null, {
        minutesDelta: -5,
        correctionReason: "",
      }),
    ).toThrow("correctionReason is required");
  });

  it("allows negative minutesDelta", () => {
    const task = taskRepo.createTask({
      missionId,
      title: "Negative delta task",
      createdBy: "test-user",
    });
    const entry = effortRepo.createEffortEntry({
      taskId: task.id,
      actorType: "human",
      minutes: 30,
      source: "human_manual",
    });

    const correction = effortService.correctEffortEntry(task.id, entry.id, "human", "user-1", {
      minutesDelta: -10,
      correctionReason: "Reduce",
    });
    expect(correction.minutes).toBe(-10);
  });

  it("recalculates task metrics after correction", () => {
    const task = taskRepo.createTask({
      missionId,
      title: "Correct recalc task",
      createdBy: "test-user",
    });
    const original = effortRepo.createEffortEntry({
      taskId: task.id,
      actorType: "human",
      minutes: 60,
      source: "human_manual",
    });

    effortService.correctEffortEntry(task.id, original.id, "human", "user-1", {
      minutesDelta: -15,
      correctionReason: "Adjusted down",
    });

    const updated = taskRepo.getTaskById(task.id);
    expect(updated?.actualMinutes).toBe(45);
  });

  it("records an audit-visible task event for corrections", () => {
    const task = taskRepo.createTask({
      missionId,
      title: "Audit correction task",
      createdBy: "test-user",
    });
    const original = effortRepo.createEffortEntry({
      taskId: task.id,
      actorType: "human",
      minutes: 60,
      source: "human_manual",
    });

    const correction = effortService.correctEffortEntry(task.id, original.id, "agent", agentId, {
      minutesDelta: -10,
      correctionReason: "Duplicate timer",
      note: "Adjusted from review",
    });

    const events = eventRepo.getEventsByTaskId(task.id).events;
    const event = events.find((e) => e.action === "effort_corrected");
    expect(event).toMatchObject({
      taskId: task.id,
      actorType: "agent",
      actorId: agentId,
      action: "effort_corrected",
    });
    expect(event?.metadata).toMatchObject({
      effortEntryId: correction.id,
      correctsEntryId: original.id,
      minutesDelta: -10,
      correctionReason: "Duplicate timer",
      note: "Adjusted from review",
    });
  });
});

describe("getTaskEffortReport", () => {
  it("returns null for non-existent task", () => {
    const report = effortService.getTaskEffortReport("nonexistent-id");
    expect(report).toBeNull();
  });

  it("returns full report with totals, bySource, byActor, entries", () => {
    const task = taskRepo.createTask({
      missionId,
      title: "Report task",
      createdBy: "test-user",
      estimatedMinutes: 60,
    });
    effortRepo.createEffortEntry({
      taskId: task.id,
      actorType: "human",
      minutes: 30,
      source: "human_manual",
    });

    const report = effortService.getTaskEffortReport(task.id);

    expect(report).not.toBeNull();
    expect(report!.target.type).toBe("task");
    expect(report!.target.id).toBe(task.id);
    expect(report!.totals.loggedEffortMinutes).toBe(30);
    expect(report!.bySource["human_manual"]).toBe(30);
    expect(report!.byActor).toHaveLength(1);
    expect(report!.entries).toHaveLength(1);
    expect(report!.estimate.plannedMinutes).toBe(60);
  });

  it("computes accuracy with logged_effort basis when logged effort exists", () => {
    const task = taskRepo.createTask({
      missionId,
      title: "Accuracy logged task",
      createdBy: "test-user",
      estimatedMinutes: 60,
    });
    effortRepo.createEffortEntry({
      taskId: task.id,
      actorType: "human",
      minutes: 30,
      source: "human_manual",
    });

    const report = effortService.getTaskEffortReport(task.id);

    expect(report!.accuracy.basis).toBe("logged_effort");
    expect(report!.accuracy.estimationAccuracy).toBeCloseTo(0.5);
  });

  it("computes logged_effort accuracy with correction adjustments", () => {
    const task = taskRepo.createTask({
      missionId,
      title: "Accuracy correction task",
      createdBy: "test-user",
      estimatedMinutes: 40,
    });
    const original = effortRepo.createEffortEntry({
      taskId: task.id,
      actorType: "human",
      minutes: 30,
      source: "human_manual",
    });
    effortRepo.createEffortEntry({
      taskId: task.id,
      actorType: "human",
      minutes: -10,
      source: "correction_adjustment",
      correctsEntryId: original.id,
      correctionReason: "Overcounted",
    });

    const report = effortService.getTaskEffortReport(task.id);

    expect(report!.accuracy.basis).toBe("logged_effort");
    expect(report!.accuracy.estimationAccuracy).toBeCloseTo(0.5);
  });

  it("computes accuracy with inferred_only basis when only inferred exists", () => {
    const task = taskRepo.createTask({
      missionId,
      title: "Accuracy inferred task",
      createdBy: "test-user",
      estimatedMinutes: 60,
    });
    timeRepo.createTimeRecord({
      taskId: task.id,
      agentId,
      minutesSpent: 30,
      statusDuringWork: "in_progress",
    });

    const report = effortService.getTaskEffortReport(task.id);

    expect(report!.accuracy.basis).toBe("inferred_only");
    expect(report!.accuracy.estimationAccuracy).toBeCloseTo(0.5);
  });

  it("adds overlap warning when both logged and inferred exist", () => {
    const task = taskRepo.createTask({ missionId, title: "Overlap task", createdBy: "test-user" });
    effortRepo.createEffortEntry({
      taskId: task.id,
      actorType: "human",
      minutes: 30,
      source: "human_manual",
    });
    timeRepo.createTimeRecord({
      taskId: task.id,
      agentId,
      minutesSpent: 20,
      statusDuringWork: "in_progress",
    });

    const report = effortService.getTaskEffortReport(task.id);

    expect(report!.warnings.length).toBeGreaterThan(0);
    expect(report!.warnings[0]).toContain("overlap");
  });
});

describe("getMissionEffortReport", () => {
  it("returns the empty report for an existing mission with no tasks", () => {
    const mission = missionRepo.createMission({
      habitatId,
      columnId,
      title: "Empty mission",
      createdBy: "test-user",
    });
    const report = effortService.getMissionEffortReport(mission.id);
    expect(report).not.toBeNull();
    expect(report!.target).toEqual({ type: "mission", id: mission.id });
    expect(report!.estimate.plannedMinutes).toBeNull();
    expect(report!.totals).toEqual({
      loggedEffortMinutes: 0,
      inferredPresenceMinutes: 0,
      correctionAdjustmentMinutes: 0,
      totalAccountedMinutes: 0,
    });
    expect(report!.tasks).toEqual([]);
    expect(report!.byActor).toEqual([]);
    expect(report!.warnings).toEqual([]);
  });

  it("returns null for a missing mission", () => {
    expect(effortService.getMissionEffortReport("missing-mission-id")).toBeNull();
  });

  it("returns the same report for both admitted spellings of one stored Mission", () => {
    // Historical resolver fixture: the schema accepts a `mission-`-prefixed
    // Mission row and getMissionById resolves it from its bare UUID too. Tasks
    // are FK-bound to exactly this row, so no split-storage is assumed.
    const addition = randomUUID();
    const storedId = `mission-${addition}`;
    getDb()
      .insert(missions)
      .values({
        id: storedId,
        habitatId,
        columnId,
        title: "Prefixed stored mission",
        createdBy: "test-user",
      })
      .run();
    const task = taskRepo.createTask({
      missionId: storedId,
      title: "Prefixed-stored task",
      createdBy: "test-user",
    });
    effortRepo.createEffortEntry({
      taskId: task.id,
      actorType: "human",
      minutes: 15,
      source: "human_manual",
    });

    const byExact = effortService.getMissionEffortReport(storedId);
    const byBare = effortService.getMissionEffortReport(addition);

    expect(byExact).not.toBeNull();
    expect(byBare).toEqual(byExact);
    expect(byExact!.target.id).toBe(storedId);
    expect(byExact!.tasks).toHaveLength(1);
    expect(byExact!.totals.loggedEffortMinutes).toBe(15);
  });

  it("excludes Tasks owned by a distinct Mission named miss-<id>", () => {
    const shadowId = `miss-${missionId}`;
    getDb()
      .insert(missions)
      .values({
        id: shadowId,
        habitatId,
        columnId,
        title: "Alias shadow mission",
        createdBy: "test-user",
      })
      .run();
    const ownTask = taskRepo.createTask({ missionId, title: "Own task", createdBy: "test-user" });
    const shadowTask = taskRepo.createTask({
      missionId: shadowId,
      title: "Shadow task",
      createdBy: "test-user",
    });
    effortRepo.createEffortEntry({
      taskId: ownTask.id,
      actorType: "human",
      minutes: 10,
      source: "human_manual",
    });
    effortRepo.createEffortEntry({
      taskId: shadowTask.id,
      actorType: "human",
      minutes: 40,
      source: "human_manual",
    });

    const report = effortService.getMissionEffortReport(missionId);

    expect(report!.target.id).toBe(missionId);
    expect(report!.tasks.map((task) => task.taskId)).toEqual([ownTask.id]);
    expect(report!.totals.loggedEffortMinutes).toBe(10);
  });

  it("excludes a distinct miss-mission-<id> Mission for a stored mission-prefixed id", () => {
    const addition = randomUUID();
    const storedId = `mission-${addition}`;
    const shadowId = `miss-${storedId}`;
    for (const id of [storedId, shadowId]) {
      getDb()
        .insert(missions)
        .values({
          id,
          habitatId,
          columnId,
          title: `Stored ${id}`,
          createdBy: "test-user",
        })
        .run();
    }
    const ownTask = taskRepo.createTask({
      missionId: storedId,
      title: "Prefixed own task",
      createdBy: "test-user",
    });
    const shadowTask = taskRepo.createTask({
      missionId: shadowId,
      title: "Prefixed shadow task",
      createdBy: "test-user",
    });
    effortRepo.createEffortEntry({
      taskId: ownTask.id,
      actorType: "human",
      minutes: 15,
      source: "human_manual",
    });
    effortRepo.createEffortEntry({
      taskId: shadowTask.id,
      actorType: "human",
      minutes: 25,
      source: "human_manual",
    });

    const byExact = effortService.getMissionEffortReport(storedId);
    const byBare = effortService.getMissionEffortReport(addition);

    for (const report of [byExact, byBare]) {
      expect(report!.target.id).toBe(storedId);
      expect(report!.tasks.map((task) => task.taskId)).toEqual([ownTask.id]);
      expect(report!.totals.loggedEffortMinutes).toBe(15);
    }
  });

  it("keeps distinct Missions' aggregates separate", () => {
    const otherMission = missionRepo.createMission({
      habitatId,
      columnId,
      title: "Distinct mission",
      createdBy: "test-user",
    });
    const ownTask = taskRepo.createTask({
      missionId,
      title: "Own task",
      createdBy: "test-user",
    });
    const otherTask = taskRepo.createTask({
      missionId: otherMission.id,
      title: "Other task",
      createdBy: "test-user",
    });
    effortRepo.createEffortEntry({
      taskId: ownTask.id,
      actorType: "human",
      minutes: 10,
      source: "human_manual",
    });
    effortRepo.createEffortEntry({
      taskId: otherTask.id,
      actorType: "human",
      minutes: 40,
      source: "human_manual",
    });

    const ownReport = effortService.getMissionEffortReport(missionId);
    const otherReport = effortService.getMissionEffortReport(otherMission.id);

    expect(ownReport!.target.id).toBe(missionId);
    expect(ownReport!.tasks.map((task) => task.taskId)).toEqual([ownTask.id]);
    expect(ownReport!.totals.loggedEffortMinutes).toBe(10);
    expect(otherReport!.target.id).toBe(otherMission.id);
    expect(otherReport!.tasks.map((task) => task.taskId)).toEqual([otherTask.id]);
    expect(otherReport!.totals.loggedEffortMinutes).toBe(40);
  });

  it("aggregates task totals into mission totals", () => {
    const task1 = taskRepo.createTask({ missionId, title: "Agg task 1", createdBy: "test-user" });
    const task2 = taskRepo.createTask({ missionId, title: "Agg task 2", createdBy: "test-user" });
    effortRepo.createEffortEntry({
      taskId: task1.id,
      actorType: "human",
      minutes: 20,
      source: "human_manual",
    });
    effortRepo.createEffortEntry({
      taskId: task2.id,
      actorType: "human",
      minutes: 30,
      source: "human_manual",
    });

    const report = effortService.getMissionEffortReport(missionId);

    expect(report).not.toBeNull();
    expect(report!.totals.loggedEffortMinutes).toBe(50);
    expect(report!.tasks).toHaveLength(2);
  });

  it("aggregates actor data across tasks", () => {
    const task1 = taskRepo.createTask({
      missionId,
      title: "Actor agg task 1",
      createdBy: "test-user",
    });
    const task2 = taskRepo.createTask({
      missionId,
      title: "Actor agg task 2",
      createdBy: "test-user",
    });
    effortRepo.createEffortEntry({
      taskId: task1.id,
      actorType: "agent",
      actorId: agentId,
      minutes: 20,
      source: "agent_reported",
    });
    effortRepo.createEffortEntry({
      taskId: task2.id,
      actorType: "agent",
      actorId: agentId,
      minutes: 30,
      source: "agent_reported",
    });

    const report = effortService.getMissionEffortReport(missionId);

    const agentActor = report!.byActor.find((a) => a.actorId === agentId);
    expect(agentActor?.loggedEffortMinutes).toBe(50);
  });
});
