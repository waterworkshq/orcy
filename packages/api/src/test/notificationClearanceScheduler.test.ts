/**
 * #509 — the registered notification-clearance timer reports per-Habitat
 * failures.
 *
 * The real scheduler is mounted (`startAllSchedulers`), the clearance
 * callback it registers is located and invoked, and the logger it was given
 * is observed. The database is the synthetic in-memory test database;
 * deliveries are seeded through the repository writer (no enqueue, no channel
 * fan-out), so nothing can be dispatched off this fixture. Every failure is
 * injected: a throwing retention-policy read for one Habitat, a statement
 * refusal inside summary expiry, and an uninitialized database for a
 * service-wide throw.
 *
 * Cases: a failing Habitat is reported when nothing cleared; a mixed run
 * reports the failure beside the healthy Habitat's progress with truthful
 * transition counts; a summary-expiry failure is reported both ways; several
 * failed Habitats are each identified; a healthy run keeps its one completion
 * line and stays silent when it clears nothing; a service-wide throw stays the
 * sweep's own error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as eventRepo from "../repositories/notificationEvent.js";
import * as deliveryRepo from "../repositories/notificationDelivery.js";
import * as retentionRepo from "../repositories/notificationRetentionPolicy.js";
import { startAllSchedulers } from "../services/scheduler.js";

const DAILY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-06-16T13:00:00.000Z");
const EXPIRED = "2000-01-01T00:00:00.000Z";
/** Content that only a raw event or history summary carries. */
const RAW_TITLE = "raw-title-sentinel";
const RAW_BODY = "raw-body-sentinel";

type Log = { error: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn> };

/** Mounts the real scheduler and returns the clearance callback it registered. */
function mountClearanceJob(log: Log): () => void {
  const timer = vi.spyOn(globalThis, "setInterval");
  const schedulers = startAllSchedulers(log as unknown as FastifyBaseLogger);
  try {
    // Other daily jobs share the cadence; only the clearance one runs the sweep.
    const jobs = timer.mock.calls.filter(
      ([callback, delay]) => delay === DAILY && String(callback).includes("runScheduledClearance"),
    );
    expect(jobs).toHaveLength(1);
    return jobs[0][0] as () => void;
  } finally {
    schedulers.stop();
    timer.mockRestore();
  }
}

/** A Habitat with a retention policy. The sweep lists Habitats newest first. */
function habitat(policy: Omit<retentionRepo.CreateRetentionPolicyInput, "habitatId">): string {
  const { id } = habitatRepo.createHabitat({ name: "Scheduled clearance fixture" });
  retentionRepo.createRetentionPolicy({ ...policy, habitatId: id });
  return id;
}

/** Fails the retention-policy read of one Habitat; other Habitats keep the real read. */
function failPolicyRead(habitatId: string): void {
  const read = retentionRepo.getRetentionPolicyByHabitat;
  vi.spyOn(retentionRepo, "getRetentionPolicyByHabitat").mockImplementation((id) => {
    if (id === habitatId) throw new Error("retention policy read failed");
    return read(id);
  });
}

function seedEvent(habitatId: string) {
  return eventRepo.createNotificationEvent({
    habitatId,
    eventType: "task.assigned",
    sourceType: "task",
    severity: "info",
    title: RAW_TITLE,
    body: RAW_BODY,
    createdByType: "system",
  });
}

/** One delivery acknowledged past its clearance threshold. */
function seedAcknowledged(habitatId: string, recipientId: string) {
  const event = seedEvent(habitatId);
  const delivery = deliveryRepo.createNotificationDelivery({
    habitatId,
    eventId: event.id,
    recipientType: "human",
    recipientId,
    channels: ["in_app"],
  });
  deliveryRepo.acknowledgeDelivery(delivery.id);
  deliveryRepo.batchUpdateDeliveryStatus([delivery.id], "acknowledged", { clearAfter: EXPIRED });
  return delivery;
}

/** Refuses the summary-expiry write of one event, so its page rolls back. */
function refuseSummaryExpiry(eventId: string): void {
  getDb().run(sql.raw(`CREATE TRIGGER refuse_summary_expiry BEFORE UPDATE OF history_summary ON notification_events WHEN OLD.id = '${eventId}' AND NEW.history_summary IS NULL BEGIN SELECT RAISE(ABORT, 'synthetic expiry failure'); END`));
}

