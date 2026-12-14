/**
 * Pagination validation tests for #804, #805, and #806.
 *
 * Acceptance criteria mapping:
 * - #804 invalid limit (-1,0,abc,1.5,101,5abc) & offset (-1,abc,1.5,5abc) + strict decimal:
 *     "rejects invalid paging on all six routes without calling readers"
 * - #804 60 rows default (50,0), limit=5&offset=55, unreadCount/unreadOnly/taskId:
 *     "#804 > enforces defaults, explicit limit/offset order, and mailbox filters on 60 messages"
 * - #804 >100 rows limit=1 and limit=100 boundary:
 *     "#804 > accepts limit=1 and limit=100 boundaries on >100 messages"
 * - #804 readAt untouched & auth/isolation:
 *     habitatAgentMail.test.ts (L105-157) & agentMessageSecurity.test.ts & "runs auth before query validation"
 * - #805 invalid limit (0,-1,201,1.5,abc) & offset (-1,1.5,abc) (400, not 500):
 *     "rejects invalid paging on all six routes without calling readers"
 * - #805 60 deliveries default (50,0), offset=55, limit=5 for human & agent:
 *     "#805 > enforces defaults, offset=55, and limit=5 for human and agent on 60 deliveries"
 * - #805 >200 deliveries limit=1 and limit=200 boundary:
 *     "#805 > accepts limit=1 and limit=200 boundaries on >200 deliveries"
 * - #805 recipient isolation & habitat access:
 *     notificationRecipientSelfService.test.ts (L138, L155, L424-506) & "runs auth before query validation"
 * - #806 invalid limit (0,-1,201,1.5,abc) & offset (-1,1.5,abc) (400, not 500):
 *     "rejects invalid paging on all six routes without calling readers"
 * - #806 60 runs default (50,0), offset=55, limit=5, raw human vs allowlisted agent rows:
 *     "#806 > enforces defaults, offset=55, limit=5, and human/agent projections on 60 runs"
 * - #806 >200 runs limit=1 and limit=200 boundary:
 *     "#806 > accepts limit=1 and limit=200 boundaries on >200 runs"
 * - #806 distinct rule-scoped (404/403) vs habitat-scoped (403) auth:
 *     automationAgentInspection.test.ts (L537, L576, L592) & "runs auth before query validation"
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { agentMessages, automationRuleRuns, notificationDeliveries, users } from "../db/schema/index.js";
import * as organizationRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as memberRepo from "../repositories/teamMember.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/taskCrud.js";
import * as taskFullRepo from "../repositories/task.js";
import * as agentRepo from "../repositories/agent.js";
import * as agentMessageRepo from "../repositories/agentMessage.js";
import * as eventRepo from "../repositories/notificationEvent.js";
import * as deliveryRepo from "../repositories/notificationDelivery.js";
import * as ruleRepo from "../repositories/automationRule.js";
import * as runRepo from "../repositories/automationRuleRun.js";

const HUMAN_ID = "paging-human";
const STRANGER_ID = "paging-stranger";

let app: HttpRuntimeHandle;
let habitatId: string;
let taskId: string;
let agentId: string;
let agentKey: string;
let otherAgentId: string;
let otherAgentKey: string;
let humanToken: string;
let strangerToken: string;
let ruleAId: string;
let ruleBId: string;

function makeToken(userId: string): string {
  return jwt.sign({ sub: userId, username: userId, role: "editor" }, getJwtSecret(), { issuer: "orcy" });
}

function ensureUser(userId: string) {
  const db = getDb();
  if (!db.select({ id: users.id }).from(users).where(eq(users.id, userId)).get()) {
    db.insert(users).values({ id: userId, username: userId, passwordHash: "hash", role: "editor" }).run();
  }
}

function seedMessages(count: number, opts?: { taskId?: string | null; readAt?: string | null; prefix?: string }): string[] {
  const db = getDb();
  const baseMs = Date.UTC(2026, 0, 1);
  return Array.from({ length: count }, (_, i) => {
    const id = `${opts?.prefix ?? "msg"}-${String(i).padStart(4, "0")}`;
    db.insert(agentMessages).values({
      id, habitatId, fromAgentId: otherAgentId, toAgentId: agentId,
      taskId: opts?.taskId ?? null, subject: `S${i}`, body: `B${i}`,
      readAt: opts?.readAt ?? null, createdAt: new Date(baseMs + i * 1000).toISOString(),
    }).run();
    return id;
  });
}

function seedDeliveries(count: number, recipientType: "human" | "agent", recipientId: string, prefix = "del"): string[] {
  const db = getDb();
  const event = eventRepo.createNotificationEvent({
    habitatId, eventType: "task.assigned", sourceType: "task", severity: "info",
    title: "Paging", body: "Body", createdByType: "system",
  });
  const baseMs = Date.UTC(2026, 0, 1);
  return Array.from({ length: count }, (_, i) => {
    const id = `${prefix}-${String(i).padStart(4, "0")}`;
    const ts = new Date(baseMs + i * 1000).toISOString();
    db.insert(notificationDeliveries).values({
      id, eventId: event.id, habitatId, recipientType, recipientId, status: "delivered",
      required: false, channels: ["in_app"], pushEpoch: "restored", cadence: "immediate",
      createdAt: ts, updatedAt: ts,
    }).run();
    return id;
  });
}

function seedRuns(count: number, targetRuleId = ruleAId, prefix = "run", offsetSec = 0): string[] {
  const db = getDb();
  const baseMs = Date.UTC(2026, 0, 1);
  return Array.from({ length: count }, (_, i) => {
    const id = `${prefix}-${String(i).padStart(4, "0")}`;
    const ts = new Date(baseMs + (offsetSec + i) * 1000).toISOString();
    db.insert(automationRuleRuns).values({
      id, ruleId: targetRuleId, habitatId, triggerType: "task.rejected", targetType: "task", targetId: taskId,
      fingerprint: `fp-${id}`, eventDedupeKey: null, status: "succeeded", skipReason: null,
      conditionResult: { matched: true, conditionType: "always" },
      actionResults: [{ status: "succeeded", actionType: "create_signal" }],
      metadata: { internal: `m-${i}` }, startedAt: ts, finishedAt: ts,
    }).run();
    return id;
  });
}

beforeAll(async () => {
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});

afterAll(() => app.close());

beforeEach(async () => {
  await initTestDb();
  ensureUser(HUMAN_ID);
  ensureUser(STRANGER_ID);
  humanToken = makeToken(HUMAN_ID);
  strangerToken = makeToken(STRANGER_ID);

  const org = organizationRepo.createOrganization({ name: "Paging Org", slug: "paging-org" });
  const team = teamRepo.createTeam({ organizationId: org.id, name: "Paging Team", slug: "paging-team" });
  habitatId = habitatRepo.createHabitat({ name: "Paging Habitat", teamId: team.id }).id;
  columnRepo.createColumn({ habitatId, name: "Backlog", order: 0, requiresClaim: false });
  memberRepo.addMember({ teamId: team.id, userId: HUMAN_ID, role: "member" });

  const primary = agentRepo.createAgent({ name: "paging-agent", type: "claude-code", domain: "backend" });
  agentId = primary.agent.id;
  agentKey = primary.plainApiKey;
  const secondary = agentRepo.createAgent({ name: "paging-other", type: "codex", domain: "ops" });
  otherAgentId = secondary.agent.id;
  otherAgentKey = secondary.plainApiKey;

  const mission = missionRepo.createMission({ habitatId, title: "Paging Mission", createdBy: HUMAN_ID });
  taskId = taskRepo.createTask({ missionId: mission.id, title: "Paging Task", createdBy: HUMAN_ID }).id;
  taskFullRepo.claimTask(taskId, agentId);

  const mkRule = (name: string) => ruleRepo.createAutomationRule({
    habitatId, name, description: "", priority: 0,
    trigger: { type: "event", eventType: "task.rejected" } as never,
    condition: { type: "always" } as never,
    actions: [{ type: "create_signal", content: "ok" }] as never,
    cooldownSeconds: 0, maxRunsPerHour: 100, enabled: true, createdBy: HUMAN_ID,
  }).id;
  ruleAId = mkRule("Rule A");
  ruleBId = mkRule("Rule B");
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
});

const allRoutes = () => [
  { name: "agent mailbox", url: `/api/agents/${agentId}/messages`, headers: { "x-agent-api-key": agentKey }, max: 100, spy: () => vi.spyOn(agentMessageRepo, "getMessagesByAgent") },
  { name: "habitat agent mail", url: `/api/habitats/${habitatId}/agent-messages`, headers: { authorization: `Bearer ${humanToken}` }, max: 100, spy: () => vi.spyOn(agentMessageRepo, "getMessagesByHabitat") },
  { name: "notification inbox", url: `/api/habitats/${habitatId}/notifications/inbox`, headers: { "x-agent-api-key": agentKey }, max: 200, spy: () => vi.spyOn(deliveryRepo, "getActiveInbox") },
  { name: "notification history", url: `/api/habitats/${habitatId}/notifications/history`, headers: { authorization: `Bearer ${humanToken}` }, max: 200, spy: () => vi.spyOn(deliveryRepo, "getDeliveryHistory") },
  { name: "rule runs", url: `/api/automation-rules/${ruleAId}/runs`, headers: { "x-agent-api-key": agentKey }, max: 200, spy: () => vi.spyOn(runRepo, "listRunsByRule") },
  { name: "habitat runs", url: `/api/habitats/${habitatId}/automation-runs`, headers: { authorization: `Bearer ${humanToken}` }, max: 200, spy: () => vi.spyOn(runRepo, "listRunsByHabitat") },
];

const invalidQueries = [
  "limit=-1", "limit=0", "limit=OVER_MAX", "limit=abc", "limit=1.5", "limit=5abc",
  "limit=", "limit=0x10", "limit=1e2", "limit=%205%20", "limit=1&limit=2",
  "offset=-1", "offset=1.5", "offset=abc", "offset=5abc",
];

it.each(invalidQueries)("rejects invalid paging %s on all six routes without calling readers", async (rawQuery) => {
  for (const route of allRoutes()) {
    const spy = route.spy();
    const qs = rawQuery.replace("OVER_MAX", String(route.max + 1));
    const res = await app.inject({ method: "GET", url: `${route.url}?${qs}`, headers: route.headers });
    expect(res.statusCode, `${route.name} ?${qs}`).toBe(400);
    expect(res.json().code).toBe("VALIDATION_ERROR");
    expect(spy).not.toHaveBeenCalled();
  }
});

it("runs auth before query validation on every route", async () => {
  const cases = [
    { url: `/api/agents/${agentId}/messages?limit=abc`, headers: { "x-agent-api-key": otherAgentKey }, status: 403 },
    { url: `/api/habitats/${habitatId}/agent-messages?limit=abc`, headers: { authorization: `Bearer ${strangerToken}` }, status: 403 },
    { url: `/api/habitats/${habitatId}/notifications/inbox?limit=abc`, headers: { authorization: `Bearer ${strangerToken}` }, status: 403 },
    { url: `/api/habitats/${habitatId}/notifications/history?limit=abc`, headers: { authorization: `Bearer ${strangerToken}` }, status: 403 },
    { url: `/api/automation-rules/${ruleAId}/runs?limit=abc`, headers: { "x-agent-api-key": otherAgentKey }, status: 404 },
    { url: `/api/habitats/${habitatId}/automation-runs?limit=abc`, headers: { "x-agent-api-key": otherAgentKey }, status: 403 },
  ];
  for (const c of cases) {
    const res = await app.inject({ method: "GET", url: c.url, headers: c.headers });
    expect(res.statusCode, c.url).toBe(c.status);
  }
});

describe("#804 agent message list paging", () => {
  it("enforces defaults, explicit limit/offset order, and mailbox filters on 60 messages", async () => {
    const newestFirst = seedMessages(60).toReversed();
    const agentSpy = vi.spyOn(agentMessageRepo, "getMessagesByAgent");
    const habSpy = vi.spyOn(agentMessageRepo, "getMessagesByHabitat");

    const mbDef = await app.inject({ method: "GET", url: `/api/agents/${agentId}/messages`, headers: { "x-agent-api-key": agentKey } });
    expect(mbDef.statusCode).toBe(200);
    expect(mbDef.json().total).toBe(60);
    expect(mbDef.json().unreadCount).toBe(60);
    expect(mbDef.json().messages.map((m: { id: string }) => m.id)).toEqual(newestFirst.slice(0, 50));
    expect(agentSpy).toHaveBeenLastCalledWith(agentId, { unreadOnly: false, taskId: undefined, limit: 50, offset: 0 });

    const mbPage = await app.inject({ method: "GET", url: `/api/agents/${agentId}/messages?limit=5&offset=55`, headers: { "x-agent-api-key": agentKey } });
    expect(mbPage.json().total).toBe(60);
    expect(mbPage.json().messages.map((m: { id: string }) => m.id)).toEqual(newestFirst.slice(55, 60));
    expect(agentSpy).toHaveBeenLastCalledWith(agentId, { unreadOnly: false, taskId: undefined, limit: 5, offset: 55 });

    const habDef = await app.inject({ method: "GET", url: `/api/habitats/${habitatId}/agent-messages`, headers: { authorization: `Bearer ${humanToken}` } });
    expect(habDef.statusCode).toBe(200);
    expect(habDef.json().total).toBe(60);
    expect(habDef.json().messages.map((m: { id: string }) => m.id)).toEqual(newestFirst.slice(0, 50));
    expect(habSpy).toHaveBeenLastCalledWith(habitatId, { limit: 50, offset: 0 });

    const habPage = await app.inject({ method: "GET", url: `/api/habitats/${habitatId}/agent-messages?limit=5&offset=55`, headers: { authorization: `Bearer ${humanToken}` } });
    expect(habPage.json().total).toBe(60);
    expect(habPage.json().messages.map((m: { id: string }) => m.id)).toEqual(newestFirst.slice(55, 60));
    expect(habSpy).toHaveBeenLastCalledWith(habitatId, { limit: 5, offset: 55 });

    seedMessages(2, { taskId, prefix: "t-unread" });
    seedMessages(1, { taskId, readAt: "2026-01-02T00:00:00.000Z", prefix: "t-read" });
    const filtered = await app.inject({ method: "GET", url: `/api/agents/${agentId}/messages?unreadOnly=true&taskId=${taskId}&limit=1`, headers: { "x-agent-api-key": agentKey } });
    expect(filtered.json().messages).toHaveLength(1);
    expect(filtered.json().total).toBe(2);
    expect(filtered.json().unreadCount).toBe(62);
  });

  it("accepts limit=1 and limit=100 boundaries on >100 messages", async () => {
    seedMessages(105);
    for (const [url, headers] of [
      [`/api/agents/${agentId}/messages`, { "x-agent-api-key": agentKey }],
      [`/api/habitats/${habitatId}/agent-messages`, { authorization: `Bearer ${humanToken}` }],
    ] as const) {
      for (const limit of [1, 100]) {
        const res = await app.inject({ method: "GET", url: `${url}?limit=${limit}&offset=0`, headers });
        expect(res.statusCode).toBe(200);
        expect(res.json().messages).toHaveLength(limit);
        expect(res.json().total).toBe(105);
      }
    }
  });
});

describe("#805 notification inbox and history paging", () => {
  it("enforces defaults, offset=55, and limit=5 for human and agent on 60 deliveries", async () => {
    const agentNewest = seedDeliveries(60, "agent", agentId, "a").toReversed();
    const humanNewest = seedDeliveries(60, "human", HUMAN_ID, "h").toReversed();
    const inboxSpy = vi.spyOn(deliveryRepo, "getActiveInbox");
    const historySpy = vi.spyOn(deliveryRepo, "getDeliveryHistory");

    for (const [endpoint, spy] of [["inbox", inboxSpy], ["history", historySpy]] as const) {
      const def = await app.inject({ method: "GET", url: `/api/habitats/${habitatId}/notifications/${endpoint}`, headers: { "x-agent-api-key": agentKey } });
      expect(def.statusCode).toBe(200);
      expect(def.json().total).toBe(60);
      expect(def.json().deliveries.map((d: { id: string }) => d.id)).toEqual(agentNewest.slice(0, 50));
      expect(spy).toHaveBeenLastCalledWith(habitatId, "agent", agentId, { limit: 50, offset: 0 });

      const tail = await app.inject({ method: "GET", url: `/api/habitats/${habitatId}/notifications/${endpoint}?offset=55`, headers: { "x-agent-api-key": agentKey } });
      expect(tail.json().total).toBe(60);
      expect(tail.json().deliveries.map((d: { id: string }) => d.id)).toEqual(agentNewest.slice(55, 60));
      expect(spy).toHaveBeenLastCalledWith(habitatId, "agent", agentId, { limit: 50, offset: 55 });

      const top5 = await app.inject({ method: "GET", url: `/api/habitats/${habitatId}/notifications/${endpoint}?limit=5`, headers: { authorization: `Bearer ${humanToken}` } });
      expect(top5.json().total).toBe(60);
      expect(top5.json().deliveries.map((d: { id: string }) => d.id)).toEqual(humanNewest.slice(0, 5));
      expect(spy).toHaveBeenLastCalledWith(habitatId, "human", HUMAN_ID, { limit: 5, offset: 0 });
    }
  });

  it("accepts limit=1 and limit=200 boundaries on >200 deliveries", async () => {
    seedDeliveries(205, "agent", agentId, "b");
    for (const endpoint of ["inbox", "history"]) {
      for (const limit of [1, 200]) {
        const res = await app.inject({ method: "GET", url: `/api/habitats/${habitatId}/notifications/${endpoint}?limit=${limit}&offset=0`, headers: { "x-agent-api-key": agentKey } });
        expect(res.statusCode).toBe(200);
        expect(res.json().deliveries).toHaveLength(limit);
        expect(res.json().total).toBe(205);
      }
    }
  });
});

describe("#806 automation run list paging", () => {
  it("enforces defaults, offset=55, limit=5, and human/agent projections on 60 runs", async () => {
    const newestFirst = seedRuns(60, ruleAId, "ra").toReversed();
    const ruleSpy = vi.spyOn(runRepo, "listRunsByRule");
    const habSpy = vi.spyOn(runRepo, "listRunsByHabitat");

    for (const [url, spy, targetId] of [
      [`/api/automation-rules/${ruleAId}/runs`, ruleSpy, ruleAId],
      [`/api/habitats/${habitatId}/automation-runs`, habSpy, habitatId],
    ] as const) {
      const def = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${humanToken}` } });
      expect(def.statusCode).toBe(200);
      expect(def.json().total).toBe(60);
      expect(def.json().runs.map((r: { id: string }) => r.id)).toEqual(newestFirst.slice(0, 50));
      expect(def.json().runs[0]).toHaveProperty("metadata");
      expect(spy).toHaveBeenLastCalledWith(targetId, { limit: 50, offset: 0 });

      const tail = await app.inject({ method: "GET", url: `${url}?offset=55`, headers: { "x-agent-api-key": agentKey } });
      expect(tail.json().total).toBe(60);
      expect(tail.json().runs.map((r: { id: string }) => r.id)).toEqual(newestFirst.slice(55, 60));
      expect(tail.json().runs[0]).not.toHaveProperty("metadata");
      expect(spy).toHaveBeenLastCalledWith(targetId, { limit: 50, offset: 55 });

      const top5 = await app.inject({ method: "GET", url: `${url}?limit=5`, headers: { authorization: `Bearer ${humanToken}` } });
      expect(top5.json().total).toBe(60);
      expect(top5.json().runs.map((r: { id: string }) => r.id)).toEqual(newestFirst.slice(0, 5));
      expect(spy).toHaveBeenLastCalledWith(targetId, { limit: 5, offset: 0 });
    }

    const otherRuleRes = await app.inject({ method: "GET", url: `/api/automation-rules/${ruleBId}/runs`, headers: { authorization: `Bearer ${humanToken}` } });
    expect(otherRuleRes.statusCode).toBe(200);
    expect(otherRuleRes.json()).toEqual({ runs: [], total: 0 });
  });

  it("accepts limit=1 and limit=200 boundaries on >200 runs", async () => {
    seedRuns(205, ruleAId, "b");
    for (const url of [`/api/automation-rules/${ruleAId}/runs`, `/api/habitats/${habitatId}/automation-runs`]) {
      for (const limit of [1, 200]) {
        const res = await app.inject({ method: "GET", url: `${url}?limit=${limit}&offset=0`, headers: { authorization: `Bearer ${humanToken}` } });
        expect(res.statusCode).toBe(200);
        expect(res.json().runs).toHaveLength(limit);
        expect(res.json().total).toBe(205);
      }
    }
  });
});
