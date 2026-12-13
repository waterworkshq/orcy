import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { tasks, taskEvents } from "../db/schema/index.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { callLLM } from "../lib/llm.js";
import { createAgent } from "../repositories/agent.js";
import { createColumn } from "../repositories/column.js";
import { createHabitat } from "../repositories/habitat.js";
import { createMission } from "../repositories/mission.js";
import { createOrganization } from "../repositories/organization.js";
import { createTask } from "../repositories/taskCrud.js";
import * as taskReviewers from "../repositories/taskReviewer.js";
import { claimTask, startTask, submitTask } from "../repositories/taskStateMachine.js";
import { createTeam } from "../repositories/team.js";
import { addMember } from "../repositories/teamMember.js";
import { createUser } from "../repositories/user.js";

vi.mock("../lib/llm.js", () => ({
  getLLMConfig: () => ({ provider: "openai", apiKey: "synthetic-key", model: "synthetic-model" }),
  callLLM: vi.fn(),
}));

let app: HttpRuntimeHandle;
let teamMission: string;
let personalMission: string;
let member: Record<string, string>;
let memberViewer: Record<string, string>;
let outsider: Record<string, string>;
let outsiderAdmin: Record<string, string>;
let workerId: string;
let reviewerId: string;
let reviewer: Record<string, string>;

function makeHuman(id: string, role: "editor" | "admin" | "viewer") {
  const now = new Date().toISOString();
  createUser({ id, username: id, passwordHash: "synthetic", role, createdAt: now, updatedAt: now });
  const token = jwt.sign({ sub: id, username: id, role }, getJwtSecret(), {
    expiresIn: "1h", issuer: "orcy",
  });
  return { authorization: `Bearer ${token}` };
}

function makeMission(habitatId: string) {
  const column = createColumn({ habitatId, name: "Work", order: 0, requiresClaim: true });
  return createMission({ habitatId, columnId: column.id, title: "Example Mission", createdBy: "member" }).id;
}

function makeSubmittedTask(missionId: string) {
  const { id } = createTask({ missionId, title: "Example review", createdBy: "member" });
  expect(claimTask(id, workerId)).toMatchObject({ success: true, task: { status: "claimed" } });
  expect(startTask(id, workerId)?.status).toBe("in_progress");
  expect(submitTask(id, workerId, "Example result", [])?.status).toBe("submitted");
  return id;
}

function reviewState(taskId: string) {
  return {
    task: getDb().select().from(tasks).where(eq(tasks.id, taskId)).get(),
    events: getDb().select().from(taskEvents).where(eq(taskEvents.taskId, taskId)).all(),
    reviewers: taskReviewers.getByTaskId(taskId),
  };
}

beforeAll(async () => {
  await initTestDb();
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();

  member = makeHuman("member", "editor");
  memberViewer = makeHuman("member-viewer", "viewer");
  outsider = makeHuman("outsider", "editor");
  outsiderAdmin = makeHuman("outsider-admin", "admin");
  const organization = createOrganization({ name: "Example Org", slug: "task-access-org" });
  const team = createTeam({ organizationId: organization.id, name: "Team", slug: "task-access-team" });
  const otherTeam = createTeam({ organizationId: organization.id, name: "Other", slug: "task-access-other" });
  addMember({ teamId: team.id, userId: "member" });
  addMember({ teamId: team.id, userId: "member-viewer" });
  addMember({ teamId: otherTeam.id, userId: "outsider" });
  teamMission = makeMission(createHabitat({ name: "Team Habitat", teamId: team.id }).id);
  personalMission = makeMission(createHabitat({ name: "Personal Habitat" }).id);

  workerId = createAgent({ name: "Worker", type: "claude-code", domain: "fullstack" }).agent.id;
  const agent = createAgent({ name: "Reviewer", type: "claude-code", domain: "fullstack" });
  reviewerId = agent.agent.id;
  reviewer = { "x-agent-api-key": agent.plainApiKey };
});

afterAll(async () => {
  await app?.close();
  closeDb();
});

describe.each(["/api/v1", "/api"])("Team Task access on %s", (prefix) => {
  it.each([
    ["approve", {}, "approved"],
    ["reject", { reason: "Needs revision" }, "rejected"],
  ] as const)("requires membership for a human to %s a Team Task", async (action, payload, status) => {
    const decide = (id: string, headers: Record<string, string>) =>
      app.inject({ method: "POST", url: `${prefix}/tasks/${id}/${action}`, headers, payload });

    const taskId = makeSubmittedTask(teamMission);
    const before = reviewState(taskId);
    for (const headers of [outsider, outsiderAdmin]) {
      const response = await decide(taskId, headers);
      expect(response.statusCode).toBe(403);
      expect(response.json().code).toBe("BOARD_ACCESS_DENIED");
      expect(reviewState(taskId)).toEqual(before);
    }

    const viewer = await decide(taskId, memberViewer);
    expect(viewer.statusCode).toBe(403);
    expect(viewer.json().error).toContain("Only a human reviewer");
    expect(reviewState(taskId)).toEqual(before);

    expect((await decide(taskId, member)).statusCode).toBe(200);
    expect(reviewState(taskId).task?.status).toBe(status);

    const personal = makeSubmittedTask(personalMission);
    expect((await decide(personal, outsider)).statusCode).toBe(200);
    expect(reviewState(personal).task?.status).toBe(status);

    const agentTask = makeSubmittedTask(teamMission);
    const agentBefore = reviewState(agentTask);
    const unassigned = await decide(agentTask, reviewer);
    expect(unassigned.statusCode).toBe(403);
    expect(unassigned.json().error).toContain("pending reviewer assignment");
    expect(reviewState(agentTask)).toEqual(agentBefore);
    taskReviewers.create(agentTask, "agent", reviewerId);
    expect((await decide(agentTask, reviewer)).statusCode).toBe(200);
    expect(reviewState(agentTask).task?.status).toBe(status);
  });

  it("admits humans before calling the decomposition provider", async () => {
    const provider = vi.mocked(callLLM);
    provider.mockClear();
    provider.mockResolvedValue({ content: '{"tasks":[{"title":"Example proposal"}]}' });
    const { id } = createTask({
      missionId: teamMission, title: "Example Task", description: "Example description", createdBy: "member",
    });
    const personal = createTask({
      missionId: personalMission, title: "Personal Task", description: "Personal description", createdBy: "member",
    });
    const decompose = (taskId: string, headers: Record<string, string>) =>
      app.inject({ method: "POST", url: `${prefix}/tasks/${taskId}/decompose`, headers });
    const allTasks = getDb().select().from(tasks).all();
    const allEvents = getDb().select().from(taskEvents).all();

    for (const headers of [outsider, outsiderAdmin]) {
      const response = await decompose(id, headers);
      expect(response.statusCode).toBe(403);
      expect(response.json().code).toBe("BOARD_ACCESS_DENIED");
    }
    expect((await decompose(id, reviewer)).statusCode).toBe(401);
    expect(provider).not.toHaveBeenCalled();
    expect(getDb().select().from(tasks).all()).toEqual(allTasks);
    expect(getDb().select().from(taskEvents).all()).toEqual(allEvents);

    const allowed = await decompose(id, memberViewer);
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json().proposals).toEqual([expect.objectContaining({ title: "Example proposal" })]);
    expect((await decompose(personal.id, outsider)).statusCode).toBe(200);
    expect(provider).toHaveBeenCalledTimes(2);
  });
});
