import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";

// DNS and fetch are the external network boundaries. Persistence, recipient
// resolution and SSE subscriptions exercise the actual application services.
vi.mock("node:dns", () => ({
  promises: {
    resolve4: async () => ["93.184.216.34"],
    resolve6: async () => [],
  },
}));

import { closeDb, getDb, initTestDb } from "../db/index.js";
import { notificationDeliveries, notificationEvents, notificationSubscriptions, users, habitats, organizations, teams, teamMembers } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as podRepo from "../repositories/remotePod.js";
import * as endpointRepo from "../repositories/remoteWebhookEndpoint.js";
import * as deliveryRepo from "../repositories/remoteWebhookDelivery.js";
import * as participantRepo from "../repositories/remoteParticipant.js";
import * as grantRepo from "../repositories/remoteGrant.js";
import * as notificationDeliveryRepo from "../repositories/notificationDelivery.js";
import * as eventRepo from "../repositories/notificationEvent.js";
import { getActiveInbox } from "../repositories/notificationDelivery.js";
import { createSubscription } from "../repositories/notificationSubscription.js";
import { getAdmins } from "../repositories/user.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import {
  dispatchCompactRemoteEvent,
  forgetEndpointPlaintextSecret,
  registerEndpointPlaintextSecret,
  type RemoteEventDispatchInput,
} from "../services/compactRemoteWebhookDispatcher.js";
import {
  buildCompactRemoteWebhookPayload,
  signCompactRemoteWebhookPayload,
} from "../services/compactRemoteWebhookPayload.js";
import { encryptSecret } from "../services/secretCrypto.js";
import { logger } from "../lib/logger.js";

const fetchMock = vi.fn<typeof fetch>();
const unsubscribers: Array<() => void> = [];
const endpointIds: string[] = [];

function setupDispatch() {
  const habitat = habitatRepo.createHabitat({ name: "Remote webhook failure visibility" });
  createSubscription({ habitatId: habitat.id, scope: "habitat_default", eventType: "webhook.delivery_failed", channels: ["in_app"] });
  const pod = podRepo.createRemotePod({ habitatId: habitat.id, name: "Remote Pod" });
  podRepo.activateRemotePod(pod.id);
  const endpoint = addEndpoint(habitat.id, pod.id);
  const input: RemoteEventDispatchInput = {
    habitatId: habitat.id,
    eventType: "task.assigned",
    apiBase: "https://orcy.example.com/api/shared",
    payload: {
      eventType: "task.assigned",
      occurredAt: "2026-10-18T00:00:00.000Z",
      habitatId: habitat.id,
      actor: { type: "remote_orcy", id: "remote-1", displayName: "Worker", podId: pod.id, podName: pod.name },
      standing: "remote_contributor",
      actionKind: "advisory",
      title: "Task assigned",
      apiBase: "https://orcy.example.com/api/shared",
      followUpPath: "/api/shared/me",
      followUpDescription: "Fetch participant",
    },
  };
  const received: unknown[] = [];
  unsubscribers.push(sseBroadcaster.subscribe(habitat.id, (event) => received.push(event)));
  return { habitat, pod, endpoint, input, received };
}

function addEndpoint(habitatId: string, podId: string) {
  const endpoint = endpointRepo.createRemoteWebhookEndpoint({
    habitatId,
    remotePodId: podId,
    url: `https://example.com/webhook/${endpointIds.length}`,
    events: ["task.assigned"],
  });
  endpointRepo.approveRemoteWebhookEndpoint(endpoint.id, "admin-1");
  endpointRepo.enableRemoteWebhookEndpoint(endpoint.id, "admin-1");
  registerEndpointPlaintextSecret(endpoint.id, "orcy_test_secret");
  endpointIds.push(endpoint.id);
  return endpoint;
}

