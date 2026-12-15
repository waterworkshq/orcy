/**
 * Daemon worker contract — REAL wire matrix (acceptance items 1-HTTP-half
 * and 14's spoof discriminator).
 *
 * Boots the production HTTP assembly (createHttpApplication) on a REAL TCP
 * socket. No route mocks, no inject. The standalone transport's terminal
 * PATCH (`X-Daemon-Token`) must drive the full task-side bundle inside the
 * awaited request; the embedded transport's `InProcessSessionUpdater` seam
 * must drive synchronously behind its async facade.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import net from "node:net";
import { spawn } from "node:child_process";
import { createServer, request } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureWorkspaceBuild } from "../../../../scripts/ensure-workspace-build.mjs";
import { eq, and } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import {
  tasks,
  taskEvents,
  effectReceipts,
  daemonSessions,
  habitatSkillSignals,
} from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/taskCrud.js";
import * as agentRepo from "../repositories/agent.js";
import * as taskStateMachine from "../repositories/taskStateMachine.js";
import * as daemonInstanceRepo from "../repositories/daemonInstance.js";
import { createDaemonSessionWithClient } from "../repositories/daemonSession.js";
import * as daemonEngine from "../services/daemonEngine.js";
import * as pluginManager from "../plugins/pluginManager.js";
import { InProcessSessionUpdater } from "../services/inProcessSessionUpdater.js";
import { processEffectReceipts } from "../services/effects/effectDeliverer.js";
import type { EventAction } from "../models/index.js";

let app: HttpRuntimeHandle;
let baseUrl: string;
let habitatId: string;
let columnId: string;
let agentId: string;
let daemonToken: string;
let daemonId: string;
let wireAgentApiKey: string;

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

/** Whether one pid carries exactly this test's ORCY_DAEMON_DIR marker. Reads environ only, never cmdlines. */
function pidHasMarker(pid: number, dataDir: string): boolean {
  try { return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`ORCY_DAEMON_DIR=${dataDir}`); } catch { return false; }
}

/** Pids carrying exactly this test's ORCY_DAEMON_DIR marker in /proc environ (Linux; CI platform). */
function ownedDaemonPids(dataDir: string): number[] {
  if (process.platform !== "linux") return [];
  const found: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (/^\d+$/.test(name) && pidHasMarker(Number(name), dataDir)) found.push(Number(name));
  }
  return found;
}

/** Signal only re-verified owned pids, then wait bounded for exit (SIGTERM, then SIGKILL). */
async function stopOwnedDaemon(dataDir: string): Promise<void> {
  const targets = ownedDaemonPids(dataDir);
  const anyAlive = () => targets.some((pid) => pidHasMarker(pid, dataDir));
  const signalOwned = (sig: NodeJS.Signals) => {
    for (const pid of targets) {
      if (pidHasMarker(pid, dataDir)) { try { process.kill(pid, sig); } catch { /* already gone */ } }
    }
  };
  const waitGone = async (ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end && anyAlive();) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  signalOwned("SIGTERM");
  await waitGone(10_000);
  if (anyAlive()) { signalOwned("SIGKILL"); await waitGone(5_000); }
}

function seedAgent(name: string): { id: string; apiKey: string } {
  const created = agentRepo.createAgent({
    name,
    type: "claude-code",
    domain: "fullstack",
    capabilities: [],
  });
  return { id: created.agent.id, apiKey: created.plainApiKey };
}

function seedTask(title: string): string {
  const mission = missionRepo.createMission({
    habitatId,
    columnId,
    title: `m-${title}`,
    createdBy: "user-1",
  });
  return taskRepo.createTask({ missionId: mission.id, title, createdBy: "user-1" }).id;
}

function claimStarted(taskId: string): { id: string; token: string } {
  const claim = taskStateMachine.claimTask(taskId, agentId);
  expect(claim.success).toBe(true);
  const started = taskStateMachine.startTask(taskId, agentId);
  expect(started?.status).toBe("in_progress");
  return { id: taskId, token: started!.executionToken! };
}

function seedSession(taskId: string, token: string): string {
  const { id } = createDaemonSessionWithClient(
    getDb(),
    { daemonId, agentId, taskId, habitatId, workdir: "/tmp/wd" },
    token,
  );
  return id;
}

