/**
 * #322 — the admin clearance receipt counts DISTINCT deliveries that newly
 * transitioned to `cleared` on the request.
 *
 * Served route (`POST /habitats/:hid/notifications/admin/clear`, human JWT +
 * admin role + habitat access), synthetic in-memory database, deliveries
 * seeded through the repository writer (no enqueue, no channel fan-out) — the
 * fixture asserts no delivery attempt is ever written, so no notification is
 * dispatched.
 *
 * Cases: first eligible clear reports one; the exact repeat reports zero and
 * leaves the persisted row untouched; duplicate ids of an initially eligible
 * delivery report one transition and change one row; a mixed
 * eligible/ineligible/unknown request keeps the established per-id error and
 * the route's admission outcomes.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { eq, sql } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { users, notificationDeliveries, notificationEvents } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as organizationRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as eventRepo from "../repositories/notificationEvent.js";
import * as deliveryRepo from "../repositories/notificationDelivery.js";
import * as attemptRepo from "../repositories/notificationDeliveryAttempt.js";
import * as retentionRepo from "../repositories/notificationRetentionPolicy.js";
import { listDeliveriesForAudit } from "../repositories/auditProjection/notificationDeliveries.js";
import * as clearanceService from "../services/notificationClearanceService.js";

const { runScheduledClearance } = clearanceService;
const prefixes = ["/api", "/api/v1"];
const ADMIN_ID = "clear-admin";
const VIEWER_ID = "clear-viewer";

let app: HttpRuntimeHandle;
let habitatId: string;

function token(id: string, role: string) {
  return jwt.sign({ sub: id, username: id, role }, "dev-secret-change-in-production", {
    issuer: "orcy",
  });
}

function adminHeaders() {
  return { authorization: `Bearer ${token(ADMIN_ID, "admin")}` };
}

/** Seeds one delivery through the repository writer — in-app only, so nothing
 * can be dispatched off this fixture. */
function seedDelivery(recipientId = "recipient-1", targetHabitatId = habitatId) {
  const event = eventRepo.createNotificationEvent({
    habitatId: targetHabitatId,
    eventType: "task.assigned",
    sourceType: "task",
    severity: "info",
    title: "Clearance fixture",
    body: "Clearance fixture body",
    createdByType: "system",
  });
  const delivery = deliveryRepo.createNotificationDelivery({
    habitatId: targetHabitatId,
    eventId: event.id,
    recipientType: "human",
    recipientId,
    channels: ["in_app"],
  });
  return { event, delivery };
}

function clearUrl(prefix: string, targetHabitatId = habitatId) {
  return `${prefix}/habitats/${targetHabitatId}/notifications/admin/clear`;
}

function clear(
  prefix: string,
  deliveryIds: string[],
  headers: Record<string, string> = adminHeaders(),
  targetHabitatId = habitatId,
) {
  return app.inject({
    method: "POST",
    url: clearUrl(prefix, targetHabitatId),
    headers,
    payload: { deliveryIds },
  });
}

beforeAll(async () => {
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});
afterAll(async () => {
  await app?.close();
});

beforeEach(async () => {
  await initTestDb();
  getDb()
    .insert(users)
    .values([
      { id: ADMIN_ID, username: ADMIN_ID, passwordHash: "hash", role: "admin" },
      { id: VIEWER_ID, username: VIEWER_ID, passwordHash: "hash", role: "viewer" },
    ])
    .run();
  habitatId = habitatRepo.createHabitat({ name: "Clearance habitat" }).id;
});
afterEach(() => closeDb());