function withJwtSecret<T>(value: string, fn: () => T): T {
  const previous = process.env.JWT_SECRET;
  const restore = () => {
    if (previous === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous;
  };
  process.env.JWT_SECRET = value;
  try {
    const result = fn();
    // Hold the value until an async dispatch settles, not just until it starts.
    if (result instanceof Promise) return result.finally(restore) as T;
    restore();
    return result;
  } catch (err) {
    restore();
    throw err;
  }
}

// An enabled endpoint whose persisted secret was encrypted under `jwtSecret`,
// with an empty plaintext cache — the post-restart state. The caller controls
// the dispatch-time JWT_SECRET to make the stored secret decryptable or not.
function addEncryptedEndpoint(habitatId: string, podId: string, jwtSecret: string) {
  const encryptedSecret = withJwtSecret(jwtSecret, () => encryptSecret("orcy_stored_signing_secret"));
  const endpoint = endpointRepo.createRemoteWebhookEndpoint({
    habitatId,
    remotePodId: podId,
    url: `https://example.com/webhook/${endpointIds.length}`,
    events: ["task.assigned"],
    encryptedSecret,
  });
  endpointRepo.approveRemoteWebhookEndpoint(endpoint.id, "admin-1");
  endpointRepo.enableRemoteWebhookEndpoint(endpoint.id, "admin-1");
  endpointIds.push(endpoint.id);
  return endpoint;
}

function notifications(habitatId: string) {
  return getDb().select().from(notificationEvents).where(eq(notificationEvents.habitatId, habitatId)).all();
}

// GROUND: MIGRATION-TASKS T8 8.1 — P7 webhook remote-pool fixtures (helper
// bodies mirror the T6.3/T8 seed shapes; used by the P7 test below).
function seedParticipant(habId: string, name: string) {
  const pod = podRepo.activateRemotePod(podRepo.createRemotePod({ habitatId: habId, name: `pod-${name}` }).id)!;
  const p = participantRepo.activateRemoteParticipant(
    participantRepo.createRemoteParticipant({
      remotePodId: pod.id, habitatId: habId, participantType: "remote_human",
      displayName: name, standing: "remote_contributor",
    }).id,
  )!;
  return { podId: pod.id, participantId: p.id };
}
function seedGrant(habId: string, podId: string, participantId: string, target?: { targetType: "task" | "mission" | "habitat"; targetId: string }) {
  const grant = grantRepo.createRemoteGrant({
    habitatId: habId, remotePodId: podId, remoteParticipantId: participantId,
    grantType: "scoped_elevation", standing: "remote_contributor", actionScopes: ["read"],
  });
  if (target) grantRepo.addRemoteGrantTarget(grant.id, target.targetType, target.targetId);
  return grant;
}

beforeEach(async () => {
  await initTestDb();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
  for (const id of endpointIds.splice(0)) forgetEndpointPlaintextSecret(id);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  closeDb();
});

describe("Compact remote webhook failure visibility", () => {
  it("reports an HTTP rejection once through real SSE and admin notifications", async () => {
    const { habitat, endpoint, input, received } = setupDispatch();
    fetchMock.mockResolvedValue(new Response("receiver-private-detail", { status: 401, statusText: "private status text" }));

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(received).toEqual([{
      type: "webhook.delivery_failed",
      data: { habitatId: habitat.id, endpointId: endpoint.id, endpointUrl: endpoint.url, error: "HTTP 401" },
    }]);
    const ledger = deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ status: "failed", statusCode: 401, responseBody: "receiver-private-detail", attempts: 1 });
    const events = notifications(habitat.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ eventType: "webhook.delivery_failed", severity: "warning", payload: { endpointUrl: endpoint.url, error: "HTTP 401" } });
    const deliveries = getDb().select().from(notificationDeliveries).where(eq(notificationDeliveries.eventId, events[0].id)).all();
    expect(deliveries.map((row) => row.recipientId).sort()).toEqual(getAdmins().map((admin) => admin.id).sort());
    expect(JSON.stringify(received) + JSON.stringify(events)).not.toContain("receiver-private-detail");
    expect(JSON.stringify(received) + JSON.stringify(events)).not.toContain("private status text");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the HTTP failure reason when its status write fails and continues to the next endpoint", async () => {
    const { habitat, pod, endpoint, input, received } = setupDispatch();
    const second = addEndpoint(habitat.id, pod.id);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    // Reject only the HTTP-status write for the first endpoint. Settlement
    // is attempted once: the row stays pending, the report still goes out
    // with a note, and the next endpoint is dispatched.
    getDb().run(sql`CREATE TRIGGER reject_remote_status BEFORE UPDATE ON remote_webhook_deliveries WHEN NEW.status_code = 401 BEGIN SELECT RAISE(ABORT, 'remote ledger unavailable'); END`);
    fetchMock.mockImplementation(async (url) => new Response(
      String(url) === endpoint.url ? "private receiver body" : "accepted",
      { status: String(url) === endpoint.url ? 401 : 202 },
    ));

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 1, failed: 1, skipped: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const failedError = "HTTP 401 (delivery record could not be updated)";
    expect(received).toEqual([{
      type: "webhook.delivery_failed",
      data: { habitatId: habitat.id, endpointId: endpoint.id, endpointUrl: endpoint.url, error: failedError },
    }]);
    expect(notifications(habitat.id)).toEqual([
      expect.objectContaining({ payload: { endpointUrl: endpoint.url, error: failedError } }),
    ]);
    const [firstRow] = deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id);
    expect(firstRow).toMatchObject({ status: "pending", statusCode: null, responseBody: null, attempts: 0 });
    expect(warn).toHaveBeenCalledTimes(1);
    const warnContext = warn.mock.calls[0][0] as { err: Error };
    expect(warnContext).toMatchObject({ habitatId: habitat.id, endpointId: endpoint.id, deliveryId: firstRow.id, status: "failed" });
    expect((warnContext.err as Error).message).toContain("Failed to update remoteWebhookDelivery");
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(second.id)).toEqual([
      expect.objectContaining({ status: "success", statusCode: 202, responseBody: "accepted", attempts: 1 }),
    ]);
  });

  it("keeps the transport failure reason when its status write fails and continues to the next endpoint", async () => {
    const { habitat, pod, endpoint, input, received } = setupDispatch();
    const second = addEndpoint(habitat.id, pod.id);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    getDb().run(sql.raw(`CREATE TRIGGER reject_transport_status BEFORE UPDATE ON remote_webhook_deliveries WHEN OLD.endpoint_id = '${endpoint.id}' BEGIN SELECT RAISE(ABORT, 'remote ledger unavailable'); END`));
    fetchMock.mockImplementation(async (url) => {
      if (String(url) === endpoint.url) throw new Error("connection reset");
      return new Response("accepted", { status: 202 });
    });

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 1, failed: 1, skipped: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(received).toEqual([{
      type: "webhook.delivery_failed",
      data: { habitatId: habitat.id, endpointId: endpoint.id, endpointUrl: endpoint.url, error: "connection reset (delivery record could not be updated)" },
    }]);
    const [firstRow] = deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id);
    expect(firstRow).toMatchObject({ status: "pending", statusCode: null, responseBody: null, attempts: 0 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatchObject({ habitatId: habitat.id, endpointId: endpoint.id, deliveryId: firstRow.id, status: "failed" });
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(second.id)).toEqual([
      expect.objectContaining({ status: "success", statusCode: 202, responseBody: "accepted", attempts: 1 }),
    ]);
  });

  it("counts a 2xx answer as dispatched when its success write fails, with no failure report", async () => {
    const { habitat, pod, endpoint, input, received } = setupDispatch();
    const second = addEndpoint(habitat.id, pod.id);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    getDb().run(sql.raw(`CREATE TRIGGER reject_success_status BEFORE UPDATE ON remote_webhook_deliveries WHEN OLD.endpoint_id = '${endpoint.id}' BEGIN SELECT RAISE(ABORT, 'remote ledger unavailable'); END`));
    fetchMock.mockImplementation(async () => new Response("accepted", { status: 202 }));

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 2, failed: 0, skipped: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(received).toEqual([]);
    expect(notifications(habitat.id)).toEqual([]);
    const [firstRow] = deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id);
    expect(firstRow).toMatchObject({ status: "pending", statusCode: null, responseBody: null, attempts: 0 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatchObject({ habitatId: habitat.id, endpointId: endpoint.id, deliveryId: firstRow.id, status: "success" });
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(second.id)).toEqual([
      expect.objectContaining({ status: "success", statusCode: 202, responseBody: "accepted", attempts: 1 }),
    ]);
  });

  it.each(["default", "disabled", "muted", "no_default"] as const)(
    "binds the Habitat notification target and preserves scoped recipient policy with %s subscriptions",
    async (policy) => {
      const { habitat, pod, endpoint, input, received } = setupDispatch();
      const otherHabitat = habitatRepo.createHabitat({ name: "Other notification Habitat" });
      const otherPod = podRepo.createRemotePod({ habitatId: otherHabitat.id, name: "Other Pod" });
      podRepo.activateRemotePod(otherPod.id);
      const makeParticipant = (name: string, ownHabitatId = habitat.id, ownPodId = pod.id, active = true) => {
        const participant = participantRepo.createRemoteParticipant({
          habitatId: ownHabitatId, remotePodId: ownPodId, participantType: "remote_orcy",
          displayName: name, standing: "remote_observer",
        });
        if (active) participantRepo.activateRemoteParticipant(participant.id);
        return participant;
      };
      const cover = (participantId: string, ownHabitatId = habitat.id, ownPodId = pod.id,
        targetId = habitat.id, expiresAt?: string) => {
        const grant = grantRepo.createRemoteGrant({
          habitatId: ownHabitatId, remotePodId: ownPodId, remoteParticipantId: participantId,
          grantType: "scoped_elevation", standing: "remote_observer", actionScopes: ["read"], expiresAt,
        });
        grantRepo.addRemoteGrantTarget(grant.id, "habitat", targetId);
      };
      const covered = makeParticipant("Covered observer");
      cover(covered.id);
      const absent = makeParticipant("No grant");
      const expired = makeParticipant("Expired grant");
      cover(expired.id, habitat.id, pod.id, habitat.id, "2000-01-01T00:00:00.000Z");
      const wrongTarget = makeParticipant("Other target");
      cover(wrongTarget.id, habitat.id, pod.id, otherHabitat.id);
      const wrongHabitat = makeParticipant("Other Habitat", otherHabitat.id, otherPod.id);
      cover(wrongHabitat.id, otherHabitat.id, otherPod.id, otherHabitat.id);
      const inactive = makeParticipant("Pending participant", habitat.id, pod.id, false);
      cover(inactive.id);
      const admins = getAdmins();
      expect(admins.length).toBeGreaterThan(0);
      const filteredAdmin = admins[0].id;
      if (policy === "no_default") {
        getDb().delete(notificationSubscriptions).where(eq(notificationSubscriptions.habitatId, habitat.id)).run();
      } else if (policy !== "default") {
        for (const [recipientType, recipientId] of [["human", filteredAdmin], ["remote_orcy", covered.id]] as const) {
          createSubscription({
            habitatId: habitat.id, scope: "recipient_override", eventType: "webhook.delivery_failed",
            recipientType, recipientId, channels: ["in_app"], enabled: policy !== "disabled",
            muteUntil: policy === "muted" ? "2999-01-01T00:00:00.000Z" : undefined,
          });
        }
      }
      fetchMock.mockResolvedValue(new Response("private receiver body", { status: 403 }));

      expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
      const events = notifications(habitat.id);
      expect(events).toHaveLength(1);
      const deliveries = getDb().select().from(notificationDeliveries).where(eq(notificationDeliveries.eventId, events[0].id)).all();
      const expected = policy === "no_default" ? [] : [
        ...admins.filter((admin) => policy === "default" || admin.id !== filteredAdmin).map((admin) => `human:${admin.id}`),
        ...(policy === "default" ? [`remote_orcy:${covered.id}`] : []),
      ];
      expect(deliveries.map((row) => `${row.recipientType}:${row.recipientId}`).sort()).toEqual(expected.sort());
      expect(events[0]).toMatchObject({ sourceId: endpoint.id, targetType: "habitat", targetId: habitat.id });
      expect(events[0].payload).toEqual({ endpointUrl: endpoint.url, error: "HTTP 403" });
      expect(getActiveInbox(habitat.id, "remote_orcy", covered.id).total).toBe(policy === "default" ? 1 : 0);
      for (const participant of [absent, expired, wrongTarget, wrongHabitat, inactive]) {
        expect(getActiveInbox(habitat.id, "remote_orcy", participant.id)).toEqual({ deliveries: [], total: 0 });
      }
      expect(getActiveInbox(otherHabitat.id, "remote_orcy", covered.id)).toEqual({ deliveries: [], total: 0 });
      expect(received).toEqual([expect.objectContaining({ data: expect.objectContaining({ endpointId: endpoint.id, error: "HTTP 403" }) })]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("preserves HTTP settlement and other reporting when an SSE subscriber throws", async () => {
    const { habitat, pod, endpoint, input, received } = setupDispatch();
    const second = addEndpoint(habitat.id, pod.id);
    unsubscribers.push(sseBroadcaster.subscribe(habitat.id, () => { throw new Error("subscriber failed"); }));
    fetchMock.mockImplementation(async () => new Response("rejected", { status: 500 }));

    await expect(dispatchCompactRemoteEvent(input)).resolves.toEqual({ dispatched: 0, failed: 2, skipped: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(received).toHaveLength(2);
    expect(notifications(habitat.id)).toHaveLength(2);
    for (const id of [endpoint.id, second.id]) {
      expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(id)).toEqual([
        expect.objectContaining({ status: "failed", statusCode: 500, responseBody: "rejected", attempts: 1 }),
      ]);
    }
  });


  it.each([302, 403, 429, 500])("reports HTTP %i exactly once without echoing the receiver response", async (status) => {
    const { habitat, endpoint, input, received } = setupDispatch();
    fetchMock.mockResolvedValue(new Response("private receiver body", { status, statusText: "private reason" }));

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(received).toEqual([expect.objectContaining({ data: expect.objectContaining({ endpointId: endpoint.id, error: `HTTP ${status}` }) })]);
    expect(notifications(habitat.id)).toEqual([expect.objectContaining({ payload: { endpointUrl: endpoint.url, error: `HTTP ${status}` } })]);
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id)).toEqual([
      expect.objectContaining({ status: "failed", statusCode: status, responseBody: "private receiver body", attempts: 1 }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([200, 202])("keeps successful HTTP %i deliveries free of failure signals", async (status) => {
    const { habitat, endpoint, input, received } = setupDispatch();
    fetchMock.mockResolvedValue(new Response("accepted", { status }));

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 1, failed: 0, skipped: 0 });
    expect(received).toEqual([]);
    expect(notifications(habitat.id)).toEqual([]);
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id)).toEqual([
      expect.objectContaining({ status: "success", statusCode: status, responseBody: "accepted", attempts: 1 }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    new Error("connection reset"),
    new DOMException("request timed out", "TimeoutError"),
  ])("preserves one signal per transport failure: %s", async (error) => {
    const { habitat, endpoint, input, received } = setupDispatch();
    fetchMock.mockRejectedValue(error);

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(received).toEqual([expect.objectContaining({ data: expect.objectContaining({ error: error.message }) })]);
    expect(notifications(habitat.id)).toEqual([expect.objectContaining({ payload: { endpointUrl: endpoint.url, error: error.message } })]);
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id)).toEqual([
      expect.objectContaining({ status: "failed", statusCode: null, responseBody: error.message, attempts: 1 }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // GROUND: MIGRATION-TASKS T8 8.5b — intended contract flip: the intent
  // module commits the Event even when the audience is empty
  // (outcome:"event_only"); the old admins.length>0 early-out is gone.
  it("still publishes SSE with an empty operator audience — the Event commits event_only with zero deliveries", async () => {
    const { habitat, input, received } = setupDispatch();
    getDb().update(users).set({ role: "viewer" }).run();
    expect(getAdmins()).toEqual([]);
    fetchMock.mockResolvedValue(new Response("rejected", { status: 500 }));

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(received).toHaveLength(1);
    const events = notifications(habitat.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ eventType: "webhook.delivery_failed", severity: "warning" });
    expect(getDb().select().from(notificationDeliveries).all()).toEqual([]);
  });

  it("does not reclassify deliveries or repeat reporting after a native notification insert failure", async () => {
    const { habitat, pod, endpoint, input, received } = setupDispatch();
    const second = addEndpoint(habitat.id, pod.id);
    // Real SQLite fault after the notification event has been persisted. This
    // catches retries that would duplicate partially completed reporting.
    getDb().run(sql`CREATE TRIGGER reject_notification_delivery BEFORE INSERT ON notification_deliveries BEGIN SELECT RAISE(ABORT, 'notification storage unavailable'); END`);
    fetchMock.mockImplementation(async () => new Response("rejected", { status: 401 }));

    // GROUND: MIGRATION-TASKS T8 8.5b — intended contract flip: the intent
    // module commits Event and Deliveries in ONE scope, so the trigger abort
    // discards the Event together with the rejected Deliveries.
    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 2, skipped: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(received).toHaveLength(2);
    expect(notifications(habitat.id)).toHaveLength(0);
    expect(getDb().select().from(notificationDeliveries).all()).toEqual([]);
    for (const id of [endpoint.id, second.id]) {
      expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(id)).toEqual([
        expect.objectContaining({ status: "failed", statusCode: 401, responseBody: "rejected", attempts: 1 }),
      ]);
    }
  });

  // GROUND: MIGRATION-TASKS T8 8.1 — P7 webhook failure: scoped operators
  // replace the old all-global-admins broadcast (TASKS T8 bullet 3 — no
  // all-admin broadcast when scoped responsibility exists), and the
  // habitat-targeted remote pool is preserved exactly.
  it("delivery-failure notification reaches scoped operators and the habitat pool — NOT unrelated global admins", async () => {
    const { habitat, input } = setupDispatch();
    fetchMock.mockResolvedValue(new Response("rejected", { status: 401 }));
    const organizationId = `intent-org-${crypto.randomUUID()}`;
    const teamId = `intent-team-${crypto.randomUUID()}`;
    getDb().insert(organizations).values({ id: organizationId, name: "Intent Org", slug: organizationId }).run();
    getDb().insert(teams).values({ id: teamId, organizationId, name: "Intent Team", slug: teamId }).run();
    getDb().update(habitats).set({ teamId }).where(eq(habitats.id, habitat.id)).run();
    getDb().insert(users).values([{ id: "op-admin", username: "op-admin", passwordHash: "x", displayName: "op", role: "admin" },
      { id: "other-admin", username: "other-admin", passwordHash: "x", displayName: "o", role: "admin" }]).run();
    getDb().insert(teamMembers).values({ id: `tm-${crypto.randomUUID().slice(0, 8)}`, teamId, userId: "op-admin", role: "admin" }).run(); // explicit id — text PK, no drizzle default
    const gh = seedParticipant(habitat.id, "webhook-grant");
    seedGrant(habitat.id, gh.podId, gh.participantId, { targetType: "habitat", targetId: habitat.id });
    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    const events = eventRepo.listNotificationEventsByHabitat(habitat.id).events;
    expect(events[0]).toMatchObject({ eventType: "webhook.delivery_failed", severity: "warning" });
    const ids = notificationDeliveryRepo.getDeliveriesByEvent(events[0]!.id).map((d) => d.recipientId);
    expect(ids).toContain("op-admin");        // scoped operator
    expect(ids).not.toContain("other-admin"); // unrelated global admin — the old getAdmins() behavior, now gone
    expect(ids).toContain(gh.participantId);  // habitat-targeted remote pool preserved
  });

  it("reports an unavailable signing secret once, records one failed delivery, and makes no send request", async () => {
    const { habitat, pod, endpoint: setupEndpoint, input, received } = setupDispatch();
    endpointRepo.disableRemoteWebhookEndpoint(setupEndpoint.id);
    forgetEndpointPlaintextSecret(setupEndpoint.id);
    // Empty-cache restart with a changed encryption key: the persisted secret
    // cannot be decrypted, so no send is possible.
    const endpoint = addEncryptedEndpoint(habitat.id, pod.id, "original-encryption-key-0123456789ab");
    forgetEndpointPlaintextSecret(endpoint.id);

    const result = await withJwtSecret("changed-encryption-key-0123456789ab", () => dispatchCompactRemoteEvent(input));

    expect(result).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id)).toEqual([
      expect.objectContaining({ status: "failed", statusCode: null, responseBody: "no secret registered", attempts: 1 }),
    ]);
    expect(received).toEqual([{
      type: "webhook.delivery_failed",
      data: { habitatId: habitat.id, endpointId: endpoint.id, endpointUrl: endpoint.url, error: "no secret registered" },
    }]);
    const events = notifications(habitat.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventType: "webhook.delivery_failed",
      severity: "warning",
      sourceId: endpoint.id,
      targetType: "habitat",
      targetId: habitat.id,
      payload: { endpointUrl: endpoint.url, error: "no secret registered" },
    });
    const deliveries = getDb().select().from(notificationDeliveries).where(eq(notificationDeliveries.eventId, events[0].id)).all();
    expect(deliveries.map((row) => row.recipientId).sort()).toEqual(getAdmins().map((admin) => admin.id).sort());
    const serialized = JSON.stringify(received) + JSON.stringify(events) + JSON.stringify(deliveries);
    expect(serialized).not.toContain("orcy_stored_signing_secret");
    expect(serialized).not.toContain("original-encryption-key");
    expect(serialized).not.toContain("changed-encryption-key");
    expect(serialized).not.toContain("aes:");
  });

  it("keeps the failed ledger row when SSE reporting throws for an unavailable signing secret", async () => {
    const { habitat, pod, endpoint: setupEndpoint, input, received } = setupDispatch();
    endpointRepo.disableRemoteWebhookEndpoint(setupEndpoint.id);
    forgetEndpointPlaintextSecret(setupEndpoint.id);
    const endpoint = addEncryptedEndpoint(habitat.id, pod.id, "original-encryption-key-0123456789ab");
    forgetEndpointPlaintextSecret(endpoint.id);
    unsubscribers.push(sseBroadcaster.subscribe(habitat.id, () => { throw new Error("subscriber failed"); }));

    const result = await withJwtSecret("changed-encryption-key-0123456789ab", () => dispatchCompactRemoteEvent(input));

    expect(result).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(received).toHaveLength(1);
    expect(notifications(habitat.id)).toEqual([
      expect.objectContaining({ payload: { endpointUrl: endpoint.url, error: "no secret registered" } }),
    ]);
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id)).toEqual([
      expect.objectContaining({ status: "failed", statusCode: null, responseBody: "no secret registered", attempts: 1 }),
    ]);
  });

  it("keeps the failed ledger row and SSE signal when notification reporting throws for an unavailable signing secret", async () => {
    const { habitat, pod, endpoint: setupEndpoint, input, received } = setupDispatch();
    endpointRepo.disableRemoteWebhookEndpoint(setupEndpoint.id);
    forgetEndpointPlaintextSecret(setupEndpoint.id);
    const endpoint = addEncryptedEndpoint(habitat.id, pod.id, "original-encryption-key-0123456789ab");
    forgetEndpointPlaintextSecret(endpoint.id);
    getDb().run(sql`CREATE TRIGGER reject_notification_delivery BEFORE INSERT ON notification_deliveries BEGIN SELECT RAISE(ABORT, 'notification storage unavailable'); END`);

    const result = await withJwtSecret("changed-encryption-key-0123456789ab", () => dispatchCompactRemoteEvent(input));

    expect(result).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(received).toEqual([{
      type: "webhook.delivery_failed",
      data: { habitatId: habitat.id, endpointId: endpoint.id, endpointUrl: endpoint.url, error: "no secret registered" },
    }]);
    expect(notifications(habitat.id)).toEqual([]);
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id)).toEqual([
      expect.objectContaining({ status: "failed", statusCode: null, responseBody: "no secret registered", attempts: 1 }),
    ]);
  });

  it("sends normally for a decryptable stored secret after an empty-cache restart", async () => {
    const { habitat, pod, endpoint: setupEndpoint, input, received } = setupDispatch();
    endpointRepo.disableRemoteWebhookEndpoint(setupEndpoint.id);
    forgetEndpointPlaintextSecret(setupEndpoint.id);
    const endpoint = addEncryptedEndpoint(habitat.id, pod.id, "original-encryption-key-0123456789ab");
    forgetEndpointPlaintextSecret(endpoint.id);
    fetchMock.mockResolvedValue(new Response("accepted", { status: 202 }));

    const result = await withJwtSecret("original-encryption-key-0123456789ab", () => dispatchCompactRemoteEvent(input));

    expect(result).toEqual({ dispatched: 1, failed: 0, skipped: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    const expectedSignature = signCompactRemoteWebhookPayload(
      buildCompactRemoteWebhookPayload(input.payload),
      "orcy_stored_signing_secret",
    );
    expect(headers["X-Orcy-Remote-Webhook-Signature"]).toBe(expectedSignature);
    expect(JSON.stringify(init)).not.toContain("orcy_stored_signing_secret");
    expect(received).toEqual([]);
    expect(notifications(habitat.id)).toEqual([]);
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id)).toEqual([
      expect.objectContaining({ status: "success", statusCode: 202, responseBody: "accepted", attempts: 1 }),
    ]);
  });

  it("keeps the unavailable-secret report when its status write fails and continues to the next endpoint", async () => {
    const { habitat, pod, endpoint: setupEndpoint, input, received } = setupDispatch();
    endpointRepo.disableRemoteWebhookEndpoint(setupEndpoint.id);
    forgetEndpointPlaintextSecret(setupEndpoint.id);
    const endpoint = addEncryptedEndpoint(habitat.id, pod.id, "original-encryption-key-0123456789ab");
    forgetEndpointPlaintextSecret(endpoint.id);
    // Decryptable under the dispatch-time key: proves the loop reaches the
    // next endpoint after the first endpoint's settlement write fails.
    const second = addEncryptedEndpoint(habitat.id, pod.id, "changed-encryption-key-0123456789ab");
    forgetEndpointPlaintextSecret(second.id);
    // Reject only the missing-secret settlement write (matched on its fixed
    // reason); the null-status fallback write can still settle it once,
    // mirroring the HTTP branch contract.
    getDb().run(sql`CREATE TRIGGER reject_secret_status BEFORE UPDATE ON remote_webhook_deliveries WHEN NEW.response_body = 'no secret registered' BEGIN SELECT RAISE(ABORT, 'remote ledger unavailable'); END`);
    fetchMock.mockResolvedValue(new Response("accepted", { status: 202 }));

    const result = await withJwtSecret("changed-encryption-key-0123456789ab", () => dispatchCompactRemoteEvent(input));

    expect(result).toEqual({ dispatched: 1, failed: 1, skipped: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(received).toEqual([{
      type: "webhook.delivery_failed",
      data: { habitatId: habitat.id, endpointId: endpoint.id, endpointUrl: endpoint.url, error: "no secret registered" },
    }]);
    expect(notifications(habitat.id)).toEqual([
      expect.objectContaining({ payload: { endpointUrl: endpoint.url, error: "no secret registered" } }),
    ]);
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id)).toEqual([
      expect.objectContaining({ status: "failed", statusCode: null, responseBody: "Failed to update remoteWebhookDelivery", attempts: 1 }),
    ]);
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(second.id)).toEqual([
      expect.objectContaining({ status: "success", statusCode: 202, responseBody: "accepted", attempts: 1 }),
    ]);
  });

  it("still reports and continues when both unavailable-secret settlement writes fail", async () => {
    const { habitat, pod, endpoint: setupEndpoint, input, received } = setupDispatch();
    endpointRepo.disableRemoteWebhookEndpoint(setupEndpoint.id);
    forgetEndpointPlaintextSecret(setupEndpoint.id);
    const endpoint = addEncryptedEndpoint(habitat.id, pod.id, "original-encryption-key-0123456789ab");
    forgetEndpointPlaintextSecret(endpoint.id);
    const second = addEncryptedEndpoint(habitat.id, pod.id, "changed-encryption-key-0123456789ab");
    forgetEndpointPlaintextSecret(second.id);
    // Reject both the primary write (fixed reason) and the fallback write
    // (repository error message): settlement cannot be persisted, so the
    // row stays pending, but reporting and later endpoints must still run.
    getDb().run(sql`CREATE TRIGGER reject_both_secret_status BEFORE UPDATE ON remote_webhook_deliveries WHEN NEW.response_body IN ('no secret registered', 'Failed to update remoteWebhookDelivery') BEGIN SELECT RAISE(ABORT, 'remote ledger unavailable'); END`);
    fetchMock.mockResolvedValue(new Response("accepted", { status: 202 }));

    const result = await withJwtSecret("changed-encryption-key-0123456789ab", () => dispatchCompactRemoteEvent(input));

    expect(result).toEqual({ dispatched: 1, failed: 1, skipped: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(received).toEqual([{
      type: "webhook.delivery_failed",
      data: { habitatId: habitat.id, endpointId: endpoint.id, endpointUrl: endpoint.url, error: "no secret registered" },
    }]);
    expect(notifications(habitat.id)).toEqual([
      expect.objectContaining({ payload: { endpointUrl: endpoint.url, error: "no secret registered" } }),
    ]);
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id)).toEqual([
      expect.objectContaining({ status: "pending", statusCode: null, responseBody: null, attempts: 0 }),
    ]);
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(second.id)).toEqual([
      expect.objectContaining({ status: "success", statusCode: 202, responseBody: "accepted", attempts: 1 }),
    ]);
  });

});
