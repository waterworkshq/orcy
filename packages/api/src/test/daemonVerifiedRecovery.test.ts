import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fork, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import jwt from "jsonwebtoken";
import Database from "better-sqlite3";
import { sql } from "drizzle-orm";
import { closeDb, getDb } from "../db/index.js";
import { useCompiledApi } from "./compiledApiFixture.js";
import { openNativeTestDb, type NativeTestDbHandle } from "./helpers/nativeTestDb.js";
import { buildIsolatedWorkerEnv, stopOwnedWorkers, trackWorkerExit, waitForWorkerMessage, type TrackedWorker } from "./helpers/isolatedWorker.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import * as repo from "../repositories/daemon.js";
import { createDaemonStopIntent } from "../services/daemonOwnerWitness.js";
import * as agentRepo from "../repositories/agent.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";

const compiledApi = useCompiledApi();
let app: HttpRuntimeHandle;
let dbHandle: NativeTestDbHandle | undefined;
let dir = "";
let path = "";
let daemonId = "";
let owner: TrackedWorker | undefined;
const liveOwners: TrackedWorker[] = [];
const secret = "verified-recovery-synthetic-test-secret";
const SYNTHETIC_READER_ENV = {
  SLACK_SIGNING_SECRET: "synthetic-slack",
  DISCORD_PUBLIC_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  ORCY_REGISTRATION_TOKEN: "synthetic-registration",
};
const priorEnv = Object.fromEntries(["SLACK_SIGNING_SECRET", "DISCORD_PUBLIC_KEY", "ORCY_REGISTRATION_TOKEN", "HOST"].map((key) => [key, process.env[key]]));
const linuxIt = process.platform === "linux" ? it : it.skip;
const token = (role: string) => `Bearer ${jwt.sign({ sub: role, username: role, role }, secret, { issuer: "orcy" })}`;
const admin = () => ({ authorization: token("admin") });

