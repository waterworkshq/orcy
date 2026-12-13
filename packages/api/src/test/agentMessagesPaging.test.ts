import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { agentMessages, users } from "../db/schema/index.js";
import * as organizationRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as memberRepo from "../repositories/teamMember.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as agentRepo from "../repositories/agent.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/taskCrud.js";
import * as agentMessageRepo from "../repositories/agentMessage.js";

const JWT_SECRET = "dev-secret-change-in-production";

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
        role: "editor",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      .run();
  }
}

let app: HttpRuntimeHandle;
let habitatId: string;
let otherHabitatId: string;
let fromAgentId: string;
let toAgentId: string;
let toAgentKey: string;
let otherAgentKey: string;
let localHumanToken: string;
let strangerHumanToken: string;
let taskAId: string;

function seedMessages(
  count: number,
  options?: {
    targetAgentId?: string;
    targetHabitatId?: string;
    taskId?: string | null;
    readAt?: string | null;
    prefix?: string;
  },
): string[] {
  const db = getDb();
  const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const targetAgent = options?.targetAgentId ?? toAgentId;
  const targetHabitat = options?.targetHabitatId ?? habitatId;
  const prefix = options?.prefix ?? "msg";
  const ids: string[] = [];

  for (let i = 0; i < count; i++) {
    const id = `${prefix}-${String(i).padStart(4, "0")}`;
    ids.push(id);
    db.insert(agentMessages)
      .values({
        id,
        habitatId: targetHabitat,
        fromAgentId,
        toAgentId: targetAgent,
        taskId: options?.taskId ?? null,
        subject: `Subject ${i}`,
        body: `Body ${i}`,
        messageType: "info",
        priority: "normal",
        readAt: options?.readAt ?? null,
        createdAt: new Date(baseMs + i * 1000).toISOString(),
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
  ensureUser("msg-local-human");
  ensureUser("msg-stranger-human");
  localHumanToken = makeToken({ sub: "msg-local-human", username: "local", role: "editor" });
  strangerHumanToken = makeToken({ sub: "msg-stranger-human", username: "stranger", role: "editor" });

  const org = organizationRepo.createOrganization({ name: "Msg Paging Org", slug: "msg-paging-org" });
  const team = teamRepo.createTeam({ organizationId: org.id, name: "Msg Team", slug: "msg-team" });
  const habitat = habitatRepo.createHabitat({ name: "Msg Habitat", teamId: team.id });
  habitatId = habitat.id;
  columnRepo.createColumn({ habitatId, name: "Backlog", order: 0, requiresClaim: false });
  memberRepo.addMember({ teamId: team.id, userId: "msg-local-human", role: "member" });

  const otherTeam = teamRepo.createTeam({
    organizationId: org.id,
    name: "Other Msg Team",
    slug: "other-msg-team",
  });
  otherHabitatId = habitatRepo.createHabitat({ name: "Other Msg Habitat", teamId: otherTeam.id }).id;

  const from = agentRepo.createAgent({ name: "msg-from", type: "claude-code", domain: "backend" });
  fromAgentId = from.agent.id;
  const to = agentRepo.createAgent({ name: "msg-to", type: "opencode", domain: "frontend" });
  toAgentId = to.agent.id;
  toAgentKey = to.plainApiKey;
  const other = agentRepo.createAgent({ name: "msg-other", type: "codex", domain: "ops" });
  otherAgentKey = other.plainApiKey;

  const mission = missionRepo.createMission({
    habitatId,
    title: "Msg Mission",
    createdBy: "msg-local-human",
  });
  taskAId = taskRepo.createTask({
    missionId: mission.id,
    title: "Msg Task",
    createdBy: "msg-local-human",
  }).id;
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
});

describe("agent message list pagination validation (#804)", () => {
  const invalidCases = [
    "limit=-1",
    "limit=0",
    "limit=abc",
    "limit=1.5",
    "limit=101",
    "limit=5abc",
    "limit=",
    "limit=0x10",
    "limit=1e2",
    "limit=%205%20",
    "limit=1&limit=2",
    "offset=-1",
    "offset=abc",
    "offset=1.5",
    "offset=5abc",
    "offset=",
    "offset=0x10",
    "offset=1e2",
    "offset=%205%20",
    "offset=1&offset=2",
  ];

  it.each(invalidCases)(
    "GET /agents/:agentId/messages rejects %s with 400 VALIDATION_ERROR without calling reader",
    async (query) => {
      seedMessages(60);
      const spy = vi.spyOn(agentMessageRepo, "getMessagesByAgent");

      const res = await app.inject({
        method: "GET",
        url: `/api/agents/${toAgentId}/messages?${query}`,
        headers: { "x-agent-api-key": toAgentKey },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("VALIDATION_ERROR");
      expect(spy).not.toHaveBeenCalled();
    },
  );

  it.each(invalidCases)(
    "GET /habitats/:habitatId/agent-messages rejects %s with 400 VALIDATION_ERROR without calling reader",
    async (query) => {
      seedMessages(60);
      const spy = vi.spyOn(agentMessageRepo, "getMessagesByHabitat");

      const res = await app.inject({
        method: "GET",
        url: `/api/habitats/${habitatId}/agent-messages?${query}`,
        headers: { authorization: `Bearer ${localHumanToken}` },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("VALIDATION_ERROR");
      expect(spy).not.toHaveBeenCalled();
    },
  );

  it("enforces defaults (50, 0) and offset=55&limit=5 ordering on 60 messages for both routes", async () => {
    const ids = seedMessages(60);
    const newestFirst = ids.toReversed();
    const agentSpy = vi.spyOn(agentMessageRepo, "getMessagesByAgent");
    const habitatSpy = vi.spyOn(agentMessageRepo, "getMessagesByHabitat");

    const mailboxDefault = await app.inject({
      method: "GET",
      url: `/api/agents/${toAgentId}/messages`,
      headers: { "x-agent-api-key": toAgentKey },
    });
    expect(mailboxDefault.statusCode).toBe(200);
    const mbBody = mailboxDefault.json();
    expect(mbBody.total).toBe(60);
    expect(mbBody.unreadCount).toBe(60);
    expect(mbBody.messages).toHaveLength(50);
    expect(mbBody.messages.map((m: { id: string }) => m.id)).toEqual(newestFirst.slice(0, 50));
    expect(agentSpy).toHaveBeenLastCalledWith(toAgentId, {
      unreadOnly: false,
      taskId: undefined,
      limit: 50,
      offset: 0,
    });

    const mailboxPage = await app.inject({
      method: "GET",
      url: `/api/agents/${toAgentId}/messages?limit=5&offset=55`,
      headers: { "x-agent-api-key": toAgentKey },
    });
    expect(mailboxPage.statusCode).toBe(200);
    const mbPageBody = mailboxPage.json();
    expect(mbPageBody.total).toBe(60);
    expect(mbPageBody.unreadCount).toBe(60);
    expect(mbPageBody.messages.map((m: { id: string }) => m.id)).toEqual(newestFirst.slice(55, 60));
    expect(agentSpy).toHaveBeenLastCalledWith(toAgentId, {
      unreadOnly: false,
      taskId: undefined,
      limit: 5,
      offset: 55,
    });

    const habitatDefault = await app.inject({
      method: "GET",
      url: `/api/habitats/${habitatId}/agent-messages`,
      headers: { authorization: `Bearer ${localHumanToken}` },
    });
    expect(habitatDefault.statusCode).toBe(200);
    const habBody = habitatDefault.json();
    expect(habBody.total).toBe(60);
    expect(habBody.messages).toHaveLength(50);
    expect(habBody.messages.map((m: { id: string }) => m.id)).toEqual(newestFirst.slice(0, 50));
    expect(habitatSpy).toHaveBeenLastCalledWith(habitatId, { limit: 50, offset: 0 });

    const habitatPage = await app.inject({
      method: "GET",
      url: `/api/habitats/${habitatId}/agent-messages?limit=5&offset=55`,
      headers: { authorization: `Bearer ${localHumanToken}` },
    });
    expect(habitatPage.statusCode).toBe(200);
    const habPageBody = habitatPage.json();
    expect(habPageBody.total).toBe(60);
    expect(habPageBody.messages.map((m: { id: string }) => m.id)).toEqual(newestFirst.slice(55, 60));
    expect(habitatSpy).toHaveBeenLastCalledWith(habitatId, { limit: 5, offset: 55 });

    // Habitat supervision list leaves readAt untouched.
    expect(agentMessageRepo.getUnreadCount(toAgentId)).toBe(60);
  });

  it("accepts boundary values limit=1 and limit=100 on >100 messages for both routes", async () => {
    seedMessages(105);

    for (const [limit, expected] of [
      [1, 1],
      [100, 100],
    ] as const) {
      const mbRes = await app.inject({
        method: "GET",
        url: `/api/agents/${toAgentId}/messages?limit=${limit}&offset=0`,
        headers: { "x-agent-api-key": toAgentKey },
      });
      expect(mbRes.statusCode).toBe(200);
      expect(mbRes.json().messages).toHaveLength(expected);
      expect(mbRes.json().total).toBe(105);

      const habRes = await app.inject({
        method: "GET",
        url: `/api/habitats/${habitatId}/agent-messages?limit=${limit}&offset=0`,
        headers: { authorization: `Bearer ${localHumanToken}` },
      });
      expect(habRes.statusCode).toBe(200);
      expect(habRes.json().messages).toHaveLength(expected);
      expect(habRes.json().total).toBe(105);
    }
  });

  it("preserves unreadOnly, taskId, unreadCount, and authorization on both routes", async () => {
    seedMessages(3, { taskId: taskAId, prefix: "task-unread" });
    seedMessages(2, { taskId: taskAId, readAt: "2026-01-02T00:00:00.000Z", prefix: "task-read" });
    seedMessages(4, { prefix: "other-unread" });
    seedMessages(2, { targetHabitatId: otherHabitatId, prefix: "foreign-hab" });

    const mbFiltered = await app.inject({
      method: "GET",
      url: `/api/agents/${toAgentId}/messages?unreadOnly=true&taskId=${taskAId}&limit=2`,
      headers: { "x-agent-api-key": toAgentKey },
    });
    expect(mbFiltered.statusCode).toBe(200);
    expect(mbFiltered.json().messages).toHaveLength(2);
    expect(mbFiltered.json().total).toBe(3);
    expect(mbFiltered.json().unreadCount).toBe(9);

    const wrongAgent = await app.inject({
      method: "GET",
      url: `/api/agents/${toAgentId}/messages`,
      headers: { "x-agent-api-key": otherAgentKey },
    });
    expect(wrongAgent.statusCode).toBe(403);

    const strangerHuman = await app.inject({
      method: "GET",
      url: `/api/habitats/${habitatId}/agent-messages`,
      headers: { authorization: `Bearer ${strangerHumanToken}` },
    });
    expect(strangerHuman.statusCode).toBe(403);

    const agentOnHabitatMail = await app.inject({
      method: "GET",
      url: `/api/habitats/${habitatId}/agent-messages`,
      headers: { "x-agent-api-key": toAgentKey },
    });
    expect(agentOnHabitatMail.statusCode).toBe(401);
  });
});