function status(deliveryId: string) {
  return deliveryRepo.getNotificationDeliveryById(deliveryId)!.status;
}

/** Diagnostics carry ids, counts and failure text — never notification content. */
function expectNoRawContent(log: Log): void {
  const written = JSON.stringify([log.error.mock.calls, log.info.mock.calls]);
  expect(written).not.toContain(RAW_TITLE);
  expect(written).not.toContain(RAW_BODY);
}

const POLICY_FAILURE = "retention policy read failed";
const EXPIRY_FAILURE =
  "summary-expiry: 1 summary expiry batch(es) failed; first: Failed to update notificationEvent";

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

describe("scheduled notification clearance reporting", () => {
  it("reports a Habitat whose retention-policy read fails when nothing cleared", () => {
    const failing = habitat({ acknowledgedClearAfterDays: 1 });
    const delivery = seedAcknowledged(failing, "recipient");
    const habitats = habitatRepo.listHabitats().length;
    failPolicyRead(failing);

    const log = { error: vi.fn(), info: vi.fn() };
    mountClearanceJob(log)();

    expect(log.error.mock.calls).toEqual([
      [{ habitatId: failing, cleared: 0, errors: [POLICY_FAILURE] }, "Notification clearance failed for habitat"],
    ]);
    expect(log.info.mock.calls).toEqual([
      [{ habitats, cleared: 0, failedHabitats: 1 }, "Notification clearance completed with failures"],
    ]);
    expect(status(delivery.id)).toBe("acknowledged");
    expectNoRawContent(log);
  });

  it("reports the failed Habitat beside a healthy Habitat's progress", () => {
    const healthy = habitat({ acknowledgedClearAfterDays: 1 });
    const healthyDelivery = seedAcknowledged(healthy, "healthy-recipient");
    // The sweep lists Habitats newest first, so the failing one is swept first.
    vi.setSystemTime(NOW + 1000);
    const failing = habitat({ acknowledgedClearAfterDays: 1 });
    const failingDelivery = seedAcknowledged(failing, "failing-recipient");
    const swept = habitatRepo.listHabitats().map((h) => h.id);
    expect(swept.indexOf(failing)).toBeLessThan(swept.indexOf(healthy));
    failPolicyRead(failing);

    const log = { error: vi.fn(), info: vi.fn() };
    mountClearanceJob(log)();

    expect(log.error.mock.calls).toEqual([
      [{ habitatId: failing, cleared: 0, errors: [POLICY_FAILURE] }, "Notification clearance failed for habitat"],
    ]);
    expect(log.info.mock.calls).toEqual([
      [{ habitats: swept.length, cleared: 1, failedHabitats: 1 }, "Notification clearance completed with failures"],
    ]);
    // The failure neither stops the healthy Habitat nor counts as a transition.
    expect(status(healthyDelivery.id)).toBe("cleared");
    expect(status(failingDelivery.id)).toBe("acknowledged");
    expectNoRawContent(log);
  });

  it("reports a summary-expiry failure when nothing cleared", () => {
    const failing = habitat({ historySummaryRetentionDays: 1 });
    const event = seedEvent(failing);
    eventRepo.updateEventHistorySummary(event.id, { clearedAt: EXPIRED, title: RAW_TITLE });
    refuseSummaryExpiry(event.id);
    const habitats = habitatRepo.listHabitats().length;

    const log = { error: vi.fn(), info: vi.fn() };
    mountClearanceJob(log)();

    expect(log.error.mock.calls).toEqual([
      [{ habitatId: failing, cleared: 0, errors: [EXPIRY_FAILURE] }, "Notification clearance failed for habitat"],
    ]);
    expect(log.info.mock.calls).toEqual([
      [{ habitats, cleared: 0, failedHabitats: 1 }, "Notification clearance completed with failures"],
    ]);
    // The refused page keeps its summary: the log reports, it does not repair.
    expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toMatchObject({
      clearedAt: EXPIRED,
      title: RAW_TITLE,
    });
    expectNoRawContent(log);
  });

  it("reports a summary-expiry failure beside progress with truthful transition counts", () => {
    const healthy = habitat({ acknowledgedClearAfterDays: 1 });
    const healthyDelivery = seedAcknowledged(healthy, "healthy-recipient");
    vi.setSystemTime(NOW + 1000);
    const failing = habitat({ historySummaryRetentionDays: 1, acknowledgedClearAfterDays: 1 });
    const stuck = seedEvent(failing);
    eventRepo.updateEventHistorySummary(stuck.id, { clearedAt: EXPIRED, title: RAW_TITLE });
    refuseSummaryExpiry(stuck.id);
    const failingDelivery = seedAcknowledged(failing, "failing-recipient");
    const swept = habitatRepo.listHabitats().map((h) => h.id);
    expect(swept.indexOf(failing)).toBeLessThan(swept.indexOf(healthy));

    const log = { error: vi.fn(), info: vi.fn() };
    mountClearanceJob(log)();

    expect(log.error.mock.calls).toEqual([
      [{ habitatId: failing, cleared: 1, errors: [EXPIRY_FAILURE] }, "Notification clearance failed for habitat"],
    ]);
    expect(log.info.mock.calls).toEqual([
      [{ habitats: swept.length, cleared: 2, failedHabitats: 1 }, "Notification clearance completed with failures"],
    ]);
    // Ordinary clearance still runs in the failed Habitat and in the healthy one.
    expect(status(healthyDelivery.id)).toBe("cleared");
    expect(status(failingDelivery.id)).toBe("cleared");
    expect(eventRepo.getNotificationEventById(stuck.id)!.historySummary).toMatchObject({
      clearedAt: EXPIRED,
      title: RAW_TITLE,
    });
    expectNoRawContent(log);
  });

  it("identifies each failed Habitat when several fail", () => {
    const expiring = habitat({ historySummaryRetentionDays: 1 });
    const stuck = seedEvent(expiring);
    eventRepo.updateEventHistorySummary(stuck.id, { clearedAt: EXPIRED, title: RAW_TITLE });
    refuseSummaryExpiry(stuck.id);
    vi.setSystemTime(NOW + 1000);
    const unreadable = habitat({ acknowledgedClearAfterDays: 1 });
    failPolicyRead(unreadable);

    const log = { error: vi.fn(), info: vi.fn() };
    mountClearanceJob(log)();

    // Sweep order is no part of the contract; each line carries its own Habitat.
    expect(log.error.mock.calls).toHaveLength(2);
    expect(log.error.mock.calls).toEqual(
      expect.arrayContaining([
        [{ habitatId: unreadable, cleared: 0, errors: [POLICY_FAILURE] }, "Notification clearance failed for habitat"],
        [{ habitatId: expiring, cleared: 0, errors: [EXPIRY_FAILURE] }, "Notification clearance failed for habitat"],
      ]),
    );
    expect(log.info.mock.calls).toEqual([
      [{ habitats: 2, cleared: 0, failedHabitats: 2 }, "Notification clearance completed with failures"],
    ]);
    expectNoRawContent(log);
  });

  it("keeps a healthy run's single completion line", () => {
    const owner = habitat({ acknowledgedClearAfterDays: 1 });
    const delivery = seedAcknowledged(owner, "recipient");
    const habitats = habitatRepo.listHabitats().length;

    const log = { error: vi.fn(), info: vi.fn() };
    mountClearanceJob(log)();

    expect(log.error).not.toHaveBeenCalled();
    expect(log.info.mock.calls).toEqual([
      [{ habitats, cleared: 1 }, "Notification clearance completed"],
    ]);
    expect(status(delivery.id)).toBe("cleared");
  });

  it("stays silent when a healthy run clears nothing", () => {
    habitat({ acknowledgedClearAfterDays: 1 });

    const log = { error: vi.fn(), info: vi.fn() };
    mountClearanceJob(log)();

    expect(log.error).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
  });

  it("keeps a service-wide throw as the sweep's own error", async () => {
    const owner = habitat({ acknowledgedClearAfterDays: 1 });
    seedAcknowledged(owner, "recipient");

    const log = { error: vi.fn(), info: vi.fn() };
    const run = mountClearanceJob(log);
    closeDb();
    try {
      run();
      expect(log.error.mock.calls).toEqual([
        [{ err: expect.any(Error) }, "Error running notification clearance"],
      ]);
      expect(log.info).not.toHaveBeenCalled();
    } finally {
      await initTestDb();
    }
  });
});