async function startOwner(mode?: "reserve" | "start" | "register" | "external") {
  if (owner) throw new Error("owner worker is already running");
  if (!mode || mode === "register" || mode === "external") getDb().run(sql.raw("CREATE TRIGGER fail_offline BEFORE UPDATE OF status ON daemon_instances WHEN NEW.status = 'offline' BEGIN SELECT RAISE(FAIL, 'synthetic final failure'); END"));
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "claude"), "#!/bin/sh\nprintf '1.0.0\\n'\n", { mode: 0o755 });
  const child = fork(
    join(import.meta.dirname, "fixtures", "daemon-recovery-owner.mjs"),
    [compiledApi.distDir, path, daemonId, ...(mode ? [mode] : [])],
    {
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: buildIsolatedWorkerEnv(dir, path, { path: `${binDir}:/usr/bin:/bin` }),
    },
  );
  const tracked = trackWorkerExit(child, "daemon-recovery-owner");
  liveOwners.push(tracked);
  owner = tracked;
  const result = await waitForWorkerMessage<any>(child, "owner fixture", (msg) => msg);
  if (!mode || mode === "register") {
    expect(result).toEqual({ type: "ready", daemonId: expect.any(String) });
    daemonId = result.daemonId;
    expect(repo.getDaemonAgentsByDaemonId(daemonId)).toHaveLength(mode === "register" ? 1 : 0);
  } else {
    expect(result).toEqual({ type: "ready" });
  }
  if (!mode || mode === "register" || mode === "external") getDb().run(sql.raw("DROP TRIGGER fail_offline"));
}
async function exitOwner() {
  const current = owner;
  if (!current) throw new Error("no owner worker to exit");
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    current.child.send("exit");
    await Promise.race([
      current.exited,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("owner did not exit after exit message")), 10_000);
      }),
    ]);
    owner = undefined;
  } catch (error) {
    await stopOwnedWorkers([current]);
    owner = undefined;
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
async function detail() { return (await app.inject({ method: "GET", url: `/api/daemons/${daemonId}`, headers: admin() })).json().daemon; }
async function recover(expectedIntent: string, headers = admin()) {
  return app.inject({ method: "POST", url: `/api/daemons/${daemonId}/recover`, headers, payload: { expectedIntent } });
}

beforeEach(async () => {
  process.env.SLACK_SIGNING_SECRET = "synthetic-slack";
  process.env.DISCORD_PUBLIC_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.ORCY_REGISTRATION_TOKEN = "synthetic-registration";
  delete process.env.HOST;
  dbHandle = await openNativeTestDb({ foreignKeys: true });
  dir = dbHandle.tempDir;
  path = dbHandle.dbFile;
  setJwtSecret(secret);
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  daemonId = repo.createDaemon({ name: "recovery", hostname: "test", maxConcurrent: 1, daemonVersion: "in-process", plainToken: "synthetic-daemon" }).id;
}, 120_000);

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  const owners = liveOwners.splice(0);
  let ownerStopped = true;
  let stopError: unknown;
  try {
    await stopOwnedWorkers(owners);
  } catch (error) {
    ownerStopped = false;
    stopError = new Error(`Refusing to delete ${dir}: ${String(error)}`, { cause: error });
  } finally {
    owner = undefined;
  }
  try {
    await app?.close();
  } finally {
    if (ownerStopped && dbHandle) await dbHandle.close();
    else closeDb();
    dbHandle = undefined;
    dir = "";
    path = "";
    for (const [key, value] of Object.entries(priorEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
  if (stopError) throw stopError;
});

linuxIt("refuses a live owner and accepts a terminated owner with no active sessions", async () => {
  const unrelated = repo.getDaemonById(daemonId)!;
  await startOwner("register");
  const before = await detail();
  expect(before.status).toBe("unknown");
  expect(before.stopIntentRef).toEqual(expect.any(String));
  const intent = repo.getDaemonById(daemonId)!.stopIntent!;
  const witness = JSON.parse(Buffer.from(intent.slice("owner-v1:".length), "base64url").toString("utf8"));
  expect(witness).toMatchObject({ pid: owner!.child.pid, nonce: before.stopIntentRef });
  expect(process.kill(owner!.child.pid!, 0)).toBe(true);
  expect((await app.inject({ method: "POST", url: `/api/daemons/${daemonId}/recover`, payload: { expectedIntent: before.stopIntentRef } })).statusCode).toBe(401);
  expect((await recover(before.stopIntentRef, { authorization: token("viewer") })).statusCode).toBe(403);
  expect((await recover(before.stopIntentRef, { authorization: token("editor") })).statusCode).toBe(403);
  expect((await recover(before.stopIntentRef)).statusCode).toBe(409);
  expect(await detail()).toMatchObject({ status: "unknown", stopIntentRef: before.stopIntentRef });
  await exitOwner();
  expect((await recover(before.stopIntentRef)).statusCode).toBe(200);
  expect((await detail()).status).toBe("offline");
  expect(repo.getDaemonById(unrelated.id)).toEqual(unrelated);
  expect((await recover(before.stopIntentRef)).statusCode).toBe(409);
}, 120_000);

it("leaves legacy ownerless intents unknown", async () => {
  repo.beginDaemonStop(daemonId, "legacy-intent");
  expect((await detail()).status).toBe("unknown");
  expect((await recover("00000000-0000-4000-8000-000000000000")).statusCode).toBe(409);
  expect((await detail()).status).toBe("unknown");
}, 120_000);

linuxIt("refuses to reconcile a terminated owner with an active null-PID session", async () => {
  await startOwner();
  const before = await detail();
  const agent = agentRepo.createAgent({ name: "active", type: "claude-code", domain: "fullstack", capabilities: [] });
  const habitat = habitatRepo.createHabitat({ name: "recovery" });
  const column = columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
  const mission = missionRepo.createMission({ habitatId: habitat.id, columnId: column.id, title: "Mission", createdBy: "admin" });
  const task = taskRepo.createTask({ missionId: mission.id, title: "Task", createdBy: "admin" });
  const session = repo.createDaemonSession({ daemonId, agentId: agent.agent.id, taskId: task.id, habitatId: habitat.id, workdir: "/synthetic" });
  expect(session).toMatchObject({ status: "starting", pid: null });
  expect((await recover(before.stopIntentRef)).statusCode).toBe(409);
  expect(repo.getSessionById(session.id)).toMatchObject({ status: "starting", pid: null });
  await exitOwner();
  expect((await recover(before.stopIntentRef)).statusCode).toBe(409);
  expect(repo.getSessionById(session.id)).toMatchObject({ status: "starting", pid: null });
  expect(await detail()).toMatchObject({ status: "unknown", stopIntentRef: before.stopIntentRef });
  getDb().run(sql`UPDATE daemon_sessions SET status = 'unrecognized' WHERE id = ${session.id}`);
  expect((await recover(before.stopIntentRef)).statusCode).toBe(409);
  expect(repo.getSessionById(session.id)?.status).toBe("unrecognized");
  getDb().run(sql`UPDATE daemon_sessions SET status = 'completed' WHERE id = ${session.id}`);
  expect((await recover(before.stopIntentRef)).statusCode).toBe(200);
  expect(repo.getSessionById(session.id)?.status).toBe("completed");
}, 120_000);


linuxIt("refuses when owner visibility or namespace is ambiguous", async () => {
  await startOwner();
  const before = await detail();
  const intent = repo.getDaemonById(daemonId)!.stopIntent!;
  const ownerPid = owner!.child.pid!;
  await exitOwner();
  const realKill = process.kill.bind(process);
  const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
    if (pid === ownerPid && signal === 0) throw Object.assign(new Error("unobservable"), { code: "EPERM" });
    return realKill(pid, signal);
  }) as typeof process.kill);
  expect((await recover(before.stopIntentRef)).statusCode).toBe(409);
  kill.mockRestore();
  const witness = JSON.parse(Buffer.from(intent.slice("owner-v1:".length), "base64url").toString("utf8"));
  for (const change of [
    { namespace: "pid:[1]" },
    { boot: "00000000-0000-0000-0000-000000000000" },
    { uid: witness.uid + 1 },
    { startTicks: "invalid" },
  ]) {
    const changed = { ...witness, ...change };
    repo.beginDaemonStop(daemonId, "owner-v1:" + Buffer.from(JSON.stringify(changed)).toString("base64url"));
    expect((await recover(before.stopIntentRef)).statusCode).toBe(409);
    expect((await detail()).status).toBe("unknown");
  }
}, 120_000);

