import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, request, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { habitats } from "../db/schema/index.js";
import { createAgent } from "../repositories/agent.js";
import { createHabitat } from "../repositories/habitat.js";
import { getPluginRouteCatalog } from "../plugins/pluginManager.js";
import { sseBroadcaster } from "../sse/broadcaster.js";

const host = "127.0.0.1";
const MCP_ENTRY = join(import.meta.dirname, "../../../mcp/src/index.ts");
const wireOptions = { timeout: 6_000, interval: 25 };

let app: HttpRuntimeHandle;
let proxy: Server;
let apiUrl: string;
let proxyUrl: string;
let agent: { id: string; apiKey: string };
let unavailablePath: string | undefined;
let stallNextPath: string | undefined;
let malformedPreludePath: string | undefined;
const malformedPayload = "{invalid-synthetic-event";
const requests: { path: string; status?: number; downstream: ServerResponse }[] = [];
const children: ReturnType<typeof startMcp>[] = [];

// The API test package has no MCP SDK dependency. Speak newline-delimited
// JSON-RPC directly to the actual MCP entry point and collect unsolicited frames.
function startMcp(apiKey = agent.apiKey) {
  const child = spawn(process.execPath, ["--import", "tsx", MCP_ENTRY], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ORCY_API_URL: proxyUrl, ORCY_API_KEY: apiKey, ORCY_AGENT_ID: agent.id, LOG_LEVEL: "info" },
  });
  const closed = once(child, "close");
  const replies = new Map<number, { result?: unknown; error?: unknown }>();
  const events: unknown[] = [];
  const logs: Record<string, unknown>[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const frame = JSON.parse(line);
    if (frame.id !== undefined) replies.set(frame.id, frame);
    if (frame.method === "notifications/event") events.push(frame);
  });
  createInterface({ input: child.stderr }).on("line", (line) => {
    try {
      logs.push(JSON.parse(line));
    } catch {
      logs.push({ msg: line });
    }
  });

  let id = 0;
  async function rpc<Result>(method: string, params: unknown): Promise<Result> {
    const requestId = ++id;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
    await expect.poll(() => replies.has(requestId), wireOptions).toBe(true);
    const frame = replies.get(requestId)!;
    expect(frame.error).toBeUndefined();
    return frame.result as Result;
  }

  return {
    child, closed, events, logs,
    async initialize() {
      const result = await rpc<{ serverInfo: { name: string } }>("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "habitat-subscription-wire-test", version: "1.0.0" },
      });
      expect(result.serverInfo.name).toBe("orcy-mcp-server");
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    },
    async subscription(action: "subscribe" | "unsubscribe", habitatId: string) {
      const result = await rpc<{ isError?: boolean; content: { text: string }[] }>("tools/call", {
        name: "orcy_habitat_subscription",
        arguments: { action, habitatId },
      });
      expect(result.isError).toBeFalsy();
      return JSON.parse(result.content[0].text);
    },
  };
}

async function connectMcp(apiKey?: string) {
  const mcp = startMcp(apiKey);
  children.push(mcp);
  await mcp.initialize();
  return mcp;
}

function streamPath(habitatId: string): string {
  return `/sse/habitats/${encodeURIComponent(habitatId)}/stream`;
}

async function postPulse(habitatId: string, subject: string) {
  const response = await fetch(`${apiUrl}/api/habitats/${encodeURIComponent(habitatId)}/pulse`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-agent-api-key": agent.apiKey },
    body: JSON.stringify({ signalType: "context", subject }),
  });
  const body = await response.json() as { pulse: { id: string } };
  expect(response.status, JSON.stringify(body)).toBe(201);
  expect(body.pulse.id).toEqual(expect.any(String));
  return {
    jsonrpc: "2.0",
    method: "notifications/event",
    params: {
      type: "pulse.signal_posted",
      data: {
        pulseId: body.pulse.id,
        missionId: null,
        signalType: "context",
        fromType: "agent",
        fromId: agent.id,
        subject,
      },
    },
  };
}

beforeAll(async () => {
  await initTestDb();
  const created = createAgent({ name: "subscription-wire", type: "claude-code", domain: "fullstack", capabilities: ["typescript"] });
  agent = { id: created.agent.id, apiKey: created.plainApiKey };

  const reservation = createServer();
  reservation.listen(0, host);
  await once(reservation, "listening");
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));

  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes(getPluginRouteCatalog());
  await app.finalize();
  await app.listen({ host, port });
  apiUrl = `http://${host}:${port}`;

  // Transparent loopback forwarder records the actual request target and
  // response code and lets the test drop a live SSE connection on demand.
  proxy = createServer((incoming, downstream) => {
    const entry: (typeof requests)[number] = { path: incoming.url!, downstream };
    requests.push(entry);
    if (entry.path === stallNextPath) {
      stallNextPath = undefined;
      return;
    }
    if (entry.path === unavailablePath) {
      downstream.destroy();
      return;
    }
    const upstream = request({ host, port, path: entry.path, headers: incoming.headers }, (response) => {
      entry.status = response.statusCode;
      downstream.writeHead(response.statusCode!, response.headers);
      if (entry.path === malformedPreludePath && response.statusCode === 200) {
        downstream.write(`data: \n\ndata: ${malformedPayload}\n\n`);
      }
      response.pipe(downstream);
      response.on("aborted", () => downstream.destroy());
    });
    downstream.on("close", () => upstream.destroy());
    upstream.on("error", () => downstream.destroy());
    upstream.end();
  });
  proxy.listen(0, host);
  await once(proxy, "listening");
  proxyUrl = `http://${host}:${(proxy.address() as AddressInfo).port}`;
}, 60_000);

