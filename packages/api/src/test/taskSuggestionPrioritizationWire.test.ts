import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import jwt from "jsonwebtoken";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { tasks } from "../db/schema/index.js";
import { eq } from "drizzle-orm";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import { agentRoutes } from "../routes/agents.js";
import { prioritizationRoutes } from "../routes/prioritization.js";
import { createAgent } from "../repositories/agent.js";
import { createColumn } from "../repositories/column.js";
import { createHabitat } from "../repositories/habitat.js";
import { addTaskDependency } from "../repositories/dependency.js";
import { createMission } from "../repositories/mission.js";
import { createTask, getTaskById } from "../repositories/task.js";
import type { PrioritizationRule, Task } from "../models/index.js";
import type { SuggestionResult } from "../services/taskSuggestion.js";
import type { PrioritizationResult } from "../services/prioritizationService.js";

const app = Fastify();
const signingKey = randomBytes(32).toString("hex");
const humanToken = jwt.sign({ sub: "human", username: "human", role: "admin" }, signingKey, {
  issuer: "orcy",
});
let mcp: ChildProcessWithoutNullStreams | undefined;
let lines: AsyncIterator<string>;
let rpcId = 0;
let baseUrl: string;
let agentId: string;
let apiKey: string;

async function rpc(method: string, params: unknown) {
  const id = ++rpcId;
  mcp!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  for (;;) {
    const line = await lines.next();
    if (line.done) throw new Error(`MCP exited before replying to ${method}`);
    const response = JSON.parse(line.value);
    if (response.id !== id) continue;
    expect(response.error).toBeUndefined();
    return response.result;
  }
}

beforeAll(async () => {
  await initTestDb();
  setJwtSecret(signingKey);
  await app.register(agentRoutes, { prefix: "/api" });
  await app.register(prioritizationRoutes, { prefix: "/api" });
  baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const registered = createAgent({ name: "suggestion-wire", type: "codex", domain: "backend" });
  agentId = registered.agent.id;
  apiKey = registered.plainApiKey;
  mcp = spawn(
    process.execPath,
    ["--import", "tsx", fileURLToPath(new URL("../../../mcp/src/index.ts", import.meta.url))],
    {
      env: { PATH: process.env.PATH, ORCY_API_URL: baseUrl, ORCY_AGENT_ID: agentId, ORCY_API_KEY: apiKey },
      stdio: "pipe",
    },
  );
  mcp.stderr.resume();
  lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  const initialized = await rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "suggestion-wire", version: "1.0.0" },
  });
  expect(initialized.serverInfo.name).toBe("orcy-mcp-server");
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const { tools } = await rpc("tools/list", {});
  expect(tools).toContainEqual(expect.objectContaining({
    name: "orcy_suggest",
    description: expect.stringContaining("Habitat prioritization score bonuses"),
  }));
}, 30_000);

afterAll(async () => {
  mcp?.kill();
  await app.close();
  closeDb();
});

function seedMission(name: string) {
  const { id: habitatId } = createHabitat({ name });
  const { id: columnId } = createColumn({ habitatId, name: "Todo", order: 0, requiresClaim: false });
  const { id: missionId } = createMission({ habitatId, columnId, title: name, createdBy: "human" });
  return { habitatId, missionId };
}

async function setRules(habitatId: string, rules: PrioritizationRule[], enabled = true) {
  const response = await app.inject({
    method: "PUT",
    url: `/api/habitats/${habitatId}/rules`,
    headers: { authorization: `Bearer ${humanToken}` },
    payload: { enabled, rules },
  });
  expect(response.statusCode, response.body).toBe(200);
}