function eventsFor(taskId: string, action: EventAction) {
  return getDb()
    .select()
    .from(taskEvents)
    .where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.action, action)))
    .all();
}

beforeAll(async () => {
  const server = net.createServer();
  const port = await new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
  });
  server.close();
  app = await createHttpApplication();
  await app.installPluginRoutes(pluginManager.getPluginRouteCatalog());
  await app.finalize();
  await app.listen({ port, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await initTestDb();
  const habitat = habitatRepo.createHabitat({ name: "Daemon Recovery Wire" });
  habitatId = habitat.id;
  columnId = columnRepo.createColumn({ habitatId, name: "T", order: 0, requiresClaim: false }).id;
  const seeded = seedAgent("wire-agent");
  agentId = seeded.id;
  wireAgentApiKey = seeded.apiKey;
  const reg = daemonEngine.registerHttpDaemon({
    name: "wire-daemon",
    hostname: "test",
    maxConcurrent: 4,
    daemonVersion: "test",
    habitatIds: [habitatId],
    detectedClis: [{ type: "claude-code", path: "/bin/claude" }],
  });
  daemonId = reg.daemonId;
  daemonToken = reg.daemonToken;
});

afterEach(async () => {
  await closeDb();
});

it.each([0, -2, 1.5])("reports stored numeric quota %s without changing claim admission", async (maxConcurrent) => {
  const registration = daemonEngine.registerHttpDaemon({
    name: "numeric-quota-daemon",
    hostname: "test",
    maxConcurrent,
    daemonVersion: "test",
    habitatIds: [habitatId],
    detectedClis: [
      { type: "claude-code", path: "/fixture/claude" },
      { type: "codex", path: "/fixture/codex" },
      { type: "gemini", path: "/fixture/gemini" },
    ],
  });
  const headers = { "X-Daemon-Token": registration.daemonToken };
  const response = await fetch(`${baseUrl}/api/v1/daemon/sessions`, { headers });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ maxConcurrent, sessions: [] });

  for (const [index, agent] of registration.agents.entries()) {
    seedTask(`available task ${index}`);
    const claim = await fetch(`${baseUrl}/api/v1/daemon/tasks/claim-next`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: agent.id, habitatId }),
    });
    expect(claim.status).toBe(index < maxConcurrent ? 200 : 204);
  }
});

it("reports the persisted quota and preserves active sessions and claim admission", async () => {
  const registration = daemonEngine.registerHttpDaemon({
    name: "capacity-wire-daemon",
    hostname: "test",
    maxConcurrent: 1,
    daemonVersion: "test",
    habitatIds: [habitatId],
    detectedClis: [
      { type: "claude-code", path: "/fixture/claude" },
      { type: "codex", path: "/fixture/codex" },
    ],
  });
  const headers = { "X-Daemon-Token": registration.daemonToken };
  const claim = (id: string) => fetch(`${baseUrl}/api/v1/daemon/tasks/claim-next`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ agentId: id, habitatId }),
  });

  seedTask("first available task");
  const first = await claim(registration.agents[0]!.id);
  expect(first.status).toBe(200);
  const { daemonSessionId } = await first.json() as { daemonSessionId: string };
  const waitingTask = seedTask("second available task");

  const sessionsUrl = `${baseUrl}/api/v1/daemon/sessions`;
  expect((await fetch(sessionsUrl)).status).toBe(401);
  const response = await fetch(sessionsUrl, { headers });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    maxConcurrent: 1,
    sessions: [{ id: daemonSessionId, agentId: registration.agents[0]!.id }],
  });
  expect((await claim(registration.agents[1]!.id)).status).toBe(204);
  expect(taskRepo.getTaskById(waitingTask)?.status).toBe("pending");
  const afterRefusal = await fetch(sessionsUrl, { headers });
  expect(await afterRefusal.json()).toMatchObject({
    maxConcurrent: 1,
    sessions: [{ id: daemonSessionId }],
  });

  const release = await fetch(`${sessionsUrl}/${daemonSessionId}`, {
    method: "PATCH",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ status: "released" }),
  });
  expect(release.status).toBe(200);
  expect((await claim(registration.agents[1]!.id)).status).toBe(200);
});

