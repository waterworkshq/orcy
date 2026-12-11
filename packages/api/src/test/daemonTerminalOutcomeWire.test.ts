/**
 * Standalone daemon terminal-outcome reconciliation — REAL wire matrix.
 *
 * Boots the production HTTP assembly on a real socket over NATIVE SQLite
 * (better-sqlite3). The daemon side is the real `SessionManager`, the real
 * `DaemonApiClient` and the real heartbeat strategy from `@orcy/daemon`; only
 * the worker binary is a fixture, and delivery faults are injected by a proxy
 * between the daemon and the API.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import net from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initDb } from "../db/index.js";
import { daemonInstances, daemonSessions, effectReceipts, tasks, taskEvents } from "../db/schema/index.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/taskCrud.js";
import * as taskStateMachine from "../repositories/taskStateMachine.js";
import * as agentRepo from "../repositories/agent.js";
import * as daemonEngine from "../services/daemonEngine.js";
import type { EventAction } from "../models/index.js";
import { sweepDaemonSessionOutcomes } from "../services/daemonSessionRecovery.js";
import { createDaemonFaultProxy, createWorkerHabitat, waitingWorkerSource } from "./helpers/standaloneDaemonFixture.js";

// Match daemon-wiring's lazy import: the API typecheck does not depend on daemon output.
const daemonModule = "@orcy/daemon";
const { SessionManager, DaemonApiClient, createHttpHeartbeatStrategy } = await import(daemonModule);

type Agent = { id: string; name: string; type: string; apiKey: string };

const OUTCOME_FILE = "terminal-intents.json";
/** Scratch roots of the current test's daemons, removed after it. */
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
/** Long enough that nothing is retried before a test drives the replay itself. */
const NO_RETRY_SOON = { retryIntervalMs: 60_000 };

