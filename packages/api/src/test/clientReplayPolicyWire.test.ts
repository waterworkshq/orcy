import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { habitatSkillSignals, missionComments, missions, pulses, tasks } from "../db/schema/index.js";
import * as agentRepo from "../repositories/agent.js";
import * as columnRepo from "../repositories/column.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import * as participantRepo from "../repositories/remoteParticipant.js";
import * as podRepo from "../repositories/remotePod.js";
import * as grantRepo from "../repositories/remoteGrant.js";
import * as credentialService from "../services/remoteCredentialService.js";
import { runDispatchWorkerPass } from "../services/creationDispatchWorker.js";
import { registerCreationDispatchAdapters } from "../services/taskCreationDispatchAdapters.js";
import * as taskRepo from "../repositories/taskCrud.js";

const CLI_ROOT = join(import.meta.dirname, "../../../cli");
const MCP_ROOT = join(import.meta.dirname, "../../../mcp");
let app: HttpRuntimeHandle;
let apiUrl: string;
let home: string;
let habitatId: string;
let apiKey: string;
let agentId: string;

beforeAll(async () => {
  await initTestDb();
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  // The runtime does not expose its bound address. Reserve a loopback port
  // with the same setup as the Task publication CLI wire tests.
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address() as AddressInfo;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  await app.listen({ port, host: "127.0.0.1" });
  apiUrl = `http://127.0.0.1:${port}`;
  home = mkdtempSync(join(tmpdir(), "orcy-client-replay-"));
  const agent = agentRepo.createAgent({
    name: "client-replay-wire",
    type: "claude-code",
    domain: "fullstack",
    capabilities: [],
  });
  apiKey = agent.plainApiKey;
  agentId = agent.agent.id;
  habitatId = habitatRepo.createHabitat({ name: "client replay" }).id;
  columnRepo.createColumn({ habitatId, name: "todo" });
});

afterAll(async () => {
  await app?.close();
  await closeDb();
  if (home) rmSync(home, { recursive: true, force: true });
});

function runNode(cwd: string, args: string[], env: Record<string, string>) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, ["--import", "tsx", ...args], {
      cwd,
      env: { PATH: process.env.PATH, HOME: home, ...env },
      timeout: 15_000,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") {
        reject(error);
        return;
      }
      resolve({ code: Number(error?.code ?? 0), stdout, stderr });
    });
  });
}

function cli(url: string, args: string[], key = apiKey, deferStderr = false) {
  // Make a queued pipe write deterministic even when the test runner drains
  // the pipe immediately. The scheduled callback still writes to real stderr.
  const preload = `data:text/javascript,${encodeURIComponent(`
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = (...args) => {
      setImmediate(() => write(...args));
      return false;
    };`)}`;
  return runNode(CLI_ROOT, [
    ...(deferStderr ? ["--import", preload] : []), "src/index.ts", ...args,
  ], { ORCY_API_URL: url, ORCY_API_KEY: key });
}

function mcp(url: string, script: string, env: Record<string, string> = {}) {
  return runNode(MCP_ROOT, ["--input-type=module", "-e", `
    import { KanbanApiClient } from "./src/api.ts";
    import { RemoteMcpClient } from "./src/remote-client.ts";
    const local = new KanbanApiClient(process.env.ORCY_API_URL, Number(process.env.TEST_TIMEOUT) || undefined, { baseDelay: 1 });
    const remote = new RemoteMcpClient(local);
    ${script}
  `], { ORCY_API_URL: url, ORCY_API_KEY: apiKey, ORCY_AGENT_ID: agentId, ...env });
}

type ProxiedRequest = {
  method: string;
  body: string;
  upstreamStatus?: number;
  arrivedAt: number;
  key?: string;
  replayed?: boolean;
};