describe.each(prefixes)("%s admin clearance receipt", (prefix) => {
  it("passes the admitted Habitat to the clearance service", async () => {
    const { delivery } = seedDelivery();
    const service = vi.spyOn(clearanceService, "adminClearDeliveries")
      .mockReturnValue({ habitatId: "admin", cleared: 0, errors: [] });
    try {
      const response = await clear(prefix, [delivery.id]);

      expect(response.statusCode).toBe(200);
      expect(service.mock.calls).toEqual([[habitatId, [delivery.id]]]);
    } finally {
      service.mockRestore();
    }
  });

  it("reports one transition for the first eligible clear", async () => {
    const { delivery } = seedDelivery();

    const response = await clear(prefix, [delivery.id]);

    expect(response.statusCode).toBe(200);
    expect(response.json().cleared).toBe(1);
    expect(response.json().errors).toEqual([]);
    expect(deliveryRepo.getNotificationDeliveryById(delivery.id)!.status).toBe("cleared");
  });

  it("reports zero for an exact repeat and leaves the persisted row untouched", async () => {
    const { event, delivery } = seedDelivery();
    await clear(prefix, [delivery.id]);
    const afterFirst = deliveryRepo.getNotificationDeliveryById(delivery.id)!;
    const summaryAfterFirst = eventRepo.getNotificationEventById(event.id)!.historySummary;

    const repeat = await clear(prefix, [delivery.id]);

    expect(repeat.statusCode).toBe(200);
    expect(repeat.json().cleared).toBe(0);
    expect(repeat.json().errors).toEqual([]);
    const afterRepeat = deliveryRepo.getNotificationDeliveryById(delivery.id)!;
    expect(afterRepeat.status).toBe("cleared");
    expect(afterRepeat.clearedAt).toBe(afterFirst.clearedAt);
    expect(afterRepeat.updatedAt).toBe(afterFirst.updatedAt);
    expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toEqual(summaryAfterFirst);
  });

  it("reports one transition for duplicate ids of an initially eligible delivery", async () => {
    const { delivery } = seedDelivery();

    const response = await clear(prefix, [delivery.id, delivery.id]);

    expect(response.statusCode).toBe(200);
    expect(response.json().cleared).toBe(1);
    expect(response.json().errors).toEqual([]);
    expect(deliveryRepo.getNotificationDeliveryById(delivery.id)!.status).toBe("cleared");
  });

  it("keeps the established errors for a mixed eligible/ineligible/unknown request", async () => {
    const eligible = seedDelivery("recipient-eligible");
    const ineligible = seedDelivery("recipient-ineligible");
    await clear(prefix, [ineligible.delivery.id]);
    const ineligibleAfter = deliveryRepo.getNotificationDeliveryById(ineligible.delivery.id)!;

    const response = await clear(prefix, [
      eligible.delivery.id,
      ineligible.delivery.id,
      "no-such-delivery",
    ]);

    expect(response.statusCode).toBe(200);
    expect(response.json().cleared).toBe(1);
    expect(response.json().errors).toEqual(["Delivery not found: no-such-delivery"]);
    expect(deliveryRepo.getNotificationDeliveryById(eligible.delivery.id)!.status).toBe("cleared");
    const ineligibleNow = deliveryRepo.getNotificationDeliveryById(ineligible.delivery.id)!;
    expect(ineligibleNow.status).toBe(ineligibleAfter.status);
    expect(ineligibleNow.clearedAt).toBe(ineligibleAfter.clearedAt);
    expect(ineligibleNow.updatedAt).toBe(ineligibleAfter.updatedAt);
  });

  it("limits a mixed batch to the URL Habitat and preserves foreign audit state", async () => {
    const org = organizationRepo.createOrganization({ name: "Clearance organization", slug: "clearance-org" });
    const team = teamRepo.createTeam({ organizationId: org.id, name: "Clearance team", slug: "clearance-team" });
    const privateHabitat = habitatRepo.createHabitat({ name: "Private clearance", teamId: team.id });
    const otherHabitat = habitatRepo.createHabitat({ name: "Other personal Habitat" });
    const local = seedDelivery("recipient-local");
    const foreign = seedDelivery("recipient-private", privateHabitat.id);
    const other = seedDelivery("recipient-other", otherHabitat.id);
    eventRepo.updateEventHistorySummary(foreign.event.id, { title: "Previous summary" });

    const auditBefore = [privateHabitat, otherHabitat].map(({ id }) => listDeliveriesForAudit(id));
    expect(auditBefore).toMatchObject([
      [{ delivery: { id: foreign.delivery.id }, event: { id: foreign.event.id } }],
      [{ delivery: { id: other.delivery.id }, event: { id: other.event.id } }],
    ]);
    const denied = await clear(prefix, [foreign.delivery.id], adminHeaders(), privateHabitat.id);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe("BOARD_ACCESS_DENIED");

    const response = await clear(prefix, [
      foreign.delivery.id, local.delivery.id, "no-such-delivery", other.delivery.id, local.delivery.id,
    ]);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      habitatId: "admin",
      cleared: 1,
      errors: [foreign.delivery.id, "no-such-delivery", other.delivery.id]
        .map((id) => `Delivery not found: ${id}`),
    });
    expect(deliveryRepo.getNotificationDeliveryById(local.delivery.id)).toMatchObject({ status: "cleared" });
    expect(eventRepo.getNotificationEventById(local.event.id)?.historySummary).toMatchObject({
      clearedAt: expect.any(String),
    });
    expect([privateHabitat, otherHabitat].map(({ id }) => listDeliveriesForAudit(id))).toEqual(auditBefore);
    expect(attemptRepo.getDeliveryAttemptsByHabitat(privateHabitat.id, { limit: 50 })).toEqual([]);
    expect(attemptRepo.getDeliveryAttemptsByHabitat(otherHabitat.id, { limit: 50 })).toEqual([]);
  });

  it("preserves a foreign event's history when it is linked to an in-scope delivery", async () => {
    const otherHabitat = habitatRepo.createHabitat({ name: "Other event Habitat" });
    const foreign = seedDelivery("recipient-foreign-event", otherHabitat.id);
    const local = seedDelivery();
    getDb().update(notificationDeliveries)
      .set({ eventId: foreign.event.id })
      .where(eq(notificationDeliveries.id, local.delivery.id))
      .run();
    const auditBefore = listDeliveriesForAudit(otherHabitat.id);

    const response = await clear(prefix, [local.delivery.id]);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ cleared: 1, errors: [] });
    expect(deliveryRepo.getNotificationDeliveryById(local.delivery.id)).toMatchObject({ status: "cleared" });
    expect(listDeliveriesForAudit(otherHabitat.id)).toEqual(auditBefore);
  });

  it("keeps the route's admission outcomes", async () => {
    const { delivery } = seedDelivery();

    const anonymous = await clear(prefix, [delivery.id], {});
    expect(anonymous.statusCode).toBe(401);

    const nonAdmin = await clear(prefix, [delivery.id], {
      authorization: `Bearer ${token(VIEWER_ID, "viewer")}`,
    });
    expect(nonAdmin.statusCode).toBe(403);

    const empty = await clear(prefix, []);
    expect(empty.statusCode).toBe(400);
  });

  it("dispatches no notification while clearing", async () => {
    const { delivery } = seedDelivery();

    await clear(prefix, [delivery.id]);

    expect(attemptRepo.getDeliveryAttemptsByHabitat(habitatId, { limit: 50 })).toEqual([]);
  });
});

