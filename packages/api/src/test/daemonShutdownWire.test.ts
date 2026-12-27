import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureWorkspaceBuild } from "../../../../scripts/ensure-workspace-build.mjs";
import { and, eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { daemonSessions, taskEvents } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/taskCrud.js";
import * as agentRepo from "../repositories/agent.js";
import * as taskStateMachine from "../repositories/taskStateMachine.js";
import * as daemonEngine from "../services/daemonEngine.js";
import * as pluginManager from "../plugins/pluginManager.js";
import { assertBuiltCliReady } from "./helpers/builtCliReady.js";

let app: HttpRuntimeHandle;
let baseUrl: string;
let habitatId: string;
let columnId: string;

beforeAll(async () => {
  const listener = createTcpServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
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
  habitatId = habitatRepo.createHabitat({ name: "Daemon shutdown wire" }).id;
  columnId = columnRepo.createColumn({ habitatId, name: "T", order: 0, requiresClaim: false }).id;
});

afterEach(async () => {
  await closeDb();
});

function seedTask(title: string): string {
  const mission = missionRepo.createMission({ habitatId, columnId, title, createdBy: "user-1" });
  return taskRepo.createTask({ missionId: mission.id, title, createdBy: "user-1" }).id;
}

function releaseEvents(taskId: string) {
  return getDb().select().from(taskEvents)
    .where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.action, "released")))
    .all();
}

