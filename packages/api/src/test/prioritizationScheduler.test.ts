import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyBaseLogger } from "fastify";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { habitats } from "../db/schema/index.js";
import { eq } from "drizzle-orm";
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
    const tickAtMs = (ms: number) => {
      vi.setSystemTime(NOW + ms);
      run();
    };
    return {
      delay: job![1],
      tickAtMs,
      tickAt(minutes: number) {
        tickAtMs(minutes * MINUTE);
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

  it("keeps a one-minute cadence when the next tick lands milliseconds early", () => {
    const fast = seed("One minute", settings(1));
    const job = mountPrioritizationJob();

    job.tickAtMs(MINUTE);
    expect(fast.priority()).toBe("medium");
    job.tickAtMs(2 * MINUTE - 1);
    expect(fast.priority()).toBe("high");
  });

  it("evaluates a Habitat whose creation timestamp is in the future", () => {
    const future = seed("Future timestamp", settings(1));
    getDb()
      .update(habitats)
      .set({ createdAt: "2026-12-15 09:05:00" })
      .where(eq(habitats.id, future.habitat.id))
      .run();
    const job = mountPrioritizationJob();

    job.tickAt(1);
    expect(future.priority()).toBe("medium");
  });

  it("reads SQLite space-separated creation timestamps as UTC", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    try {
      const legacy = seed("Legacy timestamp", settings(14));
      getDb()
        .update(habitats)
        .set({ createdAt: "2026-12-15 08:59:30" })
        .where(eq(habitats.id, legacy.habitat.id))
        .run();
      const job = mountPrioritizationJob();

      job.tickAt(1);
      expect(legacy.priority()).toBe("low");
      job.tickAt(14);
      expect(legacy.priority()).toBe("medium");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
