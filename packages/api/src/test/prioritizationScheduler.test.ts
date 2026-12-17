import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyBaseLogger } from "fastify";
import { closeDb, initTestDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import { startAllSchedulers } from "../services/scheduler.js";
import type { PrioritizationSettings } from "../models/index.js";

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-15T09:00:00Z");

function settings(minutes: number, enabled = true): PrioritizationSettings {
  return {
    enabled,
    evaluateIntervalMinutes: minutes,
    fallbackToManual: true,
    rules: [{
      id: "fixture-bump",
      name: "Fixture: increase priority",
      enabled: true,
      condition: { type: "or", conditions: [
        { type: "priority_is", priority: "low" },
        { type: "priority_is", priority: "medium" },
        { type: "priority_is", priority: "high" },
      ] },
      action: { type: "bump_priority", value: 1 },
      priority: 1,
    }],
  };
}

function seed(name: string, configured?: PrioritizationSettings) {
  const habitat = habitatRepo.createHabitat({ name });
  if (configured) habitatRepo.updateHabitat(habitat.id, { prioritizationSettings: configured });
  const { id: columnId } = columnRepo.createColumn({
    habitatId: habitat.id,
    name: "Backlog",
    order: 0,
    requiresClaim: false,
  });
  const mission = missionRepo.createMission({
    habitatId: habitat.id,
    columnId,
    title: "Fixture mission",
    createdBy: "human",
    dueAt: new Date(NOW - MINUTE).toISOString(),
  });
  const task = taskRepo.createTask({
    missionId: mission.id,
    title: "Fixture task",
    priority: "low",
    createdBy: "human",
  });
  return { habitat, priority: () => taskRepo.getTaskById(task.id)?.priority };
}

// Exercise the production timer callback only; no other scheduled job runs on this clock.
function mountPrioritizationJob() {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;
  const timer = vi.spyOn(globalThis, "setInterval");
  const schedulers = startAllSchedulers(log);
  try {
    const job = timer.mock.calls.find(([callback]) =>
      String(callback).includes("Prioritization evaluation completed"),
    );
    expect(job).toBeDefined();
    const run = job![0] as () => void;
    return {
      delay: job![1],
      tickAt(minutes: number) {
        vi.setSystemTime(NOW + minutes * MINUTE);
        run();
      },
    };
  } finally {
    schedulers.stop();
    timer.mockRestore();
  }
}

beforeEach(async () => {
  await initTestDb();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  closeDb();
});

describe("scheduled prioritization", () => {
  it("evaluates each enabled Habitat on its stored interval, defaulting to five minutes", () => {
    const fast = seed("One minute", settings(1));
    const slow = seed("Fourteen minutes", settings(14));
    const standard = seed("Defaults");
    const disabled = seed("Disabled", settings(1, false));
    const job = mountPrioritizationJob();

    job.tickAt(1);
    expect([fast.priority(), slow.priority(), standard.priority(), disabled.priority()])
      .toEqual(["medium", "low", "low", "low"]);

    job.tickAt(5);
    expect([fast.priority(), slow.priority(), standard.priority(), disabled.priority()])
      .toEqual(["high", "low", "critical", "low"]);

    job.tickAt(14);
    expect([fast.priority(), slow.priority(), standard.priority(), disabled.priority()])
      .toEqual(["critical", "medium", "critical", "low"]);
    expect(job.delay).toBe(MINUTE);
  });

  it("applies an edited interval independently, skips missed ticks, and starts fresh after restart", () => {
    const edited = seed("Edited cadence", settings(14));
    const unchanged = seed("Unchanged cadence", settings(20));
    const job = mountPrioritizationJob();

    job.tickAt(2);
    expect([edited.priority(), unchanged.priority()]).toEqual(["low", "low"]);
    habitatRepo.updateHabitat(edited.habitat.id, { prioritizationSettings: settings(1) });
    job.tickAt(3);
    expect([edited.priority(), unchanged.priority()]).toEqual(["medium", "low"]);

    job.tickAt(43);
    job.tickAt(43);
    expect([edited.priority(), unchanged.priority()]).toEqual(["high", "medium"]);

    const restarted = mountPrioritizationJob();
    restarted.tickAt(43);
    expect([edited.priority(), unchanged.priority()]).toEqual(["high", "medium"]);
    restarted.tickAt(44);
    expect([edited.priority(), unchanged.priority()]).toEqual(["critical", "medium"]);
  });
});
