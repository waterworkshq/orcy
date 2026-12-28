/**
 * Standalone daemon terminal outcome through the REAL CLI entry
 * (`orcy daemon start`): what a process leaves behind when the API does not
 * acknowledge its terminal update, and what the next process does with it.
 *
 * Production HTTP assembly on a real socket over NATIVE SQLite; the daemon is
 * the built CLI, claiming through the authenticated route and running a fixture
 * worker in a real git worktree. Delivery faults are injected by a proxy.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureWorkspaceBuild } from "../../../../scripts/ensure-workspace-build.mjs";
import { and, eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initDb } from "../db/index.js";
import { daemonSessions, taskEvents } from "../db/schema/index.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/taskCrud.js";
import * as taskStateMachine from "../repositories/taskStateMachine.js";
import * as daemonEngine from "../services/daemonEngine.js";
import type { EventAction } from "../models/index.js";
import { createDaemonFaultProxy, createWorkerHabitat, waitingWorkerSource } from "./helpers/standaloneDaemonFixture.js";
import { assertBuiltCliReady } from "./helpers/builtCliReady.js";

let app: HttpRuntimeHandle;
let baseUrl: string;
let directory: string;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "orcy-terminal-outcome-cli-"));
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

const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const cli = join(repoRoot, "packages/cli/dist/index.js");
/** Scratch roots of the current test's daemons, removed after it. */
const roots: string[] = [];

afterEach(() => {
  for (const scratch of roots.splice(0)) rmSync(scratch, { recursive: true, force: true });
});
// Match daemon-wiring's lazy import: the API typecheck does not depend on daemon output.
const daemonModule = "@orcy/daemon";
const { Store } = await import(daemonModule);

function sessionRow(sessionId: string) {
  return getDb().select().from(daemonSessions).where(eq(daemonSessions.id, sessionId)).get();
}

function eventsFor(taskId: string, action: EventAction) {
  return getDb().select().from(taskEvents)
    .where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.action, action))).all();
}

/** One registered standalone daemon: credentials on disk, a proxy in front of the API, and a start/stop handle. */
async function cliDaemon(name: string) {
  const root = mkdtempSync(join(tmpdir(), "orcy-daemon-"));
  roots.push(root);
  const exitMarker = join(root, "worker-exit");
  const habitat = createWorkerHabitat(name, waitingWorkerSource(exitMarker), root);
  const registration = daemonEngine.registerHttpDaemon({
    name, hostname: "test", maxConcurrent: 1, daemonVersion: "test", habitatIds: [habitat.habitatId],
    detectedClis: [{ type: "claude-code", path: habitat.adapterPath }],
  });
  const mission = missionRepo.createMission({ habitatId: habitat.habitatId, columnId: habitat.columnId, title: name, createdBy: "fixture" });
  const taskId = taskRepo.createTask({ missionId: mission.id, title: `Work for ${name}`, createdBy: "fixture" }).id;
  const home = join(root, "home");
  const dataDir = join(root, "data");
  const proxy = createDaemonFaultProxy(baseUrl);
  await proxy.listen();
  new Store(dataDir).saveCredentials({
    ...registration,
    apiUrl: proxy.url,
    habitatIds: [habitat.habitatId],
    agents: registration.agents.map((agent) => ({ ...agent, binPath: habitat.adapterPath })),
    registeredAt: new Date().toISOString(),
  });

  let child: ChildProcess | undefined;
  let closed: Promise<number | null> = Promise.resolve(null);
  let output = "";
  const start = (args: string[] = []) => {
    output = "";
    child = spawn(process.execPath, [cli, "daemon", "start", "--poll-interval", "60", ...args], {
      env: { ...process.env, HOME: home, ORCY_DAEMON_DIR: dataDir, ORCY_HABITAT_IDS: habitat.habitatId },
    });
    const daemon = child;
    const watchdog = setTimeout(() => daemon.kill("SIGKILL"), 15_000);
    closed = new Promise<number | null>((resolve, reject) => {
      daemon.once("error", reject);
      daemon.once("close", resolve);
    }).finally(() => clearTimeout(watchdog));
    daemon.stdout!.on("data", (chunk) => { output += chunk; });
    daemon.stderr!.on("data", (chunk) => { output += chunk; });
    return closed;
  };
  const stop = async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    return closed;
  };
  return {
    habitat, registration, dataDir, proxy, exitMarker, taskId, start, stop,
    output: () => output,
    dispose: async () => {
      await stop();
      await proxy.close();
    },
  };
}