linuxIt.each(["heartbeat", "intent"] as const)("does not overwrite a newer same-tick %s committed during owner verification", async (change) => {
  await startOwner();
  const before = await detail();
  const old = repo.getDaemonById(daemonId)!;
  const ownerPid = owner!.child.pid!;
  await exitOwner();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(old.lastHeartbeatAt!));
  const realKill = process.kill.bind(process);
  let raced = false;
  const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
    try { return realKill(pid, signal); }
    catch (error) {
      if (pid === ownerPid && (error as NodeJS.ErrnoException).code === "ESRCH" && !raced) {
        raced = true;
        const writer = new Database(path);
        try {
          if (change === "heartbeat") writer.prepare("UPDATE daemon_instances SET status = 'online', stop_intent = NULL, last_heartbeat_at = ?, updated_at = ? WHERE id = ?").run(old.lastHeartbeatAt, old.lastHeartbeatAt, daemonId);
          else writer.prepare("UPDATE daemon_instances SET stop_intent = 'newer-intent' WHERE id = ?").run(daemonId);
        } finally { writer.close(); }
      }
      throw error;
    }
  }) as typeof process.kill);
  expect((await recover(before.stopIntentRef)).statusCode).toBe(409);
  expect(raced).toBe(true);
  kill.mockRestore();
  const after = repo.getDaemonById(daemonId)!;
  if (change === "heartbeat") expect(after).toMatchObject({ status: "online", stopIntent: null, lastHeartbeatAt: old.lastHeartbeatAt });
  else expect(after.stopIntent).toBe("newer-intent");
  vi.useRealTimers();
}, 120_000);


