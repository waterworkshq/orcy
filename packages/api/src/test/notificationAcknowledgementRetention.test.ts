import { afterEach, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { users } from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as subscriptionRepo from "../repositories/notificationSubscription.js";
import * as retentionRepo from "../repositories/notificationRetentionPolicy.js";
import * as deliveryRepo from "../repositories/notificationDelivery.js";
import * as channelRepo from "../repositories/notificationChannelState.js";
import * as eventRepo from "../repositories/notificationEvent.js";
import { enqueueNotificationWithIntents } from "../services/notificationIntentCommand.js";
import { startAllSchedulers } from "../services/scheduler.js";

let app: HttpRuntimeHandle | undefined;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
  closeDb();
});

it("clears newly acknowledged deliveries only after the configured interval on the registered sweep", async () => {
  await initTestDb();
  const now = "2026-01-01T00:00:00.000Z";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(now));
  const userId = "retention-test-user";
  getDb().insert(users).values({ id: userId, username: userId, passwordHash: "hash", displayName: userId, role: "admin", createdAt: now, updatedAt: now }).run();
  const habitat = habitatRepo.createHabitat({ name: "retention" });
  const other = habitatRepo.createHabitat({ name: "other" });
  const disabled = habitatRepo.createHabitat({ name: "disabled" });
  for (const h of [habitat, other, disabled]) {
    subscriptionRepo.createSubscription({ habitatId: h.id, scope: "habitat_default", eventType: "task.assigned", required: true, channels: ["in_app"] });
  }
  retentionRepo.createRetentionPolicy({ habitatId: habitat.id, acknowledgedClearAfterDays: 1 });
  retentionRepo.createRetentionPolicy({ habitatId: disabled.id, acknowledgedClearAfterDays: 0 });
  const enqueue = (habitatId: string) => enqueueNotificationWithIntents({
    habitatId, eventType: "task.assigned", sourceType: "task", severity: "info", title: "Retention test", createdByType: "system",
    intents: [{ kind: "exact", recipients: [{ recipientType: "human", recipientId: userId }] }],
  });
  const eligible = enqueue(habitat.id);
  const pending = enqueue(habitat.id);
  const elsewhere = enqueue(other.id);
  const inactive = enqueue(disabled.id);
  channelRepo.freezeUnitPlanForDelivery({ deliveryId: eligible.deliveries[0].id, eventId: eligible.event.id, habitatId: habitat.id, channels: ["synthetic"], now });
  expect(channelRepo.getUnitsForDelivery(eligible.deliveries[0].id).find((unit) => unit.channelKey === "synthetic")?.state).toBe("available");
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  const headers = { authorization: `Bearer ${jwt.sign({ sub: userId, username: userId, role: "admin" }, "dev-secret-change-in-production", { issuer: "orcy" })}` };
  for (const [h, result] of [[habitat, eligible], [other, elsewhere], [disabled, inactive]] as const) {
    const response = await app.inject({ method: "POST", url: `/api/habitats/${h.id}/notifications/deliveries/${result.deliveries[0].id}/ack`, headers });
    expect(response.statusCode).toBe(200);
  }
  expect(channelRepo.getUnitsForDelivery(eligible.deliveries[0].id).find((unit) => unit.channelKey === "synthetic")?.state).toBe("cancelled");
  const callbacks: Array<() => void> = [];
  const interval = vi.spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void, delay: number) => {
    if (delay === 86400000 && callback.toString().includes("runScheduledClearance")) callbacks.push(callback);
    return 1 as unknown as NodeJS.Timeout;
  }) as typeof setInterval);
  const log = { info: vi.fn(), error: vi.fn() };
  const scheduler = startAllSchedulers(log as never);
  expect(callbacks).toHaveLength(1);
  const sweep = callbacks[0];
  vi.setSystemTime(new Date("2026-01-01T23:59:59.999Z"));
  sweep();
  expect(deliveryRepo.getNotificationDeliveryById(eligible.deliveries[0].id)?.status).toBe("acknowledged");
  expect(log.info).not.toHaveBeenCalledWith(expect.objectContaining({ cleared: 1 }), "Notification clearance completed");
  vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
  sweep();
  expect(deliveryRepo.getNotificationDeliveryById(eligible.deliveries[0].id)?.status).toBe("cleared");
  expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ cleared: 1 }), "Notification clearance completed");
  expect(eventRepo.getNotificationEventById(eligible.event.id)?.historySummary).toMatchObject({ eventType: "task.assigned", title: "Retention test" });
  expect(deliveryRepo.getNotificationDeliveryById(pending.deliveries[0].id)?.status).toBe(pending.deliveries[0].status);
  expect(deliveryRepo.getNotificationDeliveryById(elsewhere.deliveries[0].id)?.status).toBe("acknowledged");
  expect(deliveryRepo.getNotificationDeliveryById(inactive.deliveries[0].id)?.status).toBe("acknowledged");
  scheduler.stop();
  interval.mockRestore();
});
