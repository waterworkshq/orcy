import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { ensureWorkspaceBuild } from "../../../../scripts/ensure-workspace-build.mjs";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { daemonSessions, tasks, taskWorkflowGates, workflows } from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getPluginRouteCatalog } from "../plugins/pluginManager.js";
import { createAgent } from "../repositories/agent.js";
import { createColumn } from "../repositories/column.js";
import { addTaskDependency } from "../repositories/dependency.js";
import { createHabitat, updateHabitat } from "../repositories/habitat.js";
import { createMission } from "../repositories/mission.js";
import { createTask, getTaskById, updateTask } from "../repositories/task.js";
import { registerHttpDaemon } from "../services/daemonEngine.js";
import type { SuggestionResult } from "../services/taskSuggestion.js";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
let app: HttpRuntimeHandle;
let baseUrl: string;
let agentId: string;
let apiKey: string;

beforeAll(async () => {
  await initTestDb();
  const registered = createAgent({
    name: "suggestion-fixture",
    type: "codex",
    domain: "fullstack",
    capabilities: ["TypeScript", "Review"],
  });
  agentId = registered.agent.id;
  apiKey = registered.plainApiKey;

  // The assembly does not expose the raw server. Capture Fastify's bound
  // address so the OS can allocate the port directly to this application.
  const listeningPrefix = "Server listening at ";
  let address: string | undefined;
  app = await createHttpApplication({
    logger: {
      level: "info",
      stream: {
        write(line: string) {
          const { msg } = JSON.parse(line) as { msg?: string };
          if (msg?.startsWith(listeningPrefix)) address = msg.slice(listeningPrefix.length);
        },
      },
    },
  });
  await app.installPluginRoutes(getPluginRouteCatalog());
  await app.finalize();
  await app.listen({ host: "127.0.0.1", port: 0 });
  if (!address) throw new Error("Fastify did not report its listening address");
  baseUrl = address;
});

afterAll(async () => {
  await app?.close();
  closeDb();
});

function seedHabitat(title: string) {
  const { id: habitatId } = createHabitat({ name: title });
  const { id: columnId } = createColumn({ habitatId, name: "Todo", order: 0, requiresClaim: false });
  const { id: missionId } = createMission({ habitatId, columnId, title, createdBy: "fixture" });
  return { habitatId, missionId };
}

function seedBoundedQueue(title: string, requirements: string[]) {
  const { habitatId, missionId } = seedHabitat(title);
  const incompatible = Array.from({ length: 10 }, (_, index) =>
    createTask({
      missionId,
      title: `Incompatible ${index + 1}`,
      createdBy: "fixture",
      priority: "critical",
      requiredCapabilities: ["fixture-unavailable"],
    }),
  );
  const compatible = createTask({
    missionId,
    title: "Compatible",
    createdBy: "fixture",
    priority: "low",
    requiredCapabilities: requirements,
  });
  return { habitatId, compatible, incompatible };
}

async function suggestHttp(habitatId: string, limit: number): Promise<SuggestionResult> {
  const response = await fetch(`${baseUrl}/api/agents/${agentId}/suggestions?habitatId=${habitatId}&limit=${limit}`, {
    headers: { "x-agent-api-key": apiKey },
  });
  expect(response.status).toBe(200);
  return response.json() as Promise<SuggestionResult>;
}

async function suggestMcp(habitatId: string, limit: number): Promise<SuggestionResult> {
  const mcp = spawn(process.execPath, ["--import", "tsx", join(root, "packages/mcp/src/index.ts")], {
    env: { PATH: process.env.PATH, ORCY_API_URL: baseUrl, ORCY_AGENT_ID: agentId, ORCY_API_KEY: apiKey },
  });
  const closed = once(mcp, "close");
  const watchdog = setTimeout(() => mcp.kill("SIGKILL"), 8000);
  const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  mcp.stderr.resume();

  async function request(id: number, method: string, params: unknown) {
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    for (;;) {
      const line = await lines.next();
      if (line.done) throw new Error(`MCP exited before replying to ${method}`);
      const response = JSON.parse(line.value);
      if (response.id !== id) continue;
      expect(response.error).toBeUndefined();
      return response.result;
    }
  }

  try {
    const initialized = await request(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "suggestion-capabilities-fixture", version: "1.0.0" },
    });
    expect(initialized.serverInfo.name).toBe("orcy-mcp-server");
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const result = await request(2, "tools/call", {
      name: "orcy_suggest",
      arguments: { action: "suggest-next-task", habitatId, limit },
    });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return JSON.parse(result.content[0].text) as SuggestionResult;
  } finally {
    mcp.kill();
    await closed;
    clearTimeout(watchdog);
  }
}