describe("standalone CLI startup recovery", () => {
  const root = fileURLToPath(new URL("../../../..", import.meta.url));
  const cli = join(root, "packages/cli/dist/index.js");

  beforeAll(() => ensureWorkspaceBuild(root, "cli"), 60_000);

  it.each(["GET", "PATCH"] as const)("exits on the first rejected recovery %s, then recovers on restart", async (fault) => {
    const registration = daemonEngine.registerHttpDaemon({
      name: "cli-recovery-daemon",
      hostname: "test",
      maxConcurrent: fault === "PATCH" ? 2 : 1,
      daemonVersion: "test",
      habitatIds: [habitatId],
      detectedClis: [
        { type: "claude-code", path: "/fixture/claude" },
        { type: "codex", path: "/fixture/codex" },
      ],
    });
    const sessionsPath = "/api/v1/daemon/sessions";
    const claimPath = "/api/v1/daemon/tasks/claim-next";
    const auth = { "X-Daemon-Token": registration.daemonToken };
    const currentHeartbeat = () => daemonInstanceRepo.getDaemonById(registration.daemonId)?.lastHeartbeatAt;
    const initialHeartbeat = currentHeartbeat();
    const claim = (id: string) => fetch(baseUrl + claimPath, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: id, habitatId }),
    });
    const patch = (id: string, body: object, headers = auth) => fetch(`${baseUrl}${sessionsPath}/${id}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const prior = [];
    for (const agent of registration.agents.slice(0, fault === "PATCH" ? 2 : 1)) {
      const taskId = seedTask(`prior ${agent.type} task`);
      const claimed = await claim(agent.id);
      expect(claimed.status).toBe(200);
      const { daemonSessionId: sessionId, task } = await claimed.json() as {
        daemonSessionId: string;
        task: { id: string; executionToken: string };
      };
      expect(task.id).toBe(taskId);
      expect(taskStateMachine.startTask(taskId, agent.id)?.status).toBe("in_progress");
      const running = await patch(sessionId, { status: "running", workdir: "/fixture/workdir" });
      expect(running.status).toBe(200);
      prior.push({ taskId, sessionId, agentId: agent.id, token: task.executionToken });
    }
    if (fault === "PATCH") {
      const foreign = await patch(prior[0]!.sessionId, { status: "failed" }, { "X-Daemon-Token": daemonToken });
      expect(foreign.status).toBe(403);
    }

    const home = mkdtempSync(join(tmpdir(), "orcy-cli-recovery-"));
    const dataDir = join(home, "data");
    const runDir = join(home, ".orcy/run");
    const pidPath = join(runDir, "daemon.pid");
    const logPath = join(home, ".orcy/logs/daemon.log");
    const received: string[] = [];
    const heartbeatPath = "/api/v1/daemon/heartbeat";
    const privateBody = "synthetic private response body";
    let rejectedPath: string | undefined;
    let competingSessionId: string | undefined;
    let competingStatus: number | undefined;
    // Inject once before the request reaches the production routes. Everything
    // else (including the daemon token) goes through the real HTTP assembly.
    const proxy = createServer(async (incoming, outgoing) => {
      received.push(`${incoming.method} ${incoming.url}`);
      if (!rejectedPath && incoming.method === fault) {
        rejectedPath = incoming.url;
        incoming.resume();
        outgoing.writeHead(503).end(privateBody);
        return;
      }
      if (fault === "PATCH" && !competingSessionId && incoming.method === "PATCH" && incoming.url?.startsWith(`${sessionsPath}/`)) {
        // Another recovery path can win after the list but before the PATCH.
        competingSessionId = incoming.url.slice(sessionsPath.length + 1);
        try {
          const competing = await patch(competingSessionId, { status: "lost" });
          competingStatus = competing.status;
          await competing.arrayBuffer();
        } catch {
          outgoing.destroy();
          return;
        }
      }
      const upstream = request(baseUrl + incoming.url, { method: incoming.method, headers: incoming.headers }, (response) => {
        outgoing.writeHead(response.statusCode!, response.headers);
        response.pipe(outgoing);
      });
      upstream.on("error", () => outgoing.destroy());
      incoming.pipe(upstream);
    });
    const run = (args: string[]) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [cli, "daemon", ...args], {
        env: { ...process.env, HOME: home, ORCY_DAEMON_DIR: dataDir, ORCY_HABITAT_IDS: habitatId },
        signal: AbortSignal.timeout(18_000),
      });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, output }));
    });
    // Shared teardown stop: Linux by env marker; elsewhere the base pid-file stop (verbatim prior behaviour, checked by reading — CI is Linux-only). Poll is timeout-bounded and caught so teardown never masks the original failure.
    const stopStartedDaemon = async () => {
      if (process.platform === "linux") await stopOwnedDaemon(dataDir);
      else if (existsSync(pidPath)) {
        await run(["stop"]).catch(() => {});
        await expect.poll(() => existsSync(pidPath), { timeout: 10_000 }).toBe(false).catch(() => {});
      }
    };
    // Best-effort interruption cover (vitest allows handlers, not SIGKILL): stop the owned daemon, remove home only once stopped, then exit.
    const stopOnSignal = () => { void stopStartedDaemon().catch(() => {}).then(() => {
      try {
        const stopped = process.platform === "linux" ? ownedDaemonPids(dataDir).length === 0 : !existsSync(pidPath);
        if (stopped) rmSync(home, { recursive: true, force: true });
      } catch { /* best effort */ }
      process.exit(130);
    }); };
    const sessionStatus = (id: string) => getDb().select().from(daemonSessions).where(eq(daemonSessions.id, id)).get()?.status;
    // The first claim poll runs immediately. Keep repeated polls out of the
    // heartbeat observation window to avoid exhausting the fixture's IP quota.
    const start = ["start", "--detach", "--poll-interval", "60"];
    try {
      process.once("SIGINT", stopOnSignal);
      process.once("SIGTERM", stopOnSignal);
      await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
      // Match daemon-wiring's lazy import. The production migration workflow
      // typechecks the API before building @orcy/daemon.
      const daemonModule = "@orcy/daemon";
      const { Store } = await import(daemonModule);
      new Store(dataDir).saveCredentials({
        ...registration,
        apiUrl: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`,
        habitatIds: [habitatId],
        registeredAt: new Date().toISOString(),
      });
      const first = await run(start);
      const firstLog = readFileSync(logPath, "utf8");
      expect(first, firstLog).toMatchObject({ code: 1 });
      expect(first.output).toContain("exited during startup (code 1)");
      expect(firstLog).toContain("Daemon startup recovery failed");
      expect(firstLog).toContain("restart the daemon");
      expect(firstLog + first.output).not.toContain(privateBody);
      expect(firstLog).not.toContain("Daemon running");
      expect(firstLog).not.toContain("No prior sessions to recover");
      expect(received).not.toContain(`POST ${heartbeatPath}`);
      expect(received).not.toContain(`POST ${claimPath}`);
      expect(currentHeartbeat()).toBe(initialHeartbeat);
      expect(received.filter((entry) => entry === `GET ${sessionsPath}`)).toHaveLength(1);
      expect(existsSync(pidPath)).toBe(false);
      expect(existsSync(join(runDir, "daemon.starting"))).toBe(false);
      expect(existsSync(join(runDir, "daemon.start.lock"))).toBe(false);
      expect((await run(["status"])).output).toContain("stopped");

      const unreconciled = prior.filter(({ sessionId }) => fault === "GET" || rejectedPath === `${sessionsPath}/${sessionId}`);
      expect(unreconciled).toHaveLength(1);
      for (const { taskId, sessionId, agentId, token } of unreconciled) {
        expect(sessionStatus(sessionId)).toBe("running");
        expect(taskRepo.getTaskById(taskId)).toMatchObject({ status: "in_progress", assignedAgentId: agentId, executionToken: token });
      }
      if (fault === "PATCH") {
        const acknowledged = prior.find((item) => item !== unreconciled[0])!;
        expect(firstLog).toContain(`  ${acknowledged.sessionId}: acknowledged`);
        expect(firstLog).not.toContain(`  ${unreconciled[0]!.sessionId}: acknowledged`);
        expect(firstLog).not.toContain(`${acknowledged.sessionId} → failed`);
        expect(competingSessionId).toBe(acknowledged.sessionId);
        expect(competingStatus).toBe(200);
        expect(sessionStatus(acknowledged.sessionId)).toBe("lost");
        expect(taskRepo.getTaskById(acknowledged.taskId)?.status).toBe("failed");
      }

      const healthy = await run(start);
      expect(healthy.code).toBe(0);
      expect(healthy.output).toContain("Daemon started");
      const healthyLog = readFileSync(logPath, "utf8").slice(firstLog.length);
      expect(healthyLog).toContain(`  ${unreconciled[0]!.sessionId}: acknowledged`);
      expect(healthyLog).not.toContain(`${unreconciled[0]!.sessionId} → failed`);
      await expect.poll(() => received.includes(`POST ${claimPath}`)).toBe(true);
      for (const { taskId, sessionId } of prior) {
        expect(sessionStatus(sessionId)).toBe(sessionId === competingSessionId ? "lost" : "failed");
        expect(taskRepo.getTaskById(taskId)).toMatchObject({ status: "failed", executionToken: null });
      }
      if (fault === "GET") {
        // The production standalone loop sends its first heartbeat after 30 seconds.
        await expect.poll(() => Date.parse(currentHeartbeat() ?? ""), { timeout: 35_000 })
          .toBeGreaterThan(Date.parse(initialHeartbeat!));
        expect(received).toContain(`POST ${heartbeatPath}`);
      }
      expect((await run(["stop"])).output).toContain("Sent stop signal to daemon");
      await expect.poll(() => existsSync(pidPath)).toBe(false);
      const available = seedTask("capacity after restart recovery");
      const admitted = await claim(unreconciled[0]!.agentId);
      expect(admitted.status).toBe(200);
      expect(await admitted.json()).toMatchObject({ task: { id: available } });
    } finally {
      process.off("SIGINT", stopOnSignal);
      process.off("SIGTERM", stopOnSignal);
      try {
        await stopStartedDaemon();
      } finally {
        proxy.closeAllConnections();
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        if (ownedDaemonPids(dataDir).length === 0) rmSync(home, { recursive: true, force: true });
      }
    }
  }, 45_000);

  it.skipIf(process.platform !== "linux")("teardown helper signals only the exact-marker daemon, never another marker", async () => {
    const otherDir = mkdtempSync(join(tmpdir(), "orcy-other-daemon-"));
    const sleeper = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      env: { ...process.env, ORCY_DAEMON_DIR: otherDir }, stdio: "ignore",
    });
    try {
      await expect.poll(() => ownedDaemonPids(otherDir)).toContain(sleeper.pid);
      await stopOwnedDaemon(join(otherDir, "not-the-sleeper"));
      expect(ownedDaemonPids(otherDir)).toContain(sleeper.pid);
      expect(() => process.kill(sleeper.pid!, 0)).not.toThrow();
      const ownedDir = join(otherDir, "owned");
      const owned = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
        env: { ...process.env, ORCY_DAEMON_DIR: ownedDir }, stdio: "ignore",
      });
      try {
        await expect.poll(() => ownedDaemonPids(ownedDir)).toContain(owned.pid);
        await stopOwnedDaemon(ownedDir);
        expect(ownedDaemonPids(ownedDir)).toEqual([]);
        await expect.poll(() => { try { process.kill(owned.pid!, 0); return true; } catch { return false; } }).toBe(false);
        expect(ownedDaemonPids(otherDir)).toContain(sleeper.pid);
      } finally { owned.kill("SIGKILL"); }
    } finally {
      sleeper.kill("SIGKILL");
      rmSync(otherDir, { recursive: true, force: true });
    }
  });
});