afterEach(async () => {
  for (const { child } of children) child.kill("SIGTERM");
  await Promise.all(children.splice(0).map(({ closed }) => closed));
  requests.length = 0;
  unavailablePath = undefined;
  stallNextPath = undefined;
  malformedPreludePath = undefined;
});

afterAll(async () => {
  if (proxy) {
    const closed = once(proxy, "close");
    proxy.close();
    proxy.closeAllConnections();
    await closed;
  }
  await app?.close();
  closeDb();
});

it("serves live events to a single local MCP subscription per Habitat, including after reconnect", async () => {
  const { id } = createHabitat({ name: "Subscribed" });
  const otherId = "habitat /?#% encoded";
  const now = new Date().toISOString();
  getDb().insert(habitats).values({ id: otherId, name: "Encoded", createdAt: now, updatedAt: now }).run();
  const { id: unrelatedId } = createHabitat({ name: "Unrelated" });
  const { id: stalledId } = createHabitat({ name: "Stalled handshake" });
  const mcp = await connectMcp();

  malformedPreludePath = streamPath(id);
  const receipt = await mcp.subscription("subscribe", id);
  await expect.poll(() => requests.map(({ path, status }) => ({ path, status })), wireOptions)
    .toEqual([{ path: streamPath(id), status: 200 }]);
  expect(receipt).toMatchObject({ success: true, status: "connecting" });
  await expect.poll(() => sseBroadcaster.getSubscriberCount(id), wireOptions).toBe(1);
  await expect.poll(async () => (await mcp.subscription("subscribe", id)).status, wireOptions).toBe("connected");

  expect(await mcp.subscription("subscribe", unrelatedId)).toMatchObject({ success: true, status: "connecting" });
  await expect.poll(() => sseBroadcaster.getSubscriberCount(unrelatedId), wireOptions).toBe(1);
  expect(await mcp.subscription("unsubscribe", unrelatedId)).toMatchObject({ success: true });
  await expect.poll(() => sseBroadcaster.getSubscriberCount(unrelatedId), wireOptions).toBe(0);

  expect(await mcp.subscription("subscribe", otherId)).toMatchObject({ success: true, status: "connecting" });
  await expect.poll(() => requests[2]?.status, wireOptions).toBe(200);
  expect(requests[2]?.path).toBe(streamPath(otherId));
  await expect.poll(() => sseBroadcaster.getSubscriberCount(otherId), wireOptions).toBe(1);

  stallNextPath = streamPath(stalledId);
  expect(await mcp.subscription("subscribe", stalledId)).toMatchObject({ success: true, status: "connecting" });
  await expect.poll(() => requests[3]?.path, wireOptions).toBe(streamPath(stalledId));
  const stalledRequest = requests[3]!;
  expect(stalledRequest.status).toBeUndefined();
  expect(await mcp.subscription("subscribe", stalledId)).toMatchObject({ success: true, status: "connecting" });

  await postPulse(unrelatedId, "Out of scope");
  const first = await postPulse(id, "First");
  await expect.poll(() => mcp.events, wireOptions).toEqual([first]);
  const parseWarnings = () => mcp.logs.filter(({ msg }) => msg === "sse_parse_error");
  await expect.poll(parseWarnings, wireOptions).toEqual([expect.objectContaining({
    habitatId: id, agentId: agent.id, payloadLength: malformedPayload.length,
  })]);
  expect(JSON.stringify(parseWarnings())).not.toContain(malformedPayload);

  // Drop the later stream so the healthy stream's first retry tick has
  // already elapsed by the time the dropped stream reconnects.
  requests[2]!.downstream.destroy();
  await expect.poll(() => sseBroadcaster.getSubscriberCount(otherId), wireOptions).toBe(0);
  await expect.poll(() => mcp.logs, wireOptions).toContainEqual(expect.objectContaining({
    msg: "sse_disconnected", habitatId: otherId,
  }));
  expect(await mcp.subscription("subscribe", otherId)).toMatchObject({ success: true, status: "disconnected" });
  await postPulse(otherId, "During disconnect");

  // The proxy accepts the first request and never sends headers. The MCP
  // client must close that request itself and report failure before retrying.
  await expect.poll(() => mcp.logs, { timeout: 18_000, interval: 50 }).toContainEqual(expect.objectContaining({
    msg: "sse_connect_failed", habitatId: stalledId, error: "Timed out waiting for SSE response headers",
  }));
  await expect.poll(() => stalledRequest.downstream.destroyed, wireOptions).toBe(true);
  expect(sseBroadcaster.getSubscriberCount(stalledId)).toBe(0);
  expect(await mcp.subscription("subscribe", stalledId)).toMatchObject({ success: true, status: "disconnected" });

  // Exercise the production 30-second tick. Events missed are live-only.
  await expect.poll(() => requests.filter(({ path, status }) => path === streamPath(otherId) && status === 200).length,
    { timeout: 37_000, interval: 50 }).toBe(2);
  const restored = await postPulse(otherId, "Restored encoded Habitat");
  await expect.poll(() => mcp.events, wireOptions).toEqual([first, restored]);
  expect(requests.filter(({ path }) => path === streamPath(id))).toHaveLength(1);
  expect(sseBroadcaster.getSubscriberCount(id)).toBe(1);
  expect(requests.filter(({ path }) => path === streamPath(unrelatedId))).toHaveLength(1);
  await expect.poll(() => requests.filter(({ path }) => path === streamPath(stalledId)).map(({ status }) => status),
    wireOptions).toEqual([undefined, 200]);
  expect(sseBroadcaster.getSubscriberCount(stalledId)).toBe(1);
  const afterTimeout = await postPulse(stalledId, "After timed-out handshake");
  await expect.poll(() => mcp.events, wireOptions).toEqual([first, restored, afterTimeout]);

  expect(await mcp.subscription("unsubscribe", otherId)).toMatchObject({ success: true });
  await expect.poll(() => sseBroadcaster.getSubscriberCount(otherId), wireOptions).toBe(0);
  await postPulse(otherId, "After unsubscribe");
  const stillActive = await postPulse(id, "Still active");
  await expect.poll(() => mcp.events, wireOptions).toEqual([first, restored, afterTimeout, stillActive]);

  expect(await mcp.subscription("subscribe", otherId)).toMatchObject({ success: true, status: "connecting" });
  await expect.poll(() => sseBroadcaster.getSubscriberCount(otherId), wireOptions).toBe(1);
  const restarted = await postPulse(otherId, "After resubscribe");
  await expect.poll(() => mcp.events, wireOptions).toEqual([first, restored, afterTimeout, stillActive, restarted]);

  mcp.child.stdin.end();
  await expect.poll(() => mcp.child.exitCode, wireOptions).toBe(0);
  await expect.poll(() => [id, otherId, stalledId].map((habitatId) => sseBroadcaster.getSubscriberCount(habitatId)),
    wireOptions).toEqual([0, 0, 0]);
  await postPulse(otherId, "After stdio EOF");
  expect(mcp.events).toEqual([first, restored, afterTimeout, stillActive, restarted]);
}, 60_000);