linuxIt("refuses recovery of an old intent while a new owner is starting", async () => {
  await startOwner();
  const oldRef = (await detail()).stopIntentRef;
  await exitOwner();
  await startOwner("reserve");
  const newRef = (await detail()).stopIntentRef;
  expect(newRef).toEqual(expect.any(String));
  expect(newRef).not.toBe(oldRef);
  expect((await recover(oldRef)).statusCode).toBe(409);
  expect((await recover(newRef)).statusCode).toBe(409);
  expect(await detail()).toMatchObject({ status: "unknown", stopIntentRef: newRef });
  await exitOwner();
  expect((await recover(newRef)).statusCode).toBe(200);
  expect((await detail()).status).toBe("offline");
}, 120_000);

linuxIt("does not recover an older intent after an independent Start", async () => {
  await startOwner();
  const oldRef = (await detail()).stopIntentRef;
  await exitOwner();
  await startOwner("start");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-28T00:00:00.000Z"));
  expect((await detail()).status).toBe("online");
  expect((await recover(oldRef)).statusCode).toBe(409);
  expect((await detail()).status).toBe("online");
}, 120_000);

linuxIt("rechecks a newly committed active session inside the recovery transaction", async () => {
  await startOwner();
  const before = await detail();
  const ownerPid = owner!.child.pid!;
  await exitOwner();
  const agent = agentRepo.createAgent({ name: "late", type: "claude-code", domain: "fullstack", capabilities: [] });
  const habitat = habitatRepo.createHabitat({ name: "late" });
  const column = columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
  const mission = missionRepo.createMission({ habitatId: habitat.id, columnId: column.id, title: "Mission", createdBy: "admin" });
  const task = taskRepo.createTask({ missionId: mission.id, title: "Task", createdBy: "admin" });
  const realKill = process.kill.bind(process);
  let sessionId = "";
  const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
    try { return realKill(pid, signal); }
    catch (error) {
      if (pid === ownerPid && (error as NodeJS.ErrnoException).code === "ESRCH") {
        sessionId = repo.createDaemonSession({ daemonId, agentId: agent.agent.id, taskId: task.id, habitatId: habitat.id, workdir: "/synthetic" }).id;
      }
      throw error;
    }
  }) as typeof process.kill);
  expect((await recover(before.stopIntentRef)).statusCode).toBe(409);
  kill.mockRestore();
  expect(sessionId).not.toBe("");
  expect(repo.getSessionById(sessionId)).toMatchObject({ status: "starting", pid: null });
  expect(await detail()).toMatchObject({ status: "unknown", stopIntentRef: before.stopIntentRef });
}, 120_000);


linuxIt("does not overwrite an independent same-tick Start that races recovery", async () => {
  await startOwner();
  const before = await detail();
  const old = repo.getDaemonById(daemonId)!;
  const ownerPid = owner!.child.pid!;
  await exitOwner();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(old.lastHeartbeatAt!));
  const realKill = process.kill.bind(process);
  let startExit: number | null | undefined;
  const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
    try { return realKill(pid, signal); }
    catch (error) {
      if (pid === ownerPid && (error as NodeJS.ErrnoException).code === "ESRCH" && startExit === undefined) {
        const result = spawnSync(
          process.execPath,
          [join(import.meta.dirname, "fixtures", "daemon-stop-reader.mjs"), compiledApi.distDir, path, daemonId, "start"],
          {
            encoding: "utf8",
            timeout: 30000,
            killSignal: "SIGKILL",
            env: buildIsolatedWorkerEnv(dir, path, { extra: SYNTHETIC_READER_ENV }),
          },
        );
        startExit = result.status;
      }
      throw error;
    }
  }) as typeof process.kill);
  expect((await recover(before.stopIntentRef)).statusCode).toBe(409);
  kill.mockRestore();
  expect(startExit).toBe(0);
  expect(repo.getDaemonById(daemonId)).toMatchObject({ status: "online", stopIntent: null, lastHeartbeatAt: old.lastHeartbeatAt });
  vi.useRealTimers();
}, 120_000);

