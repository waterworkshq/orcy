import { afterEach, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { closeDb, getDb, initDb, initTestDb } from "../db/index.js";
import { taskEvents, taskReviewDecisions, tasks, users } from "../db/schema/index.js";
import { createHttpApplication } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { createAgent } from "../repositories/agent.js";
import { createColumn } from "../repositories/column.js";
import { createHabitat } from "../repositories/habitat.js";
import { createMission } from "../repositories/mission.js";
import { createOrganization } from "../repositories/organization.js";
import { createTeam } from "../repositories/team.js";
import { addMember } from "../repositories/teamMember.js";
import { createTask } from "../repositories/taskCrud.js";
import { create as addReviewer, findByTaskAndReviewer } from "../repositories/taskReviewer.js";
import { createEventWithClient } from "../repositories/events/event-crud.js";
import { claimTask, startTask } from "../repositories/taskStateMachine.js";
import { submitTask } from "../services/tasks/task-lifecycle.js";

afterEach(async () => {
  vi.useRealTimers();
  await closeDb();
});

function makeWorld() {
  const operator = "review-rate-operator";
  getDb().insert(users).values({
    id: operator, username: operator, passwordHash: "unused", role: "admin",
  }).run();
  const token = jwt.sign({ sub: operator, username: operator, role: "admin" }, getJwtSecret(), {
    expiresIn: "8d",
    issuer: "orcy",
  });
  const headers = { authorization: `Bearer ${token}` };
  const org = createOrganization({ name: "Metrics Org", slug: "review-metrics-org" });
  const team = createTeam({ organizationId: org.id, name: "Metrics Team", slug: "review-metrics-team" });
  addMember({ teamId: team.id, userId: operator, role: "member" });
  const makeHabitat = (name: string) => {
    const habitat = createHabitat({ name, teamId: team.id });
    const column = createColumn({ habitatId: habitat.id, name: "Todo" });
    const mission = createMission({
      habitatId: habitat.id, columnId: column.id, title: "Metrics Mission", createdBy: operator,
    });
    return { habitat, mission };
  };
  return { operator, headers, makeHabitat };
}

function makeAgent(name: string) {
  return createAgent({ name, type: "codex", domain: "backend" });
}

function runSubmission(taskId: string, agentId: string, claim = true) {
  if (claim) expect(claimTask(taskId, agentId).success).toBe(true);
  expect(startTask(taskId, agentId)?.status).toBe("in_progress");
  expect(submitTask(taskId, agentId, "Result", []).task?.status).toBe("submitted");
}

async function buildApp() {
  const app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  return app;
}

it.each(["sql.js", "native"])("attributes terminal human approval across metrics routes (%s)", async (driver) => {
  if (driver === "native") await initDb(":memory:");
  else await initTestDb();
  const { operator, headers, makeHabitat } = makeWorld();
  const { habitat, mission } = makeHabitat("Metrics Habitat");
  const { agent: worker } = makeAgent("Submitting Agent");
  const reviewed = createTask({ missionId: mission.id, title: "Reviewed result", createdBy: operator }).id;
  const open = createTask({ missionId: mission.id, title: "Still open result", createdBy: operator }).id;
  runSubmission(reviewed, worker.id);
  runSubmission(open, worker.id);

  const app = await buildApp();
  try {
    const approval = await app.inject({
      method: "POST", url: `/api/tasks/${reviewed}/approve`, headers, payload: {},
    });
    expect(approval.statusCode, approval.body).toBe(200);
    expect(approval.json().task.status).toBe("approved");

    const review = getDb().select().from(taskEvents).where(eq(taskEvents.taskId, reviewed))
      .all().find((event) => event.action === "approved");
    expect(review).toMatchObject({ actorType: "human", actorId: operator });

    const individual = await app.inject({ url: `/api/agents/${worker.id}/stats`, headers });
    const fleet = await app.inject({ url: "/api/agents/stats", headers });
    const dashboard = await app.inject({
      url: `/api/dashboard?habitatId=${habitat.id}&period=7d`, headers,
    });
    for (const response of [individual, fleet, dashboard]) {
      expect(response.statusCode, response.body).toBe(200);
    }
    expect({
      individual: individual.json().quality.approvalRate,
      fleet: fleet.json().agents[0].approvalRate,
      dashboard: dashboard.json().agentLeaderboard[0].approvalRate,
    }).toEqual({ individual: 0.5, fleet: 0.5, dashboard: 0.5 });
  } finally {
    await app.close();
  }
});

it.each(["sql.js", "native"])("keeps partial reviews, replay, rework rounds, and replacement claims distinct (%s)", async (driver) => {
  if (driver === "native") await initDb(":memory:");
  else await initTestDb();
  const { operator, headers, makeHabitat } = makeWorld();
  const { mission } = makeHabitat("Rework Habitat");
  const { agent: initial } = makeAgent("First Agent");
  const { agent: replacement } = makeAgent("Replacement Agent");
  const { agent: reviewer, plainApiKey } = makeAgent("Review-only Agent");
  const reviewHeaders = { "x-agent-api-key": plainApiKey };
  const task = createTask({ missionId: mission.id, title: "Rework", createdBy: operator });
  runSubmission(task.id, initial.id);
  addReviewer(task.id, "human", operator);
  addReviewer(task.id, "agent", reviewer.id);

  const app = await buildApp();
  try {
    const post = (action: string, actorHeaders: Record<string, string> = headers, payload: Record<string, unknown> = {}) =>
      app.inject({ method: "POST", url: `/api/tasks/${task.id}/${action}`, headers: actorHeaders, payload });
    const checkQuality = async (agentId: string, approvalRate: number | null, rejectionRate: number | null) => {
      const response = await app.inject({ url: `/api/agents/${agentId}/stats`, headers });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().quality).toMatchObject({ approvalRate, rejectionRate });
    };

    for (const _ of [1, 2]) {
      const partial = await post("approve");
      expect(partial.statusCode, partial.body).toBe(200);
      expect(partial.json().task.status).toBe("submitted");
    }
    expect(getDb().select().from(taskReviewDecisions).where(eq(taskReviewDecisions.taskId, task.id)).all())
      .toHaveLength(1);
    await checkQuality(initial.id, 0, 0);

    const reject = await post("reject", reviewHeaders, { reason: "Rework this result" });
    expect(reject.statusCode, reject.body).toBe(200);
    const replay = await post("reject", reviewHeaders, { reason: "Replay" });
    expect(replay.statusCode).toBeGreaterThanOrEqual(400);
    const taskAudit = () => getDb().select().from(taskEvents).where(eq(taskEvents.taskId, task.id)).all();
    const rejectEvent = taskAudit().find((event) => event.action === "rejected");
    expect(rejectEvent).toMatchObject({ actorType: "agent", actorId: reviewer.id });
    getDb().insert(taskEvents).values({ ...rejectEvent!, id: "duplicate-reject" }).run();

    runSubmission(task.id, initial.id, false);
    await checkQuality(initial.id, 0, 0.5);
    const reReject = await post("reject", reviewHeaders, { reason: "Still needs rework" });
    expect(reReject.statusCode, reReject.body).toBe(200);
    const reset = await post("retry");
    expect(reset.statusCode, reset.body).toBe(200);
    runSubmission(task.id, replacement.id);
    for (const [type, id] of [["human", operator], ["agent", reviewer.id]] as const) {
      if (!findByTaskAndReviewer(task.id, id, type)) addReviewer(task.id, type, id);
    }
    const human = await post("approve");
    expect(human.statusCode, human.body).toBe(200);
    expect(human.json().task.status).toBe("submitted");
    const final = await post("approve", reviewHeaders);
    expect(final.statusCode, final.body).toBe(200);
    expect(final.json().task.status).toBe("approved");
    const approvedEvents = taskAudit().filter((event) => event.action === "approved");
    expect(approvedEvents).toHaveLength(1);
    expect(approvedEvents[0]).toMatchObject({ actorType: "agent", actorId: reviewer.id });
    const submittedEvents = taskAudit().filter((event) => event.action === "submitted");
    expect(submittedEvents).toHaveLength(3);
    const firstAttempt = taskAudit().find((event) => event.action === "submitted"
      && event.actorId === initial.id && event.metadata?.reviewAttempt
      && (event.metadata.reviewAttempt as { round: number }).round === 0);
    expect(firstAttempt?.metadata?.reviewAttempt).toMatchObject({ generation: 1, round: 0 });
    expect(submittedEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        actorId: initial.id,
        metadata: expect.objectContaining({ reviewAttempt: expect.objectContaining({ generation: 1, round: 1 }) }),
      }),
      expect.objectContaining({
        actorId: replacement.id,
        metadata: expect.objectContaining({ reviewAttempt: expect.objectContaining({ round: 0 }) }),
      }),
    ]));
    const replacementAttempt = submittedEvents.find((event) => event.actorId === replacement.id)
      ?.metadata?.reviewAttempt as { generation: number; round: number };
    expect(replacementAttempt.generation).toBeGreaterThan(1);
    expect(approvedEvents[0].metadata?.reviewAttempt).toMatchObject({
      generation: replacementAttempt.generation,
      round: replacementAttempt.round,
    });
    getDb().insert(taskEvents).values([
      { ...approvedEvents[0], id: "duplicate-final-approval" },
      { ...approvedEvents[0], id: "intermediate-audit-fixture", toStatus: "submitted" },
      { ...submittedEvents[0], id: "duplicate-submission", timestamp: new Date(0).toISOString() },
    ]).run();

    await checkQuality(initial.id, 0, 1);
    await checkQuality(replacement.id, 1, 0);
    await checkQuality(reviewer.id, null, null);
    const fleet = await app.inject({ url: "/api/agents/stats", headers });
    expect(fleet.statusCode, fleet.body).toBe(200);
    expect(fleet.json()).toMatchObject({
      unresolvedReviewDecisions: 0,
      agents: expect.arrayContaining([
        expect.objectContaining({ agentId: initial.id, approvalRate: 0 }),
        expect.objectContaining({ agentId: replacement.id, approvalRate: 1 }),
        expect.objectContaining({ agentId: reviewer.id, approvalRate: null }),
      ]),
    });

    getDb().insert(taskEvents).values({
      ...approvedEvents[0], id: "contradictory-terminal-outcome", action: "rejected", toStatus: "rejected",
    }).run();
    await checkQuality(replacement.id, 0, 0);
    const ambiguousFleet = await app.inject({ url: "/api/agents/stats", headers });
    expect(ambiguousFleet.statusCode, ambiguousFleet.body).toBe(200);
    expect(ambiguousFleet.json().unresolvedReviewDecisions).toBe(1);
  } finally {
    await app.close();
  }
});