it("reports authenticated SSE denial without claiming an active connection", async () => {
  const { id } = createHabitat({ name: "Denied" });
  const mcp = await connectMcp("invalid-synthetic-agent-key");
  expect(await mcp.subscription("subscribe", id)).toMatchObject({ success: true, status: "connecting" });
  await expect.poll(() => requests[0]?.status, wireOptions).toBe(401);
  await expect.poll(() => mcp.logs, wireOptions).toContainEqual(expect.objectContaining({
    msg: "sse_connect_failed", habitatId: id, status: 401,
  }));
  expect(await mcp.subscription("subscribe", id)).toMatchObject({ success: true, status: "disconnected" });
  expect(sseBroadcaster.getSubscriberCount(id)).toBe(0);
  await postPulse(id, "Denied agent cannot receive this");
  expect(mcp.events).toEqual([]);
  expect(await mcp.subscription("unsubscribe", id)).toMatchObject({ success: true });
});


it("reports a network failure before SSE admission", async () => {
  const { id } = createHabitat({ name: "Unavailable" });
  unavailablePath = streamPath(id);
  const mcp = await connectMcp();
  expect(await mcp.subscription("subscribe", id)).toMatchObject({ success: true, status: "connecting" });
  await expect.poll(() => mcp.logs, wireOptions).toContainEqual(expect.objectContaining({
    msg: "sse_connect_failed", habitatId: id, error: expect.any(String),
  }));
  expect(await mcp.subscription("subscribe", id)).toMatchObject({ success: true, status: "disconnected" });
  expect(requests.map(({ path, status }) => ({ path, status }))).toEqual([{ path: streamPath(id), status: undefined }]);
  expect(sseBroadcaster.getSubscriberCount(id)).toBe(0);
});

it("cancels a pending handshake on unsubscribe", async () => {
  const { id } = createHabitat({ name: "Cancel stalled handshake" });
  stallNextPath = streamPath(id);
  const mcp = await connectMcp();
  expect(await mcp.subscription("subscribe", id)).toMatchObject({ success: true, status: "connecting" });
  await expect.poll(() => requests[0]?.path, wireOptions).toBe(streamPath(id));
  expect(requests[0]!.downstream.destroyed).toBe(false);

  expect(await mcp.subscription("unsubscribe", id)).toMatchObject({ success: true });
  await expect.poll(() => requests[0]!.downstream.destroyed, wireOptions).toBe(true);
  expect(mcp.logs).not.toContainEqual(expect.objectContaining({ msg: "sse_connect_failed" }));
  expect(sseBroadcaster.getSubscriberCount(id)).toBe(0);
});