describe("acceptance 1 — standalone transport: daemon-auth terminal PATCH drives the fail bundle", () => {
  it("PATCH /daemon/sessions/:id {status:failed} lands the task-side effects inside the awaited request", async () => {
    const taskId = seedTask("wire-fail");
    const { token } = claimStarted(taskId);
    const sessionId = seedSession(taskId, token);

    const res = await fetch(`${baseUrl}/api/daemon/sessions/${sessionId}`, {
      method: "PATCH",
      headers: { "X-Daemon-Token": daemonToken, "content-type": "application/json" },
      body: JSON.stringify({ status: "failed" }),
    });
    expect(res.status).toBe(200);

    const row = getDb().select().from(tasks).where(eq(tasks.id, taskId)).get() as any;
    expect(row.status).toBe("failed");
    expect(row.executionToken).toBeNull();
    expect(row.lastFailureEventId).not.toBeNull();

    const consumers = getDb()
      .select()
      .from(effectReceipts)
      .where(eq(effectReceipts.taskId, taskId))
      .all()
      .map((r) => r.consumer)
      .sort();
    expect(consumers).toEqual([
      "detector_dispatch",
      "failure_context",
      "retry_ladder",
      "skill_ingestion",
      "workflow_gates",
    ]);
    const [ev] = eventsFor(taskId, "failed");
    expect(ev.actorType).toBe("system");
    expect(ev.actorId).toBe("daemon-recovery");
    expect((ev.metadata as any).reason).toBe("daemon_session_failed");

    // Session row itself terminal via the monotonic guard.
    const sess = getDb()
      .select()
      .from(daemonSessions)
      .where(eq(daemonSessions.id, sessionId))
      .get()!;
    expect(sess.status).toBe("failed");
    expect(sess.endedAt).not.toBeNull();
  });

  it("PATCH {status:released} on a claimed task releases WITH effects (P2 shape over HTTP)", async () => {
    const taskId = seedTask("wire-release");
    const claim = taskStateMachine.claimTask(taskId, agentId);
    expect(claim.success).toBe(true);
    const token = getDb().select().from(tasks).where(eq(tasks.id, taskId)).get()!.executionToken!;
    const sessionId = seedSession(taskId, token);

    const res = await fetch(`${baseUrl}/api/daemon/sessions/${sessionId}`, {
      method: "PATCH",
      headers: { "X-Daemon-Token": daemonToken, "content-type": "application/json" },
      body: JSON.stringify({ status: "released" }),
    });
    expect(res.status).toBe(200);

    const row = getDb().select().from(tasks).where(eq(tasks.id, taskId)).get() as any;
    expect(row.status).toBe("pending");
    expect(row.lastReleaseEventId).not.toBeNull();
    expect(
      getDb()
        .select()
        .from(effectReceipts)
        .where(eq(effectReceipts.taskId, taskId))
        .all()
        .map((r) => r.consumer)
        .sort(),
    ).toEqual(["failure_context", "workflow_gates"]);
    const [ev] = eventsFor(taskId, "released");
    expect((ev.metadata as any).reason).toBe("daemon_session_released");
  });
});

