import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import jwt from "jsonwebtoken";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { sql } from "drizzle-orm";
import type { AutomationAction, AutomationEventType } from "@orcy/shared";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { registerErrorHandler } from "../errors/plugin.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import { createColumn } from "../repositories/column.js";
import { createHabitat } from "../repositories/habitat.js";
import { automationRoutes } from "../routes/automationRules.js";
import { pulseRoutes } from "../routes/pulse.js";
import { taskCodeEvidenceRoutes } from "../routes/codeEvidence.js";
import { scheduledTaskRoutes } from "../routes/scheduledTasks.js";
import { registerScheduledTaskHandler } from "../services/scheduledTaskService.js";
import { createMission } from "../repositories/mission.js";
import { createTask } from "../repositories/taskCrud.js";
import { createAgent } from "../repositories/agent.js";
import { createAutomationRule } from "../repositories/automationRule.js";
import { createOrganization } from "../repositories/organization.js";
import { createTeam } from "../repositories/team.js";
import { addMember } from "../repositories/teamMember.js";
import { createUser } from "../repositories/user.js";
import * as pulseRepo from "../repositories/pulse.js";
import { broadcastPulse, createPulseBatchAtomic, postMissionPulseSignal } from "../services/pulseService.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import * as chatService from "../services/chatService.js";
import * as webhookDispatcher from "../services/webhookDispatcher.js";

const secret = "automation-producer-wire-fixture";
function humanHeaders(subject: string) {
  return {
    authorization: `Bearer ${jwt.sign({ sub: subject, username: subject, role: "admin" }, secret, { issuer: "orcy" })}`,
  };
}
const headers = humanHeaders("operator");
const outsiderHeaders = humanHeaders("outsider");

let app: FastifyInstance;
let habitatId: string;

beforeEach(async () => {
  await initTestDb();
  setJwtSecret(secret);
  const now = new Date().toISOString();
  for (const id of ["operator", "outsider"]) {
    createUser({
      id, username: id, passwordHash: "unused", role: "admin", createdAt: now, updatedAt: now,
    });
  }
  const organization = createOrganization({ name: "Automation tests", slug: "automation-tests" });
  const team = createTeam({ organizationId: organization.id, name: "Test team", slug: "test-team" });
  addMember({ teamId: team.id, userId: "operator" });
  habitatId = createHabitat({ name: "Automation wire fixture", teamId: team.id }).id;
  createColumn({ habitatId, name: "Backlog", order: 0, requiresClaim: false });
  app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await registerErrorHandler(app);
  await app.register(automationRoutes);
  await app.register(pulseRoutes);
  await app.register(taskCodeEvidenceRoutes);
  await app.register(scheduledTaskRoutes);
});

afterEach(async () => {
  await app.close();
  closeDb();
});

function ruleInput(eventType: AutomationEventType) {
  return {
    name: eventType,
    enabled: true,
    trigger: { type: "event" as const, eventType },
    actions: [{ type: "notify" as const, recipients: [{ type: "habitat_admins" as const }], template: "Local fixture action" }] satisfies AutomationAction[],
    cooldownSeconds: 0,
  };
}

