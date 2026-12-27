import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { fork } from "node:child_process";
import jwt from "jsonwebtoken";
import Database from "better-sqlite3";
import { eq, sql } from "drizzle-orm";

const wiring = vi.hoisted(() => ({ shutdownAll: vi.fn(async () => {}), release: vi.fn(), detect: vi.fn(() => [] as Array<{ type: "claude-code"; path: string }>), onPoll: vi.fn(), sessions: [] as Array<{ id: string; agentId: string }> }));
vi.mock("../daemon-wiring.js", () => ({
  getSessionManager: () => ({ get activeSessions() { wiring.onPoll(); return wiring.sessions; }, startTimeoutCheck() {}, shutdownAll: wiring.shutdownAll }),
  getClaimStrategy: () => ({}), releaseSessionManager: wiring.release, detectClisOnHost: wiring.detect,
}));

import { initDb, closeDb, getDb } from "../db/index.js";
import { useCompiledApi } from "./compiledApiFixture.js";
import { openNativeTestDb, type NativeTestDbHandle } from "./helpers/nativeTestDb.js";
import { buildIsolatedWorkerEnv, stopOwnedWorkers, trackWorkerExit, waitForWorkerMessage, type TrackedWorker } from "./helpers/isolatedWorker.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import * as repo from "../repositories/daemon.js";
import { createDaemonSessionWithClient } from "../repositories/daemonSession.js";
import * as agentRepo from "../repositories/agent.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as engine from "../services/daemonEngine.js";
import * as taskStateMachine from "../repositories/taskStateMachine.js";
import { daemonSessions, effectReceipts, taskEvents, tasks } from "../db/schema/index.js";

const compiledApi = useCompiledApi();
let app: HttpRuntimeHandle | undefined;
let dbHandle: NativeTestDbHandle | undefined;
let releasePending: (() => void) | undefined;
let dir = "";
let dbPath = "";
const liveReaders: TrackedWorker[] = [];
const secret = "durable-stop-synthetic-test-secret";
const SYNTHETIC_READER_ENV = {
  SLACK_SIGNING_SECRET: "synthetic-slack",
  DISCORD_PUBLIC_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  ORCY_REGISTRATION_TOKEN: "synthetic-registration",
};
const priorEnv = Object.fromEntries(["SLACK_SIGNING_SECRET", "DISCORD_PUBLIC_KEY", "ORCY_REGISTRATION_TOKEN", "HOST"].map((key) => [key, process.env[key]]));

async function independentApi(path: string, id: string, mode?: "start"): Promise<unknown> {
  const child = fork(
    join(import.meta.dirname, "fixtures", "daemon-stop-reader.mjs"),
    [compiledApi.distDir, path, id, ...(mode ? [mode] : [])],
    {
      execArgv: [],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: buildIsolatedWorkerEnv(dir, path, { extra: SYNTHETIC_READER_ENV }),
    },
  );
  const label = `daemon-stop-reader${mode ? `:${mode}` : ""}`;
  const tracked = trackWorkerExit(child, label);
  liveReaders.push(tracked);
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length < 4096) stderr += chunk.toString("utf8").slice(0, 4096 - stderr.length);
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const childResult = waitForWorkerMessage(child, label, (msg) => msg, 30_000);
    const childExit = tracked.exited.then(() => {
      if (child.exitCode !== 0) {
        throw new Error(`${label} exited ${child.exitCode ?? child.signalCode}${stderr ? `: ${stderr}` : ""}`);
      }
    });
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error(`${label} timed out${stderr ? `: ${stderr}` : ""}`)), 30_000);
    });
    const [message] = await Promise.race([Promise.all([childResult, childExit]), deadline]);
    return message;
  } catch (error) {
    const withStderr = stderr && !String(error).includes(stderr) ? new Error(`${String(error)}: ${stderr}`, { cause: error }) : error;
    try {
      await stopOwnedWorkers([tracked]);
    } catch (stopError) {
      throw new AggregateError([withStderr, stopError], "reader failed and did not confirm exit", { cause: stopError });
    }
    throw withStderr;
  } finally {
    clearTimeout(timeout);
  }
}

