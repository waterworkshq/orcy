import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { automationRuleRuns, users } from "../db/schema/index.js";
import * as organizationRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as memberRepo from "../repositories/teamMember.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/taskCrud.js";
import * as taskFullRepo from "../repositories/task.js";
import * as agentRepo from "../repositories/agent.js";
import * as ruleRepo from "../repositories/automationRule.js";
import * as runRepo from "../repositories/automationRuleRun.js";

const JWT_SECRET = "dev-secret-change-in-production";
const HUMAN_ID = "runs-paging-human";
const STRANGER_ID = "runs-paging-stranger";

function makeToken(payload: { sub: string; username: string; role: string }): string {
  return jwt.sign(payload, JWT_SECRET, { issuer: "orcy" });
}

function ensureUser(userId: string) {
  const db = getDb();
  const existing = db.select({ id: users.id }).from(users).where(eq(users.id, userId)).get();
  if (!existing) {
    db.insert(users)
      .values({
        id: userId,
        username: userId,
        passwordHash: "hash",
        displayName: userId,
        role: "admin",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      .run();
  }
}

let app: HttpRuntimeHandle;
let habitatAId: string;
let habitatBId: string;
let ruleAId: string;
let foreignRuleId: string;
let workAgentId: string;
let workAgentKey: string;
let idleAgentKey: string;
let humanToken: string;
let strangerToken: string;

function seedRuns(count: number, targetRuleId = ruleAId, targetHabitatId = habitatAId, prefix = "run"): string[] {
  const db = getDb();
  const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const ids: string[] = [];

  for (let i = 0; i < count; i++) {
    const id = `${prefix}-${String(i).padStart(4, "0")}`;
    ids.push(id);
    const ts = new Date(baseMs + i * 1000).toISOString();
    db.insert(automationRuleRuns)
      .values({
        id,
        ruleId: targetRuleId,
        habitatId: targetHabitatId,
        triggerType: "task.rejected",
        triggerEventId: null,
        targetType: "task",
        targetId: "task-1",
        fingerprint: `fp-${id}`,
        eventDedupeKey: null,
        status: "succeeded",
        skipReason: null,
        conditionResult: { matched: true, conditionType: "always" },
        actionResults: [{ status: "succeeded", actionType: "create_signal" }],
        metadata: { secretInternalNote: `meta-${i}` },
        startedAt: ts,
        finishedAt: ts,
      })
      .run();
  }
  return ids;
}

beforeAll(async () => {
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await initTestDb();
  ensureUser(HUMAN_ID);
  ensureUser(STRANGER_ID);
  humanToken = makeToken({ sub: HUMAN_ID, username: HUMAN_ID, role: "admin" });
  strangerToken = makeToken({ sub: STRANGER_ID, username: STRANGER_ID, role: "editor" });

  const org = organizationRepo.createOrganization({ name: "Runs Paging Org", slug: "runs-paging-org" });
  const teamA = teamRepo.createTeam({ organizationId: org.id, name: "Runs Team A", slug: "runs-team-a" });
  const teamB = teamRepo.createTeam({ organizationId: org.id, name: "Runs Team B", slug: "runs-team-b" });
  habitatAId = habitatRepo.createHabitat({ name: "Runs Habitat A", teamId: teamA.id }).id;
  habitatBId = habitatRepo.createHabitat({ name: "Runs Habitat B", teamId: teamB.id }).id;
  for (const hid of [habitatAId, habitatBId]) {
    columnRepo.createColumn({ habitatId: hid, name: "Backlog", order: 0, requiresClaim: false });
  }
  memberRepo.addMember({ teamId: teamA.id, userId: HUMAN_ID, role: "member" });

  const workAgent = agentRepo.createAgent({ name: "runs-work-agent", type: "claude-code", domain: "backend" });
  workAgentId = workAgent.agent.id;
  workAgentKey = workAgent.plainApiKey;
  const idleAgent = agentRepo.createAgent({ name: "runs-idle-agent", type: "codex", domain: "ops" });
  idleAgentKey = idleAgent.plainApiKey;

  const mission = missionRepo.createMission({
    habitatId: habitatAId,
    title: "Runs Mission",
    createdBy: HUMAN_ID,
  });
  const task = taskRepo.createTask({
    missionId: mission.id,
    title: "Active Work Task",
    createdBy: HUMAN_ID,
  });
  taskFullRepo.claimTask(task.id, workAgentId);

  ruleAId = ruleRepo.createAutomationRule({
    habitatId: habitatAId,
    name: "Runs Rule A",
    description: "desc",
    priority: 0,
    trigger: { type: "event", eventType: "task.rejected" } as never,
    condition: { type: "always" } as never,
    actions: [{ type: "create_signal", content: "ok" }] as never,
    cooldownSeconds: 0,
    maxRunsPerHour: 100,
    enabled: true,
    createdBy: HUMAN_ID,
  }).id;

  foreignRuleId = ruleRepo.createAutomationRule({
    habitatId: habitatBId,
    name: "Foreign Rule B",
    description: "desc",
    priority: 0,
    trigger: { type: "event", eventType: "task.rejected" } as never,
    condition: { type: "always" } as never,
    actions: [{ type: "create_signal", content: "ok" }] as never,
    cooldownSeconds: 0,
    maxRunsPerHour: 100,
    enabled: true,
    createdBy: HUMAN_ID,
  }).id;
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
});

describe("automation run list pagination validation (#806)", () => {
  const invalidCases = [
    "limit=0",
    "limit=-1",
    "limit=201",
    "limit=1.5",
    "limit=abc",
    "limit=5abc",
    "limit=",
    "limit=0x10",
    "limit=1e2",
    "limit=%205%20",
    "limit=1&limit=2",
    "offset=-1",
    "offset=1.5",
    "offset=abc",
    "offset=5abc",
    "offset=",
    "offset=0x10",
    "offset=1e2",
    "offset=%205%20",
    "offset=1&offset=2",
  ];

  it.each(invalidCases)(
    "GET /automation-rules/:ruleId/runs rejects %s with 400 VALIDATION_ERROR without calling reader",
    async (query) => {
      seedRuns(60);
      const spy = vi.spyOn(runRepo, "listRunsByRule");

      for (const headers of [
        { authorization: `Bearer ${humanToken}` },
        { "x-agent-api-key": workAgentKey },
      ]) {
        const res = await app.inject({
          method: "GET",
          url: `/api/automation-rules/${ruleAId}/runs?${query}`,
          headers,
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().code).toBe("VALIDATION_ERROR");
      }
      expect(spy).not.toHaveBeenCalled();
    },
  );

  it.each(invalidCases)(
    "GET /habitats/:habitatId/automation-runs rejects %s with 400 VALIDATION_ERROR without calling reader",
    async (query) => {
      seedRuns(60);
      const spy = vi.spyOn(runRepo, "listRunsByHabitat");

      for (const headers of [
        { authorization: `Bearer ${humanToken}` },
        { "x-agent-api-key": workAgentKey },
      ]) {
        const res = await app.inject({
          method: "GET",
          url: `/api/habitats/${habitatAId}/automation-runs?${query}`,
          headers,
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().code).toBe("VALIDATION_ERROR");
      }
      expect(spy).not.toHaveBeenCalled();
    },
  );

  it("enforces defaults (50, 0), offset=55, limit=5, and raw-human vs allowlisted-agent projections on 60 runs", async () => {
    const ids = seedRuns(60);
    const newestFirst = ids.toReversed();
    const ruleSpy = vi.spyOn(runRepo, "listRunsByRule");
    const habSpy = vi.spyOn(runRepo, "listRunsByHabitat");

    for (const [label, url, spy] of [
      ["rule", `/api/automation-rules/${ruleAId}/runs`, ruleSpy],
      ["habitat", `/api/habitats/${habitatAId}/automation-runs`, habSpy],
    ] as const) {
      const targetId = label === "rule" ? ruleAId : habitatAId;

      const humanDefault = await app.inject({
        method: "GET",
        url,
        headers: { authorization: `Bearer ${humanToken}` },
      });
      expect(humanDefault.statusCode).toBe(200);
      expect(humanDefault.json().total).toBe(60);
      expect(humanDefault.json().runs).toHaveLength(50);
      expect(humanDefault.json().runs.map((r: { id: string }) => r.id)).toEqual(newestFirst.slice(0, 50));
      expect(humanDefault.json().runs[0]).toHaveProperty("metadata");
      expect(humanDefault.json().runs[0]).toHaveProperty("actionResults");
      expect(humanDefault.json().runs[0]).toHaveProperty("conditionResult");
      expect(spy).toHaveBeenLastCalledWith(targetId, { limit: 50, offset: 0 });

      const agentTail = await app.inject({
        method: "GET",
        url: `${url}?offset=55`,
        headers: { "x-agent-api-key": workAgentKey },
      });
      expect(agentTail.statusCode).toBe(200);
      expect(agentTail.json().total).toBe(60);
      expect(agentTail.json().runs.map((r: { id: string }) => r.id)).toEqual(newestFirst.slice(55, 60));
      expect(agentTail.json().runs[0]).not.toHaveProperty("metadata");
      expect(agentTail.json().runs[0]).not.toHaveProperty("actionResults");
      expect(agentTail.json().runs[0]).not.toHaveProperty("conditionResult");
      expect(Object.keys(agentTail.json().runs[0]).sort()).toEqual([
        "finishedAt",
        "id",
        "ruleId",
        "startedAt",
        "status",
      ]);
      expect(spy).toHaveBeenLastCalledWith(targetId, { limit: 50, offset: 55 });

      const humanTop5 = await app.inject({
        method: "GET",
        url: `${url}?limit=5`,
        headers: { authorization: `Bearer ${humanToken}` },
      });
      expect(humanTop5.statusCode).toBe(200);
      expect(humanTop5.json().total).toBe(60);
      expect(humanTop5.json().runs.map((r: { id: string }) => r.id)).toEqual(newestFirst.slice(0, 5));
      expect(spy).toHaveBeenLastCalledWith(targetId, { limit: 5, offset: 0 });
    }
  });

  it("accepts boundary values limit=1 and limit=200 on >200 runs for both routes", async () => {
    seedRuns(205);

    for (const baseUrl of [
      `/api/automation-rules/${ruleAId}/runs`,
      `/api/habitats/${habitatAId}/automation-runs`,
    ]) {
      for (const [limit, expected] of [
        [1, 1],
        [200, 200],
      ] as const) {
        const res = await app.inject({
          method: "GET",
          url: `${baseUrl}?limit=${limit}&offset=0`,
          headers: { authorization: `Bearer ${humanToken}` },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().runs).toHaveLength(expected);
        expect(res.json().total).toBe(205);
      }
    }
  });

  it("preserves the distinct rule-scoped vs habitat-scoped authorization denials", async () => {
    // Rule-scoped missing rule -> 404 for both agent and human
    for (const headers of [
      { "x-agent-api-key": workAgentKey },
      { authorization: `Bearer ${humanToken}` },
    ]) {
      const missingRes = await app.inject({
        method: "GET",
        url: `/api/automation-rules/missing-rule-id/runs`,
        headers,
      });
      expect(missingRes.statusCode).toBe(404);
    }

    // Rule-scoped foreign rule -> 404 for agent, 403 for non-member human
    const agentForeign = await app.inject({
      method: "GET",
      url: `/api/automation-rules/${foreignRuleId}/runs`,
      headers: { "x-agent-api-key": workAgentKey },
    });
    expect(agentForeign.statusCode).toBe(404);

    const humanForeign = await app.inject({
      method: "GET",
      url: `/api/automation-rules/${foreignRuleId}/runs`,
      headers: { authorization: `Bearer ${humanToken}` },
    });
    expect(humanForeign.statusCode).toBe(403);

    // Rule-scoped without active work -> 404 for agent (even with invalid paging, auth precedes validation)
    const idleRuleRes = await app.inject({
      method: "GET",
      url: `/api/automation-rules/${ruleAId}/runs`,
      headers: { "x-agent-api-key": idleAgentKey },
    });
    expect(idleRuleRes.statusCode).toBe(404);

    // Habitat-scoped without active work -> 403 for agent; non-member human -> 403
    const idleHabRes = await app.inject({
      method: "GET",
      url: `/api/habitats/${habitatAId}/automation-runs`,
      headers: { "x-agent-api-key": idleAgentKey },
    });
    expect(idleHabRes.statusCode).toBe(403);

    const strangerHabRes = await app.inject({
      method: "GET",
      url: `/api/habitats/${habitatAId}/automation-runs`,
      headers: { authorization: `Bearer ${strangerToken}` },
    });
    expect(strangerHabRes.statusCode).toBe(403);
  });
});
