import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { users } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as subscriptionRepo from "../repositories/notificationSubscription.js";
import * as retentionRepo from "../repositories/notificationRetentionPolicy.js";
import * as deliveryRepo from "../repositories/notificationDelivery.js";
import * as channelRepo from "../repositories/notificationChannelState.js";
import * as eventRepo from "../repositories/notificationEvent.js";
import { enqueueNotificationWithIntents } from "../services/notificationIntentCommand.js";
import { startAllSchedulers } from "../services/scheduler.js";
import { adminClearDeliveries } from "../services/notificationClearanceService.js";
import { processNotificationQueue } from "../services/notificationDeliveryWorker.js";
vi.mock("../services/notification-channels/slack.js", () => ({ deliverSlack: vi.fn() }));
vi.mock("../plugins/pluginManager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/pluginManager.js")>();
  return { ...actual, dispatchToChannelPlugin: vi.fn().mockResolvedValue(null) };
});
import { deliverSlack } from "../services/notification-channels/slack.js";
const T0 = "2026-09-05T12:00:00.000Z", T1 = "2026-09-05T12:00:02.000Z", T2 = "2026-09-05T12:00:30.000Z";
const A0 = "2026-01-01T00:00:00.000Z", USER = "failed-retention-user";
const mockedSlack = vi.mocked(deliverSlack);
const row = (id: string) => deliveryRepo.getNotificationDeliveryById(id)!;
beforeEach(async () => {
  await initTestDb();
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(T0));
  vi.clearAllMocks();
  getDb().insert(users).values({ id: USER, username: USER, passwordHash: "hash", displayName: USER, role: "admin", createdAt: T0, updatedAt: T0 }).run();
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); closeDb(); });
function makeHabitat(failedDays: number, channels = ["slack"]) {
  const h = habitatRepo.createHabitat({ name: "failed-retention" });
  subscriptionRepo.createSubscription({ habitatId: h.id, scope: "habitat_default", eventType: "task.assigned", required: true, channels });
  retentionRepo.createRetentionPolicy({ habitatId: h.id, acknowledgedClearAfterDays: 0, failedClearAfterDays: failedDays });
  return h;
}
function enqueueSlack(habitatId: string) {
  return enqueueNotificationWithIntents({ habitatId, eventType: "task.assigned", sourceType: "task", severity: "info", title: "Failed retention", createdByType: "system", intents: [{ kind: "exact", recipients: [{ recipientType: "human", recipientId: USER }] }] });
}
async function driveToFailed(habitatId: string) {
  const enq = enqueueSlack(habitatId);
  const id = enq.deliveries[0].id;
  mockedSlack.mockResolvedValue({ success: false, error: "HTTP 503" });
  await processNotificationQueue({ now: T0 });
  const afterFirst = row(id);
  await processNotificationQueue({ now: T1 }); await processNotificationQueue({ now: T2 });
  return { enq, id, afterFirst };
}
function captureSweep() {
  const callbacks: Array<() => void> = [];
  vi.spyOn(globalThis, "setInterval").mockImplementation(((cb: () => void, delay: number) => {
    if (delay === 86400000 && cb.toString().includes("runScheduledClearance")) callbacks.push(cb);
    return 1 as unknown as NodeJS.Timeout;
  }) as typeof setInterval);
  const log = { info: vi.fn(), error: vi.fn() };
  const scheduler = startAllSchedulers(log as never); expect(callbacks).toHaveLength(1);
  return { sweep: callbacks[0], log, stop: () => scheduler.stop() };
}
function seedFailed(habitatId: string, anchor?: string) {
  const ev = eventRepo.createNotificationEvent({ habitatId, eventType: "task.assigned", sourceType: "task", severity: "info", title: "Seeded failed", body: "b", createdByType: "system" });
  const d = deliveryRepo.createNotificationDelivery({ habitatId, eventId: ev.id, recipientType: "human", recipientId: USER, channels: ["in_app"] });
  deliveryRepo.batchUpdateDeliveryStatus([d.id], "failed", anchor ? { clearAfter: anchor } : undefined);
  return d;
}
describe("failed delivery retention", () => {
  it("(a) anchors the terminal failure time, not the first failure, and repeat completion keeps it", async () => {
    const { id, afterFirst } = await driveToFailed(makeHabitat(1).id);
    expect(afterFirst.status).toBe("pending");
    expect(afterFirst.clearAfter).toBeNull();
    expect(row(id)).toMatchObject({ status: "failed", clearAfter: T2 });
    await processNotificationQueue({ now: "2026-09-05T12:01:00.000Z" });
    expect(channelRepo.aggregateDeliveryCompletionIfAllTerminal(id, "2026-09-05T12:02:00.000Z")).toBe(false);
    expect(row(id)).toMatchObject({ status: "failed", clearAfter: T2 });
  });
  it("(b) sweep keeps the row before the cutoff, clears it at the cutoff with count+summary, then nothing", async () => {
    const { enq, id } = await driveToFailed(makeHabitat(1).id);
    const { sweep, log, stop } = captureSweep();
    vi.setSystemTime(new Date("2026-09-06T12:00:29.999Z")); sweep();
    expect(row(id).status).toBe("failed");
    vi.setSystemTime(new Date("2026-09-06T12:00:30.000Z")); sweep();
    expect(row(id).status).toBe("cleared");
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ cleared: 1 }), "Notification clearance completed");
    expect(eventRepo.getNotificationEventById(enq.event.id)?.historySummary).toMatchObject({ eventType: "task.assigned", title: "Failed retention" });
    const calls = log.info.mock.calls.length; sweep();
    expect(log.info.mock.calls.length).toBe(calls);
    stop();
  });
  it("(b) anchored rows clear at cutoff; zero/other policies hold; unanchored rows keep admin clear and ack", () => {
    const hab = makeHabitat(1);
    const anchored = seedFailed(hab.id, "2025-12-31T00:00:00.000Z"), plain = seedFailed(hab.id), ackable = seedFailed(hab.id);
    const zero = seedFailed(makeHabitat(0).id, A0), other = seedFailed(makeHabitat(2).id, A0);
    const { sweep, stop } = captureSweep();
    vi.setSystemTime(new Date(A0)); sweep();
    expect(row(anchored.id).status).toBe("cleared");
    expect(row(plain.id)).toMatchObject({ status: "failed", clearAfter: null });
    expect(row(other.id).status).toBe("failed"); expect(row(zero.id).status).toBe("failed");
    const anchoredOld = seedFailed(hab.id, "2025-12-31T00:00:00.000Z");
    expect([adminClearDeliveries(hab.id, [anchoredOld.id]).cleared, row(anchoredOld.id).status]).toEqual([1, "cleared"]);
    expect(adminClearDeliveries(hab.id, [plain.id]).cleared).toBe(1);
    expect(row(plain.id).status).toBe("cleared");
    expect(deliveryRepo.acknowledgeDelivery(ackable.id)).toMatchObject({ status: "acknowledged", clearAfter: A0 });
    vi.setSystemTime(new Date("2026-01-03T00:00:00.000Z")); sweep(); stop();
    expect(row(other.id).status).toBe("cleared"); expect(row(zero.id).status).toBe("failed");
  });
  it("(c) a failed candidate acknowledged after selection keeps its acknowledgement clock", () => {
    const hab = makeHabitat(1), seeded = seedFailed(hab.id, A0);
    const real = deliveryRepo.getClearanceCandidates;
    vi.spyOn(deliveryRepo, "getClearanceCandidates").mockImplementationOnce((h, s, b, o) => {
      const selected = real(h, s, b, o);
      vi.setSystemTime(new Date(A0)); deliveryRepo.acknowledgeDelivery(seeded.id);
      return selected;
    });
    const { sweep, log, stop } = captureSweep();
    vi.setSystemTime(new Date("2026-01-03T00:00:00.000Z")); sweep(); stop();
    expect(row(seeded.id)).toMatchObject({ status: "acknowledged", clearAfter: A0 });
    expect(log.info).not.toHaveBeenCalledWith(expect.objectContaining({ cleared: 1 }), "Notification clearance completed");
  });
  it("(c) a failed candidate given a newer anchor after selection is not cleared", () => {
    const hab = makeHabitat(1), seeded = seedFailed(hab.id, A0), newer = "2026-01-02T00:00:00.000Z";
    const real = deliveryRepo.getClearanceCandidates;
    vi.spyOn(deliveryRepo, "getClearanceCandidates").mockImplementationOnce((h, s, b, o) => {
      const selected = real(h, s, b, o);
      deliveryRepo.batchUpdateDeliveryStatus([seeded.id], "failed", { clearAfter: newer });
      return selected;
    });
    const { sweep, log, stop } = captureSweep();
    vi.setSystemTime(new Date("2026-01-03T00:00:00.000Z")); sweep(); stop();
    expect(row(seeded.id)).toMatchObject({ status: "failed", clearAfter: newer });
    expect(log.info).not.toHaveBeenCalledWith(expect.objectContaining({ cleared: 1 }), "Notification clearance completed");
  });
});