it("keeps legacy-schema recovery unavailable without disrupting reads or heartbeats", async () => {
  getDb().run(sql.raw("ALTER TABLE daemon_instances DROP COLUMN stop_intent"));
  expect((await detail()).status).toBe("online");
  expect((await recover("00000000-0000-4000-8000-000000000000")).statusCode).toBe(409);
  expect((await app.inject({ method: "POST", url: "/api/daemon/heartbeat", headers: { "x-daemon-token": "synthetic-daemon" }, payload: {} })).statusCode).toBe(200);
  expect((await detail()).status).toBe("online");
}, 120_000);

linuxIt("refuses recovery when the verifying platform is unsupported", async () => {
  await startOwner();
  const before = await detail();
  await exitOwner();
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    Object.defineProperty(process, "platform", { ...original, value: "darwin" });
    expect((await recover(before.stopIntentRef)).statusCode).toBe(409);
    expect(await detail()).toMatchObject({ status: "unknown", stopIntentRef: before.stopIntentRef });
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}, 120_000);


it("creates an ownerless intent on unsupported platforms and keeps it unrecoverable", async () => {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  let intent: string;
  try {
    Object.defineProperty(process, "platform", { ...original, value: "darwin" });
    intent = createDaemonStopIntent();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
  repo.beginDaemonStop(daemonId, intent!);
  expect(await detail()).toMatchObject({ status: "unknown", stopIntentRef: null });
  expect((await recover("00000000-0000-4000-8000-000000000000")).statusCode).toBe(409);
  expect(repo.getDaemonById(daemonId)?.stopIntent).toBe(intent!);
}, 120_000);

linuxIt("refuses a contradictory absent-PID signal while the owner is visible in proc", async () => {
  await startOwner();
  const before = await detail();
  const ownerPid = owner!.child.pid!;
  const realKill = process.kill.bind(process);
  const kill = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: NodeJS.Signals | number) => {
    if (pid === ownerPid && signal === 0) throw Object.assign(new Error("contradictory"), { code: "ESRCH" });
    return realKill(pid, signal);
  }) as typeof process.kill);
  expect((await recover(before.stopIntentRef)).statusCode).toBe(409);
  kill.mockRestore();
  expect(await detail()).toMatchObject({ status: "unknown", stopIntentRef: before.stopIntentRef });
}, 120_000);


linuxIt("keeps a non-UI daemon row ownerless even if an embedded engine stopped it", async () => {
  await startOwner("external");
  expect((await detail()).status).toBe("unknown");
  await exitOwner();
  const after = await detail();
  expect(after.stopIntentRef).toBeNull();
  expect((await recover("00000000-0000-4000-8000-000000000000")).statusCode).toBe(409);
  expect((await detail()).status).toBe("unknown");
  expect((await app.inject({ method: "POST", url: "/api/daemon/heartbeat", headers: { "x-daemon-token": "synthetic-daemon" }, payload: {} })).statusCode).toBe(200);
}, 120_000);


it("does not mistake a standalone registration's self-reported version for UI provenance", async () => {
  const habitat = habitatRepo.createHabitat({ name: "standalone habitat" });
  const registration = await app.inject({ method: "POST", url: "/api/daemon/register", headers: { "x-registration-token": "synthetic-registration" }, payload: {
    name: "standalone", hostname: "test", maxConcurrent: 1, daemonVersion: "in-process",
    detectedClis: [{ type: "claude-code", path: "/synthetic" }], habitatIds: [habitat.id],
  } });
  expect(registration.statusCode).toBe(201);
  const registered = registration.json();
  expect((await app.inject({ method: "POST", url: `/api/daemons/${registered.daemonId}/start`, headers: admin() })).statusCode).toBe(409);
  expect((await app.inject({ method: "POST", url: "/api/daemon/heartbeat", headers: { "x-daemon-token": registered.daemonToken }, payload: {} })).statusCode).toBe(200);
  const result = await app.inject({ method: "GET", url: `/api/daemons/${registered.daemonId}`, headers: admin() });
  expect(result.json().daemon).toMatchObject({ status: "online", stopIntentRef: null });
}, 120_000);