describe("capability eligibility in bounded Task recommendations", () => {
  it.each([
    ["HTTP", suggestHttp],
    ["MCP", suggestMcp],
  ] as const)("returns the eligible Task through %s despite ten higher-ranked incompatible Tasks", async (transport, suggest) => {
    const { habitatId, compatible } = seedBoundedQueue(transport, ["typescript", "REVIEW"]);
    const result = await suggest(habitatId, 10);
    expect(result.suggestions.map(({ taskId }) => taskId)).toEqual([compatible.id]);
  }, 10_000);

  it("preserves dependency and workflow gates and eligible priority and tie ordering", async () => {
    const { habitatId, missionId } = seedHabitat("Eligibility and ordering");
    const older = createTask({ missionId, title: "Older", createdBy: "fixture", priority: "medium" });
    const newer = createTask({ missionId, title: "Newer", createdBy: "fixture", priority: "medium", requiredCapabilities: [] });
    getDb().update(tasks).set({ createdAt: new Date(Date.now() - 1_800_000).toISOString() })
      .where(eq(tasks.id, older.id)).run();
    const high = createTask({
      missionId,
      title: "High",
      createdBy: "fixture",
      priority: "high",
      requiredCapabilities: ["TYPESCRIPT", "review"],
    });
    const dependencyBlocked = createTask({
      missionId, title: "Dependency blocked", createdBy: "fixture", priority: "critical",
    });
    addTaskDependency(dependencyBlocked.id, high.id);
    const workflowBlocked = createTask({
      missionId, title: "Workflow blocked", createdBy: "fixture", priority: "critical",
      requiredCapabilities: ["review"],
    });
    getDb().insert(workflows).values({
      id: "wf-capability-wire", missionId, habitatId, resolvedVariables: {}, createdBy: "fixture",
    }).run();
    getDb().insert(taskWorkflowGates).values({
      id: "gate-capability-wire", workflowId: "wf-capability-wire", missionId, habitatId,
      upstreamTaskId: high.id, downstreamTaskId: workflowBlocked.id,
      gateType: "on_complete", satisfied: false,
    }).run();

    const { suggestions } = await suggestHttp(habitatId, 10);
    expect(suggestions.map(({ taskId }) => taskId)).toEqual([high.id, older.id, newer.id]);
    expect(suggestions[1]?.score).toBe(suggestions[2]?.score);
  });

  it("returns no suggestions for partial or space-padded matches and still rejects a stale direct claim", async () => {
    const { habitatId, missionId } = seedHabitat("Stale suggestion");
    const stale = createTask({
      missionId, title: "Later requires another capability", createdBy: "fixture", requiredCapabilities: ["REVIEW"],
    });
    createTask({
      missionId, title: "Whitespace differs", createdBy: "fixture", requiredCapabilities: [" review "],
    });
    expect((await suggestHttp(habitatId, 10)).suggestions.map(({ taskId }) => taskId)).toContain(stale.id);

    updateTask(stale.id, { requiredCapabilities: ["REVIEW", "Fixture-Missing"] });
    const response = await fetch(`${baseUrl}/api/tasks/${stale.id}/claim`, {
      method: "POST",
      headers: { "x-agent-api-key": apiKey, "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: "Capability mismatch",
    });
    expect(getTaskById(stale.id)).toMatchObject({ status: "pending", assignedAgentId: null });
    expect((await suggestHttp(habitatId, 10)).suggestions).toEqual([]);
  });
});

describe("standalone daemon capability eligibility", () => {
  beforeAll(() => ensureWorkspaceBuild(root, "daemon", "cli"), 60_000);

  it("allows the standalone daemon to claim the Task at the same bounded limit", async () => {
    const { habitatId, compatible, incompatible } = seedBoundedQueue("Daemon", []);
    const home = mkdtempSync(join(tmpdir(), "orcy-suggestion-daemon-"));
    const repoPath = join(home, "repo");
    const dataDir = join(home, "daemon");
    const adapterPath = join(home, "fixture-codex");
    try {
      execFileSync("git", ["init", "-q", repoPath]);
      execFileSync("git", ["-C", repoPath, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com",
        "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Fixture"]);
      writeFileSync(adapterPath, "#!/usr/bin/env node\nconst owner = process.ppid;\nsetInterval(() => { if (process.ppid !== owner) process.exit(); }, 100);\n", { mode: 0o700 });
      updateHabitat(habitatId, { gitWorktreeSettings: { repoPath, branchPrefix: "fixture/", autoCleanup: true } });
      const registration = registerHttpDaemon({
        name: "suggestion-daemon", hostname: "fixture", maxConcurrent: 1, daemonVersion: "test",
        habitatIds: [habitatId], detectedClis: [{ type: "codex", path: adapterPath }],
      });
      const ownedAgent = registration.agents[0]!;
      const daemonModule = "@orcy/daemon"; // Keep cold API typechecking independent of daemon output.
      const { Store } = await import(daemonModule);
      new Store(dataDir).saveCredentials({
        ...registration, apiUrl: baseUrl, habitatIds: [habitatId],
        agents: [{ ...ownedAgent, binPath: adapterPath }], registeredAt: new Date().toISOString(),
      });

      const daemon = spawn(process.execPath, [join(root, "packages/cli/dist/index.js"), "daemon", "start", "--poll-interval", "60"], {
        env: { PATH: process.env.PATH, HOME: home, ORCY_DAEMON_DIR: dataDir, ORCY_HABITAT_IDS: habitatId },
      });
      const closed = once(daemon, "close");
      const watchdog = setTimeout(() => daemon.kill("SIGKILL"), 10_000);
      let output = "";
      daemon.stdout.on("data", (chunk) => { output += chunk; });
      daemon.stderr.on("data", (chunk) => { output += chunk; });
      try {
        await expect.poll(() => output).toContain("Daemon running");
        await expect.poll(() => getDb().select().from(daemonSessions)
          .where(eq(daemonSessions.daemonId, registration.daemonId)).all(), { timeout: 3000 })
          .toMatchObject([{ taskId: compatible.id, agentId: ownedAgent.id, status: "running" }]);
        expect(getTaskById(compatible.id)).toMatchObject({ status: "claimed", assignedAgentId: ownedAgent.id });
        for (const task of incompatible) {
          expect(getTaskById(task.id)).toMatchObject({ status: "pending", assignedAgentId: null });
        }
      } finally {
        daemon.kill();
        await closed;
        clearTimeout(watchdog);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);
});