async function createRule(eventType: AutomationEventType, input: object = ruleInput(eventType)) {
  const response = await app.inject({
    method: "POST",
    url: `/habitats/${habitatId}/automation-rules`,
    headers,
    payload: input,
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json().id as string;
}

async function listRuns(ruleId: string) {
  const response = await app.inject({
    method: "GET",
    url: `/automation-rules/${ruleId}/runs`,
    headers,
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json().runs;
}


async function postPulse(scope: string, subject: string, extra: Record<string, unknown> = {}) {
  const posted = await app.inject({
    method: "POST", url: `${scope}/pulse`, headers,
    payload: { signalType: "context", subject, ...extra },
  });
  expect(posted.statusCode, posted.body).toBe(201);
  return posted.json().pulse.id as string;
}

const producers = [
  {
    eventType: "pulse.signal_posted",
    targetType: "pulse",
    produce: () => postPulse(`/habitats/${habitatId}`, "Ordinary Habitat Pulse"),
  },
  {
    eventType: "code_evidence.updated",
    targetType: "task",
    produce: async () => {
      const mission = createMission({ habitatId, title: "Evidence Mission", createdBy: "operator" });
      const task = createTask({ missionId: mission.id, title: "Evidence Task", createdBy: "operator" });
      const response = await app.inject({
        method: "POST", url: `/tasks/${task.id}/code-evidence/not-applicable`,
        headers, payload: { reasonCode: "docs_only" },
      });
      expect(response.statusCode, response.body).toBe(200);
      return task.id;
    },
  },
  {
    eventType: "scheduled_task.failed",
    targetType: "habitat",
    produce: async () => {
      const scheduledAt = new Date(Date.now() + 60_000).toISOString();
      const created = await app.inject({
        method: "POST", url: `/habitats/${habitatId}/scheduled-tasks`, headers,
        payload: { name: `Failing fixture ${randomUUID()}`, scheduleType: "once", scheduledAt,
          missionTitle: "Unused mission", tasksTemplate: [{ title: "Unused task" }] },
      });
      expect(created.statusCode, created.body).toBe(201);
      const scheduleId = created.json().scheduledTask.id as string;
      const key = "automation-producer-failing-handler";
      registerScheduledTaskHandler(key, () => ({ success: false, error: "Fixture failure" }));
      getDb().run(sql`UPDATE scheduled_tasks SET handler_key = ${key} WHERE id = ${scheduleId}`);
      const run = () => app.inject({
        method: "POST", url: `/scheduled-tasks/${scheduleId}/run`, headers,
        payload: { expectedScheduledFor: scheduledAt },
      });
      const failed = await run();
      expect(failed.statusCode, failed.body).toBe(200);
      expect(failed.json()).toMatchObject({ occurrenceState: "rejected", replayed: false });
      expect((await run()).json()).toMatchObject({ occurrenceState: "rejected", replayed: true });
      return habitatId;
    },
  },
] as const;

async function readRule(id: string) {
  const response = await app.inject({ url: `/automation-rules/${id}`, headers });
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

function approve(id: string, payload: { eventType: string; revisionId: string | null }, creds = headers) {
  return app.inject({ method: "POST", url: `/automation-rules/${id}/approve-event`, headers: creds, payload });
}

it.each(producers)("$eventType reaches only approved rules through its real producer", async ({ eventType, targetType, produce }) => {
  const existing = createAutomationRule({ ...ruleInput(eventType), habitatId, createdBy: "operator" });
  const fresh = await createRule(eventType);
  const unrelated = await createRule("sprint.started");
  const observed: string[] = [];
  const chat = vi.spyOn(chatService, "processEvent");
  const webhooks = vi.spyOn(webhookDispatcher, "dispatchWebhooks");
  const unsubscribe = sseBroadcaster.subscribe(habitatId, (event) => {
    if (event.type === eventType) observed.push(event.type);
  });
  try {
    const firstTarget = await produce();
    expect(observed).toHaveLength(1);
    expect(await listRuns(existing.id)).toEqual([]);
    expect(await listRuns(fresh)).toEqual([expect.objectContaining({
      status: "succeeded", targetType, targetId: firstTarget,
      actionResults: [expect.objectContaining({ actionType: "notify", status: "succeeded" })],
    })]);

    const { revisionId } = (await readRule(existing.id)).eventApproval;
    expect((await approve(existing.id, { eventType, revisionId }, outsiderHeaders)).statusCode).toBe(403);
    const approval = await approve(existing.id, { eventType, revisionId });
    expect(approval.statusCode, approval.body).toBe(200);
    expect(await listRuns(existing.id)).toEqual([]);
    const approvedTarget = await produce();
    expect(observed).toHaveLength(2);
    expect(await listRuns(existing.id)).toEqual([expect.objectContaining({
      status: "succeeded", targetType, targetId: approvedTarget,
      actionResults: [expect.objectContaining({ actionType: "notify", status: "succeeded" })],
    })]);
    expect(await listRuns(unrelated)).toEqual([]);
    expect(chat.mock.calls.some(([type]) => type === eventType)).toBe(false);
    expect(webhooks.mock.calls.some(([, event]) => event.type === eventType)).toBe(false);
    if (eventType === "code_evidence.updated") {
      expect(chat.mock.calls.some(([type]) => type === "task.updated")).toBe(true);
      expect(webhooks.mock.calls.some(([, event]) => event.type === "task.updated")).toBe(true);
    }
  } finally {
    chat.mockRestore();
    webhooks.mockRestore();
    unsubscribe();
  }
});

it("rejects stale approval and enforces Habitat access for affected writes and enablement", async () => {
  const eventType = "pulse.signal_posted";
  const id = createAutomationRule({ ...ruleInput(eventType), habitatId, createdBy: "operator" }).id;
  const url = `/automation-rules/${id}`;
  const enable = (creds = headers) => app.inject({ method: "POST", url: url + "/enable", headers: creds });
  const edit = (payload: object, creds = headers) => app.inject({ method: "PUT", url, headers: creds, payload });
  const trigger = (type: AutomationEventType) => ({ trigger: { type: "event", eventType: type } });
  expect((await enable()).statusCode).toBe(200);
  expect((await edit({ ...trigger(eventType), enabled: true })).statusCode).toBe(200);
  await postPulse(`/habitats/${habitatId}`, "Before explicit approval");
  expect(await listRuns(id)).toEqual([]);

  const stale = (await readRule(id)).eventApproval.revisionId;
  expect((await edit(trigger("code_evidence.updated"))).statusCode).toBe(200);
  expect((await approve(id, { eventType, revisionId: stale })).statusCode).toBe(409);
  expect((await edit(trigger(eventType))).statusCode).toBe(200);
  expect((await approve(id, { eventType, revisionId: stale })).statusCode).toBe(409);

  const reviewed = await readRule(id);
  const approval = await approve(id, { eventType, revisionId: reviewed.eventApproval.revisionId });
  expect(approval.statusCode, approval.body).toBe(200);
  const approved = await readRule(id);
  expect((await edit({ enabled: false, actions: [{ type: "create_signal", content: "Changed action" }] }, outsiderHeaders)).statusCode).toBe(403);
  expect(await readRule(id)).toEqual(approved);
  expect((await edit({
    condition: { type: "field", field: "raw.subject", operator: "equals", value: "Enabled with existing approval" },
  })).statusCode).toBe(200);
  const edited = await readRule(id);
  expect(edited.eventApproval).toMatchObject({ eventType, approved: true });
  expect(edited.eventApproval.revisionId).not.toBe(approved.eventApproval.revisionId);

  expect((await app.inject({ method: "POST", url: url + "/disable", headers })).statusCode).toBe(200);
  const disabled = await readRule(id);
  expect(disabled).toMatchObject({ enabled: false, eventApproval: { approved: true } });
  expect((await enable(outsiderHeaders)).statusCode).toBe(403);
  expect(await readRule(id)).toEqual(disabled);
  await postPulse(`/habitats/${habitatId}`, "Still disabled");
  expect(await listRuns(id)).toEqual([]);

  expect((await enable()).statusCode).toBe(200);
  expect((await readRule(id)).eventApproval.approved).toBe(true);
  const targetId = await postPulse(`/habitats/${habitatId}`, "Enabled with existing approval");
  expect(await listRuns(id)).toEqual([expect.objectContaining({
    status: "succeeded", targetId, conditionResult: expect.objectContaining({ conditionType: "field" }),
  })]);

  expect((await edit(trigger("code_evidence.updated"))).statusCode).toBe(200);
  expect((await edit(trigger(eventType))).statusCode).toBe(200);
  expect((await readRule(id)).eventApproval.approved).toBe(false);
  await postPulse(`/habitats/${habitatId}`, "Trigger changed after approval");
  expect(await listRuns(id)).toHaveLength(1);
});

it("keeps targeted threads, remote and system producers, and automation-created Pulse out of matching", async () => {
  const mission = createMission({ habitatId, title: "Pulse Mission", createdBy: "operator" });
  const scope = `/missions/${mission.id}`;
  const { agent, plainApiKey } = createAgent({ name: "Pulse target", type: "codex", domain: "test" });
  const pulseRule = await createRule("pulse.signal_posted");
  const createSignalRule = await createRule("code_evidence.updated", {
    ...ruleInput("code_evidence.updated"),
    actions: [{ type: "create_signal", content: "Causal control" }],
  });
  const targeted = await postPulse(scope, "Addressed directly", { toAgentId: agent.id });
  const reply = await postPulse(scope, "Unaddressed reply in targeted thread", { replyToId: targeted });
  const getPulse = vi.spyOn(pulseRepo, "getPulseById");
  try {
    await postPulse(scope, "Nested reply in targeted thread", { replyToId: reply });
    // Reply admission reads the immediate parent. The ancestry check must
    // avoid adding one repository read per parent.
    expect(getPulse).toHaveBeenCalledTimes(1);
  } finally {
    getPulse.mockRestore();
  }
  const otherMission = createMission({ habitatId, title: "Other Mission", createdBy: "operator" });
  const parentFields = {
    habitatId, fromType: "human" as const, fromId: "operator", signalType: "context" as const,
  };
  const outside = pulseRepo.createPulse({
    ...parentFields, missionId: otherMission.id, subject: "Root in a different Mission",
  });
  await postPulse(scope, "Reply spanning Missions", { replyToId: outside.id });

  const cycle = pulseRepo.createPulse({
    ...parentFields, missionId: mission.id, subject: "Cyclic stored ancestry",
  });
  getDb().run(sql`UPDATE pulses SET reply_to_id = id WHERE id = ${cycle.id}`);
  await postPulse(scope, "Reply into a stored cycle", { replyToId: cycle.id });

  postMissionPulseSignal({
    missionId: mission.id, caller: { type: "remote_human", id: "remote-test" },
    body: { signalType: "context", subject: "Remote service path" },
  });
  createPulseBatchAtomic([{
    missionId: mission.id, habitatId, fromType: "system", fromId: "system",
    isAuto: true, signalType: "context", subject: "System batch signal",
  }]);
  const taskId = await producers[1].produce();
  const runs = await listRuns(createSignalRule);
  expect(runs).toEqual([expect.objectContaining({ status: "succeeded", targetId: taskId })]);
  const generated = pulseRepo.getPulseById(runs[0].actionResults[0].result.pulseId);
  expect(generated).toMatchObject({ fromType: "system", fromId: `automation:${createSignalRule}`, isAuto: true });
  broadcastPulse(generated!);
  expect(await listRuns(pulseRule)).toEqual([]);

  const humanTarget = await postPulse(scope, "Ordinary Mission Pulse");
  const humanReply = await postPulse(scope, "Ordinary Mission reply", { replyToId: humanTarget });
  const agentPost = await app.inject({
    method: "POST", url: `${scope}/pulse`, headers: { "x-agent-api-key": plainApiKey },
    payload: { signalType: "context", subject: "Ordinary Agent Pulse" },
  });
  expect(agentPost.statusCode, agentPost.body).toBe(201);
  const pulseRuns = await listRuns(pulseRule);
  expect(pulseRuns).toHaveLength(3);
  expect(pulseRuns).toEqual(expect.arrayContaining([
    expect.objectContaining({ status: "succeeded", targetId: humanTarget }),
    expect.objectContaining({ status: "succeeded", targetId: humanReply }),
    expect.objectContaining({ status: "succeeded", targetId: agentPost.json().pulse.id }),
  ]));
});