let app: HttpRuntimeHandle;
let baseUrl: string;
let directory: string;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "orcy-terminal-outcome-"));
  await initDb(join(directory, "orcy.sqlite"));
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  const listener = net.createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = (listener.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  await app.listen({ port, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${port}`;
}, 180_000);

afterAll(async () => {
  await app?.close();
  closeDb();
  rmSync(directory, { recursive: true, force: true });
});

interface Fixture {
  agents: Agent[];
  daemonId: string;
  daemonToken: string;
  habitatId: string;
  columnId: string;
  dataDir: string;
  exitMarker: string;
  adapterPath: string;
  proxy: ReturnType<typeof createDaemonFaultProxy>;
  events: string[];
  completed: string[];
  manager: {
    activeCount: number;
    activeSessions: { agentId: string }[];
    startSession(...args: unknown[]): Promise<{ id: string }>;
    replayTerminalIntents(): Promise<string[]>;
    shutdownAll(): Promise<void>;
  };
  apiClient: { claimNext(agentId: string, habitatId: string): Promise<{ daemonSessionId?: string; task: { id: string } } | null> };
  heartbeat: { sendHeartbeat(daemonId: string, agents: Agent[], sessions: { agentId: string }[]): Promise<void> };
}

/** One standalone daemon against this API: real registration, client, manager and heartbeat strategy, a proxy, and a fixture worker. */
async function standUpDaemon(
  name: string,
  options: { terminalIntents?: Record<string, unknown>; workerLine?: string; workerExitCode?: number } = {},
): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "orcy-daemon-"));
  roots.push(root);
  const exitMarker = join(root, "worker-exit");
  const { habitatId, columnId, adapterPath } = createWorkerHabitat(
    name,
    waitingWorkerSource(exitMarker, options.workerLine, options.workerExitCode),
    root,
  );
  const registration = daemonEngine.registerHttpDaemon({
    name, hostname: "test", maxConcurrent: 1, daemonVersion: "test", habitatIds: [habitatId],
    detectedClis: [{ type: "claude-code", path: adapterPath }, { type: "codex", path: adapterPath }],
  });
  const proxy = createDaemonFaultProxy(baseUrl);
  await proxy.listen();
  const apiUrl = proxy.url;
  const dataDir = join(root, "data");
  const apiClient = new DaemonApiClient({
    apiUrl, registrationToken: null, name, maxConcurrent: 1, pollIntervalSeconds: 60,
    heartbeatIntervalSeconds: 30, sessionTimeoutSeconds: 600, dataDir, habitatIds: [habitatId],
  });
  apiClient.setDaemonToken(registration.daemonToken);
  const events: string[] = [];
  const completed: string[] = [];
  const manager = new SessionManager({
    sessionUpdater: apiClient,
    apiUrl,
    dataDir,
    sessionTimeoutSeconds: 600,
    onSessionComplete: (session: { id: string; status: string }) => completed.push(`${session.id} ${session.status}`),
    ...(options.terminalIntents
      ? {
          terminalIntents: {
            ...options.terminalIntents,
            onEvent: (event: { level: string; message: string }) => events.push(`${event.level}: ${event.message}`),
          },
        }
      : {}),
  });
  return {
    agents: registration.agents,
    daemonId: registration.daemonId,
    daemonToken: registration.daemonToken,
    habitatId,
    columnId,
    dataDir,
    exitMarker,
    adapterPath,
    proxy,
    events,
    completed,
    manager,
    apiClient,
    heartbeat: createHttpHeartbeatStrategy(apiClient),
  };
}

async function tearDown(fixture: Fixture) {
  await fixture.manager.shutdownAll();
  await fixture.proxy.close();
}

function seedTask(fixture: Fixture, title: string): string {
  const mission = missionRepo.createMission({ habitatId: fixture.habitatId, columnId: fixture.columnId, title, createdBy: "fixture" });
  return taskRepo.createTask({ missionId: mission.id, title, createdBy: "fixture" }).id;
}

const sessionRow = (sessionId: string) =>
  getDb().select().from(daemonSessions).where(eq(daemonSessions.id, sessionId)).get();

function eventsFor(taskId: string, action?: EventAction) {
  return getDb().select().from(taskEvents)
    .where(action ? and(eq(taskEvents.taskId, taskId), eq(taskEvents.action, action)) : eq(taskEvents.taskId, taskId)).all();
}

const receiptsFor = (taskId: string) =>
  getDb().select().from(effectReceipts).where(eq(effectReceipts.taskId, taskId)).all();

const retained = (fixture: Fixture) => readFileSync(join(fixture.dataDir, OUTCOME_FILE), "utf8");

async function waitFor<T>(read: () => T, accepts: (value: T) => boolean, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (accepts(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs}ms; last value ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Claims through the authenticated route, starts the Task and launches the fixture worker, which then waits for its exit marker. */
async function startWorker(fixture: Fixture, agent: Agent) {
  seedTask(fixture, `task for ${agent.type}`);
  const claim = await fixture.apiClient.claimNext(agent.id, fixture.habitatId);
  if (!claim?.daemonSessionId) throw new Error("fixture claim was refused");
  const taskId = claim.task.id;
  const session = await fixture.manager.startSession(claim, agent.id, agent.apiKey, agent.type, fixture.adapterPath, claim.daemonSessionId);
  await waitFor(() => sessionRow(session.id)?.status, (status) => status === "running", 5_000);
  taskStateMachine.startTask(taskId, agent.id);
  return { taskId, sessionId: session.id, token: taskRepo.getTaskById(taskId)!.executionToken! };
}

/** Lets the worker exit and waits until the daemon has tried to deliver its outcome. */
async function finishWorker(fixture: Fixture) {
  writeFileSync(fixture.exitMarker, "");
  await waitFor(() => fixture.completed.length, (count) => count > 0, 5_000);
}

async function runWorker(fixture: Fixture, agent: Agent) {
  const started = await startWorker(fixture, agent);
  await finishWorker(fixture);
  return started;
}

async function claimStatus(fixture: Fixture, agent: Agent): Promise<number> {
  const response = await fetch(`${baseUrl}/api/v1/daemon/tasks/claim-next`, {
    method: "POST",
    headers: { "X-Daemon-Token": fixture.daemonToken, "Content-Type": "application/json" },
    body: JSON.stringify({ agentId: agent.id, habitatId: fixture.habitatId }),
  });
  await response.arrayBuffer();
  return response.status;
}

async function heartbeatStatus(fixture: Fixture): Promise<number> {
  try {
    await fixture.heartbeat.sendHeartbeat("", fixture.agents, fixture.manager.activeSessions);
    return 200;
  } catch (error) {
    return Number(/Heartbeat failed \((\d+)\)/.exec(String(error))?.[1] ?? 0);
  }
}

describe("standalone daemon terminal outcome", () => {
  it("retries a terminal update rejected before receipt while the daemon keeps running", async () => {
    const fixture = await standUpDaemon("terminal-rejected", { terminalIntents: { retryIntervalMs: 100 } });
    try {
      const [worker, idle] = fixture.agents as Agent[];
      fixture.proxy.arm("reject");
      const { taskId, sessionId } = await runWorker(fixture, worker!);
      seedTask(fixture, "next task for the idle agent");

      // The rejected write left the daemon with no local work and nothing to heartbeat about.
      expect(fixture.completed).toEqual([`${sessionId} completed`]);
      expect(fixture.proxy.faults).toEqual(["completed:reject"]);
      expect(fixture.manager.activeSessions).toEqual([]);
      // Give the daemon time to deliver what it still owes. A daemon that forgot the outcome never gets there.
      await waitFor(() => sessionRow(sessionId)?.status, (status) => status === "completed", 5_000).catch(() => {});
      const row = sessionRow(sessionId)!;
      const task = taskRepo.getTaskById(taskId);
      const claim = await claimStatus(fixture, idle!);
      const heartbeat = await heartbeatStatus(fixture);
      expect({ session: row.status, task: task?.status, localActive: fixture.manager.activeCount, claim, heartbeat }).toEqual({
        session: "completed",
        task: "pending",
        localActive: 0,
        claim: 200,
        heartbeat: 200,
      });
      expect(task).toMatchObject({ executionToken: null });
      // The retry carried the retained progress, with its secrets removed.
      expect(row.lastProgress).toMatch(/^working; key=\[REDACTED\]; token=\[REDACTED\]/);
      expect(row.endedAt).not.toBeNull();
      expect(eventsFor(taskId, "released").map((event) => (event.metadata as { reason: string }).reason))
        .toEqual(["daemon_session_completed_no_submit"]);
      expect(eventsFor(taskId, "failed")).toEqual([]);
      expect(JSON.parse(retained(fixture))).toEqual([]);
    } finally {
      await tearDown(fixture);
    }
  }, 30_000);

  it("settles nothing from a healthy heartbeat alone when no outcome was retained", async () => {
    // No retained-outcome option: the daemon forgets the outcome exactly as before this change.
    const fixture = await standUpDaemon("terminal-heartbeat-only");
    try {
      const [worker, idle] = fixture.agents as Agent[];
      fixture.proxy.arm("reject");
      const { taskId, sessionId } = await runWorker(fixture, worker!);
      seedTask(fixture, "next task for the idle agent");

      await new Promise((resolve) => setTimeout(resolve, 300));
      const heartbeat = await heartbeatStatus(fixture);
      // A fresh daemon heartbeat spares its active rows in the recovery sweep.
      sweepDaemonSessionOutcomes();

      expect({ session: sessionRow(sessionId)!.status, localActive: fixture.manager.activeCount, claim: await claimStatus(fixture, idle!), heartbeat }).toEqual({
        session: "running",
        localActive: 0,
        claim: 204,
        heartbeat: 200,
      });
      expect(taskRepo.getTaskById(taskId)?.status).toBe("in_progress");
    } finally {
      await tearDown(fixture);
    }
  }, 30_000);

  it("counts a commit whose acknowledgement was lost as delivered and writes nothing twice", async () => {
    const fixture = await standUpDaemon("terminal-lost-ack", { terminalIntents: { retryIntervalMs: 1_000 } });
    try {
      const [worker, idle] = fixture.agents as Agent[];
      fixture.proxy.arm("lose-ack");
      const { taskId, sessionId } = await runWorker(fixture, worker!);

      // The API committed; the daemon only saw the connection drop.
      expect(fixture.proxy.faults).toEqual(["completed:lose-ack"]);
      const committed = sessionRow(sessionId)!;
      expect(committed.status).toBe("completed");
      const receipts = receiptsFor(taskId).length;
      const events = eventsFor(taskId).length;
      seedTask(fixture, "next task for the idle agent");

      // The retry meets a terminal row: acknowledged, and the accepted record is not written again.
      await waitFor(() => retained(fixture), (text) => text === "[]", 5_000);
      expect(sessionRow(sessionId)).toEqual(committed);
      expect(receiptsFor(taskId)).toHaveLength(receipts);
      expect(eventsFor(taskId)).toHaveLength(events);
      expect(eventsFor(taskId, "released").map((event) => (event.metadata as { reason: string }).reason))
        .toEqual(["daemon_session_completed_no_submit"]);
      expect(eventsFor(taskId, "failed")).toEqual([]);
      expect(await claimStatus(fixture, idle!)).toBe(200);
    } finally {
      await tearDown(fixture);
    }
  }, 30_000);

  it("settles its session on the first attempt when the worker printed more than the API accepts", async () => {
    const fixture = await standUpDaemon("terminal-over-long", {
      terminalIntents: { retryIntervalMs: 100 },
      workerLine: '"x".repeat(10_001) + " key=" + process.env.ORCY_API_KEY',
    });
    try {
      const [worker, idle] = fixture.agents as Agent[];
      const { taskId, sessionId } = await runWorker(fixture, worker!);
      seedTask(fixture, "next task for the idle agent");

      // The first write is already within the API's bound, so nothing is left to retry.
      await waitFor(() => fixture.proxy.answers, (answers) => answers.length >= 1, 5_000);
      expect(fixture.proxy.answers).toEqual(["completed:200"]);
      expect(fixture.proxy.requests).toHaveLength(1);
      expect(sessionRow(sessionId)).toMatchObject({ status: "completed" });
      expect(sessionRow(sessionId)!.lastProgress).toHaveLength(10_000);
      expect(taskRepo.getTaskById(taskId)).toMatchObject({ status: "pending", executionToken: null });
      expect(await claimStatus(fixture, idle!)).toBe(200);
      expect(fixture.events).toEqual([]);
      expect(JSON.parse(retained(fixture))).toEqual([]);
    } finally {
      await tearDown(fixture);
    }
  }, 30_000);

  it.each([
    ["echoes its execution token", undefined],
    ["prints more than 10,000 characters", '"x".repeat(10_001) + " key=" + process.env.ORCY_API_KEY'],
  ])("sends on the first attempt the same progress it records when the worker %s", async (_case, workerLine) => {
    const fixture = await standUpDaemon(`terminal-first-send-${workerLine === undefined ? "token" : "long"}`, {
      terminalIntents: NO_RETRY_SOON,
      workerLine,
    });
    try {
      const [worker] = fixture.agents as Agent[];
      // The API takes the first write but its acknowledgement is lost, so the record stays to be compared with it.
      fixture.proxy.arm("lose-ack");
      const { token, sessionId } = await runWorker(fixture, worker!);

      const first = fixture.proxy.requests[0]!;
      const recorded = JSON.parse(retained(fixture))[0] as { lastProgress?: string | null };
      expect(first.lastProgress).toBe(recorded.lastProgress);
      for (const secret of [worker!.apiKey, token]) {
        expect(JSON.stringify(first.lastProgress)).not.toContain(secret);
      }
      expect(String(first.lastProgress).length).toBeLessThanOrEqual(10_000);
      expect(sessionRow(sessionId)!.lastProgress).toBe(recorded.lastProgress);

      // The replay of that record is the same text again.
      expect(await fixture.manager.replayTerminalIntents()).toEqual([]);
      expect(fixture.proxy.requests[1]!.lastProgress).toBe(recorded.lastProgress);
    } finally {
      await tearDown(fixture);
    }
  }, 30_000);

  it("releases claim capacity once, not twice, across a lost acknowledgement and its retry", async () => {
    const fixture = await standUpDaemon("terminal-capacity-once", { terminalIntents: { retryIntervalMs: 1_000 } });
    try {
      const [worker, idle] = fixture.agents as Agent[];
      fixture.proxy.arm("lose-ack");
      const { taskId } = await runWorker(fixture, worker!);
      seedTask(fixture, "next task for the idle agent");
      seedTask(fixture, "another task for the worker");
      const activeSessions = async () => {
        const response = await fetch(`${baseUrl}/api/v1/daemon/sessions`, {
          headers: { "X-Daemon-Token": fixture.daemonToken },
        });
        return ((await response.json()) as { sessions: unknown[] }).sessions.length;
      };

      // The accepted write released the Task and freed the slot once.
      expect(await activeSessions()).toBe(0);
      expect(eventsFor(taskId, "released")).toHaveLength(1);

      // The retry delivered nothing new: still one slot, one release.
      await waitFor(() => retained(fixture), (text) => text === "[]", 5_000);
      expect(await activeSessions()).toBe(0);
      expect(eventsFor(taskId, "released")).toHaveLength(1);
      expect(eventsFor(taskId, "failed")).toEqual([]);

      expect(await claimStatus(fixture, idle!)).toBe(200);
      expect(await activeSessions()).toBe(1);
      expect(await claimStatus(fixture, worker!)).toBe(204);
    } finally {
      await tearDown(fixture);
    }
  }, 30_000);

  it("keeps a terminal result the API already accepted from another writer", async () => {
    const fixture = await standUpDaemon("terminal-earlier-result", { terminalIntents: NO_RETRY_SOON });
    try {
      const [worker] = fixture.agents as Agent[];
      fixture.proxy.arm("reject");
      const { taskId, sessionId } = await runWorker(fixture, worker!);

      // The daemon goes silent past the ghost sweep's ten minutes: the sweep settles the session itself.
      getDb().update(daemonInstances)
        .set({ lastHeartbeatAt: new Date(Date.now() - 11 * 60_000).toISOString() })
        .where(eq(daemonInstances.id, fixture.daemonId)).run();
      sweepDaemonSessionOutcomes();
      const accepted = sessionRow(sessionId)!;
      expect(accepted).toMatchObject({ status: "lost", lastProgress: "Recovered: daemon heartbeat lost (ghost sweep)" });
      expect(taskRepo.getTaskById(taskId)?.status).toBe("failed");
      const events = eventsFor(taskId).length;

      expect(await fixture.manager.replayTerminalIntents()).toEqual([]);

      expect(sessionRow(sessionId)).toEqual(accepted);
      expect(eventsFor(taskId)).toHaveLength(events);
      expect(taskRepo.getTaskById(taskId)?.status).toBe("failed");
      expect(JSON.parse(retained(fixture))).toEqual([]);
      expect(fixture.events.join("\n")).toMatch(/lost/);
    } finally {
      await tearDown(fixture);
    }
  }, 30_000);

  it("reports when the API had already ended the session before the worker exited", async () => {
    const fixture = await standUpDaemon("terminal-ended-earlier", { terminalIntents: NO_RETRY_SOON });
    try {
      const [worker] = fixture.agents as Agent[];
      const { taskId, sessionId } = await startWorker(fixture, worker!);

      // The daemon goes silent past the ghost sweep's ten minutes while its worker still runs: the sweep ends the session itself.
      getDb().update(daemonInstances)
        .set({ lastHeartbeatAt: new Date(Date.now() - 11 * 60_000).toISOString() })
        .where(eq(daemonInstances.id, fixture.daemonId)).run();
      sweepDaemonSessionOutcomes();
      const accepted = sessionRow(sessionId)!;
      expect(accepted.status).toBe("lost");

      // The first attempt meets that row: the earlier result is kept and the daemon says so.
      await finishWorker(fixture);
      expect(fixture.completed).toEqual([`${sessionId} completed`]);
      expect(sessionRow(sessionId)).toEqual(accepted);
      expect(taskRepo.getTaskById(taskId)?.status).toBe("failed");
      expect(eventsFor(taskId, "failed")).toHaveLength(1);
      expect(fixture.events).toEqual([
        `warn: Session outcome not applied: session ${sessionId} (task ${taskId}) already ended lost on the API, so the recorded completed was dropped.`,
      ]);
      expect(JSON.parse(retained(fixture))).toEqual([]);
    } finally {
      await tearDown(fixture);
    }
  }, 30_000);

  it("leaves a newer execution epoch unchanged", async () => {
    const fixture = await standUpDaemon("terminal-newer-epoch", { terminalIntents: NO_RETRY_SOON });
    try {
      const [worker] = fixture.agents as Agent[];
      fixture.proxy.arm("reject");
      const { taskId, sessionId, token } = await runWorker(fixture, worker!);

      // A successor takes the Task under a new epoch while the outcome is still owed.
      expect(taskStateMachine.releaseTask(taskId, "fixture_reassign", token)?.status).toBe("pending");
      const { agent: successor } = agentRepo.createAgent({ name: "successor", type: "claude-code", domain: "fullstack", capabilities: [] });
      expect(taskStateMachine.claimTask(taskId, successor.id).success).toBe(true);
      const nextToken = taskRepo.getTaskById(taskId)!.executionToken!;
      expect(nextToken).not.toBe(token);
      taskStateMachine.startTask(taskId, successor.id);
      const events = eventsFor(taskId).length;

      expect(await fixture.manager.replayTerminalIntents()).toEqual([]);

      expect(sessionRow(sessionId)?.status).toBe("completed");
      expect(taskRepo.getTaskById(taskId)).toMatchObject({ status: "in_progress", executionToken: nextToken, assignedAgentId: successor.id });
      expect(eventsFor(taskId)).toHaveLength(events);
    } finally {
      await tearDown(fixture);
    }
  }, 30_000);

  it("keeps the agent key, daemon token and execution token out of the retained file's bytes", async () => {
    const fixture = await standUpDaemon("terminal-no-credential", { terminalIntents: NO_RETRY_SOON });
    try {
      const [worker] = fixture.agents as Agent[];
      fixture.proxy.arm("reject");
      const { token } = await runWorker(fixture, worker!);

      // The worker did echo every secret it was given into its progress line.
      const printed = readFileSync(`${fixture.exitMarker}.printed`, "utf8");
      for (const secret of [worker!.apiKey, token]) expect(printed).toContain(secret);

      const bytes = readFileSync(join(fixture.dataDir, OUTCOME_FILE));
      for (const secret of [worker!.apiKey, fixture.daemonToken, token]) {
        expect(bytes.includes(Buffer.from(secret)), `file holds ${secret.slice(0, 8)}`).toBe(false);
      }
      expect(JSON.parse(bytes.toString("utf8")).map((intent: object) => Object.keys(intent).sort())).toEqual([
        ["lastProgress", "recordedAt", "sessionId", "status", "taskId"],
      ]);
    } finally {
      await tearDown(fixture);
    }
  }, 30_000);

  it("keeps the outcome and names the session while the replay is refused", async () => {
    const fixture = await standUpDaemon("terminal-refused", { terminalIntents: NO_RETRY_SOON });
    try {
      const [worker] = fixture.agents as Agent[];
      fixture.proxy.arm("reject", 5);
      const { taskId, sessionId } = await runWorker(fixture, worker!);

      expect(await fixture.manager.replayTerminalIntents()).toEqual([sessionId]);
      expect(sessionRow(sessionId)?.status).toBe("running");
      expect(JSON.parse(retained(fixture)).map((intent: { sessionId: string }) => intent.sessionId)).toEqual([sessionId]);
      expect(taskRepo.getTaskById(taskId)?.status).toBe("in_progress");
    } finally {
      await tearDown(fixture);
    }
  }, 30_000);

  it("drops the outcome as unresolved once the API no longer has the session", async () => {
    const fixture = await standUpDaemon("terminal-gone", { terminalIntents: NO_RETRY_SOON });
    try {
      const [worker] = fixture.agents as Agent[];
      fixture.proxy.arm("reject");
      const { taskId, sessionId } = await runWorker(fixture, worker!);

      // Deleting the Task removes its session rows.
      getDb().delete(tasks).where(eq(tasks.id, taskId)).run();
      expect(sessionRow(sessionId)).toBeUndefined();

      expect(await fixture.manager.replayTerminalIntents()).toEqual([]);
      expect(JSON.parse(retained(fixture))).toEqual([]);
      expect(fixture.events.join("\n")).toMatch(/unresolved/);
      expect(fixture.events.join("\n")).toContain(sessionId);
    } finally {
      await tearDown(fixture);
    }
  }, 30_000);
});