describe("acceptance 1 — embedded transport: InProcessSessionUpdater drives behind the async facade", () => {
  it("updateSession(released) releases the claimed task with effects before the promise resolves", async () => {
    const taskId = seedTask("embedded-release");
    const claim = taskStateMachine.claimTask(taskId, agentId);
    expect(claim.success).toBe(true);
    const token = getDb().select().from(tasks).where(eq(tasks.id, taskId)).get()!.executionToken!;
    const sessionId = seedSession(taskId, token);

    const updater = new InProcessSessionUpdater();
    await updater.updateSession(sessionId, { status: "released" });

    const row = getDb().select().from(tasks).where(eq(tasks.id, taskId)).get() as any;
    expect(row.status).toBe("pending");
    expect(row.lastReleaseEventId).not.toBeNull();
    const [ev] = eventsFor(taskId, "released");
    expect((ev.metadata as any).reason).toBe("daemon_session_released");
  });
});

describe("acceptance 14 — spoof discriminator: agent reason text can never reach system attribution", () => {
  it("agent /fail with reason daemon_session_lost stays agent-attributed", async () => {
    const taskId = seedTask("spoof");
    const { token } = claimStarted(taskId);

    // The REAL agent-auth route with a spoofed system-reason body.
    const res = await fetch(`${baseUrl}/api/tasks/${taskId}/fail`, {
      method: "POST",
      headers: { "X-Agent-API-Key": wireAgentApiKey, "content-type": "application/json" },
      body: JSON.stringify({ reason: "daemon_session_lost", executionToken: token }),
    });
    expect(res.status).toBe(200);

    await processEffectReceipts();

    const signals = getDb()
      .select()
      .from(habitatSkillSignals)
      .where(eq(habitatSkillSignals.habitatId, habitatId))
      .all()
      .filter((r) => (r.sourceTaskIds ?? "").includes(taskId));
    expect(signals.length).toBeGreaterThan(0);
    // Spoofed reason text does NOT flip the auth-derived classification:
    // the agent keeps its binding (the reason prefix is not trusted).
    expect(signals.some((r) => (r.corroboratingAgentIds ?? "").includes(agentId))).toBe(true);
    expect(
      getDb()
        .select()
        .from(taskEvents)
        .where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.action, "failed")))
        .all(),
    ).toHaveLength(1);
  });
});
