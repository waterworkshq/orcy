import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getPluginRouteCatalog } from "../plugins/pluginManager.js";
import { UrlRejectedError } from "../config/integrationSecurity.js";
import { extractRemotePrimaryTarget, REMOTE_STREAM_ALLOWLIST } from "../services/remoteStreamProjection.js";
import { deliverWebhook } from "../services/notification-channels/webhook.js";
import { deliverSlack } from "../services/notification-channels/slack.js";
import { deliverDiscord } from "../services/notification-channels/discord.js";
import * as chatIntegrationRepo from "../repositories/chatIntegration.js";
import * as agentRepo from "../repositories/agent.js";
import jwt from "jsonwebtoken";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";

const fetchMock = vi.fn<typeof fetch>();
// The served-wire witnesses below are HTTP clients: they need the REAL
// fetch, captured before `beforeEach` stubs the global with the mock.
const realFetch: typeof fetch = globalThis.fetch;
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

// ---- Served-wire witnesses (#1095) ------------------------------------------
// One PRODUCTION application for this file: the same stream, notification and
// admin routes a real client reaches. Its routes read the test database.
let wireApp: HttpRuntimeHandle;
let wireUrl: string;
const wireChildren: Array<{ child: ReturnType<typeof spawn>; closed: Promise<unknown> }> = [];

beforeAll(async () => {
  const port = await reservePort();
  wireApp = await createHttpApplication({ logger: false });
  await wireApp.installPluginRoutes(getPluginRouteCatalog());
  await wireApp.finalize();
  await wireApp.listen({ host: "127.0.0.1", port });
  wireUrl = `http://127.0.0.1:${port}`;
}, 60_000);

// The runtime handle exposes no server (ADR-0049), so the port is chosen up
// front: reserve a free one, release it, then listen on it.
async function reservePort(): Promise<number> {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address() as AddressInfo;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  return port;
}

afterAll(async () => {
  for (const { child } of wireChildren) child.kill("SIGTERM");
  await Promise.all(wireChildren.splice(0).map(({ closed }) => closed));
  await wireApp?.close();
});

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
// A human JWT for `sub`, signed under the secret this app's verifier reads.
function mintToken(sub: string, role = "admin"): string {
  return jwt.sign({ sub, username: sub, role }, getJwtSecret(), { issuer: "orcy", expiresIn: "2m" });
}
async function agentWitness() {
  return agentRepo.createAgent({ name: `webhook-failure-witness-${crypto.randomUUID()}`, type: "claude-code", domain: "backend" });
}