describe("admin clearance receipt (repository transition)", () => {
  it("guards Habitat and terminal status in the repository transition", () => {
    const { delivery } = seedDelivery();
    const otherHabitat = habitatRepo.createHabitat({ name: "Other clearance Habitat" });

    expect(deliveryRepo.transitionDeliveryToCleared(delivery.id, otherHabitat.id)).toBe(false);
    expect(deliveryRepo.getNotificationDeliveryById(delivery.id)).toEqual(delivery);
    expect(deliveryRepo.transitionDeliveryToCleared(delivery.id, habitatId)).toBe(true);
    expect(deliveryRepo.transitionDeliveryToCleared(delivery.id, habitatId)).toBe(false);
    expect(deliveryRepo.getNotificationDeliveryById(delivery.id)!.status).toBe("cleared");
  });
});

/**
 * The transition is committed before the event history summary is written, so
 * a failure of that summary write must not un-commit a transition that
 * already happened: the receipt still counts the transition AND still
 * reports the failure. A failure of the transition itself leaves the row
 * untouched and stays uncounted.
 */
describe("clearance transition/summary failure boundary", () => {
  it("does not clear a delivery re-acknowledged after scheduled selection", () => {
    const { event, delivery } = seedDelivery();
    retentionRepo.createRetentionPolicy({ habitatId, acknowledgedClearAfterDays: 1 });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      deliveryRepo.acknowledgeDelivery(delivery.id);
      vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
      const getEvent = eventRepo.getNotificationEventById;
      const spy = vi.spyOn(eventRepo, "getNotificationEventById").mockImplementation((id) => {
        spy.mockRestore();
        expect(deliveryRepo.acknowledgeDelivery(delivery.id)?.acknowledgedAt).toBe("2026-01-02T00:00:00.000Z");
        return getEvent(id);
      });
      const result = runScheduledClearance().find((r) => r.habitatId === habitatId);
      expect(result).toMatchObject({ cleared: 0, errors: [] });
      expect(deliveryRepo.getNotificationDeliveryById(delivery.id)?.status).toBe("acknowledged");
      expect(eventRepo.getNotificationEventById(event.id)?.historySummary).toBeNull();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
  afterEach(() => vi.restoreAllMocks());

  it("leaves the delivery live when the event lookup fails, so a retry can still clear it", async () => {
    const { event, delivery } = seedDelivery();
    vi.spyOn(eventRepo, "getNotificationEventById").mockImplementationOnce(() => {
      throw new Error("event lookup failed");
    });

    const response = await clear("/api/v1", [delivery.id]);

    expect(response.statusCode).toBe(200);
    // The lookup runs before the transition, so nothing was written: the
    // delivery is still live and no history summary was recorded.
    expect(response.json().cleared).toBe(0);
    expect(response.json().errors).toEqual(["event lookup failed"]);
    expect(deliveryRepo.getNotificationDeliveryById(delivery.id)!.status).not.toBe("cleared");
    expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toBeNull();
  });

  it("clears the delivery on a retry after an event lookup failure", async () => {
    const { event, delivery } = seedDelivery();
    vi.spyOn(eventRepo, "getNotificationEventById").mockImplementationOnce(() => {
      throw new Error("event lookup failed");
    });
    await clear("/api/v1", [delivery.id]);

    const retry = await clear("/api/v1", [delivery.id]);

    expect(retry.statusCode).toBe(200);
    expect(retry.json().cleared).toBe(1);
    expect(retry.json().errors).toEqual([]);
    expect(deliveryRepo.getNotificationDeliveryById(delivery.id)!.status).toBe("cleared");
    expect(eventRepo.getNotificationEventById(event.id)!.historySummary).not.toBeNull();
  });

  it("counts a committed transition with no summary when the event row is missing", async () => {
    const { delivery } = seedDelivery();
    vi.spyOn(eventRepo, "getNotificationEventById").mockImplementationOnce(() => null);

    const response = await clear("/api/v1", [delivery.id]);

    expect(response.statusCode).toBe(200);
    // The event is gone, so there is no summary to write — but the delivery
    // did transition, so it counts. No error: nothing failed.
    expect(response.json().cleared).toBe(1);
    expect(response.json().errors).toEqual([]);
    expect(deliveryRepo.getNotificationDeliveryById(delivery.id)!.status).toBe("cleared");
  });

  it("counts a committed transition and reports a failing event summary write", async () => {
    const { delivery } = seedDelivery();
    vi.spyOn(eventRepo, "updateEventHistorySummary").mockImplementationOnce(() => {
      throw new Error("summary write failed");
    });

    const response = await clear("/api/v1", [delivery.id]);

    expect(response.statusCode).toBe(200);
    expect(response.json().cleared).toBe(1);
    expect(response.json().errors).toEqual(["summary write failed"]);
    expect(deliveryRepo.getNotificationDeliveryById(delivery.id)!.status).toBe("cleared");
  });

  it("still reports a failure whose message is empty", async () => {
    const { delivery } = seedDelivery();
    vi.spyOn(eventRepo, "getNotificationEventById").mockImplementationOnce(() => {
      throw new Error("");
    });

    const response = await clear("/api/v1", [delivery.id]);

    expect(response.statusCode).toBe(200);
    expect(response.json().cleared).toBe(0);
    expect(response.json().errors).toEqual([""]);
    expect(deliveryRepo.getNotificationDeliveryById(delivery.id)!.status).not.toBe("cleared");
  });

  it("leaves the row untouched and uncounted when the transition itself fails", async () => {
    const { delivery } = seedDelivery();
    vi.spyOn(deliveryRepo, "transitionDeliveryToCleared").mockImplementationOnce(() => {
      throw new Error("transition failed");
    });

    const response = await clear("/api/v1", [delivery.id]);

    expect(response.statusCode).toBe(200);
    expect(response.json().cleared).toBe(0);
    expect(response.json().errors).toEqual(["transition failed"]);
    expect(deliveryRepo.getNotificationDeliveryById(delivery.id)!.status).not.toBe("cleared");
  });

  it("leaves the delivery live in the scheduled sweep when the event lookup fails", () => {
    const { delivery } = seedDelivery();
    deliveryRepo.acknowledgeDelivery(delivery.id);
    deliveryRepo.batchUpdateDeliveryStatus([delivery.id], "acknowledged", {
      clearAfter: new Date(Date.now() - 2 * 86400000).toISOString(),
    });
    retentionRepo.createRetentionPolicy({
      habitatId,
      acknowledgedClearAfterDays: 1,
    });
    vi.spyOn(eventRepo, "getNotificationEventById").mockImplementationOnce(() => {
      throw new Error("event lookup failed");
    });

    const results = runScheduledClearance();
    const result = results.find((r) => r.habitatId === habitatId)!;

    // The lookup runs before the transition, so a failed lookup leaves the
    // delivery live: nothing was written and the count stays zero.
    expect(result.cleared).toBe(0);
    expect(result.errors).toEqual([`ack-clear ${delivery.id}: event lookup failed`]);
    expect(deliveryRepo.getNotificationDeliveryById(delivery.id)!.status).not.toBe("cleared");
  });

  it("leaves the row untouched and uncounted in the scheduled sweep when the transition fails", () => {
    const { delivery } = seedDelivery();
    deliveryRepo.acknowledgeDelivery(delivery.id);
    deliveryRepo.batchUpdateDeliveryStatus([delivery.id], "acknowledged", {
      clearAfter: new Date(Date.now() - 2 * 86400000).toISOString(),
    });
    retentionRepo.createRetentionPolicy({
      habitatId,
      acknowledgedClearAfterDays: 1,
    });
    vi.spyOn(deliveryRepo, "transitionDeliveryToCleared").mockImplementationOnce(() => {
      throw new Error("transition failed");
    });

    const results = runScheduledClearance();
    const result = results.find((r) => r.habitatId === habitatId)!;

    expect(result.cleared).toBe(0);
    expect(result.errors).toEqual([`ack-clear ${delivery.id}: transition failed`]);
    expect(deliveryRepo.getNotificationDeliveryById(delivery.id)!.status).not.toBe("cleared");
  });
});

describe("clearance receipt persistence", () => {
  it("keeps the delivery row and the event summary consistent", async () => {
    const { event, delivery } = seedDelivery();

    await app.inject({
      method: "POST",
      url: clearUrl("/api/v1"),
      headers: adminHeaders(),
      payload: { deliveryIds: [delivery.id] },
    });

    const row = deliveryRepo.getNotificationDeliveryById(delivery.id)!;
    expect(row.status).toBe("cleared");
    expect(row.clearedAt).not.toBeNull();
    const stored = eventRepo.getNotificationEventById(event.id)!;
    expect(stored.historySummary).not.toBeNull();
    expect(stored.historySummary!.clearedAt).toBeDefined();
  });
});

describe("history summary retention", () => {
  it("expires a summary recorded by served admin clearance at the configured cutoff", async () => {
    const { event, delivery } = seedDelivery();
    const attempt = attemptRepo.createDeliveryAttempt({ deliveryId: delivery.id, channel: "in_app", status: "sent" });
    const policy = await app.inject({ method: "PUT", url: `/api/habitats/${habitatId}/notifications/admin/retention`, headers: adminHeaders(), payload: { historySummaryRetentionDays: 1 } });
    expect(policy.statusCode).toBe(200);
    expect(policy.json().historySummaryRetentionDays).toBe(1);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const response = await clear("/api", [delivery.id]);
      expect(response.json().cleared).toBe(1);
      const recorded = eventRepo.getNotificationEventById(event.id)!;
      expect(recorded.historySummary).toMatchObject({ clearedAt: "2026-01-01T00:00:00.000Z" });
      const deliveryAfter = deliveryRepo.getNotificationDeliveryById(delivery.id);
      vi.setSystemTime(new Date("2026-01-01T23:59:59.999Z"));
      expect(runScheduledClearance().find((r) => r.habitatId === habitatId)?.errors).toEqual([]);
      expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toEqual(recorded.historySummary);
      vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
      expect(runScheduledClearance().find((r) => r.habitatId === habitatId)?.errors).toEqual([]);
      expect(eventRepo.getNotificationEventById(event.id)).toEqual({ ...recorded, historySummary: null });
      expect(deliveryRepo.getNotificationDeliveryById(delivery.id)).toEqual(deliveryAfter);
      expect(attemptRepo.getDeliveryAttemptById(attempt.id)).toEqual(attempt);
    } finally { vi.useRealTimers(); }
  });
});


describe("summary retention controls", () => {
  it("retains unknown-age summaries and null or zero retention", () => {
    const { event } = seedDelivery();
    retentionRepo.createRetentionPolicy({ habitatId, historySummaryRetentionDays: 1 });
    for (const summary of [{ title: "unknown" }, { clearedAt: "invalid" }, { clearedAt: "2026-02-30T00:00:00.000Z" }]) {
      eventRepo.updateEventHistorySummary(event.id, summary);
      runScheduledClearance();
      expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toEqual(summary);
    }
    const offsetSummary = { clearedAt: "2000-01-01T05:30:00+05:30" };
    eventRepo.updateEventHistorySummary(event.id, offsetSummary);
    runScheduledClearance();
    expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toBeNull();
    for (const days of [null, 0]) {
      retentionRepo.upsertRetentionPolicy(habitatId, { historySummaryRetentionDays: days });
      const summary = { clearedAt: "2000-01-01T00:00:00.000Z" };
      eventRepo.updateEventHistorySummary(event.id, summary);
      runScheduledClearance();
      expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toEqual(summary);
    }
  });

  it("preserves a sub-millisecond timestamp just after the cutoff", () => {
    retentionRepo.createRetentionPolicy({ habitatId, historySummaryRetentionDays: 1 });
    const { event } = seedDelivery();
    eventRepo.updateEventHistorySummary(event.id, { clearedAt: "2026-01-01T00:00:00.0001Z" });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
      runScheduledClearance();
      expect(eventRepo.getNotificationEventById(event.id)!.historySummary).not.toBeNull();
      vi.setSystemTime(new Date("2026-01-02T00:00:00.001Z"));
      runScheduledClearance();
      expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("expires multiple batches while retaining unrelated and unknown-age summaries", () => {
    retentionRepo.createRetentionPolicy({ habitatId, historySummaryRetentionDays: 1 });
    const expired = Array.from({ length: 101 }, () => seedDelivery().event);
    const unknown = seedDelivery().event;
    for (const event of expired) {
      eventRepo.updateEventHistorySummary(event.id, { clearedAt: "2000-01-01T00:00:00.000Z" });
    }
    eventRepo.updateEventHistorySummary(unknown.id, { title: "unknown age" });
    expect(runScheduledClearance().find((r) => r.habitatId === habitatId)?.errors).toEqual([]);
    for (const event of expired) expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toBeNull();
    expect(eventRepo.getNotificationEventById(unknown.id)!.historySummary).toEqual({ title: "unknown age" });
  });

  it("reads bounded keyset pages past an unknown-age page and tied creation times", () => {
    retentionRepo.createRetentionPolicy({ habitatId, historySummaryRetentionDays: 1 });
    const unknown = Array.from({ length: 100 }, () => seedDelivery().event);
    const expired = Array.from({ length: 151 }, () => seedDelivery().event);
    const later = Array.from({ length: 25 }, () => seedDelivery().event);
    for (const event of unknown) {
      getDb().update(notificationEvents).set({ createdAt: "2000-01-01T00:00:00.000Z", historySummary: { title: "unknown" } }).where(eq(notificationEvents.id, event.id)).run();
    }
    for (const event of [...expired, ...later]) {
      getDb().update(notificationEvents).set({ createdAt: later.includes(event) ? "2001-01-01T00:00:00.000Z" : "2000-01-01T00:00:00.000Z", historySummary: { clearedAt: "2000-01-01T00:00:00.000Z" } }).where(eq(notificationEvents.id, event.id)).run();
    }
    // Consecutive rowids beyond 2^53 must not be rounded by the cursor.
    for (const [index, event] of [...unknown, ...expired, ...later].entries()) {
      const rowid = (9007199254740992n + BigInt(index)).toString();
      getDb().run(sql`UPDATE notification_events SET rowid = CAST(${rowid} AS INTEGER) WHERE id = ${event.id}`);
    }
    const client = (getDb() as unknown as { session: { client: { prepare: (query: string) => { step: () => boolean } } } }).session.client;
    const prepare = client.prepare.bind(client);
    const reads: { sql: string; rows: number }[] = [];
    const spy = vi.spyOn(client, "prepare").mockImplementation((query) => {
      const statement = prepare(query);
      if (/select .*history_summary.*from "notification_events"/i.test(query) && /order by/i.test(query)) {
        const read = { sql: query, rows: 0 };
        reads.push(read);
        const step = statement.step.bind(statement);
        statement.step = () => { const found = step(); if (found) read.rows++; return found; };
      }
      return statement;
    });
    try {
      expect(runScheduledClearance().find((r) => r.habitatId === habitatId)?.errors).toEqual([]);
    } finally { spy.mockRestore(); }
    expect(reads.filter((read) => read.rows > 0).map((read) => read.rows)).toEqual([100, 100, 51, 25]);
    expect(reads.every((read) => /limit \?/i.test(read.sql))).toBe(true);
    for (const event of unknown) expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toEqual({ title: "unknown" });
    for (const event of [...expired, ...later]) expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toBeNull();
  });

  it("orders mixed-width rowids numerically across page boundaries", () => {
    retentionRepo.createRetentionPolicy({ habitatId, historySummaryRetentionDays: 1 });
    const events = Array.from({ length: 201 }, () => seedDelivery().event);
    for (const event of events) {
      getDb().update(notificationEvents).set({ createdAt: "2001-01-01T00:00:00.000Z", historySummary: { clearedAt: "2000-01-01T00:00:00.000Z" } }).where(eq(notificationEvents.id, event.id)).run();
    }
    // Move existing rowids clear before assigning an intentionally mixed-width range.
    getDb().run(sql`UPDATE notification_events SET rowid = rowid + 1000000 WHERE habitat_id = ${habitatId}`);
    for (const [index, event] of events.entries()) {
      getDb().run(sql`UPDATE notification_events SET rowid = ${index + 2} WHERE id = ${event.id}`);
    }
    expect(runScheduledClearance().find((r) => r.habitatId === habitatId)?.errors).toEqual([]);
    for (const event of events) expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toBeNull();
  });

  it("restarts the cursor if a table rewrite changes rowids between pages", () => {
    retentionRepo.createRetentionPolicy({ habitatId, historySummaryRetentionDays: 1 });
    const events = Array.from({ length: 101 }, () => seedDelivery().event);
    for (const event of events) {
      getDb().update(notificationEvents).set({ createdAt: "2001-01-01T00:00:00.000Z", historySummary: { clearedAt: "2000-01-01T00:00:00.000Z" } }).where(eq(notificationEvents.id, event.id)).run();
    }
    const client = (getDb() as unknown as { session: { client: { prepare: (query: string) => unknown } } }).session.client;
    const prepare = client.prepare.bind(client);
    let rewrote = false;
    const spy = vi.spyOn(client, "prepare").mockImplementation((query) => {
      if (!rewrote && /rowid > CAST/i.test(query)) {
        rewrote = true;
        getDb().run(sql`UPDATE notification_events SET rowid = -1 WHERE id = ${events[100]!.id}`);
        getDb().run(sql.raw("PRAGMA schema_version = 123456"));
      }
      return prepare(query);
    });
    try {
      expect(runScheduledClearance().find((r) => r.habitatId === habitatId)?.errors).toEqual([]);
    } finally { spy.mockRestore(); }
    expect(rewrote).toBe(true);
    for (const event of events) expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toBeNull();
  });

  it("reports a rolled-back batch and continues to later pages and ordinary clearance", () => {
    retentionRepo.createRetentionPolicy({ habitatId, historySummaryRetentionDays: 1, acknowledgedClearAfterDays: 1 });
    const ordinary = seedDelivery().delivery;
    deliveryRepo.acknowledgeDelivery(ordinary.id);
    deliveryRepo.batchUpdateDeliveryStatus([ordinary.id], "acknowledged", { clearAfter: "2000-01-01T00:00:00.000Z" });
    const events = Array.from({ length: 101 }, () => seedDelivery().event);
    for (const event of events) {
      getDb().update(notificationEvents).set({ createdAt: "2001-01-01T00:00:00.000Z", historySummary: { clearedAt: "2000-01-01T00:00:00.000Z" } }).where(eq(notificationEvents.id, event.id)).run();
    }
    const ordered = events; // Synthetic rows have increasing rowids in insertion order.
    const failed = ordered[50]!;
    getDb().run(sql.raw(`CREATE TRIGGER fail_summary_expiry BEFORE UPDATE OF history_summary ON notification_events WHEN OLD.id = '${failed.id}' AND NEW.history_summary IS NULL BEGIN SELECT RAISE(ABORT, 'synthetic expiry failure'); END`));
    const result = runScheduledClearance().find((r) => r.habitatId === habitatId)!;
    expect(result.errors.join(" ")).toContain("summary-expiry");
    expect(result.cleared).toBe(1);
    expect(deliveryRepo.getNotificationDeliveryById(ordinary.id)!.status).toBe("cleared");
    expect(eventRepo.getNotificationEventById(failed.id)!.historySummary).not.toBeNull();
    for (const event of ordered.slice(0, 100)) {
      expect(eventRepo.getNotificationEventById(event.id)!.historySummary).not.toBeNull();
    }
    expect(eventRepo.getNotificationEventById(ordered[100]!.id)!.historySummary).toBeNull();
  });

  it("preserves an intervening replacement during a paged sweep", () => {
    retentionRepo.createRetentionPolicy({ habitatId, historySummaryRetentionDays: 1 });
    const stale = seedDelivery().event;
    const control = seedDelivery().event;
    const old = { clearedAt: "2000-01-01T00:00:00.000Z" };
    const newer = { clearedAt: "2999-01-01T00:00:00.000Z", title: "new" };
    eventRepo.updateEventHistorySummary(stale.id, old);
    eventRepo.updateEventHistorySummary(control.id, old);
    const client = (getDb() as unknown as { session: { client: { prepare: (query: string) => unknown } } }).session.client;
    const prepare = client.prepare.bind(client);
    let replaced = false;
    const spy = vi.spyOn(client, "prepare").mockImplementation((query) => {
      if (!replaced && /^begin/i.test(query)) {
        replaced = true;
        eventRepo.updateEventHistorySummary(stale.id, newer);
      }
      return prepare(query);
    });
    try {
      expect(runScheduledClearance().find((r) => r.habitatId === habitatId)?.errors).toEqual([]);
    } finally { spy.mockRestore(); }
    expect(replaced).toBe(true);
    expect(eventRepo.getNotificationEventById(stale.id)!.historySummary).toEqual(newer);
    expect(eventRepo.getNotificationEventById(control.id)!.historySummary).toBeNull();
  });

  it("does not erase a newer summary when an old candidate is applied", () => {
    const { event } = seedDelivery();
    const old = { clearedAt: "2026-01-01T00:00:00.000Z", title: "old" };
    const newer = { clearedAt: "2026-01-02T00:00:00.000Z", title: "new" };
    eventRepo.updateEventHistorySummary(event.id, old);
    const observed = JSON.stringify(eventRepo.getNotificationEventById(event.id)!.historySummary);
    eventRepo.updateEventHistorySummary(event.id, newer);
    eventRepo.expireEventHistorySummary(event.id, observed);
    expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toEqual(newer);
    const sameTime = { ...newer, title: "replacement at same timestamp" };
    eventRepo.updateEventHistorySummary(event.id, sameTime);
    eventRepo.expireEventHistorySummary(event.id, JSON.stringify(newer));
    expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toEqual(sameTime);
    // Positive control proves the guarded write can actually expire a match.
    eventRepo.expireEventHistorySummary(event.id, JSON.stringify(sameTime));
    expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toBeNull();
  });

  it("resets age when a second delivery records a newer clearance", async () => {
    const { event, delivery } = seedDelivery();
    const second = deliveryRepo.createNotificationDelivery({ habitatId, eventId: event.id, recipientType: "human", recipientId: "second", channels: ["in_app"] });
    retentionRepo.createRetentionPolicy({ habitatId, historySummaryRetentionDays: 1 });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      expect((await clear("/api", [delivery.id])).json().cleared).toBe(1);
      vi.setSystemTime(new Date("2026-01-01T12:00:00.000Z"));
      expect((await clear("/api", [second.id])).json().cleared).toBe(1);
      const newer = eventRepo.getNotificationEventById(event.id)!.historySummary;
      expect(newer).toMatchObject({ clearedAt: "2026-01-01T12:00:00.000Z" });
      vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
      runScheduledClearance();
      expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toEqual(newer);
      vi.setSystemTime(new Date("2026-01-02T12:00:00.000Z"));
      runScheduledClearance();
      expect(eventRepo.getNotificationEventById(event.id)!.historySummary).toBeNull();
    } finally { vi.useRealTimers(); }
  });
});
