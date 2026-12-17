/**
 * Issue #139 — task-notification EMAIL recipient authorization.
 *
 * Real repositories, real preference resolution, the real habitat-access
 * predicate (checkHabitatAccess), the real notification service, email service
 * and templates. Only the nodemailer transport is stubbed: the final
 * sendMail envelope is captured and no connection or mail is possible.
 *
 * The production path (sse/broadcaster.ts notifySafe -> processEvent) reaches
 * the same processEvent exercised here.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { FastifyRequest } from "fastify";
import jwt from "jsonwebtoken";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import * as agentRepo from "../repositories/agent.js";
import { and, eq, sql } from "drizzle-orm";

// SMTP env must be set before emailService.ts loads (it reads env at module
// scope); the transport itself is stubbed below so nothing is ever sent.
vi.hoisted(() => {
  process.env.SMTP_HOST = "smtp.proof.invalid";
  process.env.SMTP_USER = "proof-user";
  process.env.SMTP_PASS = "proof-pass";
  process.env.SMTP_FROM = "noreply@proof.invalid";
});

interface CapturedEnvelope {
  from: string;
  to: string;
  subject: string;
  html: string;
}

const sentEnvelopes: CapturedEnvelope[] = [];

vi.mock("nodemailer", () => ({
  default: {
    createTransport: () => ({
      sendMail: async (envelope: CapturedEnvelope) => {
        sentEnvelopes.push(envelope);
      },
    }),
  },
}));

import { initTestDb, closeDb, getDb } from "../db/index.js";
import * as userRepo from "../repositories/user.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as organizationRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as teamMemberRepo from "../repositories/teamMember.js";
import * as prefRepo from "../repositories/notificationPreferences.js";
import * as columnRepo from "../repositories/column.js";
import { processEvent, type NotificationEventType } from "../services/notificationService.js";
import { checkHabitatAccess } from "../middleware/realtimeAuth.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { notificationPreferences } from "../db/schema/index.js";
import * as subscriptionRepo from "../repositories/notificationSubscription.js";

const TASK_TITLE = "Proof Secret Title Alpha";
const TEAM_HABITAT_NAME = "Proof Private Team Habitat";
const NONMEMBER_ADMIN_EMAIL = "proof-admin-external@example.invalid";
const MEMBER_ADMIN_EMAIL = "proof-member@example.invalid";
const ACTOR_EMAIL = "proof-actor@example.invalid";

const EVENTS: Array<[NotificationEventType, "taskSubmitted" | "taskOverdue" | "taskPriorityChanged", string]> = [
  ["task.submitted", "taskSubmitted", "Task submitted for review: "],
  ["task.overdue", "taskOverdue", "Task overdue: "],
  ["task.priority_changed", "taskPriorityChanged", "Task priority changed: "],
];

function mkUser(id: string, username: string, role: "admin" | "editor", email: string): void {
  const now = new Date().toISOString();
  userRepo.createUser({
    id,
    username,
    passwordHash: "proof-hash",
    displayName: username,
    role,
    createdAt: now,
    updatedAt: now,
  });
  userRepo.updateUserEmail(id, email);
}

function seedTeamHabitatWorld() {
  const org = organizationRepo.createOrganization({ name: "proof-org", slug: "proof-org" });
  const team = teamRepo.createTeam({ organizationId: org.id, name: "proof-team", slug: "proof-team" });
  const habitat = habitatRepo.createHabitat({ name: TEAM_HABITAT_NAME, teamId: team.id });
  columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });

  mkUser("proof-actor", "proof-actor", "editor", ACTOR_EMAIL);
  teamMemberRepo.addMember({ teamId: team.id, userId: "proof-actor", role: "member" });
  // Deployment-wide admin with NO membership in the habitat's team.
  mkUser("proof-admin-ext", "proof-admin-ext", "admin", NONMEMBER_ADMIN_EMAIL);
  // Membership control: deployment-wide admin who IS a team member.
  mkUser("proof-member-admin", "proof-member-admin", "admin", MEMBER_ADMIN_EMAIL);
  teamMemberRepo.addMember({ teamId: team.id, userId: "proof-member-admin", role: "admin" });

  const mission = missionRepo.createMission({
    habitatId: habitat.id,
    title: "Proof Mission",
    createdBy: "proof-actor",
  });
  const task = taskRepo.createTask({
    missionId: mission.id,
    title: TASK_TITLE,
    createdBy: "proof-actor",
  });
  return { teamId: team.id, habitatId: habitat.id, missionId: mission.id, taskId: task.id };
}

function seedPersonalHabitatWorld() {
  // Personal habitats have no team, so the nonmember admin is admitted by the
  // personal-habitat rule itself — these users must exist here too.
  mkUser("proof-actor", "proof-actor", "editor", ACTOR_EMAIL);
  mkUser("proof-admin-ext", "proof-admin-ext", "admin", NONMEMBER_ADMIN_EMAIL);
  const habitat = habitatRepo.createHabitat({ name: "Proof Personal Habitat" });
  columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
  const mission = missionRepo.createMission({
    habitatId: habitat.id,
    title: "Proof Personal Mission",
    createdBy: "proof-actor",
  });
  const task = taskRepo.createTask({
    missionId: mission.id,
    title: TASK_TITLE,
    createdBy: "proof-actor",
  });
  return { habitatId: habitat.id, taskId: task.id };
}

function humanRequest(userId: string): FastifyRequest {
  return { user: { id: userId, role: "admin" } } as unknown as FastifyRequest;
}

const sendsTo = (email: string): CapturedEnvelope[] =>
  sentEnvelopes.filter((envelope) => envelope.to === email);

function fireEvent(eventType: NotificationEventType, habitatId: string, taskId: string): Promise<void> {
  return processEvent(eventType, habitatId, {
    taskId,
    actorId: "proof-actor",
    oldPriority: eventType === "task.priority_changed" ? "medium" : undefined,
    newPriority: eventType === "task.priority_changed" ? "critical" : undefined,
  });
}

describe("legacy email preference inheritance", () => {
  let app: HttpRuntimeHandle;

  beforeEach(async () => {
    await initTestDb();
    sentEnvelopes.length = 0;
    app = await createHttpApplication({ logger: false });
    await app.installPluginRoutes([]);
    await app.finalize();
  });

  afterEach(async () => {
    await app.close();
    closeDb();
  });

  async function settings(method: "GET" | "PUT" | "POST", path: string, payload?: object, userId = "proof-member-admin") {
    const token = jwt.sign({ sub: userId, username: userId, role: "admin" },
      getJwtSecret(), { issuer: "orcy" });
    return app.inject({ method, url: `/api/${path}`, headers: { authorization: `Bearer ${token}` }, payload });
  }

  async function saved(method: "GET" | "PUT" | "POST", path: string, payload?: object) {
    const response = await settings(method, path, payload);
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  }

  function storedOverride(habitatId: string, userId = "proof-member-admin") {
    return getDb().select().from(notificationPreferences).where(and(
      eq(notificationPreferences.userId, userId),
      eq(notificationPreferences.habitatId, habitatId),
    )).get();
  }

  it.each([
    ["GET", undefined],
    ["PUT", { taskMentioned: false }],
    ["PUT", { inherit: true }],
  ] as const)("denies a private Habitat preference request from a nonmember (%s %j)", async (method, payload) => {
    const { habitatId } = seedTeamHabitatWorld();
    const path = `habitats/${habitatId}/notification-preferences`;
    const nonmember = "proof-admin-ext";
    prefRepo.upsertPreferences(nonmember, habitatId, { taskMentioned: true });
    const before = storedOverride(habitatId, nonmember);
    expect(before?.taskMentioned).toBe(1);

    const response = await settings(method, path, payload, nonmember);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: "BOARD_ACCESS_DENIED" });
    expect(storedOverride(habitatId, nonmember)).toEqual(before);
  });

  it("scopes admitted preference writes to the signed-in member", async () => {
    const { habitatId, teamId } = seedTeamHabitatWorld();
    const path = `habitats/${habitatId}/notification-preferences`;
    const otherMember = "proof-admin-ext";
    teamMemberRepo.addMember({ teamId, userId: otherMember, role: "member" });
    prefRepo.upsertPreferences(otherMember, habitatId, { taskMentioned: true });
    const otherOverride = storedOverride(habitatId, otherMember);
    expect(otherOverride?.taskMentioned).toBe(1);
    expect(await saved("GET", path)).toEqual({ preferences: null });
    expect((await saved("PUT", path, { taskMentioned: false })).preferences).toMatchObject({
      userId: "proof-member-admin", taskMentioned: false,
    });
    expect(await saved("PUT", path, { inherit: true })).toEqual({ preferences: null });
    expect(await saved("GET", path)).toEqual({ preferences: null });
    expect(storedOverride(habitatId, otherMember)).toEqual(otherOverride);
  });

  it("lets a nonmember manage their own account-level notification settings", async () => {
    seedTeamHabitatWorld();
    const nonmember = "proof-admin-ext";
    const path = "users/me/notification-preferences";
    const update = await settings("PUT", path, { taskMentioned: false }, nonmember);
    expect(update.statusCode).toBe(200);
    const email = await settings("PUT", "users/me/email", { email: "updated@example.invalid" }, nonmember);
    expect(email.statusCode).toBe(200);
    const read = await settings("GET", path, undefined, nonmember);
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({
      email: "updated@example.invalid",
      preferences: { userId: nonmember, habitatId: null, taskMentioned: false },
    });
  });

  it("honors a global opt-out before and after a fresh Habitat settings read", async () => {
    const { habitatId, taskId } = seedTeamHabitatWorld();
    const path = `habitats/${habitatId}/notification-preferences`;
    await saved("PUT", "users/me/notification-preferences", { taskSubmitted: false });

    await fireEvent("task.submitted", habitatId, taskId);
    expect(sentEnvelopes).toEqual([]);
    expect(storedOverride(habitatId)).toBeUndefined();
    expect(await saved("GET", path)).toEqual({ preferences: null });
    expect(storedOverride(habitatId)).toBeUndefined();
    await fireEvent("task.submitted", habitatId, taskId);
    expect(sentEnvelopes).toEqual([]);
    expect(storedOverride(habitatId)).toBeUndefined();
  });

  it("uses the global mention preference across a fresh Habitat settings read", async () => {
    const { habitatId, taskId } = seedTeamHabitatWorld();
    const path = `habitats/${habitatId}/notification-preferences`;
    const globalPath = "users/me/notification-preferences";
    const mention = (mentionedUserId: string) =>
      processEvent("comment.mentioned", habitatId, { taskId, mentionedUserId, actorId: "proof-actor" });

    await saved("PUT", globalPath, { taskMentioned: false });
    await mention("proof-member-admin");
    expect(sentEnvelopes).toEqual([]);
    expect(await saved("GET", path)).toEqual({ preferences: null });
    await mention("proof-member-admin");
    expect(sentEnvelopes).toEqual([]);

    await saved("PUT", globalPath, { taskMentioned: true });
    await mention("proof-member-admin");
    await mention("proof-admin-ext");
    expect(sentEnvelopes.map(({ to }) => to)).toEqual([MEMBER_ADMIN_EMAIL]);
    expect(storedOverride(habitatId)).toBeUndefined();
  });

  it("reports the invalid preference field in a Habitat update", async () => {
    const { habitatId } = seedTeamHabitatWorld();
    const response = await settings("PUT", `habitats/${habitatId}/notification-preferences`, { taskMentioned: "no" });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      code: "VALIDATION_ERROR",
      details: { formErrors: [], fieldErrors: { taskMentioned: [expect.any(String)] } },
    });
    expect(storedOverride(habitatId)).toBeUndefined();
  });

  it("reports an upsert error when a Habitat override insert fails", async () => {
    const { habitatId } = seedTeamHabitatWorld();
    getDb().run(sql`
      CREATE TEMP TRIGGER reject_override_insert BEFORE INSERT ON notification_preferences
      BEGIN SELECT RAISE(ABORT, 'synthetic override insert failure'); END
    `);
    const response = await settings("PUT", `habitats/${habitatId}/notification-preferences`, { taskMentioned: true });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({
      code: "REPOSITORY_ERROR",
      details: { entity: "notificationPreference", operation: "upsert" },
    });
    expect(response.json().details).not.toHaveProperty("entityId");
    expect(storedOverride(habitatId)).toBeUndefined();
  });

  it("omits an unconfirmed row ID when a Habitat override update fails", async () => {
    const { habitatId } = seedTeamHabitatWorld();
    const path = `habitats/${habitatId}/notification-preferences`;
    const original = await saved("PUT", path, { taskMentioned: false });
    getDb().run(sql`
      CREATE TEMP TRIGGER reject_override_update BEFORE UPDATE ON notification_preferences
      BEGIN SELECT RAISE(ABORT, 'synthetic override update failure'); END
    `);

    const response = await settings("PUT", path, { taskMentioned: true });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({
      code: "REPOSITORY_ERROR",
      details: { entity: "notificationPreference", operation: "upsert" },
    });
    expect(response.json().details).not.toHaveProperty("entityId");
    expect(await saved("GET", path)).toEqual(original);
  });

  it("sends an inherited default-off approval only to an admitted account with an email", async () => {
    const { habitatId, taskId } = seedTeamHabitatWorld();
    const realGetTask = taskRepo.getTaskById;
    let assignee = "proof-member-admin";
    // Legacy approvals reuse assignedAgentId as a human recipient ID. The
    // tasks FK targets agents, so override only that field on the real task.
    const taskLookup = vi.spyOn(taskRepo, "getTaskById").mockImplementation((id) => {
      const task = realGetTask(id);
      return task && { ...task, assignedAgentId: assignee };
    });
    try {
      await saved("PUT", "users/me/notification-preferences", { taskApproved: true });
      prefRepo.upsertPreferences("proof-admin-ext", null, { taskApproved: true });
      await fireEvent("task.approved", habitatId, taskId);
      assignee = "proof-admin-ext";
      await fireEvent("task.approved", habitatId, taskId);
      expect(sentEnvelopes.map(({ to }) => to)).toEqual([MEMBER_ADMIN_EMAIL]);
      expect(storedOverride(habitatId)).toBeUndefined();

      await saved("PUT", "users/me/email", { email: null });
      assignee = "proof-member-admin";
      await fireEvent("task.approved", habitatId, taskId);
      expect(sentEnvelopes.map(({ to }) => to)).toEqual([MEMBER_ADMIN_EMAIL]);
    } finally {
      taskLookup.mockRestore();
    }
  });

  it("saves both override directions, preserves partial updates, and restores inheritance", async () => {
    const { habitatId, taskId } = seedTeamHabitatWorld();
    const path = `habitats/${habitatId}/notification-preferences`;
    const globalPath = "users/me/notification-preferences";
    await saved("PUT", globalPath, { taskSubmitted: false, taskAssigned: false });
    expect(await saved("PUT", path, {})).toEqual({ preferences: null });
    const first = await saved("PUT", path, { taskSubmitted: true });
    expect(first.preferences).toMatchObject({ taskAssigned: false, taskSubmitted: true });
    await fireEvent("task.submitted", habitatId, taskId);
    expect(sentEnvelopes.map(({ to }) => to)).toEqual([MEMBER_ADMIN_EMAIL]);
    sentEnvelopes.length = 0;

    await saved("PUT", globalPath, { taskSubmitted: true, taskAssigned: true });
    const second = await saved("PUT", path, { taskSubmitted: false });
    expect(second.preferences).toMatchObject({ id: first.preferences.id, taskAssigned: false, taskSubmitted: false });
    await fireEvent("task.submitted", habitatId, taskId);
    expect(sentEnvelopes).toEqual([]);

    expect((await settings("PUT", path, { inherit: true, taskSubmitted: true })).statusCode).toBe(400);
    expect(await saved("GET", path)).toEqual(second);
    expect(await saved("PUT", path, { inherit: true })).toEqual({ preferences: null });
    expect(await saved("PUT", path, { inherit: true })).toEqual({ preferences: null });
    expect(await saved("GET", path)).toEqual({ preferences: null });
    expect(storedOverride(habitatId)).toBeUndefined();
    await fireEvent("task.submitted", habitatId, taskId);
    expect(sentEnvelopes.map(({ to }) => to)).toEqual([MEMBER_ADMIN_EMAIL]);
    expect(storedOverride(habitatId)).toBeUndefined();
  });

  it.each([true, false])("preserves a historical row through reads and sends (former defaults: %s)", async (defaults) => {
    const { habitatId, taskId } = seedTeamHabitatWorld();
    // At the previous revision the implicit insert provided the same nine
    // booleans as these schema defaults, plus identity and timestamps.
    getDb().insert(notificationPreferences).values({
      id: "historical-override", userId: "proof-member-admin", habitatId,
      ...(defaults ? {} : { taskSubmitted: 0, taskApproved: 1 }),
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    }).run();
    const original = storedOverride(habitatId);
    await saved("PUT", "users/me/notification-preferences", { taskSubmitted: !defaults });
    const prefs = (await saved("GET", `habitats/${habitatId}/notification-preferences`)).preferences;
    expect(prefs).toMatchObject({ id: original?.id, taskSubmitted: defaults, taskApproved: !defaults });
    await fireEvent("task.submitted", habitatId, taskId);
    expect(sentEnvelopes.map(({ to }) => to)).toEqual(defaults ? [MEMBER_ADMIN_EMAIL] : []);
    expect(storedOverride(habitatId)).toEqual(original);
  });

  it("retains V2 migration defaults and subscriptions without persisting a legacy override", async () => {
    const { habitatId } = seedTeamHabitatWorld();
    const migration = `habitats/${habitatId}/notifications/admin/migrate-legacy`;
    const preferences = `habitats/${habitatId}/notification-preferences`;
    await saved("PUT", "users/me/notification-preferences", { taskAssigned: false, taskReviewAssigned: false });
    expect(await saved("GET", `${migration}/status`)).toEqual({ complete: false });
    expect(storedOverride(habitatId)).toBeUndefined();
    expect(await saved("POST", migration)).toMatchObject({ created: 2, errors: [] });
    expect(await saved("GET", `${migration}/status`)).toEqual({ complete: true });
    expect(storedOverride(habitatId)).toBeUndefined();
    const subscriptions = () => subscriptionRepo.getRecipientOverrides(habitatId, "human", "proof-member-admin");
    const original = subscriptions();
    expect(original).toHaveLength(2);
    expect(original.every((entry) => entry.enabled && entry.channels.includes("in_app"))).toBe(true);
    await saved("PUT", preferences, { taskAssigned: true });
    await saved("PUT", preferences, { inherit: true });
    expect(subscriptions()).toEqual(original);
  });

  it("queues Mission mention email from a Mission comment and honors preference opt-out", async () => {
    const { missionId, taskId } = seedTeamHabitatWorld();
    const auth = { authorization: `Bearer ${jwt.sign({ sub: "proof-actor", username: "proof-actor", role: "editor" }, getJwtSecret(), { issuer: "orcy" })}` };
    const comment = (content: string) =>
      app.inject({ method: "POST", url: `/api/missions/${missionId}/comments`, headers: auth, payload: { content } });
    const content = "Please review this @proof-member-admin";
    const response = await comment(content);
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json().comment.mentions).toMatchObject([{ mentionedType: "human", mentionedId: "proof-member-admin" }]);
    await vi.waitFor(() => expect(sendsTo(MEMBER_ADMIN_EMAIL)).toHaveLength(1));
    const [missionMail] = sendsTo(MEMBER_ADMIN_EMAIL);
    expect(missionMail).toMatchObject({ subject: expect.stringContaining("Proof Mission"), html: expect.stringContaining(">Mission:</td>") });
    expect(missionMail?.html).toContain(">Please review this @proof-member-admin</p>");
    sentEnvelopes.length = 0;
    prefRepo.upsertPreferences("proof-member-admin", null, { taskMentioned: false });
    const optOut = await comment("Opted out @proof-member-admin");
    expect(optOut.statusCode, optOut.body).toBe(201);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(sentEnvelopes).toEqual([]);
    prefRepo.upsertPreferences("proof-member-admin", null, { taskMentioned: true });
    const { plainApiKey } = agentRepo.createAgent({ name: "proof-mention-agent", type: "codex", domain: "ops" });
    const taskResponse = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/comments`,
      headers: { "x-agent-api-key": plainApiKey }, payload: { content: "Task ping @proof-member-admin" } });
    expect(taskResponse.statusCode, taskResponse.body).toBe(201);
    await vi.waitFor(() => expect(sendsTo(MEMBER_ADMIN_EMAIL)).toHaveLength(1));
    expect(sendsTo(MEMBER_ADMIN_EMAIL)[0]).toMatchObject({ subject: `You were mentioned in: ${TASK_TITLE}`, html: expect.stringContaining(">Task:</td>") });
  });

  it("drops a Mission mention whose Mission cannot be resolved", async () => {
    const { habitatId } = seedTeamHabitatWorld();
    await processEvent("comment.mentioned", habitatId, { missionId: "missing-mission", mentionedUserId: "proof-member-admin" });
    expect(sentEnvelopes).toEqual([]);
  });
});

describe("task email recipient authorization (issue #139)", () => {
  beforeEach(async () => {
    await initTestDb();
    sentEnvelopes.length = 0;
  });
  afterEach(() => closeDb());

  it("read-surface parity: checkHabitatAccess admits the member admin and denies the nonmember admin with 403 BOARD_ACCESS_DENIED", async () => {
    const { habitatId } = seedTeamHabitatWorld();
    await expect(checkHabitatAccess(humanRequest("proof-member-admin"), habitatId)).resolves.toBeUndefined();
    await expect(checkHabitatAccess(humanRequest("proof-admin-ext"), habitatId)).rejects.toMatchObject({
      statusCode: 403,
      code: "BOARD_ACCESS_DENIED",
    });
  });

  it.each(EVENTS)("%s: nonmember deployment-wide admin receives no email for a private team habitat", async (eventType) => {
    const { habitatId, taskId } = seedTeamHabitatWorld();
    await fireEvent(eventType, habitatId, taskId);
    const leaked = sendsTo(NONMEMBER_ADMIN_EMAIL);
    expect(leaked).toHaveLength(0);
    expect(leaked.map((e) => e.subject).join("\n")).not.toContain(TASK_TITLE);
    expect(leaked.map((e) => e.html).join("\n")).not.toContain(TEAM_HABITAT_NAME);
  });

  it.each(EVENTS)("%s: authorized member admin still receives the enabled email with habitat content", async (eventType, _prefField, subjectPrefix) => {
    const { habitatId, taskId } = seedTeamHabitatWorld();
    await fireEvent(eventType, habitatId, taskId);
    const received = sendsTo(MEMBER_ADMIN_EMAIL);
    expect(received).toHaveLength(1);
    expect(received[0].subject).toBe(subjectPrefix + TASK_TITLE);
    expect(received[0].html).toContain(TEAM_HABITAT_NAME);
  });

  it.each(EVENTS)("%s: preference opt-out suppresses delivery for the authorized member", async (eventType, prefField) => {
    const { habitatId, taskId } = seedTeamHabitatWorld();
    prefRepo.upsertPreferences("proof-member-admin", habitatId, { [prefField]: false });
    await fireEvent(eventType, habitatId, taskId);
    expect(sendsTo(MEMBER_ADMIN_EMAIL)).toHaveLength(0);
  });

  it.each(EVENTS)("%s: personal habitat keeps authenticated-human semantics — nonmember global admin still receives", async (eventType, _prefField, subjectPrefix) => {
    const { habitatId, taskId } = seedPersonalHabitatWorld();
    await fireEvent(eventType, habitatId, taskId);
    const received = sendsTo(NONMEMBER_ADMIN_EMAIL);
    expect(received).toHaveLength(1);
    expect(received[0].subject).toBe(subjectPrefix + TASK_TITLE);
  });

  it("missing habitat id fails closed: no email and no 'Unknown Habitat' disclosure fallback", async () => {
    const { taskId } = seedTeamHabitatWorld();
    await fireEvent("task.submitted", "habitat-that-does-not-exist", taskId);
    expect(sentEnvelopes).toHaveLength(0);
  });
});

// --- PR149 review fix: bounded authorization query work --------------------
//
// The disclosure gate must batch its reads ONCE PER EVENT (one habitat read +
// one current-membership query) no matter how many recipients the event fans
// out to. The per-recipient form issued two synchronous queries per global
// admin on every bulk task event (review finding on notificationService.ts).
// The tests above pin WHO is admitted; these pin the WORK: exact statement
// counts, so a regression back to per-recipient reads fails on query work.
//
// Instrumentation: every drizzle sql-js query goes through
// `client.prepare(sql)` (SQLiteSyncDialect -> SQLJsSession.prepareQuery), so
// wrapping the raw client's prepare captures each statement exactly once.
// The capture window closes before sendIfEnabled's preference/email reads
// (those run as Promise.allSettled microtasks after processEvent's
// synchronous section).
function captureAuthorizationStatements(run: () => unknown): string[] {
  const client = (
    getDb() as unknown as {
      session: { client: { prepare: (source: string) => unknown } };
    }
  ).session.client;
  const statements: string[] = [];
  const originalPrepare = client.prepare;
  client.prepare = (source: string) => {
    statements.push(source);
    return originalPrepare.call(client, source);
  };
  try {
    run();
  } finally {
    client.prepare = originalPrepare;
  }
  return statements;
}

describe("task email authorization query work (PR149 review)", () => {
  beforeEach(async () => {
    await initTestDb();
    sentEnvelopes.length = 0;
  });
  afterEach(() => closeDb());

  it("task.submitted authorizes N recipients with ONE habitat read and ONE membership query", async () => {
    const { teamId, habitatId, taskId } = seedTeamHabitatWorld();
    // Grow the recipient set: task.submitted fans out to EVERY deployment
    // admin. Base fixture contributes 3 admins (actor is editor); 5 more
    // here (2 current team members, 3 nonmembers) => 8 recipients.
    const expectedMemberEmails = [MEMBER_ADMIN_EMAIL];
    const expectedNonmemberEmails = [NONMEMBER_ADMIN_EMAIL];
    for (let n = 0; n < 5; n++) {
      const id = `proof-bulk-${n}`;
      const email = `${id}@example.invalid`;
      mkUser(id, id, "admin", email);
      if (n < 2) {
        teamMemberRepo.addMember({ teamId, userId: id, role: "member" });
        expectedMemberEmails.push(email);
      } else {
        expectedNonmemberEmails.push(email);
      }
    }

    // The fan-out set: every deployment admin is a task.submitted recipient.
    const recipients = userRepo.getAdmins();
    expect(recipients).toHaveLength(8);

    let pending: Promise<void> = Promise.resolve();
    const statements = captureAuthorizationStatements(() => {
      pending = fireEvent("task.submitted", habitatId, taskId);
    });
    await pending;

    // Bounded work — exact statement counts, independent of the 8-recipient
    // fan-out. Prepare-count arithmetic (drizzle sql-js session): a
    // field-projected `.all()` prepares the same SQL TWICE (once discarded
    // in `all()`, once inside `values()`); a `.get()` prepares ONCE. So the
    // batched gate = ONE logical membership query (2 prepares) + ONE
    // authorization habitat read (1 prepare), plus processEvent's own
    // habitat-name lookup (1 prepare) => 2 membership + 2 habitat prepares.
    // The per-recipient form this pins out = 8x2 membership + 1+8x1 habitat.
    expect(statements.filter((s) => s.includes('from "team_members"'))).toHaveLength(2);
    expect(statements.filter((s) => s.includes('from "habitats"'))).toHaveLength(2);

    // Delivery parity under the batched gate: exactly the current members.
    for (const email of expectedMemberEmails) {
      expect(sendsTo(email), email).toHaveLength(1);
    }
    for (const email of expectedNonmemberEmails) {
      expect(sendsTo(email), email).toHaveLength(0);
    }
    expect(sentEnvelopes).toHaveLength(expectedMemberEmails.length);
  });

  it("candidate set beyond SQLite's 32766 host-parameter ceiling still authorizes: habitat-keyed query, zero recipient-bound parameters", () => {
    const { habitatId } = seedTeamHabitatWorld();
    // 33001 candidates (1 real member + 33000 synthetic ids never inserted)
    // exceed SQLITE_MAX_VARIABLE_NUMBER (32766). An `in`-list keyed by the
    // candidate set would throw — and merely failing closed there would LOSE
    // the real member's notification. The membership query must therefore
    // bind only the habitat id and intersect in JS.
    const candidates = [
      "proof-member-admin",
      ...Array.from({ length: 33000 }, (_, n) => `synthetic-candidate-${n}`),
    ];
    let authorized: Set<string> = new Set();
    const statements = captureAuthorizationStatements(() => {
      authorized = teamMemberRepo.humansWithHabitatAccess(habitatId, candidates);
    });
    // Intersection semantics: exactly the real member, none of the synthetics,
    // and members NOT in the candidate set (proof-actor) stay out.
    expect(authorized).toEqual(new Set(["proof-member-admin"]));
    // Query shape: the membership SQL binds exactly ONE value (the habitat
    // id) — work independent of candidate-set size by construction.
    const membershipSql = statements.filter((s) => s.includes('from "team_members"'));
    expect(membershipSql).toHaveLength(2); // drizzle projected `.all()` double-prepare
    for (const sql of membershipSql) {
      expect(sql.split("?").length - 1).toBe(1);
    }
  });

  it("event with no recipients issues no membership query and no authorization habitat read", async () => {
    const { habitatId, taskId } = seedTeamHabitatWorld();
    // task.assigned with no assignedAgentId builds an empty queue.
    let pending: Promise<void> = Promise.resolve();
    const statements = captureAuthorizationStatements(() => {
      pending = fireEvent("task.assigned", habitatId, taskId);
    });
    await pending;
    expect(statements.filter((s) => s.includes('from "team_members"'))).toHaveLength(0);
    // Only processEvent's own habitat-name lookup runs.
    expect(statements.filter((s) => s.includes('from "habitats"'))).toHaveLength(1);
    expect(sentEnvelopes).toHaveLength(0);
  });
});

// --- SINGLE-USER admission query shape ---------------------------------------
//
// checkHabitatAccess (realtimeAuth middleware — presence heartbeat every 30s,
// mission/task guards) calls humanCanAccessHabitat for ONE user per request.
// Delegating that to the batch helper (humansWithHabitatAccess) would make
// every such request load the habitat's ENTIRE team roster. These tests pin
// the single-user query WORK: the
// membership query must bind BOTH the habitat id and the user id (selective
// predicate) and materialize at most one row, independent of team size.
//
// Instrumentation extends captureAuthorizationStatements with row counting:
// drizzle's projected `.all()` delegates to `values()`, which prepares its own
// statement, binds, and steps rows (the first prepared statement is discarded
// unexecuted) — so the executed statement is the one that binds.
interface CapturableStatement {
  bind: (params: unknown[]) => void;
  step: () => boolean;
  get: (...args: unknown[]) => unknown;
  getAsObject: (...args: unknown[]) => unknown;
  run: (...args: unknown[]) => unknown;
  free: () => void;
}

interface StatementWork {
  sql: string;
  boundParams: number;
  rowsStepped: number;
}

function captureAuthorizationWork(run: () => unknown): StatementWork[] {
  const client = (
    getDb() as unknown as {
      session: { client: { prepare: (source: string) => CapturableStatement } };
    }
  ).session.client;
  const work: StatementWork[] = [];
  const originalPrepare = client.prepare;
  client.prepare = (source: string) => {
    const stmt = originalPrepare.call(client, source);
    const entry: StatementWork = { sql: source, boundParams: 0, rowsStepped: 0 };
    work.push(entry);
    return {
      bind: (params: unknown[]) => {
        entry.boundParams = params.length;
        return stmt.bind(params);
      },
      step: () => {
        const hasRow = stmt.step();
        if (hasRow) entry.rowsStepped += 1;
        return hasRow;
      },
      get: (...args: unknown[]) => stmt.get(...args),
      getAsObject: (...args: unknown[]) => stmt.getAsObject(...args),
      run: (...args: unknown[]) => stmt.run(...args),
      free: () => stmt.free(),
    };
  };
  try {
    run();
  } finally {
    client.prepare = originalPrepare;
  }
  return work;
}

function assertSingleUserMembershipShape(work: StatementWork[], expectedRows: number): void {
  const membership = work.filter((w) => w.sql.includes('from "team_members"'));
  // drizzle projected `.all()` double-prepares; both carry the SQL shape.
  expect(membership).toHaveLength(2);
  for (const stmt of membership) {
    // Selective predicate: BOTH the habitat id and the USER id are bound
    // values — a habitat-only query (the batch shape) materializes the roster.
    expect(stmt.sql.split("?").length - 1).toBe(2);
  }
  // Exactly one statement really executes (binds); it materializes at most
  // the queried user's single row, never the team roster.
  const executed = membership.filter((stmt) => stmt.boundParams > 0);
  expect(executed).toHaveLength(1);
  expect(executed[0].boundParams).toBe(2);
  expect(executed[0].rowsStepped).toBe(expectedRows);
}

describe("single-user habitat admission query shape", () => {
  beforeEach(async () => {
    await initTestDb();
    sentEnvelopes.length = 0;
  });
  afterEach(() => closeDb());

  it("humanCanAccessHabitat binds the user predicate and materializes one row on a 3300-member team", () => {
    const { teamId, habitatId } = seedTeamHabitatWorld();
    for (let n = 0; n < 3300; n++) {
      const id = `proof-roster-${n}`;
      mkUser(id, id, "editor", `${id}@example.invalid`);
      teamMemberRepo.addMember({ teamId, userId: id, role: "member" });
    }

    let admitted = false;
    const memberWork = captureAuthorizationWork(() => {
      admitted = teamMemberRepo.humanCanAccessHabitat(habitatId, "proof-member-admin");
    });
    expect(admitted).toBe(true);
    assertSingleUserMembershipShape(memberWork, 1);

    let denied = true;
    const nonmemberWork = captureAuthorizationWork(() => {
      denied = teamMemberRepo.humanCanAccessHabitat(habitatId, "proof-admin-ext");
    });
    expect(denied).toBe(false);
    assertSingleUserMembershipShape(nonmemberWork, 0);
  });

  it("access parity on team and missing habitats: single-user and batch helpers agree", () => {
    const team = seedTeamHabitatWorld();
    const cases: Array<[string, string, boolean]> = [
      [team.habitatId, "proof-member-admin", true],
      [team.habitatId, "proof-actor", true],
      [team.habitatId, "proof-admin-ext", false],
      ["habitat-that-does-not-exist", "proof-member-admin", false],
    ];
    for (const [habitatId, userId, expected] of cases) {
      expect(teamMemberRepo.humanCanAccessHabitat(habitatId, userId), `${habitatId}/${userId}`).toBe(expected);
      expect(teamMemberRepo.humansWithHabitatAccess(habitatId, [userId]).has(userId), `${habitatId}/${userId}`).toBe(expected);
    }
  });

  it("access parity on personal habitats: single-user and batch helpers agree", () => {
    const personal = seedPersonalHabitatWorld();
    for (const userId of ["proof-actor", "proof-admin-ext"]) {
      expect(teamMemberRepo.humanCanAccessHabitat(personal.habitatId, userId), userId).toBe(true);
      expect(teamMemberRepo.humansWithHabitatAccess(personal.habitatId, [userId]).has(userId), userId).toBe(true);
    }
  });
});
