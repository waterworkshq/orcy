/**
 * Local MCP Task claim — served MCP wire.
 *
 * Same harness shape as epochMutationGuardMcpWire.test.ts: the REAL MCP
 * server (`packages/mcp/src/index.ts`) as a child process over stdio, the
 * REAL HTTP client, the authenticated claim route on the REAL API listening
 * on a TCP socket, and the sql.js DB holding the persisted state. No mocks.
 *
 *   - claim through the served dispatch tool returns the documented receipt;
 *     the state commits once and the receipt token is the current epoch
 *   - a refused claim (other agent, capability, domain, missing task) keeps
 *     its typed failure and never returns a receipt or moves ownership
 *   - a failed optional display-name lookup after the commit (a forwarder
 *     answers that one read with 503) still returns the receipt with the token
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import http from "node:http";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { tasks, taskEvents, taskReviewRequirements, taskReviewDecisions } from "../db/schema/index.js";
import { eq } from "drizzle-orm";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/taskCrud.js";
import * as agentRepo from "../repositories/agent.js";
import * as reviewRuleRepo from "../repositories/reviewRule.js";
import * as taskReviewerRepo from "../repositories/taskReviewer.js";
import * as pluginManager from "../plugins/pluginManager.js";

const MCP_ENTRY = join(import.meta.dirname, "..", "..", "..", "mcp", "src", "index.ts");
const LOOKUP_RETRY_CLOCK = join(import.meta.dirname, "helpers", "mcpLookupRetryClock.mjs");
const LOOKUP_503_ATTEMPTS = 4;

let app: HttpRuntimeHandle;
let baseUrl: string;
let habitatId: string;
let columnId: string;
/** The agent whose claims are under test; its MCP server talks to the API directly. */
let claimant: { id: string; apiKey: string };
let claimantMcp: McpServer;
/** A second agent's MCP server (domain `backend`). It reaches the API through
 * the lookup-fault proxy. */
let rival: { id: string; apiKey: string };
let rivalMcp: McpServer;
/** A third agent, the second assigned reviewer in the two-reviewer approval
 * suites; it also reaches the API through the lookup-fault proxy. */
let reviewer2: { id: string; apiKey: string };
let reviewer2Mcp: McpServer;
let proxy: Awaited<ReturnType<typeof startLookupFaultProxy>>;

// ---- Minimal MCP client over stdio (newline-delimited JSON-RPC) ------------
// The @modelcontextprotocol SDK is a dependency of @orcy/mcp, not @orcy/api;
// rather than add one, speak the served protocol directly — the server under
// test is the REAL served server, the frames are the real wire format.
interface McpServer {
  child: ChildProcess;
  close(): Promise<void>;
  callTool(args: Record<string, unknown>): Promise<any>;
}

async function connectMcp(
  url: string,
  agent: { id: string; apiKey: string },
  accelerateLookupRetries = false,
): Promise<McpServer> {
  const clock = accelerateLookupRetries ? ["--import", LOOKUP_RETRY_CLOCK] : [];
  const child = spawn(process.execPath, [...clock, "--import", "tsx", MCP_ENTRY], {
    env: {
      ...process.env,
      ORCY_API_URL: url,
      ORCY_AGENT_ID: agent.id,
      ORCY_API_KEY: agent.apiKey,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  /** SIGTERM, then SIGKILL once a grace period passes: a wedged child can neither hold up cleanup nor hide the original error. */
  const close = async () => {
    child.kill("SIGTERM");
    let grace: NodeJS.Timeout | undefined;
    await Promise.race([
      closed,
      new Promise<undefined>((resolve) => { grace = setTimeout(() => resolve(undefined), 5_000); }),
    ]);
    clearTimeout(grace);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await closed;
    }
  };
  let rpcId = 0;
  let buffer = "";
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const send = (obj: unknown): void => {
    child.stdin!.write(JSON.stringify(obj) + "\n");
  };
  const request = (method: string, params?: unknown): Promise<any> => {
    const id = ++rpcId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ jsonrpc: "2.0", id, method, params });
    });
  };
  child.stderr?.on("data", (c: Buffer) => {
    const text = c.toString();
    if (text.trim()) console.warn("[mcp stderr]:", text.trim());
  });
  child.stdout!.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf-8");
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg?.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    }
  });

  try {
    const init = await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "task-claim-wire-test", version: "1.0.0" },
    });
    expect(init?.serverInfo?.name).toBe("orcy-mcp-server");
  } catch (err) {
    await close();
    throw err;
  }
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  return {
    child,
    close,
    callTool: (args) => request("tools/call", { name: "orcy_habitat_task", arguments: args }),
  };
}

/** One sanitized record per request the proxy sees: no header or body value is ever copied in. */
interface ProxyRecord {
  seq: number; method: string; route: string; answeredBy: "proxy" | "api"; status?: number; error?: string;
}

function formatProxyRecords(records: ProxyRecord[]): string {
  return records.map((r) => `#${r.seq} ${r.method} ${r.route} ${r.answeredBy} ${[r.status ?? "", r.error ?? ""].filter(Boolean).join(" ")}`.trimEnd()).join("\n") || "(no proxy records)";
}

// RFC 9110 §7.6.1 hop-by-hop headers belong to a single TCP leg and must not
// be relayed across the proxy. Forwarding Fastify's `keep-alive: timeout=72`
// verbatim over Node's default 5 s proxy server causes undici to pool sockets
// for 70 s past the proxy's own 5 s (+ 1 s buffer) idle close.
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function stripHopByHopHeaders(headers: http.IncomingHttpHeaders): http.IncomingHttpHeaders {
  const drop = new Set(HOP_BY_HOP_HEADERS);
  const connection = headers.connection;
  const lines = typeof connection === "string" ? [connection] : Array.isArray(connection) ? connection : [];
  for (const line of lines) {
    for (const token of line.split(",")) {
      const name = token.trim().toLowerCase();
      if (name) drop.add(name);
    }
  }
  const filtered: http.IncomingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined && !drop.has(key.toLowerCase())) {
      filtered[key] = value;
    }
  }
  return filtered;
}

/** Forwards every request to the served API; while `armed`, agent lookups
 * (`GET /api/agents/:id` — the optional display-name read) answer `lookupStatus`.
 * Queued `approveFaults` statuses answer the next approval POSTs from the proxy itself. */
interface LookupFaultProxy {
  url: string; keepAliveTimeoutMs: number; armed: boolean; lookupStatus: number; approveFaults: number[];
  useRealLookupBackoff: boolean;
  records: ProxyRecord[]; recordSeq: number; lookups: number; starts: number;
  updates: number; approvals: number; rejections: number; close: () => Promise<void>;
}