it.each(["sql.js", "native"])("uses submission habitat and both period boundaries, with separate legacy diagnostics (%s)", async (driver) => {
  if (driver === "native") await initDb(":memory:");
  else await initTestDb();
  vi.useFakeTimers({ toFake: ["Date"] });
  const end = Date.parse("2026-12-01T12:00:00.000Z");
  const start = end - 7 * 24 * 60 * 60 * 1000;
  vi.setSystemTime(start);
  const { operator, headers, makeHabitat } = makeWorld();
  const a = makeHabitat("Target Habitat");
  const b = makeHabitat("Other Habitat");
  const { agent: worker } = makeAgent("Worker");
  const { agent: legacyAgent } = makeAgent("Legacy Worker");
  const { agent: conflictAgent } = makeAgent("Conflicting History");
  const app = await buildApp();
  try {
    const fixture = (at: number, missionId: string, title: string) => {
      vi.setSystemTime(at);
      const task = createTask({ missionId, title, createdBy: operator });
      runSubmission(task.id, worker.id);
      return task.id;
    };
    const outsideStart = fixture(start - 1, a.mission.id, "Too old");
    const atStart = fixture(start, a.mission.id, "Start boundary");
    const otherHabitat = fixture(end - 100, b.mission.id, "Other habitat");
    const atEnd = fixture(end, a.mission.id, "Open at end");
    const afterEnd = fixture(end + 1, a.mission.id, "After end");

    vi.setSystemTime(end - 50);
    const conflictTask = createTask({ missionId: a.mission.id, title: "Conflicting outcome", createdBy: operator });
    runSubmission(conflictTask.id, conflictAgent.id);

    for (const id of [outsideStart, atStart, otherHabitat, afterEnd, conflictTask.id]) {
      vi.setSystemTime(id === afterEnd || id === atStart ? end + 2 : end);
      const response = await app.inject({
        method: "POST", url: `/api/tasks/${id}/approve`, headers, payload: {},
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().task.status).toBe("approved");
    }
    expect(getDb().select().from(tasks).where(eq(tasks.id, atEnd)).get()?.status).toBe("submitted");

    const conflictApproval = getDb().select().from(taskEvents)
      .where(eq(taskEvents.taskId, conflictTask.id)).all().find((event) => event.action === "approved")!;
    getDb().insert(taskEvents).values({
      ...conflictApproval, id: "outside-window-conflicting-decision", action: "rejected",
      toStatus: "rejected", timestamp: new Date(end + 2).toISOString(),
    }).run();

    vi.setSystemTime(end);
    const legacy = createTask({ missionId: a.mission.id, title: "Legacy", createdBy: operator });
    getDb().update(tasks).set({
      status: "approved", completedAt: new Date().toISOString(), assignedAgentId: legacyAgent.id,
    }).where(eq(tasks.id, legacy.id)).run();
    createEventWithClient(getDb(), {
      taskId: legacy.id, action: "submitted", actorType: "agent", actorId: legacyAgent.id,
      fromStatus: "in_progress", toStatus: "submitted",
    });
    const legacyReview = createEventWithClient(getDb(), {
      taskId: legacy.id, action: "approved", actorType: "human", actorId: operator,
      fromStatus: "submitted", toStatus: "approved",
    });
    getDb().update(taskEvents).set({ timestamp: "2026-12-02T02:00:00.000+14:00" })
      .where(eq(taskEvents.id, legacyReview.id)).run();
    createEventWithClient(getDb(), {
      taskId: legacy.id, action: "approved", actorType: "system", actorId: "github-webhook",
      fromStatus: "submitted", toStatus: "approved",
    });
    const otherLegacy = createTask({ missionId: b.mission.id, title: "Other legacy", createdBy: operator });
    createEventWithClient(getDb(), {
      taskId: otherLegacy.id, action: "rejected", actorType: "human", actorId: operator,
      fromStatus: "submitted", toStatus: "rejected",
    });
    vi.setSystemTime(start - 1);
    createEventWithClient(getDb(), {
      taskId: legacy.id, action: "rejected", actorType: "human", actorId: operator,
      fromStatus: "submitted", toStatus: "rejected",
    });

    vi.setSystemTime(end);
    const dashboard = await app.inject({
      url: `/api/dashboard?habitatId=${a.habitat.id}&period=7d`, headers,
    });
    expect(dashboard.statusCode, dashboard.body).toBe(200);
    expect(dashboard.json()).toMatchObject({
      unresolvedReviewDecisions: 2,
      agentLeaderboard: expect.arrayContaining([
        expect.objectContaining({ agentId: worker.id, approvalRate: 0.5 }),
        expect.objectContaining({ agentId: legacyAgent.id, approvalRate: null }),
        expect.objectContaining({ agentId: conflictAgent.id, approvalRate: 0 }),
      ]),
    });
    const individual = await app.inject({ url: `/api/agents/${legacyAgent.id}/stats`, headers });
    expect(individual.statusCode, individual.body).toBe(200);
    expect(individual.json().quality).toMatchObject({ approvalRate: null, rejectionRate: null });
    const fleet = await app.inject({ url: "/api/agents/stats", headers });
    expect(fleet.statusCode, fleet.body).toBe(200);
    expect(fleet.json()).toMatchObject({ unresolvedReviewDecisions: 4 });
  } finally {
    await app.close();
  }
});