// Reads complete `data:` frames from a real served stream.
async function openAppStream(habitatId: string, headers: Record<string, string>) {
  const response = await realFetch(`${wireUrl}/sse/habitats/${habitatId}/stream`, { headers, signal: AbortSignal.timeout(20_000) });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // Resolves with the raw `data:` payload of the first frame of `type`
  // (every stream opens with a `connected` frame).
  const next = async (type: string): Promise<string> => {
    for (;;) {
      const boundary = buffer.indexOf("\n\n");
      if (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (!frame.startsWith("data: ")) continue;
        const payload = frame.slice("data: ".length);
        if (JSON.parse(payload).type === type) return payload;
        continue;
      }
      const chunk = await reader.read();
      if (chunk.done) throw new Error("stream ended before the expected frame");
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };
  return {
    next,
    async close() { await reader.cancel().catch(() => undefined); },
  };
}

// The real MCP entry point over stdio, spoken to as newline-delimited JSON-RPC.
async function openMcpSubscriber(habitatId: string) {
  const agent = await agentWitness();
  const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "../../../mcp/src/index.ts")], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ORCY_API_URL: wireUrl, ORCY_API_KEY: agent.plainApiKey, ORCY_AGENT_ID: agent.agent.id, LOG_LEVEL: "info" },
  });
  const closed = once(child, "close");
  wireChildren.push({ child, closed } as never);
  const replies = new Map<number, unknown>();
  const events: unknown[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const frame = JSON.parse(line);
    if (frame.id !== undefined) replies.set(frame.id, frame);
    if (frame.method === "notifications/event") events.push(frame);
  });
  createInterface({ input: child.stderr });
  let id = 0;
  const rpc = async (method: string, params: unknown): Promise<any> => {
    const requestId = ++id;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
    await expect.poll(() => replies.has(requestId), { timeout: 6_000, interval: 25 }).toBe(true);
    return replies.get(requestId);
  };
  expect((await rpc("initialize", {
    protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "webhook-failure-wire-test", version: "1.0.0" },
  })).error).toBeUndefined();
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const subscribed = await rpc("tools/call", { name: "orcy_habitat_subscription", arguments: { action: "subscribe", habitatId } });
  expect(subscribed.error).toBeUndefined();
  expect(subscribed.result.isError).toBeFalsy();
  // Ready = the MCP process reports its own stream as connected (the tool's
  // status), not a subscriber count: this suite's own subscriber and the
  // route's two-step admission make a count racy.
  const status = async () =>
    JSON.parse((await rpc("tools/call", { name: "orcy_habitat_subscription", arguments: { action: "subscribe", habitatId } })).result.content[0].text).status;
  await expect.poll(status, { timeout: 18_000, interval: 50 }).toBe("connected");
  return {
    async next(): Promise<unknown> {
      await expect.poll(() => events.length, { timeout: 6_000, interval: 25 }).toBeGreaterThan(0);
      return events[0];
    },
    close() { child.kill("SIGTERM"); },
  };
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
      data: { habitatId: habitat.id, endpointId: endpoint.id, error: "HTTP 401" },
    }]);
    const ledger = deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ status: "failed", statusCode: 401, responseBody: "receiver-private-detail", attempts: 1 });
    const events = notifications(habitat.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ eventType: "webhook.delivery_failed", severity: "warning", payload: { endpointId: endpoint.id, error: "HTTP 401" } });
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
      data: { habitatId: habitat.id, endpointId: endpoint.id, error: failedError },
    }]);
    expect(notifications(habitat.id)).toEqual([
      expect.objectContaining({ payload: { endpointId: endpoint.id, error: failedError } }),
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
      data: { habitatId: habitat.id, endpointId: endpoint.id, error: "transport_error (delivery record could not be updated)" },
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
      expect(events[0].payload).toEqual({ endpointId: endpoint.id, error: "HTTP 403" });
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
    expect(notifications(habitat.id)).toEqual([expect.objectContaining({ payload: { endpointId: endpoint.id, error: `HTTP ${status}` } })]);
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
    // A bare message publishes the generic token; a `TimeoutError` name is
    // the timeout token. The ledger keeps each raw message either way.
    const token = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "transport_error";

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(received).toEqual([expect.objectContaining({ data: expect.objectContaining({ error: token }) })]);
    expect(notifications(habitat.id)).toEqual([expect.objectContaining({ payload: { endpointId: endpoint.id, error: token } })]);
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id)).toEqual([
      expect.objectContaining({ status: "failed", statusCode: null, responseBody: error.message, attempts: 1 }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["socket hung up", null])("contains a non-Error transport rejection: %s", async (rejection) => {
    const { endpoint, input, received } = setupDispatch();
    fetchMock.mockRejectedValue(rejection);

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(received).toEqual([expect.objectContaining({ data: expect.objectContaining({ error: "transport_error" }) })]);
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id)).toEqual([
      expect.objectContaining({ status: "failed", statusCode: null, responseBody: String(rejection), attempts: 1 }),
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
      data: { habitatId: habitat.id, endpointId: endpoint.id, error: "no secret registered" },
    }]);
    const events = notifications(habitat.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventType: "webhook.delivery_failed",
      severity: "warning",
      sourceId: endpoint.id,
      targetType: "habitat",
      targetId: habitat.id,
      payload: { endpointId: endpoint.id, error: "no secret registered" },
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
      expect.objectContaining({ payload: { endpointId: endpoint.id, error: "no secret registered" } }),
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
      data: { habitatId: habitat.id, endpointId: endpoint.id, error: "no secret registered" },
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
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    // Reject the single missing-secret settlement write (matched on its
    // fixed reason): the row stays pending, one warning is logged, and the
    // report still goes out with the could-not-be-updated note.
    getDb().run(sql`CREATE TRIGGER reject_secret_status BEFORE UPDATE ON remote_webhook_deliveries WHEN NEW.response_body = 'no secret registered' BEGIN SELECT RAISE(ABORT, 'remote ledger unavailable'); END`);
    fetchMock.mockResolvedValue(new Response("accepted", { status: 202 }));

    const result = await withJwtSecret("changed-encryption-key-0123456789ab", () => dispatchCompactRemoteEvent(input));

    expect(result).toEqual({ dispatched: 1, failed: 1, skipped: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const failedError = "no secret registered (delivery record could not be updated)";
    expect(received).toEqual([{
      type: "webhook.delivery_failed",
      data: { habitatId: habitat.id, endpointId: endpoint.id, error: failedError },
    }]);
    expect(notifications(habitat.id)).toEqual([
      expect.objectContaining({ payload: { endpointId: endpoint.id, error: failedError } }),
    ]);
    const [firstRow] = deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id);
    expect(firstRow).toMatchObject({ status: "pending", statusCode: null, responseBody: null, attempts: 0 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatchObject({ habitatId: habitat.id, endpointId: endpoint.id, deliveryId: firstRow.id, status: "failed" });
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(second.id)).toEqual([
      expect.objectContaining({ status: "success", statusCode: 202, responseBody: "accepted", attempts: 1 }),
    ]);
  });

// #1095 — the failure signal carries the endpoint id and a bounded reason.
// Neither carrier (live SSE `data`, stored notification `payload`) may carry
// the registered URL, any URL component, or raw failure text. The at-rest
// delivery ledger is NOT minimized: it keeps the detailed failure record.
describe("webhook delivery failure signal — minimized contract", () => {
  const LIVE_KEYS = ["endpointId", "error", "habitatId"];
  const PAYLOAD_KEYS = ["endpointId", "error"];
  const SUFFIX = " (delivery record could not be updated)";
  const CLOSED_BASES = [
    "timeout", "dns_error", "connection_refused", "connection_reset", "tls_error", "transport_error",
    "url_rejected", "no secret registered",
  ];
  const isClosed = (value: unknown): boolean =>
    typeof value === "string" && (
      CLOSED_BASES.includes(value) ||
      /^HTTP \d{3}$/.test(value) ||
      CLOSED_BASES.some((base) => value === `${base}${SUFFIX}`) ||
      /^HTTP \d{3} \(delivery record could not be updated\)$/.test(value)
    );
  const CREDENTIAL_URL_PARTS = ["user:pw", "secret-host.invalid", "hook-secret", "SECRETQ", "https://"] as const;
  type Live = { type: string; data: { habitatId: string; endpointId: string; error: string } };

  // One failure, both carriers, exact key sets, one and the same bounded reason.
  // `index` selects one dispatch when a test dispatches more than once; each
  // dispatch must still have produced exactly one event and one live frame.
  const bothCarriers = (habitatId: string, received: unknown[], endpointId: string, index = 0) => {
    const events = notifications(habitatId);
    const live = received[index] as Live | undefined;
    expect(live).toBeDefined();
    expect(received).toHaveLength(events.length);
    expect(live!.type).toBe("webhook.delivery_failed");
    expect(Object.keys(live!.data).sort()).toEqual(LIVE_KEYS);
    expect(live!.data).toMatchObject({ habitatId, endpointId });
    expect(events[index]).toMatchObject({
      eventType: "webhook.delivery_failed", severity: "warning",
      sourceType: "system", sourceId: endpointId, targetType: "habitat", targetId: habitatId,
    });
    const payload = events[index]!.payload as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(PAYLOAD_KEYS);
    expect(payload).toEqual({ endpointId, error: live!.data.error });
    expect(isClosed(live!.data.error), `published reason must be in the closed vocabulary, got ${JSON.stringify(live!.data.error)}`).toBe(true);
    return { error: live!.data.error, events };
  };
  // No carrier and no reader projection carries any part of the URL.
  const noUrlAnywhere = (url: string, ...projections: unknown[]) => {
    // The whole URL plus every component that could carry a credential.
    const parts = [...new Set([url, ...CREDENTIAL_URL_PARTS])];
    for (const projection of projections) {
      const serialized = typeof projection === "string" ? projection : JSON.stringify(projection);
      for (const part of parts) {
        expect(serialized, `must not contain ${JSON.stringify(part)}`).not.toContain(part);
      }
    }
  };
  // Registers a URL exactly as a remote pod supplied it (userinfo, path token,
  // query token), approved and enabled like `addEndpoint`.
  const addCredentialEndpoint = (habitatId: string, podId: string, url: string) => {
    const endpoint = endpointRepo.createRemoteWebhookEndpoint({ habitatId, remotePodId: podId, url, events: ["task.assigned"] });
    endpointRepo.approveRemoteWebhookEndpoint(endpoint.id, "admin-1");
    endpointRepo.enableRemoteWebhookEndpoint(endpoint.id, "admin-1");
    registerEndpointPlaintextSecret(endpoint.id, "orcy_test_secret");
    endpointIds.push(endpoint.id);
    return endpoint;
  };
  // The real undici shape: `fetch failed` wrapping the coded cause.
  const networkError = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: { code } });

  it("case 1 — a credential-bearing registration leaks no URL component on either carrier", async () => {
    const { habitat, pod, endpoint: setupEndpoint, input, received } = setupDispatch();
    endpointRepo.disableRemoteWebhookEndpoint(setupEndpoint.id);
    const url = "https://user:pw@secret-host.invalid/hook-secret?token=SECRETQ";
    const endpoint = addCredentialEndpoint(habitat.id, pod.id, url);
    // Node itself refuses a URL with credentials, repeating the whole URL.
    const runtimeMessage = `Request cannot be constructed from a URL that includes credentials: ${url}`;
    fetchMock.mockRejectedValue(new TypeError(runtimeMessage));

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    const { error, events } = bothCarriers(habitat.id, received, endpoint.id);
    expect(error).toBe("transport_error");
    const deliveries = getDb().select().from(notificationDeliveries).where(eq(notificationDeliveries.eventId, events[0]!.id)).all();
    noUrlAnywhere(url, received, events, deliveries, error);
    // Forensics stay at rest: the ledger keeps the runtime's full message.
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id)).toEqual([
      expect.objectContaining({ status: "failed", statusCode: null, responseBody: runtimeMessage }),
    ]);
  });

  it("case 2 — a runtime message repeating the credential URL publishes only the bounded token", async () => {
    const { habitat, pod, endpoint: setupEndpoint, input, received } = setupDispatch();
    endpointRepo.disableRemoteWebhookEndpoint(setupEndpoint.id);
    const url = "https://user:pw@secret-host.invalid/hook-secret?token=SECRETQ";
    const endpoint = addCredentialEndpoint(habitat.id, pod.id, url);
    const repeated = `fetch failed for ${url}`;
    fetchMock.mockRejectedValue(Object.assign(new TypeError(repeated), { cause: { code: "ENOTFOUND" } }));

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(bothCarriers(habitat.id, received, endpoint.id).error).toBe("dns_error");
    noUrlAnywhere(url, received, notifications(habitat.id));
    // Forensics stay at rest.
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id)).toEqual([
      expect.objectContaining({ status: "failed", responseBody: repeated }),
    ]);

    // Unrecognized rejection: a message only, no code at all.
    fetchMock.mockRejectedValue(new Error(`weird: ${url}`));
    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(bothCarriers(habitat.id, received, endpoint.id, 1).error).toBe("transport_error");
    noUrlAnywhere(url, received, notifications(habitat.id));
  });

  it.each([
    ["cause ENOTFOUND", "dns_error", () => networkError("ENOTFOUND"), "fetch failed"],
    ["cause EAI_AGAIN", "dns_error", () => networkError("EAI_AGAIN"), "fetch failed"],
    ["cause ECONNREFUSED", "connection_refused", () => networkError("ECONNREFUSED"), "fetch failed"],
    ["cause ECONNRESET", "connection_reset", () => networkError("ECONNRESET"), "fetch failed"],
    ["cause ETIMEDOUT", "timeout", () => networkError("ETIMEDOUT"), "fetch failed"],
    ["cause UND_ERR_CONNECT_TIMEOUT", "timeout", () => networkError("UND_ERR_CONNECT_TIMEOUT"), "fetch failed"],
    ["cause UND_ERR_HEADERS_TIMEOUT", "timeout", () => networkError("UND_ERR_HEADERS_TIMEOUT"), "fetch failed"],
    ["cause UND_ERR_BODY_TIMEOUT", "timeout", () => networkError("UND_ERR_BODY_TIMEOUT"), "fetch failed"],
    ["cause UNABLE_TO_VERIFY_LEAF_SIGNATURE", "tls_error", () => networkError("UNABLE_TO_VERIFY_LEAF_SIGNATURE"), "fetch failed"],
    ["cause ERR_TLS_CERT_ALTERNATE_NAME_INVALID", "tls_error", () => networkError("ERR_TLS_CERT_ALTERNATE_NAME_INVALID"), "fetch failed"],
    ["cause ERR_SSL_WRONG_VERSION_NUMBER", "tls_error", () => networkError("ERR_SSL_WRONG_VERSION_NUMBER"), "fetch failed"],
    ["cause DEPTH_ZERO_SELF_SIGNED_CERT", "tls_error", () => networkError("DEPTH_ZERO_SELF_SIGNED_CERT"), "fetch failed"],
    ["cause CERT_HAS_EXPIRED", "tls_error", () => networkError("CERT_HAS_EXPIRED"), "fetch failed"],
    ["cause EUNKNOWNWHATEVER", "transport_error", () => networkError("EUNKNOWNWHATEVER"), "fetch failed"],
    ["cause UND_ERR_SOCKET", "transport_error", () => networkError("UND_ERR_SOCKET"), "fetch failed"],
    ["cause ENETUNREACH", "transport_error", () => networkError("ENETUNREACH"), "fetch failed"],
    // The request deadline: a top-level TimeoutError with no cause at all.
    ["top-level TimeoutError", "timeout", () => new DOMException("The operation was aborted due to timeout", "TimeoutError"), "The operation was aborted due to timeout"],
    // A recognized value at one level must not be masked by a generic one at
    // the other: both levels are tested, in either direction.
    ["generic cause masking a top-level TimeoutError", "timeout", () => Object.assign(
      new DOMException("The operation was aborted due to timeout", "TimeoutError"), { cause: { name: "Error", code: "EUNKNOWN" } },
    ), "The operation was aborted due to timeout"],
    ["generic wrapper masking a top-level ECONNREFUSED", "connection_refused", () => Object.assign(
      new TypeError("fetch failed"), { name: "Error", code: "ECONNREFUSED", cause: { name: "Error", code: "EUNKNOWN" } },
    ), "fetch failed"],
    ["cause ERR_CERT_AUTHORITY_INVALID", "tls_error", () => networkError("ERR_CERT_AUTHORITY_INVALID"), "fetch failed"],
  ] as const)("case 3 — transport failure %s publishes %s", async (_label, token, rejection, ledgerMessage) => {
    const { habitat, endpoint, input, received } = setupDispatch();
    fetchMock.mockRejectedValue(rejection());

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(bothCarriers(habitat.id, received, endpoint.id).error).toBe(token);
    // Forensics stay at rest: the ledger keeps the raw runtime message.
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id)).toEqual([
      expect.objectContaining({ status: "failed", responseBody: ledgerMessage }),
    ]);
  });

  it("case 4 — a 401 with a secret-bearing body, status text and header publishes the numeric status only", async () => {
    const { habitat, endpoint, input, received } = setupDispatch();
    fetchMock.mockResolvedValue(new Response("receiver-private-detail token=SECRETBODY", {
      status: 401, statusText: "private status text", headers: { "x-receiver-secret": "HEADERSECRET" },
    }));

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(bothCarriers(habitat.id, received, endpoint.id).error).toBe("HTTP 401");
    const published = JSON.stringify(received) + JSON.stringify(notifications(habitat.id));
    for (const secret of ["receiver-private-detail", "SECRETBODY", "private status text", "HEADERSECRET", "x-receiver-secret"]) {
      expect(published).not.toContain(secret);
    }
    // Forensics stay at rest: the receiver body is still recorded.
    expect(deliveryRepo.listRemoteWebhookDeliveriesForEndpoint(endpoint.id)).toEqual([
      expect.objectContaining({ status: "failed", statusCode: 401, responseBody: "receiver-private-detail token=SECRETBODY" }),
    ]);
  });

  it("case 5 — a missing signing secret keeps the fixed reason and carries no secret material", async () => {
    const { habitat, pod, endpoint: setupEndpoint, input, received } = setupDispatch();
    endpointRepo.disableRemoteWebhookEndpoint(setupEndpoint.id);
    forgetEndpointPlaintextSecret(setupEndpoint.id);
    const endpoint = addEncryptedEndpoint(habitat.id, pod.id, "original-encryption-key-0123456789ab");
    forgetEndpointPlaintextSecret(endpoint.id);

    const result = await withJwtSecret("changed-encryption-key-0123456789ab", () => dispatchCompactRemoteEvent(input));

    expect(result).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    const { error, events } = bothCarriers(habitat.id, received, endpoint.id);
    expect(error).toBe("no secret registered");
    const deliveries = getDb().select().from(notificationDeliveries).where(eq(notificationDeliveries.eventId, events[0]!.id)).all();
    for (const secret of ["orcy_stored_signing_secret", "original-encryption-key", "changed-encryption-key", "aes:"]) {
      expect(JSON.stringify(received) + JSON.stringify(events) + JSON.stringify(deliveries)).not.toContain(secret);
    }
  });

  it.each([
    ["HTTP 500", () => new Response("rejected", { status: 500 })],
    ["connection_refused", () => { throw networkError("ECONNREFUSED"); }],
    ["transport_error", () => { throw new Error("weird failure"); }],
  ] as const)("case 6 — a failed settlement publishes %s plus the fixed suffix", async (base, outcome) => {
    const { habitat, endpoint, input, received } = setupDispatch();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    getDb().run(sql.raw(`CREATE TRIGGER reject_status BEFORE UPDATE ON remote_webhook_deliveries WHEN OLD.endpoint_id = '${endpoint.id}' BEGIN SELECT RAISE(ABORT, 'remote ledger unavailable'); END`));
    fetchMock.mockImplementation(async () => outcome());

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(bothCarriers(habitat.id, received, endpoint.id).error).toBe(`${base}${SUFFIX}`);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("case 7 — a rejected outbound URL publishes url_rejected without host or reason text", async () => {
    const { habitat, endpoint, input, received } = setupDispatch();
    // The validator's own error: its message and reason name the host.
    fetchMock.mockRejectedValue(new UrlRejectedError('Hostname "example.com" resolves to private/internal IP "10.0.0.5"'));

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(bothCarriers(habitat.id, received, endpoint.id).error).toBe("url_rejected");
    const published = JSON.stringify(received) + JSON.stringify(notifications(habitat.id));
    for (const part of ["example.com", "10.0.0.5", "URL rejected", "resolves to private"]) {
      expect(published).not.toContain(part);
    }

    // A look-alike with the same message shape is not the validator's error.
    fetchMock.mockRejectedValue(new Error("URL rejected: Hostname example.com is not allowed"));
    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    expect(bothCarriers(habitat.id, received, endpoint.id, 1).error).toBe("transport_error");
  });

  it("case 8 — injected characters never reach the signal and the frame stays one JSON frame", async () => {
    const { habitat, endpoint, input, received } = setupDispatch();
    const url = "https://user:pw@secret-host.invalid/hook-secret?token=SECRETQ";
    // Quotes, CR/LF, a backslash and a control character in the transport message.
    fetchMock.mockRejectedValue(new Error(`weird "\r\n\\ \u0007 ${url}`));

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    const { error, events } = bothCarriers(habitat.id, received, endpoint.id);
    expect(error).toBe("transport_error");
    // The wire frame: one `data:` frame that round-trips to the minimized data.
    const frame = `data: ${JSON.stringify(received[0])}\n\n`;
    expect(frame.match(/\n\n/g)).toHaveLength(1);
    expect(JSON.parse(frame.slice("data: ".length))).toEqual({ type: "webhook.delivery_failed", data: { habitatId: habitat.id, endpointId: endpoint.id, error } });
    noUrlAnywhere(url, frame, received, events, notifications(habitat.id));
  });

  it("case 9 — an agent-key stream subscriber receives the minimized data", async () => {
    const { habitat, endpoint, input } = setupDispatch();
    const stream = await openAppStream(habitat.id, { "x-agent-api-key": (await agentWitness()).plainApiKey });
    try {
      fetchMock.mockResolvedValue(new Response("receiver-private-detail", { status: 401 }));
      expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
      const frame = await stream.next("webhook.delivery_failed");
      expect(JSON.parse(frame)).toEqual({ type: "webhook.delivery_failed", data: { habitatId: habitat.id, endpointId: endpoint.id, error: "HTTP 401" } });
      noUrlAnywhere(endpoint.url, frame);
      expect(frame).not.toContain("receiver-private-detail");
    } finally {
      await stream.close();
    }
  });

  it("case 9 — an MCP subscriber receives the forwarded minimized data", async () => {
    const { habitat, endpoint, input } = setupDispatch();
    const mcp = await openMcpSubscriber(habitat.id);
    try {
      fetchMock.mockResolvedValue(new Response("receiver-private-detail", { status: 401 }));
      expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
      const forwarded = await mcp.next();
      // The MCP server forwards live event data as received.
      expect(forwarded).toEqual({
        jsonrpc: "2.0",
        method: "notifications/event",
        params: { type: "webhook.delivery_failed", data: { habitatId: habitat.id, endpointId: endpoint.id, error: "HTTP 401" } },
      });
      noUrlAnywhere(endpoint.url, JSON.stringify(forwarded));
      expect(JSON.stringify(forwarded)).not.toContain("receiver-private-detail");
    } finally {
      mcp.close();
    }
  }, 60_000);

  it("case 10 — the remote participant stream projects nothing for this event type", () => {
    // The REAL production extractor on a real failure event: the closed
    // allowlist has no entry, so nothing is projected to a remote participant.
    const data = { habitatId: "h-remote", endpointId: "e-remote", error: "HTTP 401" };
    expect(Object.hasOwn(REMOTE_STREAM_ALLOWLIST, "webhook.delivery_failed")).toBe(false);
    expect(extractRemotePrimaryTarget({ type: "webhook.delivery_failed", data })).toBeNull();
    // Nor for a pre-minimization frame that still carried the URL.
    expect(extractRemotePrimaryTarget({ type: "webhook.delivery_failed", data: { ...data, endpointUrl: "https://user:pw@host.invalid/x?token=SECRETQ" } })).toBeNull();
  });

  it("case 11 — a human reads the minimized payload from their own delivery; an agent reads the unchanged bounded projection", async () => {
    const { habitat, endpoint, input } = setupDispatch();
    fetchMock.mockResolvedValue(new Response("receiver-private-detail", { status: 401 }));
    await dispatchCompactRemoteEvent(input);
    const [event] = notifications(habitat.id);
    const deliveries = getDb().select().from(notificationDeliveries).where(eq(notificationDeliveries.eventId, event!.id)).all();
    const [humanDelivery] = deliveries;
    const path = (id: string) => `/api/habitats/${habitat.id}/notifications/deliveries/${id}`;

    const humanRead = await wireApp.inject({ method: "GET", url: path(humanDelivery!.id), headers: bearer(mintToken(humanDelivery!.recipientId)) });
    expect(humanRead.statusCode).toBe(200);
    expect(humanRead.json().event.payload).toEqual({ endpointId: endpoint.id, error: "HTTP 401" });
    noUrlAnywhere(endpoint.url, humanRead.body);
    expect(humanRead.body).not.toContain("receiver-private-detail");

    // Give one delivery of this very event to a local agent, then read as that agent.
    const agent = await agentWitness();
    const agentDelivery = deliveries[1] ?? deliveries[0];
    getDb().update(notificationDeliveries).set({ recipientType: "agent", recipientId: agent.agent.id }).where(eq(notificationDeliveries.id, agentDelivery!.id)).run();
    const agentRead = await wireApp.inject({ method: "GET", url: path(agentDelivery!.id), headers: { "x-agent-api-key": agent.plainApiKey } });
    expect(agentRead.statusCode).toBe(200);
    // The agent-visible projection is the fixed allowlist: neither endpointId nor error is in it.
    expect(agentRead.json().event).toEqual({
      eventType: "webhook.delivery_failed", severity: "warning", title: expect.any(String), body: expect.any(String),
    });
    for (const key of ["endpointId", "error", "endpointUrl", "payload", "sourceId"]) {
      expect(agentRead.json().event).not.toHaveProperty(key);
    }
    noUrlAnywhere(endpoint.url, agentRead.body);
  });

  it("case 12 — outbound webhook, Slack and Discord destinations receive title and body only", async () => {
    const { habitat, endpoint, input } = setupDispatch();
    fetchMock.mockResolvedValue(new Response("receiver-private-detail", { status: 401 }));
    await dispatchCompactRemoteEvent(input);
    const [event] = notifications(habitat.id);
    const [delivery] = getDb().select().from(notificationDeliveries).where(eq(notificationDeliveries.eventId, event!.id)).all();
    const sent: string[] = [];
    // Pure senders: what each hands to the network is the whole disclosure.
    fetchMock.mockImplementation(async (_url, init) => { sent.push(String(init?.body)); return new Response("ok", { status: 200 }); });
    chatIntegrationRepo.createIntegration({ habitatId: habitat.id, provider: "slack", webhookUrl: "https://hooks.slack.invalid/services/x" });
    chatIntegrationRepo.createIntegration({ habitatId: habitat.id, provider: "discord", webhookUrl: "https://discord.invalid/api/webhooks/x" });

    await deliverWebhook(delivery as never, event as never, { url: "https://destination.invalid/hook", secret: null, headers: {} } as never);
    await deliverSlack(delivery as never, event as never);
    await deliverDiscord(delivery as never, event as never);

    expect(sent).toHaveLength(3);
    expect(event).toMatchObject({ title: "Notification: webhook.delivery_failed", body: "Event webhook.delivery_failed occurred." });
    for (const body of sent) {
      expect(body).toContain("Notification: webhook.delivery_failed");
      for (const part of ["endpointUrl", "example.com", "receiver-private-detail", "HTTP 401", '"error"', '"payload"']) {
        expect(body).not.toContain(part);
      }
    }
  });

  it("case 13 — an admin resolves the failure signal's endpoint id to the full URL through the admin route", async () => {
    const { habitat, pod, endpoint: setupEndpoint, input, received } = setupDispatch();
    endpointRepo.disableRemoteWebhookEndpoint(setupEndpoint.id);
    const url = "https://user:pw@secret-host.invalid/hook-secret?token=SECRETQ";
    const endpoint = addCredentialEndpoint(habitat.id, pod.id, url);
    fetchMock.mockRejectedValue(new TypeError(`Request cannot be constructed from a URL that includes credentials: ${url}`));

    expect(await dispatchCompactRemoteEvent(input)).toEqual({ dispatched: 0, failed: 1, skipped: 0 });
    const { error, events } = bothCarriers(habitat.id, received, endpoint.id);
    const adminRead = await wireApp.inject({
      method: "GET",
      url: `/api/habitats/${habitat.id}/remote-access/webhook-endpoints/${endpoint.id}`,
      headers: bearer(mintToken(getAdmins()[0]!.id, "admin")),
    });
    expect(adminRead.statusCode).toBe(200);
    const admin = adminRead.json();
    // The whole diagnosis chain: signal -> endpoint id -> admin route -> URL.
    expect(admin.id).toBe((received[0] as Live).data.endpointId);
    expect(admin.id).toBe((events[0]!.payload as { endpointId: string }).endpointId);
    expect(admin.url).toBe(url);
    expect(error).toBe("transport_error");
    // The non-admin reader sees the signal only, never the URL.
    noUrlAnywhere(url, received, events);
  });
});

});