beforeEach(async () => {
  wiring.shutdownAll.mockReset().mockResolvedValue(undefined);
  wiring.release.mockClear();
  wiring.detect.mockReset().mockReturnValue([]);
  wiring.onPoll.mockReset();
  wiring.sessions = [];
  dbHandle = await openNativeTestDb({ foreignKeys: true });
  dir = dbHandle.tempDir;
  dbPath = dbHandle.dbFile;
});

afterEach(async () => {
  releasePending?.();
  releasePending = undefined;
  vi.restoreAllMocks();
  let readersStopped = true;
  let stopError: unknown;
  const readers = liveReaders.splice(0);
  if (readers.length > 0) {
    try {
      await stopOwnedWorkers(readers);
    } catch (error) {
      readersStopped = false;
      stopError = new Error(`Refusing to delete ${dir}: ${String(error)}`, { cause: error });
    }
  }
  try {
    await engine.shutdownAll();
    await app?.close();
  } finally {
    app = undefined;
    if (readersStopped && dbHandle) await dbHandle.close();
    else closeDb();
    dbHandle = undefined;
    dir = "";
    dbPath = "";
    vi.useRealTimers();
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  if (stopError) throw stopError;
});

it("keeps a failed final offline write indeterminate across reopening, then honors a same-tick heartbeat", async () => {
  process.env.SLACK_SIGNING_SECRET = "synthetic-slack";
  process.env.DISCORD_PUBLIC_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.ORCY_REGISTRATION_TOKEN = "synthetic-registration";
  delete process.env.HOST;
  const path = dbPath;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-28T00:00:00.000Z"));
  setJwtSecret(secret);
  const auth = { authorization: `Bearer ${jwt.sign({ sub: "admin", username: "admin", role: "admin" }, secret, { issuer: "orcy" })}` };
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  const daemon = repo.createDaemon({ name: "durable", hostname: "test", maxConcurrent: 1, daemonVersion: "in-process", plainToken: "synthetic-daemon" });
  const external = repo.createDaemon({ name: "external", hostname: "test", maxConcurrent: 1, daemonVersion: "cli", plainToken: "external-daemon" });
  engine.start(daemon.id);
  const agent = agentRepo.createAgent({ name: "registered-agent", type: "claude-code", domain: "fullstack", capabilities: [] });
  repo.createDaemonAgent({ daemonId: daemon.id, agentId: agent.agent.id, cliType: "claude-code", cliVersion: null, cliPath: "/synthetic" });
  const habitat = habitatRepo.createHabitat({ name: "Synthetic habitat" });
  const column = columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
  const mission = missionRepo.createMission({ habitatId: habitat.id, columnId: column.id, title: "Synthetic mission", createdBy: "admin" });
  const task = taskRepo.createTask({ missionId: mission.id, title: "Synthetic task", createdBy: "admin" });
  const session = repo.createDaemonSession({ daemonId: daemon.id, agentId: agent.agent.id, taskId: task.id, habitatId: habitat.id, workdir: "/synthetic" });
  expect(session.status).toBe("starting");
  expect((await app.inject({ method: "POST", url: "/api/daemon/heartbeat", headers: { "x-daemon-token": "external-daemon" }, payload: {} })).statusCode).toBe(200);
  expect((await app.inject({ method: "GET", url: "/api/daemons" })).statusCode).toBe(401);
  const viewer = { authorization: `Bearer ${jwt.sign({ sub: "viewer", username: "viewer", role: "viewer" }, secret, { issuer: "orcy" })}` };
  expect((await app.inject({ method: "GET", url: "/api/daemons", headers: viewer })).statusCode).toBe(403);
  getDb().run(sql.raw("CREATE TRIGGER fail_intent BEFORE UPDATE OF stop_intent ON daemon_instances WHEN NEW.stop_intent IS NOT NULL BEGIN SELECT RAISE(FAIL, 'synthetic intent failure'); END"));
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.id}/stop`, headers: auth })).statusCode).toBe(500);
  expect(engine.isRunning(daemon.id)).toBe(true);
  expect(wiring.shutdownAll).not.toHaveBeenCalled();
  expect((await app.inject({ method: "GET", url: `/api/daemons/${daemon.id}`, headers: auth })).json().daemon.status).toBe("online");
  getDb().run(sql.raw("DROP TRIGGER fail_intent"));
  let finish!: () => void;
  wiring.shutdownAll.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; releasePending = resolve; }));
  getDb().run(sql.raw("CREATE TRIGGER fail_offline BEFORE UPDATE OF status ON daemon_instances WHEN NEW.status = 'offline' BEGIN SELECT RAISE(FAIL, 'synthetic offline failure'); END"));
  const stopping = app.inject({ method: "POST", url: `/api/daemons/${daemon.id}/stop`, headers: auth }).then((response) => response);
  await vi.waitFor(() => expect(finish).toBeDefined());
  const independentReader = new Database(path, { readonly: true });
  const persisted = independentReader.prepare("SELECT stop_intent FROM daemon_instances WHERE id = ?").get(daemon.id) as { stop_intent: string | null };
  expect(persisted.stop_intent).toBeTruthy();
  independentReader.close();
  expect((await app.inject({ method: "GET", url: `/api/daemons/${daemon.id}`, headers: auth })).json().daemon.status).toBe("unknown");
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.id}/start`, headers: auth })).statusCode).toBe(409);
  expect(await independentApi(path, daemon.id)).toEqual({ list: "unknown", detail: "unknown", retryStatus: 409 });
  expect(repo.getDaemonById(daemon.id)?.stopIntent).toBe(persisted.stop_intent);
  expect(repo.getSessionById(session.id)?.status).toBe("starting");
  finish();
  releasePending = undefined;
  expect((await stopping).statusCode).toBe(500);
  expect(wiring.shutdownAll).toHaveBeenCalledOnce();
  const list = await app.inject({ method: "GET", url: "/api/daemons", headers: auth });
  const detail = await app.inject({ method: "GET", url: `/api/daemons/${daemon.id}`, headers: auth });
  expect(list.statusCode).toBe(200);
  expect(detail.statusCode).toBe(200);
  expect(list.json().daemons.find((d: any) => d.id === daemon.id).status).toBe("unknown");
  expect(list.json().daemons.find((d: any) => d.id === external.id).status).toBe("online");
  expect(detail.json().daemon.status).toBe("unknown");
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.id}/start`, headers: viewer })).statusCode).toBe(403);
  expect(repo.getSessionById(session.id)?.status).toBe("starting");
  expect(await independentApi(path, daemon.id)).toEqual({ list: "unknown", detail: "unknown", retryStatus: 409 });
  expect(await independentApi(path, daemon.id, "start")).toEqual({
    startStatus: 409,
    detail: "unknown",
    error: "In-process daemon credentials are only available immediately after UI registration. Register a new UI daemon or use the standalone CLI daemon for persisted credentials.",
  });
  expect(repo.getSessionById(session.id)?.status).toBe("starting");
  expect(repo.getDaemonById(daemon.id)?.stopIntent).toBeTruthy();
  const replacement = engine.register("replacement", []);
  expect(replacement.daemonId).not.toBe(daemon.id);
  expect(repo.getDaemonById(daemon.id)?.stopIntent).toBeTruthy();
  expect(repo.getSessionById(session.id)?.status).toBe("starting");
  await app.close();
  app = undefined;
  closeDb();
  await initDb(path);
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  const reopened = await app.inject({ method: "GET", url: `/api/daemons/${daemon.id}`, headers: auth });
  expect(reopened.json().daemon.status).toBe("unknown");
  expect((await app.inject({ method: "POST", url: "/api/daemon/heartbeat", headers: { "x-daemon-token": "synthetic-daemon" }, payload: {} })).statusCode).toBe(200);
  expect((await app.inject({ method: "GET", url: `/api/daemons/${daemon.id}`, headers: auth })).json().daemon.status).toBe("online");
}, 120_000);


it("does not let an older completion overwrite an independently committed same-tick heartbeat", async () => {
  process.env.SLACK_SIGNING_SECRET = "synthetic-slack";
  process.env.DISCORD_PUBLIC_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.ORCY_REGISTRATION_TOKEN = "synthetic-registration";
  delete process.env.HOST;
  const path = dbPath;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-28T00:00:00.000Z"));
  setJwtSecret(secret);
  const auth = { authorization: `Bearer ${jwt.sign({ sub: "admin", username: "admin", role: "admin" }, secret, { issuer: "orcy" })}` };
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  const daemon = repo.createDaemon({ name: "race", hostname: "test", maxConcurrent: 1, daemonVersion: "in-process", plainToken: "race-token" });
  engine.start(daemon.id);
  const before = repo.getDaemonById(daemon.id)!.lastHeartbeatAt;
  let finish!: () => void;
  wiring.shutdownAll.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; releasePending = resolve; }));
  const stopping = app.inject({ method: "POST", url: `/api/daemons/${daemon.id}/stop`, headers: auth }).then((response) => response);
  await vi.waitFor(() => expect(finish).toBeDefined());
  const independentWriter = new Database(path);
  independentWriter.prepare("UPDATE daemon_instances SET status = 'online', stop_intent = NULL, last_heartbeat_at = ?, updated_at = ? WHERE id = ?").run(before, before, daemon.id);
  independentWriter.close();
  expect((await app.inject({ method: "GET", url: `/api/daemons/${daemon.id}`, headers: auth })).json().daemon.status).toBe("online");
  finish();
  releasePending = undefined;
  expect((await stopping).statusCode).toBe(200);
  expect(repo.getDaemonById(daemon.id)).toMatchObject({ status: "online", stopIntent: null, lastHeartbeatAt: before });
  expect((await app.inject({ method: "GET", url: `/api/daemons/${daemon.id}`, headers: auth })).json().daemon.status).toBe("online");

  const restarted = repo.createDaemon({ name: "restart-race", hostname: "test", maxConcurrent: 1, daemonVersion: "in-process", plainToken: "restart-token" });
  engine.start(restarted.id);
  let finishRestart!: () => void;
  wiring.shutdownAll.mockImplementationOnce(() => new Promise<void>((resolve) => { finishRestart = resolve; releasePending = resolve; }));
  const oldStop = app.inject({ method: "POST", url: `/api/daemons/${restarted.id}/stop`, headers: auth }).then((response) => response);
  await vi.waitFor(() => expect(finishRestart).toBeDefined());
  expect(await independentApi(path, restarted.id, "start")).toEqual({ startStatus: 200, detail: "online" });
  expect(repo.getDaemonById(restarted.id)).toMatchObject({ stopIntent: null, lastHeartbeatAt: before });
  finishRestart();
  releasePending = undefined;
  expect((await oldStop).statusCode).toBe(200);
  expect(repo.getDaemonById(restarted.id)).toMatchObject({ status: "online", stopIntent: null, lastHeartbeatAt: before });
}, 120_000);

it("keeps legacy-schema reads and heartbeats available but refuses Stop before draining", async () => {
  process.env.SLACK_SIGNING_SECRET = "synthetic-slack";
  process.env.DISCORD_PUBLIC_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.ORCY_REGISTRATION_TOKEN = "synthetic-registration";
  delete process.env.HOST;
  getDb().run(sql.raw("ALTER TABLE daemon_instances DROP COLUMN stop_intent"));
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date("2026-11-28T00:00:00.000Z"));
  setJwtSecret(secret);
  const auth = { authorization: `Bearer ${jwt.sign({ sub: "admin", username: "admin", role: "admin" }, secret, { issuer: "orcy" })}` };
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  wiring.sessions = [{ id: "synthetic-active-session", agentId: "synthetic-agent" }];
  const daemon = repo.createDaemon({ name: "legacy", hostname: "test", maxConcurrent: 1, daemonVersion: "in-process", plainToken: "legacy-token" });
  engine.start(daemon.id);
  const running = engine.getRunningDaemon(daemon.id)!;
  const pollTimer = running.pollTimer;
  const heartbeatTimer = running.heartbeatTimer;
  const heartbeat = await app.inject({ method: "POST", url: "/api/daemon/heartbeat", headers: { "x-daemon-token": "legacy-token" }, payload: {} });
  expect(heartbeat.statusCode).toBe(200);
  expect((await app.inject({ method: "GET", url: `/api/daemons/${daemon.id}`, headers: auth })).json().daemon.status).toBe("online");
  const stop = await app.inject({ method: "POST", url: `/api/daemons/${daemon.id}/stop`, headers: auth });
  expect(stop.statusCode).toBe(503);
  expect(stop.json().error).toContain("migration");
  expect(wiring.shutdownAll).not.toHaveBeenCalled();
  expect(engine.getRunningDaemon(daemon.id)).toBe(running);
  expect(running.sessionManager.activeSessions).toEqual([{ id: "synthetic-active-session", agentId: "synthetic-agent" }]);
  expect(running.pollTimer).toBe(pollTimer);
  expect(running.heartbeatTimer).toBe(heartbeatTimer);
  await vi.advanceTimersByTimeAsync(30000);
  expect(repo.getDaemonById(daemon.id)!.lastHeartbeatAt).toBe(new Date().toISOString());
  const lastHeartbeat = repo.getDaemonById(daemon.id)!.lastHeartbeatAt;
  await engine.shutdownAll();
  expect(wiring.shutdownAll).toHaveBeenCalledOnce();
  expect(wiring.release).toHaveBeenCalledWith(daemon.id);
  expect(engine.isRunning(daemon.id)).toBe(false);
  await vi.advanceTimersByTimeAsync(30000);
  expect(repo.getDaemonById(daemon.id)!.lastHeartbeatAt).toBe(lastHeartbeat);
  // No durable write was possible: the old heartbeat can still look online.
  expect((await app.inject({ method: "GET", url: `/api/daemons/${daemon.id}`, headers: auth })).json().daemon.status).toBe("online");
}, 120_000);


it("cleans only the starting daemon's old sessions and drives its Task before polling", async () => {
  const db = getDb();
  const habitat = habitatRepo.createHabitat({ name: "Valid start" });
  const column = columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
  const mission = missionRepo.createMission({ habitatId: habitat.id, columnId: column.id, title: "Mission", createdBy: "admin" });
  wiring.detect.mockReturnValue([{ type: "claude-code", path: "/synthetic" }]);

  function seedOwner(name: string) {
    const { daemonId, agents: [agent] } = engine.register(name, [habitat.id]);
    const task = taskRepo.createTask({ missionId: mission.id, title: name, createdBy: "admin" });
    expect(taskStateMachine.claimTask(task.id, agent.id).success).toBe(true);
    const started = taskStateMachine.startTask(task.id, agent.id);
    expect(started).toMatchObject({ status: "in_progress", executionToken: expect.any(String) });
    const session = createDaemonSessionWithClient(db, {
      daemonId, agentId: agent.id, taskId: task.id, habitatId: habitat.id, workdir: dir,
    }, started!.executionToken!);
    expect(repo.getSessionById(session.id)?.status).toBe("starting");
    return { daemonId, taskId: task.id, sessionId: session.id };
  }

  const restarting = seedOwner("valid-start");
  const foreign = seedOwner("other-owner");
  expect(repo.updateSessionStatus(foreign.sessionId, "running")?.status).toBe("running");

  function taskEffects(taskId: string) {
    return {
      task: db.select().from(tasks).where(eq(tasks.id, taskId)).get(),
      events: db.select().from(taskEvents).where(eq(taskEvents.taskId, taskId)).orderBy(taskEvents.id).all(),
      receipts: db.select().from(effectReceipts).where(eq(effectReceipts.taskId, taskId)).orderBy(effectReceipts.id).all(),
    };
  }

  function foreignState() {
    return {
      session: db.select().from(daemonSessions).where(eq(daemonSessions.id, foreign.sessionId)).get(),
      ...taskEffects(foreign.taskId),
    };
  }

  const foreignBefore = foreignState();
  const ownBefore = taskEffects(restarting.taskId);
  const statusesAtPoll: unknown[] = [];
  wiring.onPoll.mockImplementation(() => {
    statusesAtPoll.push({
      session: repo.getSessionById(restarting.sessionId)?.status,
      task: taskEffects(restarting.taskId).task?.status,
    });
  });

  engine.start(restarting.daemonId, dir);

  expect(repo.getSessionById(restarting.sessionId)?.status).toBe("lost");
  expect(statusesAtPoll).toEqual([{ session: "lost", task: "failed" }]);
  const ownAfter = taskEffects(restarting.taskId);
  expect(ownAfter.task?.status).toBe("failed");
  expect(ownAfter.events.filter(({ action }) => action === "failed")).toHaveLength(1);
  expect(ownAfter.receipts).toHaveLength(ownBefore.receipts.length + 5);
  expect(foreignState()).toEqual(foreignBefore);
}, 120_000);

it("retains a completed drain retry when startup fails before launch, without overwriting newer evidence", async () => {
  process.env.SLACK_SIGNING_SECRET = "synthetic-slack";
  process.env.DISCORD_PUBLIC_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.ORCY_REGISTRATION_TOKEN = "synthetic-registration";
  delete process.env.HOST;
  const path = dbPath;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-28T00:00:00.000Z"));
  setJwtSecret(secret);
  const auth = { authorization: `Bearer ${jwt.sign({ sub: "admin", username: "admin", role: "admin" }, secret, { issuer: "orcy" })}` };
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  wiring.detect.mockReturnValue([{ type: "claude-code", path: "/synthetic" }]);
  const daemon = engine.register("start-retry", []);
  engine.start(daemon.daemonId);
  getDb().run(sql.raw("CREATE TRIGGER fail_offline BEFORE UPDATE OF status ON daemon_instances WHEN NEW.status = 'offline' BEGIN SELECT RAISE(FAIL, 'synthetic offline failure'); END"));
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.daemonId}/stop`, headers: auth })).statusCode).toBe(500);
  getDb().run(sql.raw("DROP TRIGGER fail_offline"));
  const intent = repo.getDaemonById(daemon.daemonId)!.stopIntent;
  const cleanup = vi.spyOn(repo, "getActiveSessionsByDaemonId").mockImplementationOnce(() => { throw new Error("synthetic pre-launch failure"); });
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.daemonId}/start`, headers: auth })).statusCode).toBe(500);
  expect(repo.getDaemonById(daemon.daemonId)!.stopIntent).toBe(intent);
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.daemonId}/stop`, headers: auth })).statusCode).toBe(200);
  expect(repo.getDaemonById(daemon.daemonId)).toMatchObject({ status: "offline", stopIntent: null });
  expect((await app.inject({ method: "GET", url: `/api/daemons/${daemon.daemonId}`, headers: auth })).json().daemon.status).toBe("offline");
  expect((await app.inject({ method: "GET", url: "/api/daemons", headers: auth })).json().daemons.find((d: { id: string }) => d.id === daemon.daemonId).status).toBe("offline");
  expect(wiring.shutdownAll).toHaveBeenCalledTimes(1);
  cleanup.mockRestore();

  engine.start(daemon.daemonId);
  getDb().run(sql.raw("CREATE TRIGGER fail_offline BEFORE UPDATE OF status ON daemon_instances WHEN NEW.status = 'offline' BEGIN SELECT RAISE(FAIL, 'synthetic offline failure'); END"));
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.daemonId}/stop`, headers: auth })).statusCode).toBe(500);
  getDb().run(sql.raw("DROP TRIGGER fail_offline"));
  vi.spyOn(repo, "getActiveSessionsByDaemonId").mockImplementationOnce(() => {
    const writer = new Database(path);
    writer.prepare("UPDATE daemon_instances SET status = 'online', stop_intent = NULL WHERE id = ?").run(daemon.daemonId);
    writer.close();
    throw new Error("synthetic competing heartbeat");
  });
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.daemonId}/start`, headers: auth })).statusCode).toBe(500);
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.daemonId}/stop`, headers: auth })).statusCode).toBe(200);
  expect(repo.getDaemonById(daemon.daemonId)).toMatchObject({ status: "online", stopIntent: null });
  expect(wiring.shutdownAll).toHaveBeenCalledTimes(2);
  vi.restoreAllMocks();
  engine.start(daemon.daemonId);
  getDb().run(sql.raw("CREATE TRIGGER fail_offline BEFORE UPDATE OF status ON daemon_instances WHEN NEW.status = 'offline' BEGIN SELECT RAISE(FAIL, 'synthetic offline failure'); END"));
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.daemonId}/stop`, headers: auth })).statusCode).toBe(500);
  getDb().run(sql.raw("DROP TRIGGER fail_offline"));
  vi.spyOn(repo, "getActiveSessionsByDaemonId").mockImplementationOnce(() => {
    const writer = new Database(path);
    writer.prepare("UPDATE daemon_instances SET stop_intent = ? WHERE id = ?").run("newer-intent", daemon.daemonId);
    writer.close();
    throw new Error("synthetic competing intent");
  });
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.daemonId}/start`, headers: auth })).statusCode).toBe(500);
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.daemonId}/stop`, headers: auth })).statusCode).toBe(409);
  expect(repo.getDaemonById(daemon.daemonId)!.stopIntent).toBe("newer-intent");
  expect(wiring.shutdownAll).toHaveBeenCalledTimes(3);
  vi.restoreAllMocks();
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.daemonId}/start`, headers: auth })).statusCode).toBe(200);
  expect(repo.getDaemonById(daemon.daemonId)).toMatchObject({ status: "online", stopIntent: null });
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.daemonId}/stop`, headers: auth })).statusCode).toBe(200);
  expect(wiring.shutdownAll).toHaveBeenCalledTimes(4);
  engine.start(daemon.daemonId);
  getDb().run(sql.raw("CREATE TRIGGER fail_offline BEFORE UPDATE OF status ON daemon_instances WHEN NEW.status = 'offline' BEGIN SELECT RAISE(FAIL, 'synthetic offline failure'); END"));
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.daemonId}/stop`, headers: auth })).statusCode).toBe(500);
  getDb().run(sql.raw("DROP TRIGGER fail_offline"));
  const recovery = await import("../services/daemonSessionRecovery.js");
  vi.spyOn(recovery, "cleanupDaemonSessionsOnStart").mockImplementationOnce(() => { throw new Error("uncertain cleanup"); });
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.daemonId}/start`, headers: auth })).statusCode).toBe(500);
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemon.daemonId}/stop`, headers: auth })).statusCode).toBe(409);
  expect((await app.inject({ method: "GET", url: `/api/daemons/${daemon.daemonId}`, headers: auth })).json().daemon.status).toBe("unknown");
  expect(wiring.shutdownAll).toHaveBeenCalledTimes(5);
}, 120_000);