async function startLookupFaultProxy(
  upstreamUrl: string = baseUrl,
  options: { keepAliveTimeoutMs?: number; onClientSocket?: (socket: net.Socket) => void } = {},
): Promise<LookupFaultProxy> {
  const { hostname, port } = new URL(upstreamUrl);
  const proxy: LookupFaultProxy = {
    url: "",
    keepAliveTimeoutMs: 0,
    armed: false,
    lookupStatus: 503,
    useRealLookupBackoff: false,
    approveFaults: [],
    records: [],
    recordSeq: 0,
    lookups: 0,
    starts: 0,
    updates: 0,
    approvals: 0,
    rejections: 0,
    close: async () => {},
  };
  const server = http.createServer((req, res) => {
    const method = req.method ?? "";
    const route = (req.url ?? "").split("?")[0];
    let apiRecord: ProxyRecord | undefined;
    const record = (answeredBy: "proxy" | "api", status?: number, error?: string): ProxyRecord => {
      const made: ProxyRecord = { seq: ++proxy.recordSeq, method, route, answeredBy, ...(status !== undefined ? { status } : {}), ...(error ? { error } : {}) };
      proxy.records.push(made);
      if (proxy.records.length > 32) proxy.records.splice(0, proxy.records.length - 32);
      return made;
    };
    if (req.method === "POST" && /^\/api\/tasks\/[^/]+\/start$/.test(req.url ?? "")) proxy.starts++;
    if (req.method === "POST" && /^\/api\/tasks\/[^/]+\/approve$/.test(req.url ?? "")) proxy.approvals++;
    if (req.method === "POST" && /^\/api\/tasks\/[^/]+\/reject$/.test(req.url ?? "")) proxy.rejections++;
    if (req.method === "PATCH" && /^\/api\/tasks\/[^/?]+$/.test(req.url ?? "")) proxy.updates++;
    if (req.method === "GET" && /^\/api\/agents\/[^/]+$/.test(req.url ?? "")) proxy.lookups++;
    if (proxy.approveFaults.length > 0 && req.method === "POST" && /^\/api\/tasks\/[^/]+\/approve$/.test(req.url ?? "")) {
      const status = proxy.approveFaults.shift()!;
      req.resume();
      record("proxy", status);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Transient approval fault" }));
      return;
    }
    if (proxy.armed && req.method === "GET" && /^\/api\/agents\/[^/]+$/.test(req.url ?? "")) {
      req.resume();
      record("proxy", proxy.lookupStatus);
      res.writeHead(proxy.lookupStatus, {
        "content-type": "application/json",
        ...(proxy.lookupStatus === 503 && !proxy.useRealLookupBackoff
          ? { "x-orcy-test-advance-lookup-retry": "1" }
          : {}),
      });
      res.end(JSON.stringify({ error: "Agent lookup unavailable" }));
      return;
    }
    const onUpstreamError = (err: Error): void => {
      const code = (err as NodeJS.ErrnoException).code ?? "transport-error";
      if (res.headersSent) {
        if (apiRecord) apiRecord.error = code;
        if (!res.writableEnded) res.destroy();
        return;
      }
      record("api", undefined, code);
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Proxy upstream unavailable" }));
    };
    const upstream = http.request(
      {
        hostname,
        port: Number(port),
        method: req.method,
        path: req.url,
        headers: stripHopByHopHeaders(req.headers),
      },
      (up) => {
        apiRecord = record("api", up.statusCode ?? 502);
        up.on("error", onUpstreamError);
        res.writeHead(up.statusCode ?? 502, stripHopByHopHeaders(up.headers));
        up.pipe(res);
      },
    );
    upstream.on("error", onUpstreamError);
    req.pipe(upstream);
  });
  if (options.keepAliveTimeoutMs !== undefined) {
    server.keepAliveTimeout = options.keepAliveTimeoutMs;
  }
  if (options.onClientSocket) {
    server.on("connection", options.onClientSocket);
  }
  proxy.keepAliveTimeoutMs = server.keepAliveTimeout;
  await new Promise<void>((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  proxy.url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  proxy.close = () =>
    new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    });
  return proxy;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function seedAgent(name: string, domain = "fullstack"): { id: string; apiKey: string } {
  const created = agentRepo.createAgent({
    name,
    type: "claude-code",
    domain,
    capabilities: ["typescript"],
  });
  return { id: created.agent.id, apiKey: created.plainApiKey };
}

function seedTask(
  title: string,
  requiredCapabilities: string[] = [],
  requiredDomain: string | null = null,
): string {
  const mission = missionRepo.createMission({
    habitatId,
    columnId,
    title: `m-${title}`,
    createdBy: "user-1",
  });
  return taskRepo.createTask({
    missionId: mission.id,
    title,
    createdBy: "user-1",
    requiredDomain,
    requiredCapabilities,
  }).id;
}

function taskRow(taskId: string) {
  return getDb()
    .select({
      status: tasks.status,
      assignedAgentId: tasks.assignedAgentId,
      executionToken: tasks.executionToken,
    })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get()!;
}

function taskMetadataRow(taskId: string) {
  return getDb()
    .select({
      title: tasks.title,
      description: tasks.description,
      priority: tasks.priority,
      version: tasks.version,
      status: tasks.status,
      assignedAgentId: tasks.assignedAgentId,
      executionToken: tasks.executionToken,
    })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get()!;
}

function claimedEventCount(taskId: string): number {
  return getDb()
    .select({ action: taskEvents.action })
    .from(taskEvents)
    .where(eq(taskEvents.taskId, taskId))
    .all()
    .filter((event) => event.action === "claimed").length;
}

function requirementRow(taskId: string) {
  return getDb()
    .select()
    .from(taskReviewRequirements)
    .where(eq(taskReviewRequirements.taskId, taskId))
    .get()!;
}

function reviewDecisionCount(taskId: string): number {
  return getDb()
    .select({ id: taskReviewDecisions.id })
    .from(taskReviewDecisions)
    .where(eq(taskReviewDecisions.taskId, taskId))
    .all().length;
}

/**
 * Claims, starts and submits a Task under a two-reviewer requirement, then
 * assigns the two agent reviewers. Everything except the reviewer rows is the
 * ordinary served claim/start/submit path (no synthetic decision state).
 */
async function submitTwoReviewerTask(
  title: string,
  owner = claimantMcp,
  firstReviewerId = rival.id,
): Promise<string> {
  reviewRuleRepo.create(habitatId, {
    name: `two-reviewer-${title}`,
    requiredReviews: 2,
    assignmentStrategy: "least_loaded",
  });
  const taskId = seedTask(title);
  const reply = await owner.callTool({ action: "claim", taskId });
  const claimed = toolJson(reply);
  expect(claimed.success, reply.content[0].text).toBe(true);
  const token = claimed.task.executionToken as string;
  const started = await owner.callTool({ action: "start", taskId, executionToken: token });
  expect(started.isError).toBeFalsy();
  const submitted = await owner.callTool({
    action: "submit",
    taskId,
    result: "two-reviewer work result",
    executionToken: token,
  });
  expect(submitted.isError).toBeFalsy();
  taskReviewerRepo.create(taskId, "agent", firstReviewerId);
  taskReviewerRepo.create(taskId, "agent", reviewer2.id);
  return taskId;
}

function toolJson(result: any): any {
  return JSON.parse((result.content as Array<{ type: string; text: string }>)[0]!.text);
}

beforeAll(async () => {
  await initTestDb();
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes(pluginManager.getPluginRouteCatalog());
  await app.finalize();
  const port = await freePort();
  await app.listen({ port, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${port}`;

  claimant = seedAgent("claim-mcp-agent");
  claimantMcp = await connectMcp(baseUrl, claimant);
  proxy = await startLookupFaultProxy();
  rival = seedAgent("claim-mcp-rival", "backend");
  rivalMcp = await connectMcp(proxy.url, rival, true);
  reviewer2 = seedAgent("claim-mcp-reviewer-two", "backend");
  reviewer2Mcp = await connectMcp(proxy.url, reviewer2, true);
}, 120_000);

// Tolerates a `beforeAll` that failed partway: only initialized resources are torn down.
afterAll(async () => {
  claimantMcp?.child.kill("SIGTERM");
  rivalMcp?.child.kill("SIGTERM");
  reviewer2Mcp?.child.kill("SIGTERM");
  await proxy?.close();
  await app?.close();
  closeDb();
});

beforeEach(() => {
  const habitat = habitatRepo.createHabitat({ name: "Task Claim MCP Habitat" });
  habitatId = habitat.id;
  columnId = columnRepo.createColumn({
    habitatId,
    name: "Todo",
    order: 0,
    requiresClaim: false,
  }).id;
});

describe("local MCP rework receipt — served MCP wire", () => {
  it.each(["start", "update"])("%s preserves successful and missing display names", async (action) => {
    for (const lookupStatus of [200, 404]) {
      const taskId = seedTask(`rework-name-${action}-${lookupStatus}`);
      const oldToken: string = toolJson(await rivalMcp.callTool({ action: "claim", taskId })).task.executionToken;
      getDb().update(tasks).set({ status: "rejected" }).where(eq(tasks.id, taskId)).run();
      const lookupsBefore = proxy.lookups;
      proxy.lookupStatus = lookupStatus;
      proxy.armed = lookupStatus === 404;
      try {
        const result = await rivalMcp.callTool({ action, taskId, status: "in_progress", executionToken: oldToken });
        expect(result.isError).toBeFalsy();
        expect(toolJson(result)).toMatchObject({ success: true, task: {
          status: "in_progress", assignedAgentName: lookupStatus === 200 ? "claim-mcp-rival" : null,
        } });
        expect(proxy.lookups - lookupsBefore).toBe(1);
      } finally {
        proxy.armed = false;
        proxy.lookupStatus = 503;
      }
    }
  }, 60_000);

  it.each(["start", "update"])("%s returns the rotated receipt when name lookup fails", async (action) => {
    const taskId = seedTask(`rework-${action}`);
    const claimed = toolJson(await rivalMcp.callTool({ action: "claim", taskId }));
    const oldToken: string = claimed.task.executionToken;
    // Synthetic rejected state retains the actual claimed epoch and assignee;
    // the rework, fencing and subsequent submission use the real served routes.
    getDb().update(tasks).set({ status: "rejected" }).where(eq(tasks.id, taskId)).run();
    const args = { action, taskId, status: "in_progress", executionToken: oldToken };
    const before = { ...taskRow(taskId) };
    const lookups = proxy.lookups;
    const starts = proxy.starts;
    proxy.armed = true;
    try {
      const refused = await rivalMcp.callTool({ ...args, executionToken: "stale-token" });
      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain("EPOCH_MISMATCH");
      expect(taskRow(taskId)).toEqual(before);
      expect(proxy.lookups).toBe(lookups);
      const result = await rivalMcp.callTool(args);
      expect(result.isError).toBeFalsy();
      const receipt = toolJson(result);
      expect(receipt).toMatchObject({ success: true, task: { id: taskId, status: "in_progress", assignedAgentName: null } });
      const currentToken: string = receipt.task.executionToken;
      expect(currentToken).toBeTruthy();
      expect(currentToken).not.toBe(oldToken);
      expect(taskRow(taskId)).toMatchObject({ status: "in_progress", executionToken: currentToken });
      expect(proxy.starts - starts).toBe(2); // one refused, one successful, no replay
      expect(proxy.lookups - lookups).toBe(LOOKUP_503_ATTEMPTS);
      const staleSubmit = await rivalMcp.callTool({ action: "submit", taskId, result: "done", executionToken: oldToken });
      expect(staleSubmit.isError).toBe(true);
      expect(staleSubmit.content[0].text).toContain("EPOCH_MISMATCH");
      const submitted = await rivalMcp.callTool({ action: "submit", taskId, result: "done", executionToken: currentToken });
      expect(submitted.isError).toBeFalsy();
      expect(taskRow(taskId).status).toBe("submitted");
    } finally {
      proxy.armed = false;
    }
  }, 60_000);
});

describe("local MCP Task claim — served MCP wire", () => {
  it("claim returns the documented receipt; the state commits once and the receipt token is the current epoch", async () => {
    const taskId = seedTask("claim-mcp", ["typescript"]);

    const result = await claimantMcp.callTool({ action: "claim", taskId });
    expect(result.isError).toBeFalsy();
    const receipt = toolJson(result);
    expect(receipt).toMatchObject({
      success: true,
      task: {
        id: taskId,
        status: "claimed",
        assignedAgentId: claimant.id,
        assignedAgentName: "claim-mcp-agent",
      },
    });
    const token: string = receipt.task.executionToken;
    expect(token).toBeTruthy();

    expect(taskRow(taskId)).toEqual({
      status: "claimed",
      assignedAgentId: claimant.id,
      executionToken: token,
    });
    expect(claimedEventCount(taskId)).toBe(1);

    // The receipt token is the authorized current epoch: it starts the task.
    const started = await claimantMcp.callTool({ action: "start", taskId, executionToken: token });
    expect(started.isError).toBeFalsy();
    expect(taskRow(taskId).status).toBe("in_progress");
  }, 60_000);

  it("a refused claim keeps its typed failure and never returns a receipt or moves ownership", async () => {
    const taskId = seedTask("claim-mcp-conflict", ["typescript"]);
    const token: string = toolJson(
      await claimantMcp.callTool({ action: "claim", taskId }),
    ).task.executionToken;

    // Another agent, same served route: a conflict, not a receipt.
    const lookupsBefore = proxy.lookups;
    const rival = await rivalMcp.callTool({ action: "claim", taskId });
    expect(rival.isError).toBeFalsy();
    expect(toolJson(rival)).toMatchObject({ success: false, reason: "already_claimed" });
    expect(proxy.lookups - lookupsBefore).toBe(0);

    // The holder's own repeat claim: the same conflict.
    const again = await claimantMcp.callTool({ action: "claim", taskId });
    expect(again.isError).toBeFalsy();
    expect(toolJson(again)).toMatchObject({ success: false, reason: "already_claimed" });

    expect(taskRow(taskId)).toEqual({
      status: "claimed",
      assignedAgentId: claimant.id,
      executionToken: token,
    });
    expect(claimedEventCount(taskId)).toBe(1);
  }, 60_000);

  it("a capability refusal is typed with the missing capabilities and leaves the task untouched", async () => {
    const taskId = seedTask("claim-mcp-capability", ["postgresql"]);

    const result = await claimantMcp.callTool({ action: "claim", taskId });
    expect(result.isError).toBeFalsy();
    expect(toolJson(result)).toEqual({
      success: false,
      reason: "capability_mismatch",
      message: "Missing capabilities: postgresql",
      missingCapabilities: ["postgresql"],
    });
    expect(taskRow(taskId)).toEqual({
      status: "pending",
      assignedAgentId: null,
      executionToken: null,
    });
    expect(claimedEventCount(taskId)).toBe(0);
  }, 60_000);

  it("a failed display-name lookup after the commit still returns the receipt with its token", async () => {
    const taskId = seedTask("claim-mcp-lookup-failure");
    // Exercise the same spawned client's default backoff on an unmarked 503.
    const seqBefore = proxy.recordSeq;
    const lookupsBefore = proxy.lookups;
    proxy.useRealLookupBackoff = true;
    proxy.armed = true;
    try {
      const result = await rivalMcp.callTool({ action: "claim", taskId });
      const claimPosts = proxy.records.filter((record) =>
        record.seq > seqBefore && record.method === "POST" && record.route === `/api/tasks/${taskId}/claim`,
      );
      expect(claimPosts).toMatchObject([{ answeredBy: "api", status: 200 }]);
      expect(proxy.lookups - lookupsBefore).toBe(LOOKUP_503_ATTEMPTS);
      expect(result.isError).toBeFalsy();
      const receipt = toolJson(result);
      expect(receipt).toMatchObject({
        success: true,
        task: { id: taskId, status: "claimed", assignedAgentName: null },
      });
      const token: string = receipt.task.executionToken;
      expect(token).toBeTruthy();
      expect(taskRow(taskId)).toMatchObject({ status: "claimed", executionToken: token });
      expect(claimedEventCount(taskId)).toBe(1);
    } finally {
      proxy.armed = false;
      proxy.useRealLookupBackoff = false;
    }
  }, 60_000);

  it("a domain refusal is typed as domain_mismatch and leaves the task untouched", async () => {
    // Control: the backend agent claims within its domain.
    const inDomainTaskId = seedTask("claim-mcp-domain-in-domain", [], "backend");
    const inDomain = await rivalMcp.callTool({ action: "claim", taskId: inDomainTaskId });
    expect(toolJson(inDomain)).toMatchObject({
      success: true,
      task: { id: inDomainTaskId, status: "claimed" },
    });

    const taskId = seedTask("claim-mcp-domain", [], "frontend");
    const refused = await rivalMcp.callTool({ action: "claim", taskId });
    expect(refused.isError).toBeFalsy();
    const failure = toolJson(refused);
    expect(failure).toMatchObject({ success: false, reason: "domain_mismatch" });
    expect(failure).not.toHaveProperty("task");
    expect(taskRow(taskId)).toEqual({
      status: "pending",
      assignedAgentId: null,
      executionToken: null,
    });
    expect(claimedEventCount(taskId)).toBe(0);

    // Control: the refusal was the domain gate — a matching agent claims the same task.
    const matching = await claimantMcp.callTool({ action: "claim", taskId });
    expect(toolJson(matching)).toMatchObject({
      success: true,
      task: { id: taskId, status: "claimed", assignedAgentId: claimant.id },
    });
    expect(claimedEventCount(taskId)).toBe(1);
  }, 60_000);

  it("a missing task is typed as not_found and leaves the caller's own claim untouched", async () => {
    const taskId = seedTask("claim-mcp-not-found-control", ["typescript"]);
    const token: string = toolJson(await claimantMcp.callTool({ action: "claim", taskId }))
      .task.executionToken;

    const result = await claimantMcp.callTool({ action: "claim", taskId: randomUUID() });
    expect(result.isError).toBeFalsy();
    const failure = toolJson(result);
    expect(failure).toMatchObject({ success: false, reason: "not_found" });
    expect(failure).not.toHaveProperty("task");

    // Control: the caller's existing claim keeps its ownership, token and single event.
    expect(taskRow(taskId)).toEqual({
      status: "claimed",
      assignedAgentId: claimant.id,
      executionToken: token,
    });
    expect(claimedEventCount(taskId)).toBe(1);
  }, 60_000);

  it("a task ID that would retarget the claim request is refused without changing the task", async () => {
    const taskId = seedTask("claim-mcp-retarget", ["typescript"]);
    await claimantMcp.callTool({ action: "claim", taskId });
    // A legacy token-less claim is the observable target: `start` accepts an
    // omitted token on it, so a retargeted POST /tasks/:id/start would land.
    getDb().update(tasks).set({ executionToken: null }).where(eq(tasks.id, taskId)).run();

    const retargeted = await claimantMcp.callTool({
      action: "claim",
      taskId: `${taskId}/start?`,
    });
    expect(retargeted.isError).toBeFalsy();
    const failure = toolJson(retargeted);
    expect(failure).toMatchObject({ success: false, reason: "not_found" });
    expect(failure).not.toHaveProperty("task");
    expect(taskRow(taskId)).toEqual({
      status: "claimed",
      assignedAgentId: claimant.id,
      executionToken: null,
    });
    expect(claimedEventCount(taskId)).toBe(1);
  }, 60_000);
});

describe("local MCP Task metadata update — served MCP wire", () => {
  it("returns a success receipt with null display name when post-write lookup fails (single write)", async () => {
    const taskId = seedTask("metadata-update-lookup-fail");
    const claimed = toolJson(await rivalMcp.callTool({ action: "claim", taskId }));
    const token: string = claimed.task.executionToken;
    const started = await rivalMcp.callTool({ action: "start", taskId, executionToken: token });
    expect(started.isError).toBeFalsy();

    const before = { ...taskMetadataRow(taskId) };
    const updatesBefore = proxy.updates;
    const lookupsBefore = proxy.lookups;
    proxy.lookupStatus = 503;
    proxy.armed = true;
    try {
      const result = await rivalMcp.callTool({
        action: "update",
        taskId,
        title: "Updated Title After Lookup 503",
      });
      expect(result.isError).toBeFalsy();
      const receipt = toolJson(result);
      expect(receipt).toMatchObject({
        success: true,
        task: {
          id: taskId,
          title: "Updated Title After Lookup 503",
          status: "in_progress",
          assignedAgentId: before.assignedAgentId,
          assignedAgentName: null,
          version: before.version + 1,
        },
      });
      expect(proxy.updates - updatesBefore).toBe(1);
      expect(proxy.lookups - lookupsBefore).toBe(LOOKUP_503_ATTEMPTS);
      expect(taskMetadataRow(taskId)).toMatchObject({
        title: "Updated Title After Lookup 503",
        status: "in_progress",
        assignedAgentId: before.assignedAgentId,
        executionToken: token,
        version: before.version + 1,
      });

      // Claim token remains valid after the metadata update.
      const submitted = await rivalMcp.callTool({
        action: "submit",
        taskId,
        result: "done",
        executionToken: token,
      });
      expect(submitted.isError).toBeFalsy();
      expect(taskRow(taskId).status).toBe("submitted");
    } finally {
      proxy.armed = false;
      proxy.lookupStatus = 503;
    }
  }, 60_000);

  it("preserves resolved display name on healthy lookup and null on absent name", async () => {
    // Healthy 200 lookup on an assigned, started task.
    const assignedTaskId = seedTask("metadata-update-healthy");
    const claimed = toolJson(await rivalMcp.callTool({ action: "claim", taskId: assignedTaskId }));
    const token: string = claimed.task.executionToken;
    await rivalMcp.callTool({ action: "start", taskId: assignedTaskId, executionToken: token });

    const updatesBeforeHealthy = proxy.updates;
    const lookupsBeforeHealthy = proxy.lookups;
    const healthy = await rivalMcp.callTool({
      action: "update",
      taskId: assignedTaskId,
      title: "Healthy Update",
      description: "Persisted description",
      priority: "high",
    });
    expect(healthy.isError).toBeFalsy();
    expect(toolJson(healthy)).toMatchObject({
      success: true,
      task: {
        id: assignedTaskId,
        title: "Healthy Update",
        description: "Persisted description",
        priority: "high",
        assignedAgentName: "claim-mcp-rival",
      },
    });
    expect(proxy.updates - updatesBeforeHealthy).toBe(1);
    expect(proxy.lookups - lookupsBeforeHealthy).toBe(1);
    expect(taskMetadataRow(assignedTaskId)).toMatchObject({
      title: "Healthy Update",
      description: "Persisted description",
      priority: "high",
      executionToken: token,
    });

    // Absent name via 404 agent lookup on the same assigned task.
    const updatesBefore404 = proxy.updates;
    const lookupsBefore404 = proxy.lookups;
    proxy.lookupStatus = 404;
    proxy.armed = true;
    try {
      const missingAgent = await rivalMcp.callTool({
        action: "update",
        taskId: assignedTaskId,
        title: "Absent Lookup 404 Update",
      });
      expect(missingAgent.isError).toBeFalsy();
      expect(toolJson(missingAgent)).toMatchObject({
        success: true,
        task: {
          id: assignedTaskId,
          title: "Absent Lookup 404 Update",
          assignedAgentName: null,
        },
      });
      expect(proxy.updates - updatesBefore404).toBe(1);
      expect(proxy.lookups - lookupsBefore404).toBe(1);
    } finally {
      proxy.armed = false;
      proxy.lookupStatus = 503;
    }

    // Absent assignee (unassigned task) returns null display name without calling agent lookup.
    const unassignedTaskId = seedTask("metadata-update-unassigned");
    const updatesBeforeUnassigned = proxy.updates;
    const lookupsBeforeUnassigned = proxy.lookups;
    const unassigned = await rivalMcp.callTool({
      action: "update",
      taskId: unassignedTaskId,
      title: "Unassigned Update",
    });
    expect(unassigned.isError).toBeFalsy();
    expect(toolJson(unassigned)).toMatchObject({
      success: true,
      task: {
        id: unassignedTaskId,
        title: "Unassigned Update",
        assignedAgentId: null,
        assignedAgentName: null,
      },
    });
    expect(proxy.updates - updatesBeforeUnassigned).toBe(1);
    expect(proxy.lookups - lookupsBeforeUnassigned).toBe(0);
  }, 60_000);

  it("rejected metadata updates retain the original error and perform zero lookups", async () => {
    const taskId = seedTask("metadata-update-rejected");
    const claimed = toolJson(await rivalMcp.callTool({ action: "claim", taskId }));
    const token: string = claimed.task.executionToken;
    await rivalMcp.callTool({ action: "start", taskId, executionToken: token });

    const before = { ...taskMetadataRow(taskId) };
    const updatesBeforeConflict = proxy.updates;
    const lookupsBeforeConflict = proxy.lookups;
    const conflictResult = await rivalMcp.callTool({
      action: "update",
      taskId,
      title: "Should Not Persist",
      version: before.version + 99,
    });
    expect(conflictResult.isError).toBe(true);
    expect(conflictResult.content[0].text).toContain("409");
    expect(conflictResult.content[0].text).toContain("Version conflict");
    expect(proxy.updates - updatesBeforeConflict).toBe(1);
    expect(proxy.lookups - lookupsBeforeConflict).toBe(0);
    expect(taskMetadataRow(taskId)).toEqual(before);

    const updatesBeforeMissing = proxy.updates;
    const lookupsBeforeMissing = proxy.lookups;
    const missingResult = await rivalMcp.callTool({
      action: "update",
      taskId: randomUUID(),
      title: "Missing Task",
    });
    expect(missingResult.isError).toBe(true);
    expect(missingResult.content[0].text).toContain("404");
    expect(missingResult.content[0].text).toContain("Task not found");
    expect(proxy.updates - updatesBeforeMissing).toBe(1);
    expect(proxy.lookups - lookupsBeforeMissing).toBe(0);
    expect(taskMetadataRow(taskId)).toEqual(before);
  }, 60_000);
});

async function verifyIsolatedApprovalRefusal(title: string, reviewerName: string): Promise<void> {
  // Isolate the refusal fixture's synthetic reviewer lifetime so preceding
  // wire cases cannot consume its credential-scoped rolling rate-limit window.
  const isolatedReviewer = seedAgent(reviewerName, "backend");
  const isolatedMcp = await connectMcp(proxy.url, isolatedReviewer);
  try {
    const taskId = await submitTwoReviewerTask(title, claimantMcp, isolatedReviewer.id);
    // reviewer-1 records a real partial decision with a healthy lookup.
    const partial = await isolatedMcp.callTool({ action: "approve", taskId });
    expect(partial.isError).toBeFalsy();
    expect(toolJson(partial)).toMatchObject({
      success: true,
      task: { id: taskId, status: "submitted", assignedAgentName: "claim-mcp-agent" },
    });
    expect(reviewDecisionCount(taskId)).toBe(1);

    // Re-approving after consuming the row is refused by authorization: the
    // reviewer projection is no longer pending.
    const decisionsBefore = reviewDecisionCount(taskId);
    const approvalsBefore = proxy.approvals;
    const lookupsBefore = proxy.lookups;
    const recordsBefore = proxy.recordSeq;
    proxy.lookupStatus = 503;
    proxy.armed = true;
    const refused = await isolatedMcp.callTool({ action: "approve", taskId });
    const evidence = formatProxyRecords(proxy.records.filter((r) => r.seq > recordsBefore));
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("403");
    expect(evidence).toContain(`POST /api/tasks/${taskId}/approve api 403`);

    // The POST was attempted once and refused; no lookup ran and no decision
    // was written. The acknowledged partial receipt remains the state.
    expect(proxy.approvals - approvalsBefore, evidence).toBe(1);
    expect(proxy.lookups - lookupsBefore, evidence).toBe(0);
    expect(reviewDecisionCount(taskId), evidence).toBe(decisionsBefore);
    expect(taskRow(taskId).status, evidence).toBe("submitted");
    expect(requirementRow(taskId).approvedGeneration, evidence).toBeNull();
  } finally {
    proxy.armed = false;
    proxy.lookupStatus = 503;
    isolatedMcp.child.kill("SIGTERM");
  }
}

describe("local MCP Task approval receipts — served MCP wire", () => {
  function approvalCall(
    server: McpServer,
    action: "approve" | "update",
    taskId: string,
  ): Promise<any> {
    return server.callTool(
      action === "approve" ? { action, taskId } : { action, taskId, status: "approved" },
    );
  }

  it.each(["approve", "update"] as const)(
    "%s returns the committed PARTIAL approval with a null name when only the post-decision lookup fails",
    async (action) => {
      const taskId = await submitTwoReviewerTask(`approval-partial-${action}`);
      const requirementBefore = requirementRow(taskId);
      expect(requirementBefore).toMatchObject({ state: "required", effectiveCount: 2 });
      const before = { ...taskRow(taskId) };
      const approvalsBefore = proxy.approvals;
      const lookupsBefore = proxy.lookups;
      const decisionsBefore = reviewDecisionCount(taskId);

      proxy.lookupStatus = 503;
      proxy.armed = true;
      try {
        const result = await approvalCall(rivalMcp, action, taskId);
        expect(result.isError).toBeFalsy();
        expect(toolJson(result)).toMatchObject({
          success: true,
          task: {
            id: taskId,
            status: "submitted",
            assignedAgentId: before.assignedAgentId,
            assignedAgentName: null,
          },
        });
      } finally {
        proxy.armed = false;
        proxy.lookupStatus = 503;
      }

      // One observed approval mutation; only the optional read was faulted.
      expect(proxy.approvals - approvalsBefore).toBe(1);
      expect(proxy.lookups - lookupsBefore).toBe(LOOKUP_503_ATTEMPTS);
      expect(reviewDecisionCount(taskId) - decisionsBefore).toBe(1);
      // Partial quorum: the decision is durable, proof is NOT stamped, and the
      // task stays submitted for the remaining reviewer.
      expect(requirementRow(taskId)).toMatchObject({
        reviewGeneration: requirementBefore.reviewGeneration,
        approvedGeneration: null,
      });
      expect(taskRow(taskId)).toMatchObject({
        status: "submitted",
        assignedAgentId: before.assignedAgentId,
      });
    },
    60_000,
  );

  it.each(["approve", "update"] as const)(
    "%s returns the committed FINAL approval with a null name when only the post-decision lookup fails",
    async (action) => {
      const taskId = await submitTwoReviewerTask(`approval-final-${action}`);
      // First reviewer: a real partial decision through the served API.
      const partial = await rivalMcp.callTool({ action: "approve", taskId });
      expect(partial.isError).toBeFalsy();
      expect(toolJson(partial)).toMatchObject({
        success: true,
        task: { id: taskId, status: "submitted", assignedAgentName: "claim-mcp-agent" },
      });

      const requirementBefore = requirementRow(taskId);
      const decisionsBefore = reviewDecisionCount(taskId);
      const approvalsBefore = proxy.approvals;
      const lookupsBefore = proxy.lookups;

      proxy.lookupStatus = 503;
      proxy.armed = true;
      try {
        const result = await approvalCall(reviewer2Mcp, action, taskId);
        expect(result.isError).toBeFalsy();
        expect(toolJson(result)).toMatchObject({
          success: true,
          task: {
            id: taskId,
            status: "approved",
            assignedAgentId: claimant.id,
            assignedAgentName: null,
          },
        });
      } finally {
        proxy.armed = false;
        proxy.lookupStatus = 503;
      }

      expect(proxy.approvals - approvalsBefore).toBe(1);
      expect(proxy.lookups - lookupsBefore).toBe(LOOKUP_503_ATTEMPTS);
      expect(reviewDecisionCount(taskId) - decisionsBefore).toBe(1);
      // Final quorum: the generation proof is stamped and the epoch retired.
      const after = requirementRow(taskId);
      expect(after.reviewGeneration).toBe(requirementBefore.reviewGeneration);
      expect(after.approvedGeneration).toBe(after.reviewGeneration);
      expect(taskRow(taskId)).toMatchObject({
        status: "approved",
        assignedAgentId: claimant.id,
        executionToken: null,
      });
    },
    60_000,
  );

  it("preserves the healthy display name on partial approval and null on a 404 name lookup at final approval", async () => {
    const taskId = await submitTwoReviewerTask("approval-healthy-and-absent");

    // Healthy lookup: the partial receipt carries the assignee's real name.
    const partial = await rivalMcp.callTool({ action: "approve", taskId });
    expect(partial.isError).toBeFalsy();
    expect(toolJson(partial)).toMatchObject({
      success: true,
      task: { id: taskId, status: "submitted", assignedAgentName: "claim-mcp-agent" },
    });

    // 404 on the display-only read: the agent is simply absent — a null name,
    // not a tool error (the update alias is the second entry point).
    const lookupsBefore = proxy.lookups;
    proxy.lookupStatus = 404;
    proxy.armed = true;
    try {
      const final = await reviewer2Mcp.callTool({ action: "update", taskId, status: "approved" });
      expect(final.isError).toBeFalsy();
      expect(toolJson(final)).toMatchObject({
        success: true,
        task: { id: taskId, status: "approved", assignedAgentName: null },
      });
    } finally {
      proxy.armed = false;
      proxy.lookupStatus = 503;
    }
    expect(proxy.lookups - lookupsBefore).toBe(1);
    expect(taskRow(taskId).status).toBe("approved");
    expect(reviewDecisionCount(taskId)).toBe(2);
  }, 60_000);

  it("a genuine decision refusal stays an error, performs no lookup and adds no decision", async () => {
    await verifyIsolatedApprovalRefusal("approval-refused", "approval-refusal-mcp-reviewer");
  }, 60_000);

  it("a transient 503 approval answer is sent once and not sent again", async () => {
    const taskId = seedTask("approval-transient-control");
    proxy.approveFaults.push(503, 503);
    try {
      const { recordSeq: seqBefore, approvals: approvalsBefore } = proxy;
      const result = await rivalMcp.callTool({ action: "approve", taskId });
      const since = proxy.records.filter((r) => r.seq > seqBefore);
      const evidence = formatProxyRecords(since);
      const measured = since.filter((r) => r.method === "POST" && r.route === `/api/tasks/${taskId}/approve`);
      expect(result.isError, evidence).toBe(true);
      expect(result.content[0].text, evidence).toContain("503");
      expect(measured, evidence).toHaveLength(1);
      expect(proxy.approvals - approvalsBefore, evidence).toBe(1);
      expect(proxy.approveFaults, evidence).toEqual([503]);
      expect(formatProxyRecords(measured), evidence).toContain(`POST /api/tasks/${taskId}/approve proxy 503`);
    } finally {
      proxy.approveFaults.length = 0;
    }
  }, 60_000);

  it("proxy records hold no header or body values and stay bounded at 32", async () => {
    const taskId = seedTask("approval-record-secrets");
    const seqBefore = proxy.recordSeq;
    const secrets = ["secret-agent-key-607", "Bearer secret-auth-607", "secret-body-607"];
    const res = await fetch(`${proxy.url}/api/tasks/${taskId}/approve`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-api-key": secrets[0], authorization: secrets[1] },
      body: JSON.stringify({ note: secrets[2] }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const first = proxy.records.filter((r) => r.seq > seqBefore);
    const text = JSON.stringify(first);
    for (const secret of secrets) expect(text).not.toContain(secret);
    expect(first[0]).not.toHaveProperty("headers");
    expect(first[0]).not.toHaveProperty("body");
    for (let i = 0; i < 40; i++) await fetch(`${proxy.url}/api/tasks/${randomUUID()}`);
    expect(proxy.records).toHaveLength(32);
    expect(proxy.records.at(-1)!.seq).toBeGreaterThan(seqBefore + 40);
  }, 60_000);

  it("records for the measured Task distinguish its approval POST from other counted traffic", async () => {
    const taskId = seedTask("approval-measured-task");
    const otherTaskId = seedTask("approval-other-task");
    // Keep this record check independent of the shared rival's rolling quota.
    const reviewer = seedAgent("approval-record-mcp-reviewer", "backend");
    const reviewerMcp = await connectMcp(proxy.url, reviewer);
    try {
      const { recordSeq: seqBefore, approvals: approvalsBefore } = proxy;
      await fetch(`${proxy.url}/api/tasks/${otherTaskId}/approve`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-api-key": reviewer.apiKey },
        body: "{}",
      });
      await fetch(`${proxy.url}/api/agents/${reviewer.id}`, { headers: { "x-agent-api-key": reviewer.apiKey } });
      const result = await reviewerMcp.callTool({ action: "approve", taskId });
      const since = proxy.records.filter((record) => record.seq > seqBefore);
      const evidence = formatProxyRecords(since);
      expect(result.isError, evidence).toBe(true);
      expect(result.content[0].text, evidence).toContain("403");
      expect(proxy.approvals - approvalsBefore, evidence).toBe(2);
      expect(since, evidence).toMatchObject([
        { method: "POST", route: `/api/tasks/${otherTaskId}/approve`, answeredBy: "api", status: 403 },
        { method: "GET", route: `/api/agents/${reviewer.id}`, answeredBy: "api", status: 200 },
        { method: "POST", route: `/api/tasks/${taskId}/approve`, answeredBy: "api", status: 403 },
      ]);
    } finally {
      await reviewerMcp.close();
    }
  }, 60_000);

  it("records one transport error when the upstream refuses, and one status when it cuts the body", async () => {
    const upstream = http.createServer((req, res) => {
      if (req.url === "/cut") { res.writeHead(200, { "content-type": "text/plain" }); res.write("partial", () => res.socket?.destroy()); }
      else req.socket.destroy();
    });
    await new Promise<void>((resolve, reject) => { upstream.on("error", reject); upstream.listen(0, "127.0.0.1", () => resolve()); });
    const badProxy = await startLookupFaultProxy(`http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}`);
    try {
      const refused = await fetch(`${badProxy.url}/api/tasks/${randomUUID()}/approve`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(refused.status).toBe(502);
      expect(await refused.json()).toMatchObject({ error: "Proxy upstream unavailable" });
      const cut = await fetch(`${badProxy.url}/cut`);
      await expect(cut.text()).rejects.toThrow();
      expect(badProxy.records).toHaveLength(2);
      expect(badProxy.records[0]).toMatchObject({ answeredBy: "api", error: expect.any(String) });
      expect(badProxy.records[1]).toMatchObject({ answeredBy: "api", status: 200, error: expect.any(String) });
      expect(formatProxyRecords(badProxy.records)).toContain(`200 ${String(badProxy.records[1]?.error)}`);
    } finally {
      await badProxy.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  }, 60_000);

  it("does not forward hop-by-hop headers or an upstream keep-alive timeout longer than the proxy's", async () => {
    // 1) Real upstream Fastify advertises its 72 s keep-alive timeout, while the
    // default proxy keeps Node's 5 s server timeout and must advertise its own.
    const direct = await fetch(`${baseUrl}/health`);
    expect(direct.status).toBe(200);
    await direct.text();
    expect(direct.headers.get("keep-alive")).toBe("timeout=72");

    const viaProxy = await fetch(`${proxy.url}/health`);
    expect(viaProxy.status).toBe(200);
    await viaProxy.text();
    expect(proxy.keepAliveTimeoutMs).toBe(5_000);
    expect(viaProxy.headers.get("keep-alive")).toBe(`timeout=${Math.floor(proxy.keepAliveTimeoutMs / 1000)}`);

    // 2) Verify both directions strip RFC 9110 hop-by-hop headers (including
    // Connection-nominated names), preserve end-to-end headers and chunked
    // bodies, and let undici close a socket when the proxy's timeout is 1 s.
    let seenReqHeaders: http.IncomingHttpHeaders = {};
    const upstream = http.createServer((req, res) => {
      seenReqHeaders = req.headers;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, {
          "content-type": "application/json",
          connection: "keep-alive, x-orcy-res-hop",
          "keep-alive": "timeout=72",
          "proxy-connection": "keep-alive",
          "x-orcy-res-hop": "secret-res-hop",
          "x-orcy-res-e2e": "preserved-res",
        });
        res.write('{"ok":');
        res.end("true}");
      });
    });
    upstream.keepAliveTimeout = 72_000;
    await new Promise<void>((resolve, reject) => {
      upstream.on("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });

    const sockets: net.Socket[] = [];
    const testProxy = await startLookupFaultProxy(
      `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}`,
      { keepAliveTimeoutMs: 1_000, onClientSocket: (socket) => sockets.push(socket) },
    );
    try {
      const first = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        const req = http.request(
          `${testProxy.url}/probe`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              connection: "Keep-Alive, X-Orcy-Req-Hop",
              "keep-alive": "timeout=99",
              "proxy-connection": "keep-alive",
              "x-orcy-req-hop": "secret-req-hop",
              "x-orcy-req-e2e": "preserved-req",
            },
          },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => { body += chunk; });
            res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
          },
        );
        req.on("error", reject);
        req.end("{}");
      });
      expect(first.status).toBe(200);
      expect(first.body).toBe('{"ok":true}');
      expect(first.headers["keep-alive"]).toBe("timeout=1");
      expect(first.headers["x-orcy-res-hop"]).toBeUndefined();
      expect(first.headers["proxy-connection"]).toBeUndefined();
      expect(first.headers["x-orcy-res-e2e"]).toBe("preserved-res");
      expect(seenReqHeaders["x-orcy-req-hop"]).toBeUndefined();
      expect(seenReqHeaders["proxy-connection"]).toBeUndefined();
      expect(seenReqHeaders["keep-alive"]).toBeUndefined();
      expect(seenReqHeaders["x-orcy-req-e2e"]).toBe("preserved-req");

      // Fetch (undici) honors the proxy's truthful timeout=1 (< 2 s threshold)
      // and closes its socket immediately instead of keeping it pooled for 70 s.
      sockets.length = 0;
      const fetched = await fetch(`${testProxy.url}/probe-fetch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(fetched.status).toBe(200);
      expect(await fetched.text()).toBe('{"ok":true}');
      expect(fetched.headers.get("keep-alive")).toBe("timeout=1");
      expect(sockets).toHaveLength(1);
      const closeState = await new Promise<"closed" | "still-open">((resolve) => {
        const sock = sockets[0]!;
        if (sock.destroyed || sock.closed) {
          resolve("closed");
          return;
        }
        const timer = setTimeout(() => resolve("still-open"), 500);
        timer.unref();
        sock.once("close", () => {
          clearTimeout(timer);
          resolve("closed");
        });
      });
      expect(closeState).toBe("closed");

      // Client Connection: close is still honored by the proxy's HTTP server.
      const closedResp = await new Promise<{ status: number; connection: string | undefined; keepAlive: string | string[] | undefined }>((resolve, reject) => {
        const req = http.request(
          `${testProxy.url}/probe-close`,
          { method: "GET", headers: { connection: "close" } },
          (res) => {
            res.resume();
            res.on("end", () => resolve({
              status: res.statusCode ?? 0,
              connection: res.headers.connection,
              keepAlive: res.headers["keep-alive"],
            }));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(closedResp).toEqual({ status: 200, connection: "close", keepAlive: undefined });
    } finally {
      await testProxy.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  }, 60_000);
});

describe("local MCP Task rejection receipts — served MCP wire", () => {
  let rejectionOwner: ReturnType<typeof seedAgent>;
  let rejectionReviewer: ReturnType<typeof seedAgent>;
  let ownerMcp: McpServer;
  let reviewerMcp: McpServer;

  beforeAll(async () => {
    // Use separate identities so earlier receipt scenarios cannot exhaust
    // the rejection fixtures' rolling rate-limit windows.
    rejectionOwner = seedAgent("rejection-mcp-owner");
    rejectionReviewer = seedAgent("rejection-mcp-reviewer", "backend");
    ownerMcp = await connectMcp(baseUrl, rejectionOwner);
    reviewerMcp = await connectMcp(proxy.url, rejectionReviewer, true);
  });
  afterAll(() => {
    ownerMcp?.child.kill("SIGTERM");
    reviewerMcp?.child.kill("SIGTERM");
  });

  it.each([
    { lookup: "unavailable (503)", lookupStatus: 503, assignedAgentName: null },
    { lookup: "healthy", lookupStatus: 200, assignedAgentName: "rejection-mcp-owner" },
    { lookup: "missing (404)", lookupStatus: 404, assignedAgentName: null },
  ])("returns the committed rejection when the name lookup is $lookup", async ({
    lookupStatus,
    assignedAgentName,
  }) => {
    const taskId = await submitTwoReviewerTask(`rejection-${lookupStatus}`, ownerMcp, rejectionReviewer.id);
    const before = taskRepo.getTaskById(taskId)!;
    expect(before.status).toBe("submitted");
    expect(before.executionToken).toEqual(expect.any(String));

    const reason = "Please revise the synthetic work result";
    const rejectionsBefore = proxy.rejections;
    const lookupsBefore = proxy.lookups;
    proxy.lookupStatus = lookupStatus;
    proxy.armed = lookupStatus !== 200;
    try {
      const result = await reviewerMcp.callTool({ action: "reject", taskId, reason });

      expect(proxy.rejections - rejectionsBefore).toBe(1);
      expect(proxy.lookups - lookupsBefore).toBe(lookupStatus === 503 ? LOOKUP_503_ATTEMPTS : 1);
      const persisted = {
        id: taskId,
        status: "rejected",
        rejectionReason: reason,
        rejectedCount: before.rejectedCount + 1,
        assignedAgentId: rejectionOwner.id,
        executionToken: before.executionToken,
      };
      expect(taskRepo.getTaskById(taskId)).toMatchObject(persisted);
      const decisions = getDb()
        .select()
        .from(taskReviewDecisions)
        .where(eq(taskReviewDecisions.taskId, taskId))
        .all();
      expect(decisions).toMatchObject([
        {
          decision: "rejected",
          reviewerType: "agent",
          reviewerId: rejectionReviewer.id,
          actorType: "agent",
          actorId: rejectionReviewer.id,
        },
      ]);
      expect(result.isError, result.content[0].text).toBeFalsy();
      expect(toolJson(result)).toMatchObject({
        success: true,
        task: { ...persisted, assignedAgentName },
      });
    } finally {
      proxy.armed = false;
      proxy.lookupStatus = 503;
    }
  }, 60_000);

  it("preserves a real rejection refusal and skips the name lookup", async () => {
    const taskId = await submitTwoReviewerTask("rejection-refused", ownerMcp, rejectionReviewer.id);
    // A partial approval consumes this agent's pending reviewer assignment.
    const partial = await reviewerMcp.callTool({ action: "approve", taskId });
    expect(partial.isError).toBeFalsy();
    const before = taskRepo.getTaskById(taskId)!;
    expect(before.status).toBe("submitted");
    const decisionsBefore = reviewDecisionCount(taskId);
    const rejectionsBefore = proxy.rejections;
    const lookupsBefore = proxy.lookups;

    const refused = await reviewerMcp.callTool({
      action: "reject",
      taskId,
      reason: "This reviewer has already decided",
    });

    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("403");
    expect(proxy.rejections - rejectionsBefore).toBe(1);
    expect(proxy.lookups - lookupsBefore).toBe(0);
    expect(taskRepo.getTaskById(taskId)).toEqual(before);
    expect(reviewDecisionCount(taskId)).toBe(decisionsBefore);
  }, 60_000);
});

describe("local MCP Task approval-refusal quota isolation — served MCP wire", () => {
  it("preceding shared-rival traffic exhausting its rolling quota cannot consume the approval-refusal identity's quota", async () => {
    const saturatedTaskId = seedTask("approval-rival-saturated-target");
    let limit = 0;
    let rateLimitedStatus = 0;
    // Run at the end of the file (after every rival-using case) and record at
    // least (limit + 1) fresh requests on the file-wide `rival` identity so
    // earlier timestamps expiring cannot reopen `rival`'s window during control.
    for (let i = 0; ; i++) {
      const res = await fetch(`${proxy.url}/api/tasks/${saturatedTaskId}/approve`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-agent-api-key": rival.apiKey,
        },
        body: "{}",
      });
      if (i === 0) {
        limit = Number(res.headers.get("x-ratelimit-limit"));
        expect(limit).toBeGreaterThan(0);
      }
      if (res.status === 429) {
        rateLimitedStatus = res.status;
        expect(res.headers.get("x-ratelimit-remaining")).toBe("0");
      } else {
        expect(res.status).toBe(403);
      }
      if (i >= limit && rateLimitedStatus === 429) {
        break;
      }
      if (i > limit + 5) {
        throw new Error(`Expected 429 from perAgentRateLimit within ${limit + 5} requests`);
      }
    }
    expect(rateLimitedStatus).toBe(429);

    await verifyIsolatedApprovalRefusal(
      "approval-refused-after-rival-saturation",
      "approval-refusal-isolated-pin",
    );

    const stillLimited = await fetch(`${proxy.url}/api/tasks/${saturatedTaskId}/approve`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-agent-api-key": rival.apiKey,
      },
      body: "{}",
    });
    expect(stillLimited.status).toBe(429);
  }, 60_000);
});