describe("standalone CLI terminal outcome", () => {
  beforeAll(() => {
    assertBuiltCliReady();
    ensureWorkspaceBuild(repoRoot, "cli");
  }, 60_000);

  it("replays the recorded outcome at the next start, and a refused replay fails startup and keeps it", async () => {
    const f = await cliDaemon("cli-replay");
    try {
      // First process: the worker completes and the API never receives the outcome.
      f.proxy.arm("reject");
      f.start();
      await expect.poll(() => f.proxy.claims.length, { timeout: 10_000 }).toBe(1);
      const { taskId, sessionId } = f.proxy.claims[0]!;
      await expect.poll(() => sessionRow(sessionId)?.status, { timeout: 10_000 }).toBe("running");
      taskStateMachine.startTask(taskId, f.registration.agents[0]!.id);
      writeFileSync(f.exitMarker, "");
      await expect.poll(() => f.proxy.faults, { timeout: 10_000 }).toEqual(["completed:reject"]);
      await expect.poll(() => f.output(), { timeout: 10_000 }).toContain(`Session ${sessionId} completed`);
      expect(await f.stop()).toBe(0);

      // Still undeliverable: startup stops with its own message. Nothing is polled or heartbeated
      // over the unresolved session, and the known outcome is kept.
      f.proxy.arm("reject");
      expect(await f.start()).toBe(1);
      expect(f.output()).toContain("Daemon startup stopped");
      expect(f.output()).toContain(sessionId);
      expect(f.output()).toContain("does not poll until they are acknowledged");
      expect(f.output()).not.toContain("Daemon startup recovery failed");
      expect(f.output()).not.toContain("Daemon running");
      expect(sessionRow(sessionId)?.status).toBe("running");
      expect(taskRepo.getTaskById(taskId)?.status).toBe("in_progress");

      // Next healthy start: the known outcome wins over the generic restart result.
      f.start(["--max-concurrent", "0"]);
      await expect.poll(() => f.output(), { timeout: 10_000 }).toContain("Daemon running");
      expect(sessionRow(sessionId)).toMatchObject({ status: "completed" });
      expect(f.output()).toContain("No prior sessions to recover.");
      expect(taskRepo.getTaskById(taskId)).toMatchObject({ status: "pending", executionToken: null });
      expect(eventsFor(taskId, "released").map((event) => (event.metadata as { reason: string }).reason))
        .toEqual(["daemon_session_completed_no_submit"]);
      expect(eventsFor(taskId, "failed")).toEqual([]);
      expect(await f.stop()).toBe(0);
    } finally {
      await f.dispose();
    }
  }, 60_000);

  it("keeps a release the API did not take at stop and replays it at the next start", async () => {
    const f = await cliDaemon("cli-release-replay");
    try {
      // The worker is still running when the daemon stops, and the API does not take the release.
      f.start();
      await expect.poll(() => f.proxy.claims.length, { timeout: 10_000 }).toBe(1);
      const { taskId, sessionId } = f.proxy.claims[0]!;
      await expect.poll(() => sessionRow(sessionId)?.status, { timeout: 10_000 }).toBe("running");
      taskStateMachine.startTask(taskId, f.registration.agents[0]!.id);
      f.proxy.arm("reject");
      expect(await f.stop()).toBe(1);
      expect(f.output()).toContain(`release not acknowledged for session(s) ${sessionId}`);
      expect(sessionRow(sessionId)?.status).toBe("running");
      expect(JSON.parse(readFileSync(join(f.dataDir, "terminal-intents.json"), "utf8"))).toEqual([
        expect.objectContaining({ sessionId, taskId, status: "released" }),
      ]);

      // Next start with a healthy API: the known release wins over the generic restart result.
      f.start(["--max-concurrent", "0"]);
      await expect.poll(() => f.output(), { timeout: 10_000 }).toContain("Daemon running");
      expect(sessionRow(sessionId)).toMatchObject({ status: "released" });
      expect(taskRepo.getTaskById(taskId)).toMatchObject({ status: "pending", executionToken: null });
      expect(eventsFor(taskId, "released").map((event) => (event.metadata as { reason: string }).reason))
        .toEqual(["daemon_session_released"]);
      expect(eventsFor(taskId, "failed")).toEqual([]);
      expect(f.output()).toContain("No prior sessions to recover.");
      expect(await f.stop()).toBe(0);
    } finally {
      await f.dispose();
    }
  }, 60_000);

  it("starts with generic recovery when the previous version left no outcome file", async () => {
    const f = await cliDaemon("cli-upgrade");
    try {
      // The previous version forgot a terminal update it could not deliver and wrote no outcome file.
      const claimed = await fetch(`${baseUrl}/api/v1/daemon/tasks/claim-next`, {
        method: "POST",
        headers: { "X-Daemon-Token": f.registration.daemonToken, "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: f.registration.agents[0]!.id, habitatId: f.habitat.habitatId }),
      });
      const { daemonSessionId, task } = await claimed.json() as { daemonSessionId: string; task: { id: string } };
      taskStateMachine.startTask(task.id, f.registration.agents[0]!.id);
      const running = await fetch(`${baseUrl}/api/v1/daemon/sessions/${daemonSessionId}`, {
        method: "PATCH",
        headers: { "X-Daemon-Token": f.registration.daemonToken, "Content-Type": "application/json" },
        body: JSON.stringify({ status: "running", workdir: "/fixture/workdir" }),
      });
      expect(running.status).toBe(200);
      // Its other on-disk trace: the workspace link the previous version's started session left under the data directory.
      const links = join(f.dataDir, "workspaces", f.habitat.habitatId);
      mkdirSync(links, { recursive: true });
      writeFileSync(join(links, "abcdef12"), "/fixture/workdir");

      f.start(["--max-concurrent", "0"]);
      await expect.poll(() => f.output(), { timeout: 10_000 }).toContain("Daemon running");
      // Nothing is known about the outcome, so the session gets the generic restart result exactly as before.
      expect(sessionRow(daemonSessionId)).toMatchObject({
        status: "failed",
        lastProgress: "Recovered: daemon restarted mid-session",
      });
      expect(f.output()).toContain(`${daemonSessionId}: acknowledged`);
      expect(await f.stop()).toBe(0);
    } finally {
      await f.dispose();
    }
  }, 30_000);
});