describe("standalone CLI claim drain on stop", () => {
  const root = fileURLToPath(new URL("../../../..", import.meta.url));
  const cli = join(root, "packages/cli/dist/index.js");
  const claimPath = "/api/v1/daemon/tasks/claim-next";
  const sessionsPath = "/api/v1/daemon/sessions";

  beforeAll(() => {
    assertBuiltCliReady();
    ensureWorkspaceBuild(root, "cli");
  }, 60_000);

  it.each(["overlap", "successor claim", "running", "no work", "no commit", "unavailable reply", "unavailable release"] as const)(
    "reconciles or reports %s from the authenticated claim path",
    async (scenario) => {
      const home = mkdtempSync(join(tmpdir(), "orcy-cli-stop-"));
      const dataDir = join(home, "data");
      const runDir = join(home, ".orcy/run");
      const pidPath = join(runDir, "daemon.pid");
      const adapterPath = join(home, "fixture-adapter.cjs");
      const adapterMarker = join(home, "adapter-started");
      const repoPath = join(home, "repo");
      const held: Array<{ reply: ServerResponse; status: number; headers: Headers; body: Buffer }> = [];
      const claims: Array<{ taskId: string; sessionId: string; token: string }> = [];
      const updates: Array<{ url: string; status: string }> = [];
      let posts = 0;
      let recoverOnRestart = false;
      let proxyError: unknown;
      const proxy = createServer(async (incoming, outgoing) => {
        try {
          const method = incoming.method!;
          const url = incoming.url!;
          const headers = new Headers();
          for (const name of ["x-daemon-token", "content-type"]) {
            const value = incoming.headers[name];
            if (typeof value === "string") headers.set(name, value);
          }
          const chunks = [];
          for await (const chunk of incoming) chunks.push(chunk as Buffer);
          const body = chunks.length ? Buffer.concat(chunks) : undefined;
          if (method === "POST" && url === claimPath) {
            posts++;
            if (scenario === "no commit") headers.delete("x-daemon-token");
          }
          if (method === "PATCH") {
            updates.push({ url, status: JSON.parse(body!.toString()).status });
            if (scenario === "unavailable release" && !recoverOnRestart) return;
          }
          const response = await fetch(baseUrl + url, { method, headers, body });
          const bytes = Buffer.from(await response.arrayBuffer());
          if (method === "POST" && url === claimPath) {
            if (response.ok && response.status !== 204) {
              const { daemonSessionId, task } = JSON.parse(bytes.toString());
              claims.push({ taskId: task.id, sessionId: daemonSessionId, token: task.executionToken });
            }
            if (scenario !== "running" && (scenario !== "overlap" || response.status === 200)) {
              held.push({ reply: outgoing, status: response.status, headers: response.headers, body: bytes });
              return;
            }
          }
          outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(bytes);
        } catch (error) {
          proxyError = error;
          outgoing.destroy();
        }
      });
      const session = (id: string) => getDb().select().from(daemonSessions).where(eq(daemonSessions.id, id)).get();
      const signal = (child: ReturnType<typeof spawn>, name: NodeJS.Signals) => {
        expect(child.exitCode).toBeNull();
        expect(child.kill(name)).toBe(true);
      };
      let child: ReturnType<typeof spawn> | undefined;
      let closed: Promise<number | null> | undefined;
      let output = "";
      const start = (args: string[]) => {
        output = "";
        const daemon = spawn(process.execPath, [cli, "daemon", "start", ...args], {
          env: { ...process.env, HOME: home, ORCY_DAEMON_DIR: dataDir, ORCY_HABITAT_IDS: habitatId },
        });
        child = daemon;
        const watchdog = setTimeout(() => daemon.kill("SIGKILL"), 10_000);
        closed = new Promise<number | null>((resolve, reject) => {
          daemon.once("error", reject);
          daemon.once("close", resolve);
        }).finally(() => clearTimeout(watchdog));
        daemon.stdout.on("data", (chunk) => { output += chunk; });
        daemon.stderr.on("data", (chunk) => { output += chunk; });
        return { daemon, closed };
      };
      try {
        execFileSync("git", ["init", "-q", repoPath]);
        execFileSync("git", ["-C", repoPath, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
          "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Fixture"]);
        writeFileSync(adapterPath, `#!/usr/bin/env node
const fs = require("node:fs");
const marker = ${JSON.stringify(adapterMarker)};
const owner = process.ppid;
fs.writeFileSync(marker, String(process.pid));
process.once("SIGTERM", () => {
  fs.writeFileSync(marker + ".terminated", "");
  process.exit();
});
setInterval(() => { if (process.ppid !== owner) process.exit(1); }, 100);
`, { mode: 0o700 });
        habitatRepo.updateHabitat(habitatId, { gitWorktreeSettings: { repoPath, branchPrefix: "fixture/", autoCleanup: true } });
        const registration = daemonEngine.registerHttpDaemon({
          name: "claim-stop-fixture", hostname: "test", maxConcurrent: 2, daemonVersion: "test", habitatIds: [habitatId],
          detectedClis: [{ type: "claude-code", path: adapterPath }, { type: "codex", path: adapterPath }],
        });
        const taskIds = scenario === "no work" ? [] : [seedTask("Stop fixture 1"), seedTask("Stop fixture 2")];
        await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
        const daemonModule = "@orcy/daemon"; // Keep API cold typecheck independent of daemon output.
        const { Store } = await import(daemonModule);
        new Store(dataDir).saveCredentials({
          ...registration,
          apiUrl: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
          habitatIds: [habitatId],
          agents: registration.agents.slice(0, scenario === "running" ? 1 : 2)
            .map((agent) => ({ ...agent, binPath: adapterPath })),
          registeredAt: new Date().toISOString(),
        });
        const first = start(["--poll-interval", scenario === "overlap" ? "1" : "60"]);
        const { daemon } = first;
        await expect.poll(() => output).toContain("Daemon running");
        expect(readFileSync(pidPath, "utf8")).toBe(String(daemon.pid));
        if (scenario === "running") {
          await expect.poll(() => existsSync(adapterMarker)).toBe(true);
          await expect.poll(() => session(claims[0]!.sessionId)?.status).toBe("running");
        } else {
          await expect.poll(() => held.length, { timeout: 4000 }).toBe(scenario === "overlap" ? 2 : 1);
          expect(existsSync(adapterMarker)).toBe(false);
          if (scenario === "no work") expect(held[0]!.status).toBe(204);
          if (scenario === "no commit") expect(held[0]!.status).toBe(401);
        }
        for (const { taskId, sessionId, token } of claims) {
          expect(token).toBeTruthy();
          expect(taskRepo.getTaskById(taskId)).toMatchObject({ status: "claimed", executionToken: token });
          expect(session(sessionId)).toMatchObject({
            daemonId: registration.daemonId, executionToken: token, status: scenario === "running" ? "running" : "starting",
          });
        }
        let successor: { agentId: string; token: string } | undefined;
        if (scenario === "successor claim") {
          const { taskId, sessionId, token } = claims[0]!;
          const foreignRegistration = daemonEngine.registerHttpDaemon({
            name: "foreign-daemon", hostname: "test", maxConcurrent: 1, daemonVersion: "test",
            habitatIds: [habitatId], detectedClis: [],
          });
          const foreign = await fetch(`${baseUrl}${sessionsPath}/${sessionId}`, {
            method: "PATCH",
            headers: { "X-Daemon-Token": foreignRegistration.daemonToken, "Content-Type": "application/json" },
            body: JSON.stringify({ status: "released" }),
          });
          expect(foreign.status).toBe(403);
          expect(session(sessionId)?.status).toBe("starting");
          expect(taskStateMachine.releaseTask(taskId, "fixture_reassign", token)?.status).toBe("pending");
          const { agent } = agentRepo.createAgent({
            name: "successor", type: "claude-code", domain: "fullstack", capabilities: [],
          });
          expect(taskStateMachine.claimTask(taskId, agent.id).success).toBe(true);
          const successorToken = taskRepo.getTaskById(taskId)?.executionToken;
          expect(successorToken).toBeTruthy();
          expect(successorToken).not.toBe(token);
          successor = { agentId: agent.id, token: successorToken! };
        }
        const postsAtStop = posts;
        signal(daemon, "SIGTERM");
        await expect.poll(() => output).toContain("Shutting down");
        const repeatedSignalDelivered = scenario === "overlap" && daemon.kill("SIGINT");
        if (scenario === "successor claim") writeFileSync(pidPath, String(process.pid));
        if (scenario !== "unavailable reply") {
          for (const { reply, status, headers, body } of held) {
            reply.writeHead(status, Object.fromEntries(headers)).end(body);
          }
        }

        const unresolved = scenario === "unavailable reply" || scenario === "unavailable release";
        const code = await first.closed;
        expect(proxyError).toBeUndefined();
        expect(posts).toBe(postsAtStop);
        for (const { taskId, sessionId, token } of claims) {
          expect(session(sessionId)?.status).toBe(unresolved ? "starting" : "released");
          expect(taskRepo.getTaskById(taskId)).toMatchObject({
            status: unresolved || successor ? "claimed" : "pending",
            executionToken: successor?.token ?? (unresolved ? token : null),
            assignedAgentId: successor?.agentId ?? (unresolved ? session(sessionId)?.agentId : null),
          });
          expect(releaseEvents(taskId)).toHaveLength(unresolved || successor ? 0 : 1);
        }
        expect(claims).toHaveLength(scenario === "overlap" ? 2 : ["no work", "no commit"].includes(scenario) ? 0 : 1);
        const expectedReleases = scenario === "unavailable reply" ? [] :
          claims.map(({ sessionId }) => `${sessionsPath}/${sessionId}`);
        expect(updates.filter(({ status }) => status === "released").map(({ url }) => url).sort())
          .toEqual(expectedReleases.sort());
        expect(updates.filter(({ status }) => status !== "released").map(({ status }) => status))
          .toEqual(scenario === "running" ? ["running"] : []);
        if (scenario === "no commit") {
          for (const id of taskIds) expect(taskRepo.getTaskById(id)?.status).toBe("pending");
          expect(getDb().select().from(daemonSessions).all()).toHaveLength(0);
        }
        expect(code, output).toBe(unresolved || scenario === "no commit" ? 1 : 0);
        if (scenario === "unavailable reply" || scenario === "no commit") {
          expect(output).toContain("1 claim request(s) with unknown outcome");
        }
        if (scenario === "unavailable release") expect(output).toContain(claims[0]!.sessionId);
        if (unresolved) expect(output).toContain("shutdown deadline reached");
        if (scenario === "overlap") expect(repeatedSignalDelivered).toBe(true);
        expect(output.match(/Shutting down/g)).toHaveLength(1);
        expect(existsSync(adapterMarker)).toBe(scenario === "running");
        if (scenario === "running") {
          await expect.poll(() => existsSync(adapterMarker + ".terminated")).toBe(true);
        }
        if (scenario === "successor claim") {
          expect(readFileSync(pidPath, "utf8")).toBe(String(process.pid));
        } else {
          expect(existsSync(pidPath)).toBe(false);
        }
        for (const name of ["daemon.starting", "daemon.start.lock"]) {
          expect(existsSync(join(runDir, name))).toBe(false);
        }
        if (unresolved) {
          recoverOnRestart = true;
          const restarted = start(["--max-concurrent", "0"]);
          await expect.poll(() => output).toContain("Daemon running");
          for (const { taskId, sessionId } of claims) {
            expect(output).toContain(`${sessionId}: acknowledged`);
            expect(session(sessionId)?.status).toBe("released");
            expect(taskRepo.getTaskById(taskId)).toMatchObject({ status: "pending", executionToken: null });
          }
          signal(restarted.daemon, "SIGTERM");
          expect(await restarted.closed).toBe(0);
          expect(posts).toBe(postsAtStop);
          expect(existsSync(pidPath)).toBe(false);
        }
      } finally {
        if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await closed;
        proxy.closeAllConnections();
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        rmSync(home, { recursive: true, force: true });
      }
    },
    12_000,
  );
});
