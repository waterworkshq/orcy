import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { notificationDeliveries, users } from "../db/schema/index.js";
import * as organizationRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as memberRepo from "../repositories/teamMember.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as agentRepo from "../repositories/agent.js";
import * as eventRepo from "../repositories/notificationEvent.js";
import * as deliveryRepo from "../repositories/notificationDelivery.js";

const JWT_SECRET = "dev-secret-change-in-production";
const HUMAN_ID = "notif-paging-human";
const STRANGER_ID = "notif-paging-stranger";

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
let agentAId: string;
let agentAKey: string;
let agentBId: string;
let humanToken: string;
let strangerToken: string;

function seedDeliveries(
  count: number,
  recipientType: "human" | "agent",
  recipientId: string,
  options?: {
    targetHabitatId?: string;
    status?: string;
    prefix?: string;
    startOffset?: number;
  },
): string[] {
  const db = getDb();
  const targetHabitat = options?.targetHabitatId ?? habitatAId;
  const event = eventRepo.createNotificationEvent({
    habitatId: targetHabitat,
    eventType: "task.assigned",
    sourceType: "task",
    severity: "info",
    title: "Paging event",
    body: "Paging body",
    createdByType: "system",
  });
  const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const startOffset = options?.startOffset ?? 0;
  const prefix = options?.prefix ?? `del-${recipientType}`;
  const ids: string[] = [];

  for (let i = 0; i < count; i++) {
    const id = `${prefix}-${String(i).padStart(4, "0")}`;
    ids.push(id);
    const ts = new Date(baseMs + (startOffset + i) * 1000).toISOString();
    db.insert(notificationDeliveries)
      .values({
        id,
        eventId: event.id,
        habitatId: targetHabitat,
        recipientType,
        recipientId,
        status: options?.status ?? "delivered",
        required: false,
        channels: ["in_app"],
        pushEpoch: "restored",
        cadence: "immediate",
        createdAt: ts,
        updatedAt: ts,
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

  const org = organizationRepo.createOrganization({ name: "Notif Paging Org", slug: "notif-paging-org" });
  const team = teamRepo.createTeam({ organizationId: org.id, name: "Notif Team", slug: "notif-team" });
  habitatAId = habitatRepo.createHabitat({ name: "Notif Habitat A", teamId: team.id }).id;
  memberRepo.addMember({ teamId: team.id, userId: HUMAN_ID, role: "member" });

  const otherTeam = teamRepo.createTeam({
    organizationId: org.id,
    name: "Other Notif Team",
    slug: "other-notif-team",
  });
  habitatBId = habitatRepo.createHabitat({ name: "Notif Habitat B", teamId: otherTeam.id }).id;

  const agentA = agentRepo.createAgent({ name: "notif-paging-a", type: "claude-code", domain: "backend" });
  agentAId = agentA.agent.id;
  agentAKey = agentA.plainApiKey;
  const agentB = agentRepo.createAgent({ name: "notif-paging-b", type: "codex", domain: "ops" });
  agentBId = agentB.agent.id;
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
});

describe("notification inbox and history pagination validation (#805)", () => {
  const endpoints = ["inbox", "history"] as const;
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

  for (const endpoint of endpoints) {
    it.each(invalidCases)(
      `GET /notifications/${endpoint} rejects %s with 400 VALIDATION_ERROR without calling reader`,
      async (query) => {
        seedDeliveries(60, "agent", agentAId);
        seedDeliveries(60, "human", HUMAN_ID);
        const spy = vi.spyOn(
          deliveryRepo,
          endpoint === "inbox" ? "getActiveInbox" : "getDeliveryHistory",
        );

        const agentRes = await app.inject({
          method: "GET",
          url: `/api/habitats/${habitatAId}/notifications/${endpoint}?${query}`,
          headers: { "x-agent-api-key": agentAKey },
        });
        expect(agentRes.statusCode).toBe(400);
        expect(agentRes.json().code).toBe("VALIDATION_ERROR");

        const humanRes = await app.inject({
          method: "GET",
          url: `/api/habitats/${habitatAId}/notifications/${endpoint}?${query}`,
          headers: { authorization: `Bearer ${humanToken}` },
        });
        expect(humanRes.statusCode).toBe(400);
        expect(humanRes.json().code).toBe("VALIDATION_ERROR");
        expect(spy).not.toHaveBeenCalled();
      },
    );
  }

  it("enforces defaults (50, 0), offset=55, limit=5 newest-first ordering, and recipient isolation on 60 deliveries for human and agent", async () => {
    const agentIds = seedDeliveries(60, "agent", agentAId, { prefix: "agent-active" });
    const humanIds = seedDeliveries(60, "human", HUMAN_ID, { prefix: "human-active" });
    // Cleared deliveries belong in history only, not inbox.
    const clearedAgentIds = seedDeliveries(2, "agent", agentAId, {
      status: "cleared",
      prefix: "agent-cleared",
      startOffset: 60,
    });
    // Noise for other recipients and other habitats must stay isolated.
    seedDeliveries(5, "agent", agentBId, { prefix: "other-agent" });
    seedDeliveries(5, "human", agentAId, { prefix: "same-uuid-human" });
    seedDeliveries(5, "agent", HUMAN_ID, { prefix: "same-uuid-agent" });
    seedDeliveries(5, "agent", agentAId, { targetHabitatId: habitatBId, prefix: "other-habitat" });

    const inboxSpy = vi.spyOn(deliveryRepo, "getActiveInbox");
    const historySpy = vi.spyOn(deliveryRepo, "getDeliveryHistory");

    const agentInboxNewest = agentIds.toReversed();
    const humanInboxNewest = humanIds.toReversed();
    const agentHistoryNewest = [...agentIds, ...clearedAgentIds].toReversed();

    // Omitted params -> 50 rows, total 60 (agent inbox)
    const agentInboxDefault = await app.inject({
      method: "GET",
      url: `/api/habitats/${habitatAId}/notifications/inbox`,
      headers: { "x-agent-api-key": agentAKey },
    });
    expect(agentInboxDefault.statusCode).toBe(200);
    expect(agentInboxDefault.json().total).toBe(60);
    expect(agentInboxDefault.json().deliveries).toHaveLength(50);
    expect(agentInboxDefault.json().deliveries.map((d: { id: string }) => d.id)).toEqual(
      agentInboxNewest.slice(0, 50),
    );
    expect(inboxSpy).toHaveBeenLastCalledWith(habitatAId, "agent", agentAId, {
      limit: 50,
      offset: 0,
    });

    // offset=55 -> remaining 5 rows, total 60 (agent inbox)
    const agentInboxTail = await app.inject({
      method: "GET",
      url: `/api/habitats/${habitatAId}/notifications/inbox?offset=55`,
      headers: { "x-agent-api-key": agentAKey },
    });
    expect(agentInboxTail.statusCode).toBe(200);
    expect(agentInboxTail.json().total).toBe(60);
    expect(agentInboxTail.json().deliveries.map((d: { id: string }) => d.id)).toEqual(
      agentInboxNewest.slice(55, 60),
    );
    expect(inboxSpy).toHaveBeenLastCalledWith(habitatAId, "agent", agentAId, {
      limit: 50,
      offset: 55,
    });

    // limit=5 -> 5 newest rows, total 60 (human inbox)
    const humanInboxTop5 = await app.inject({
      method: "GET",
      url: `/api/habitats/${habitatAId}/notifications/inbox?limit=5`,
      headers: { authorization: `Bearer ${humanToken}` },
    });
    expect(humanInboxTop5.statusCode).toBe(200);
    expect(humanInboxTop5.json().total).toBe(60);
    expect(humanInboxTop5.json().deliveries.map((d: { id: string }) => d.id)).toEqual(
      humanInboxNewest.slice(0, 5),
    );
    expect(inboxSpy).toHaveBeenLastCalledWith(habitatAId, "human", HUMAN_ID, {
      limit: 5,
      offset: 0,
    });

    // History includes cleared deliveries too (total 62 for agent, 60 for human).
    const agentHistoryTop5 = await app.inject({
      method: "GET",
      url: `/api/habitats/${habitatAId}/notifications/history?limit=5`,
      headers: { "x-agent-api-key": agentAKey },
    });
    expect(agentHistoryTop5.statusCode).toBe(200);
    expect(agentHistoryTop5.json().total).toBe(62);
    expect(agentHistoryTop5.json().deliveries.map((d: { id: string }) => d.id)).toEqual(
      agentHistoryNewest.slice(0, 5),
    );
    expect(historySpy).toHaveBeenLastCalledWith(habitatAId, "agent", agentAId, {
      limit: 5,
      offset: 0,
    });

    const humanHistoryDefault = await app.inject({
      method: "GET",
      url: `/api/habitats/${habitatAId}/notifications/history`,
      headers: { authorization: `Bearer ${humanToken}` },
    });
    expect(humanHistoryDefault.statusCode).toBe(200);
    expect(humanHistoryDefault.json().total).toBe(60);
    expect(humanHistoryDefault.json().deliveries).toHaveLength(50);

    const humanHistoryTail = await app.inject({
      method: "GET",
      url: `/api/habitats/${habitatAId}/notifications/history?offset=55`,
      headers: { authorization: `Bearer ${humanToken}` },
    });
    expect(humanHistoryTail.statusCode).toBe(200);
    expect(humanHistoryTail.json().total).toBe(60);
    expect(humanHistoryTail.json().deliveries.map((d: { id: string }) => d.id)).toEqual(
      humanInboxNewest.slice(55, 60),
    );
  });

  it("accepts boundary values limit=1 and limit=200 on >200 deliveries and preserves habitat access", async () => {
    seedDeliveries(205, "agent", agentAId, { prefix: "bound-agent" });

    for (const endpoint of endpoints) {
      for (const [limit, expected] of [
        [1, 1],
        [200, 200],
      ] as const) {
        const res = await app.inject({
          method: "GET",
          url: `/api/habitats/${habitatAId}/notifications/${endpoint}?limit=${limit}&offset=0`,
          headers: { "x-agent-api-key": agentAKey },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().deliveries).toHaveLength(expected);
        expect(res.json().total).toBe(205);
      }

      const forbiddenHuman = await app.inject({
        method: "GET",
        url: `/api/habitats/${habitatAId}/notifications/${endpoint}`,
        headers: { authorization: `Bearer ${strangerToken}` },
      });
      expect(forbiddenHuman.statusCode).toBe(403);
    }
  });
});