/** Fault only the first downstream response, after consuming the real API's response. */
async function throughProxy<T>(
  firstResponse: ((response: ServerResponse) => void | Promise<void>) | undefined,
  run: (url: string) => Promise<T>,
) {
  const requests: ProxiedRequest[] = [];
  const proxyErrors: unknown[] = [];
  const proxy = createServer(async (req, res) => {
    try {
      const method = req.method!;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      const entry: ProxiedRequest = {
        method,
        body,
        arrivedAt: performance.now(),
        key: req.headers["idempotency-key"]?.toString(),
      };
      requests.push(entry);
      const first = requests.length === 1;
      const upstream = await fetch(new URL(req.url!, apiUrl), {
        method,
        headers: {
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...(req.headers["x-agent-api-key"] ? { "X-Agent-API-Key": String(req.headers["x-agent-api-key"]) } : {}),
          ...(req.headers["x-orcy-remote-key"] ? { "X-Orcy-Remote-Key": String(req.headers["x-orcy-remote-key"]) } : {}),
          ...(entry.key ? { "Idempotency-Key": entry.key } : {}),
        },
        body: body || undefined,
      });
      entry.upstreamStatus = upstream.status;
      entry.replayed = upstream.headers.get("x-orcy-idempotent-replay") === "true";
      const responseBody = await upstream.text();
      if (first && firstResponse) await firstResponse(res);
      else res.writeHead(upstream.status, { "Content-Type": "application/json" }).end(responseBody);
    } catch (error) {
      proxyErrors.push(error);
      res.destroy();
    }
  }).listen(0, "127.0.0.1");
  await once(proxy, "listening");
  try {
    const result = await run(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`);
    expect(proxyErrors).toEqual([]);
    return { result, requests };
  } finally {
    proxy.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
}

const missionRows = (title: string) =>
  getDb().select().from(missions).where(eq(missions.title, title)).all();
const taskRows = (title: string) =>
  getDb().select().from(tasks).where(eq(tasks.title, title)).all();

it.each([
  ["a lost response", (response: ServerResponse) => { response.destroy(); }, "No response headers were received from the Orcy API."],
  ["an ambiguous 503", (response: ServerResponse) => { response.writeHead(503).end("Gateway error"); }, "Server error (HTTP 503). Check the Orcy server logs."],
  ["an interrupted successful response", async (response: ServerResponse) => {
    response.writeHead(201, { "Content-Type": "application/json", "Content-Length": "100" });
    await new Promise<void>((resolve) => response.write('{"mission":', () => resolve()));
    response.destroy();
  }, "The Orcy API response body could not be read."],
])("reports uncertainty after a Mission commits with %s", async (fault, respond, diagnostic) => {
  const title = `CLI Mission with ${fault}`;
  const { result, requests } = await throughProxy(respond, (url) =>
    cli(url, ["mission", "create", habitatId, title], apiKey, true),
  );

  expect({
    exitCode: result.code,
    statuses: requests.map((request) => request.upstreamStatus),
    missionCount: missionRows(title).length,
  }).toEqual({ exitCode: 1, statuses: [201], missionCount: 1 });
  expect(requests[0].method).toBe("POST");
  expect(missionRows(title)[0].createdBy).toBe(agentId);
  expect(result.stdout).toBe("");
  expect(result.stderr.split("\n")[0]).toBe(diagnostic);
  expect(result.stderr).toMatch(/outcome is uncertain.*check.*before retrying/i);
});

it("does not replay an authenticated MCP Mission create after a lost response", async () => {
  const title = "MCP Mission with a lost response";
  const { result, requests } = await throughProxy((res) => { res.destroy(); }, (url) =>
    mcp(url, `
      try {
        await local.createMission(process.env.HABITAT_ID, { title: process.env.TITLE });
        console.log("unexpected success");
      } catch (error) {
        console.log(JSON.stringify({ status: error.status, message: error.message }));
      }
    `, { HABITAT_ID: habitatId, TITLE: title }),
  );
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect({
    statuses: requests.map((request) => request.upstreamStatus),
    creators: missionRows(title).map((row) => row.createdBy),
  }).toEqual({ statuses: [201], creators: [agentId] });
  expect(JSON.parse(result.stdout)).toEqual({ status: 0, message: "API 0: fetch failed" });
});

it.each([
  {
    name: "Pulse post",
    command: (subject: string) => ["pulse", "post", "--habitat", habitatId, "--type", "context", "--subject", subject],
    rows: (subject: string) => getDb().select().from(pulses).where(eq(pulses.subject, subject)).all(),
    refusal: "Failed to post signal",
  },
  {
    name: "Skill contribution",
    command: (subject: string) => ["skill", "contribute", habitatId, "--insight", subject],
    rows: (subject: string) => getDb().select().from(habitatSkillSignals).where(eq(habitatSkillSignals.subject, subject)).all(),
    refusal: "Failed to contribute insight",
  },
])("reports uncertainty from the local $name handler", async ({ name, command, rows, refusal }) => {
  const subject = `Synthetic ${name} with a lost response`;
  const { result, requests } = await throughProxy((response) => { response.destroy(); }, (url) =>
    cli(url, command(subject), apiKey, true),
  );
  expect(requests.map(({ method, upstreamStatus }) => [method, upstreamStatus])).toEqual([["POST", 201]]);
  expect(rows(subject)).toHaveLength(1);
  expect(result).toMatchObject({ code: 1, stdout: "" });
  expect(result.stderr).toMatch(/outcome is uncertain.*check.*before retrying/i);

  const denied = await cli(apiUrl, command(`Refused ${name}`), "synthetic-invalid-key");
  expect(denied).toMatchObject({ code: 1, stdout: "" });
  expect(denied.stderr).toContain(`${refusal}: API 401:`);
  expect(denied.stderr).not.toContain("outcome is uncertain");
}, 35_000);

it("retains the CLI's ordinary authentication refusal", async () => {
  const title = "Refused Mission";
  const { result, requests } = await throughProxy(undefined, (url) =>
    cli(url, ["mission", "create", habitatId, title], "synthetic-invalid-key"),
  );
  expect(requests.map((request) => request.upstreamStatus)).toEqual([401]);
  expect(missionRows(title)).toEqual([]);
  expect(result).toEqual({
    code: 1,
    stdout: "",
    stderr: "Authentication failed. Check that ORCY_API_KEY is set correctly.\n",
  });
});

it("retries safe CLI reads and honors Retry-After", async () => {
  const { result, requests } = await throughProxy(
    (res) => { res.writeHead(429, { "Retry-After": "2" }).end("Back off"); },
    (url) => cli(url, ["mission", "list", habitatId]),
  );
  expect(result.code).toBe(0);
  expect(requests.map(({ method, upstreamStatus }) => [method, upstreamStatus])).toEqual([
    ["GET", 200], ["GET", 200],
  ]);
  expect(requests[1].arrivedAt - requests[0].arrivedAt).toBeGreaterThanOrEqual(1_900);
  expect(JSON.parse(result.stdout)).toMatchObject({ missions: expect.any(Array) });
}, 15_000);

it("does not retry a CLI read that receives HTTP 408", async () => {
  const { result, requests } = await throughProxy(
    (res) => { res.writeHead(408).end("Request Timeout"); },
    (url) => cli(url, ["mission", "list", habitatId]),
  );
  expect(requests.map(({ method, upstreamStatus }) => [method, upstreamStatus])).toEqual([["GET", 200]]);
  expect(result).toEqual({ code: 1, stdout: "", stderr: "Client error: Request Timeout\n" });
});

async function settlePublicationAndDropResponse(res: ServerResponse) {
  // The first response is 202 because the committed Task is still settling.
  // Run the actual dispatch worker before dropping the response so the retry
  // proves that it receives the terminal stored outcome.
  registerCreationDispatchAdapters();
  await runDispatchWorkerPass();
  res.destroy();
}

it("retries a keyed CLI Task publication after commit with the same body", async () => {
  const missionId = missionRepo.createMission({ habitatId, title: "CLI publication", createdBy: agentId }).id;
  const title = "CLI Task with a lost response";
  const { result, requests } = await throughProxy(settlePublicationAndDropResponse, (url) =>
    cli(url, ["task", "create-in-mission", missionId, title]),
  );
  expect(result.code, result.stderr).toBe(0);
  expect(requests.map((request) => request.upstreamStatus)).toEqual([202, 200]);
  expect(requests[1].body).toBe(requests[0].body);
  expect(JSON.parse(requests[0].body)).toMatchObject({ attemptKey: expect.any(String), title });
  const persisted = taskRows(title);
  expect(persisted).toHaveLength(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ outcome: "replayed", taskId: persisted[0].id });
});

it.each(["create", "clone"])("retries authenticated MCP Task %s with its original attempt key", async (kind) => {
  const missionId = missionRepo.createMission({ habitatId, title: "MCP publication", createdBy: agentId }).id;
  const title = `MCP ${kind} with a lost response`;
  const sourceId = taskRepo.createTask({ missionId, title: "MCP clone source", createdBy: agentId }).id;
  const { result, requests } = await throughProxy(settlePublicationAndDropResponse, (url) =>
    mcp(url, `
      const input = { title: process.env.TITLE, attemptKey: process.env.ATTEMPT_KEY };
      const result = process.env.KIND === "create"
        ? await local.publishTaskInMission(process.env.MISSION_ID, input)
        : await local.publishTaskClone(process.env.SOURCE_ID, { ...input, targetMissionId: process.env.MISSION_ID });
      console.log(JSON.stringify(result));
    `, { KIND: kind, MISSION_ID: missionId, SOURCE_ID: sourceId, TITLE: title, ATTEMPT_KEY: `wire-${kind}` }),
  );
  expect(result.code, result.stderr).toBe(0);
  expect(requests.map((request) => request.upstreamStatus)).toEqual([202, 200]);
  expect(requests[1].body).toBe(requests[0].body);
  expect(JSON.parse(requests[0].body)).toMatchObject({ attemptKey: `wire-${kind}`, title });
  const persisted = taskRows(title);
  expect(persisted).toHaveLength(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ outcome: "replayed", taskId: persisted[0].id });
});

it("retries an authenticated remote MCP comment using the served idempotency ledger", async () => {
  const missionId = missionRepo.createMission({ habitatId, title: "Remote comment", createdBy: agentId }).id;
  const pod = podRepo.createRemotePod({ habitatId, name: "Replay pod" });
  podRepo.activateRemotePod(pod.id);
  const participant = participantRepo.createRemoteParticipant({
    remotePodId: pod.id,
    habitatId,
    participantType: "remote_orcy",
    displayName: "Replay participant",
    standing: "remote_contributor",
  });
  participantRepo.activateRemoteParticipant(participant.id);
  const { plaintextSecret } = credentialService.createCredentialWithSecret({
    remoteParticipantId: participant.id,
    habitatId,
    credentialType: "api",
    label: "replay wire",
  });
  const grant = grantRepo.createRemoteGrant({
    habitatId,
    remotePodId: pod.id,
    remoteParticipantId: participant.id,
    grantType: "scoped_elevation",
    standing: "remote_contributor",
    actionScopes: ["comment", "read"],
  });
  grantRepo.addRemoteGrantTarget(grant.id, "mission", missionId);

  const content = "Remote comment with a lost response";
  const { result, requests } = await throughProxy((res) => { res.destroy(); }, (url) =>
    mcp(url, `
      const result = await remote.execute("missions.addComment",
        { missionId: process.env.MISSION_ID }, { content: process.env.CONTENT });
      console.log(JSON.stringify(result));
    `, { ORCY_REMOTE_KEY: plaintextSecret, MISSION_ID: missionId, CONTENT: content }),
  );
  expect(result.code, result.stderr).toBe(0);
  expect(requests.map(({ upstreamStatus, replayed }) => [upstreamStatus, replayed])).toEqual([
    [201, false], [201, true],
  ]);
  expect(requests[0].key).toMatch(/^mcp-/);
  expect(requests[1]).toMatchObject({ key: requests[0].key, body: requests[0].body });
  const comments = getDb().select().from(missionComments).where(eq(missionComments.missionId, missionId)).all();
  expect(comments).toMatchObject([{ authorId: participant.id, content }]);
  expect(JSON.parse(result.stdout)).toMatchObject({ comment: { id: comments[0].id } });
});

it("keeps HTTP POST quality validation replayable because it only reads", async () => {
  const missionId = missionRepo.createMission({ habitatId, title: "Quality check", createdBy: agentId }).id;
  const taskId = taskRepo.createTask({ missionId, title: "Quality check", createdBy: agentId }).id;
  const { result, requests } = await throughProxy(
    (res) => { res.writeHead(503).end("Unavailable"); },
    (url) => cli(url, ["task", "validate-quality-gates", taskId]),
  );
  expect(result.code, result.stderr).toBe(0);
  expect(requests.map(({ method, upstreamStatus }) => [method, upstreamStatus])).toEqual([
    ["POST", 200], ["POST", 200],
  ]);
  expect(JSON.parse(result.stdout)).toMatchObject({ passed: true, failures: [] });
});

it("reports an authenticated MCP write deadline as one uncertain 408", async () => {
  const title = "MCP Mission with an unanswered request";
  const { result, requests } = await throughProxy(() => {}, (url) =>
    mcp(url, `
      try {
        await local.createMission(process.env.HABITAT_ID, { title: process.env.TITLE });
      } catch (error) {
        console.log(JSON.stringify({ status: error.status, message: error.message, outcomeUncertain: error.outcomeUncertain }));
      }
    `, { HABITAT_ID: habitatId, TITLE: title, TEST_TIMEOUT: "750" }),
  );
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(result.stdout)).toEqual({
    status: 408,
    message: `API 408: Request to /api/habitats/${habitatId}/missions timed out after 750ms`,
    outcomeUncertain: true,
  });
  expect(requests.map((request) => request.upstreamStatus)).toEqual([201]);
  expect(missionRows(title).map((row) => row.createdBy)).toEqual([agentId]);
});
