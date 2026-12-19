/**
 * Issue #997 — `setCadence` and `disableCadence` must each open their own transaction with
 * `{ behavior: "immediate" }` so the current cadence pair is read under the write lock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as scheduledTaskRepo from "../repositories/scheduledTask.js";
import * as scheduler from "../services/wikiSchedulerService.js";

describe("wiki cadence transaction write lock (issue #997)", () => {
  let habitatId: string;
  let initialScheduleId: string;

  beforeEach(async () => {
    await initTestDb();
    habitatId = habitatRepo.createHabitat({ name: "Cadence lock habitat" }).id;
    const initial = scheduler.setCadence(
      habitatId,
      { enabled: true, scheduleType: "interval", intervalMinutes: 60, timezone: "UTC" },
      "human-1",
    );
    initialScheduleId = initial.scheduledTaskId!;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDb();
  });

  function captureTransactionOptions(fn: () => void): Array<{ behavior?: string } | undefined> {
    const db = getDb();
    const origTx = db.transaction.bind(db);
    const seen: Array<{ behavior?: string } | undefined> = [];
    const txSpy = vi.spyOn(db, "transaction").mockImplementation(((cb: never, opts?: { behavior?: string }) => {
      seen.push(opts);
      return (origTx as (c: never, o?: { behavior?: string }) => unknown)(cb, opts);
    }) as never);
    try {
      fn();
    } finally {
      txSpy.mockRestore();
    }
    return seen;
  }

  it("setCadence opens its reconfiguration transaction with behavior: immediate", () => {
    let next: ReturnType<typeof scheduler.setCadence> | undefined;
    const txOptions = captureTransactionOptions(() => {
      next = scheduler.setCadence(
        habitatId,
        { enabled: true, scheduleType: "interval", intervalMinutes: 45, timezone: "UTC" },
        "human-1",
      );
    });

    expect(txOptions, "setCadence must open one transaction").toHaveLength(1);
    expect(txOptions[0]?.behavior, 'setCadence must open its transaction with { behavior: "immediate" }').toBe("immediate");
    expect(next?.intervalMinutes).toBe(45);
    expect(next?.scheduledTaskId).not.toBe(initialScheduleId);
    expect(scheduledTaskRepo.getScheduledTaskById(initialScheduleId)).toBeNull();
    expect(scheduledTaskRepo.getScheduledTaskById(next!.scheduledTaskId!)).not.toBeNull();
    expect(habitatRepo.getHabitatById(habitatId)?.wikiSettings?.scheduledTaskId).toBe(next!.scheduledTaskId!);
  });

  it("disableCadence opens its turn-off transaction with behavior: immediate", () => {
    const txOptions = captureTransactionOptions(() => {
      scheduler.disableCadence(habitatId);
    });

    expect(txOptions, "disableCadence must open one transaction").toHaveLength(1);
    expect(txOptions[0]?.behavior, 'disableCadence must open its transaction with { behavior: "immediate" }').toBe("immediate");
    expect(habitatRepo.getHabitatById(habitatId)?.wikiSettings).toBeNull();
    expect(scheduledTaskRepo.getScheduledTaskById(initialScheduleId)).toBeNull();
  });
});