async function evaluate(habitatId: string) {
  const response = await app.inject({
    method: "POST",
    url: `/api/habitats/${habitatId}/rules/evaluate`,
    headers: { authorization: `Bearer ${humanToken}` },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ evaluation: PrioritizationResult }>().evaluation.results
    .map((result) => ({ ...result, score: Math.round(result.score) }));
}

async function suggest(habitatId: string, limit = 20) {
  const response = await app.inject({
    method: "GET",
    url: `/api/agents/${agentId}/suggestions?habitatId=${habitatId}&limit=${limit}`,
    headers: { "x-agent-api-key": apiKey },
  });
  expect(response.statusCode, response.body).toBe(200);
  const result = response.json<SuggestionResult>();
  const mcpResult = await rpc("tools/call", {
    name: "orcy_suggest",
    arguments: { action: "suggest-next-task", habitatId, limit },
  });
  expect(mcpResult.isError, JSON.stringify(mcpResult.content)).toBeFalsy();
  expect(JSON.parse(mcpResult.content[0].text)).toEqual(result);
  return result.suggestions;
}

function createComparableTask(missionId: string, title: string, ageHours: number, input: {
  priority?: Task["priority"];
  labels?: string[];
  requiredDomain?: string;
  requiredCapabilities?: string[];
} = {}) {
  const task = createTask({ missionId, title, createdBy: "human", priority: "high", ...input });
  getDb().update(tasks).set({
    createdAt: new Date(Date.now() - ageHours * 3_600_000).toISOString(),
  }).where(eq(tasks.id, task.id)).run();
  return getTaskById(task.id)!;
}

function labelBonus(label: string, value: number, priority = 1, enabled = true): PrioritizationRule {
  return {
    id: `${label}-${priority}`,
    name: `Rule for ${label}`,
    enabled,
    condition: { type: "label_match", labels: [label] },
    action: { type: "set_score_bonus", value },
    priority,
  };
}

describe("prioritization in served Task recommendations", () => {
  it("ranks a matched bonus ahead of an older equal-score control, including at the result limit", async () => {
    const { habitatId, missionId } = seedMission("Custom score");
    const control = createComparableTask(missionId, "Control", 2);
    const target = createComparableTask(missionId, "Target", 1, { labels: ["boost"] });
    const ineligible = createComparableTask(missionId, "Other domain", 1, {
      labels: ["boost"],
      requiredDomain: "frontend",
    });
    const missingCapability = createComparableTask(missionId, "Missing capability", 1, {
      labels: ["boost"],
      requiredCapabilities: ["typescript"],
    });
    const bonus = labelBonus("boost", 20);

    expect((await suggest(habitatId)).map(({ taskId, score }) => [taskId, score])).toEqual([
      [control.id, 30],
      [target.id, 30],
    ]);
    await setRules(habitatId, [bonus]);
    const evaluation = await evaluate(habitatId);
    expect(evaluation).toHaveLength(3);
    expect(evaluation).toEqual(expect.arrayContaining([
      { taskId: target.id, ruleName: bonus.name, action: bonus.action, score: 50 },
      { taskId: ineligible.id, ruleName: bonus.name, action: bonus.action, score: 50 },
      { taskId: missingCapability.id, ruleName: bonus.name, action: bonus.action, score: 50 },
    ]));
    expect(await suggest(habitatId, 1)).toMatchObject([
      {
        taskId: target.id,
        score: 50,
        factors: { prioritizationBonus: 20, dependencyBonus: 0 },
        reasons: ["Prioritization rule: Rule for boost (+20)", "High priority"],
      },
    ]);
    expect((await suggest(habitatId)).map(({ taskId }) => taskId)).toEqual([target.id, control.id]);
    expect(getTaskById(target.id)).toEqual(target);
    expect(getTaskById(ineligible.id)).toEqual(ineligible);
    expect(getTaskById(missingCapability.id)).toEqual(missingCapability);
  });

  it("honors disabled settings, disabled rules, unmatched rules, and signed bonuses", async () => {
    const { habitatId, missionId } = seedMission("Signed score");
    const target = createComparableTask(missionId, "Older", 2, { labels: ["penalty"] });
    const control = createComparableTask(missionId, "Newer", 1);
    const penalty = labelBonus("penalty", -12, 3);
    const rules = [penalty, labelBonus("absent", 100), labelBonus("penalty", 100, 2, false)];

    await setRules(habitatId, rules, false);
    const baseline = await suggest(habitatId);
    expect(baseline.map(({ taskId, score }) => [taskId, score])).toEqual([
      [target.id, 30],
      [control.id, 30],
    ]);
    expect(await evaluate(habitatId)).toEqual([]);

    await setRules(habitatId, rules);
    expect(await suggest(habitatId)).toMatchObject([
      baseline[1]!,
      {
        taskId: target.id,
        score: 18,
        factors: { prioritizationBonus: -12 },
        reasons: ["Prioritization rule: Rule for penalty (-12)", "High priority"],
      },
    ]);
    expect(await evaluate(habitatId)).toEqual([
      { taskId: target.id, ruleName: penalty.name, action: penalty.action, score: 18 },
    ]);
    expect(getTaskById(target.id)).toEqual(target);
    expect(getTaskById(control.id)).toEqual(control);
  });

  it("lets the first matching action win without applying it during a recommendation", async () => {
    const { habitatId, missionId } = seedMission("Rule precedence");
    const target = createComparableTask(missionId, "Target", 1, { labels: ["boost"] });
    const labelRule: PrioritizationRule = {
      ...labelBonus("boost", 20),
      name: "Tag Task",
      action: { type: "add_label", value: "reviewed" },
    };
    // Rule priority wins over list position. The newly added label would match
    // another bonus, but only an explicit evaluation may apply the label.
    await setRules(habitatId, [labelBonus("reviewed", 10, 0), labelBonus("boost", 20, 2), labelRule]);
    expect(await suggest(habitatId)).toMatchObject([
      { taskId: target.id, score: 30, factors: { prioritizationBonus: 0 }, reasons: ["High priority"] },
    ]);
    expect(getTaskById(target.id)).toEqual(target);
    expect(await evaluate(habitatId)).toEqual([
      { taskId: target.id, ruleName: labelRule.name, action: labelRule.action, score: 30 },
    ]);
    expect(getTaskById(target.id)?.labels).toEqual(["boost", "reviewed"]);
    expect(await suggest(habitatId)).toMatchObject([
      { taskId: target.id, score: 40, factors: { prioritizationBonus: 10 } },
    ]);
  });

  it("adds the shipped blocker bonus independently of roadmap fan-out for already eligible Tasks", async () => {
    const { habitatId, missionId } = seedMission("Shipped blocker rule");
    const blocker = createComparableTask(missionId, "Blocker", 1);
    const control = createComparableTask(missionId, "Critical control", 1, { priority: "critical" });
    const dependents = Array.from({ length: 7 }, (_, i) =>
      createComparableTask(missionId, `Waiting ${i}`, 1, { priority: "critical" }),
    );
    for (const [i, dependent] of dependents.entries()) {
      addTaskDependency(dependent.id, i < 4 ? blocker.id : control.id);
    }
    const ruleName = "Blocking 3+ tasks → score bonus";

    // The critical Task's three edges earn 15 roadmap points and do not meet
    // the shipped rule's strict greaterThan: 3 condition.
    expect(await suggest(habitatId)).toMatchObject([
      {
        taskId: blocker.id,
        score: 65,
        factors: { prioritizationBonus: 15, dependencyBonus: 20 },
        reasons: ["Unblocks 4 downstream tasks", `Prioritization rule: ${ruleName} (+15)`, "High priority"],
      },
      {
        taskId: control.id,
        score: 55,
        factors: { prioritizationBonus: 0, dependencyBonus: 15 },
        reasons: ["Unblocks 3 downstream tasks", "Critical priority"],
      },
    ]);
    for (const task of [blocker, control, ...dependents]) {
      expect(getTaskById(task.id)).toEqual(task);
    }
    expect(await evaluate(habitatId)).toEqual([
      { taskId: blocker.id, ruleName, action: { type: "set_score_bonus", value: 15 }, score: 45 },
    ]);
    await setRules(habitatId, []);
    expect((await suggest(habitatId)).map(({ taskId, score }) => [taskId, score])).toEqual([
      [control.id, 55],
      [blocker.id, 50],
    ]);
  });
});
