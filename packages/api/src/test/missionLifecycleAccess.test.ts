import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { issueHumanToken, setJwtSecret } from "../middleware/jwt-verification.js";
import { createAgent } from "../repositories/agent.js";
import { createColumn } from "../repositories/column.js";
import { getMissionEventsByMissionId } from "../repositories/events/event-feature.js";
import { createHabitat } from "../repositories/habitat.js";
import { createMission, getMissionById, updateMission } from "../repositories/mission.js";
import { createOrganization } from "../repositories/organization.js";
import { createTask, getTaskByIdExact } from "../repositories/taskCrud.js";
import { createTeam } from "../repositories/team.js";
import { addMember } from "../repositories/teamMember.js";
import { createUser } from "../repositories/user.js";
import { updateTaskFixtureForTests } from "./helpers/taskFixtures.js";

const actions = ["archive", "unarchive", "delete"] as const;
const memberId = "mission-team-member";

let app: HttpRuntimeHandle;
let teamHabitatId: string;
let personalHabitatId: string;
let credentials: Record<"member" | "agent" | "nonmember" | "admin", Record<string, string>>;

function humanHeaders(id: string, role: "admin" | "editor") {
  const now = new Date().toISOString();
  createUser({
    id,
    username: id,
    role,
    passwordHash: "unused-test-password-hash",
    createdAt: now,
    updatedAt: now,
  });
  const token = issueHumanToken({ id, username: id, role, sessionVersion: 0 }, "24h");
  return { authorization: `Bearer ${token}` };
}

beforeAll(async () => {
  await initTestDb();
  const db = getDb();
  db.run(sql`PRAGMA foreign_keys = ON`);
  expect(db.all(sql`PRAGMA foreign_keys`)).toEqual([{ foreign_keys: 1 }]);
  setJwtSecret("synthetic-mission-lifecycle-access-test-secret");
  const org = createOrganization({ name: "Test Organization", slug: "test-organization" });
  const team = createTeam({ organizationId: org.id, name: "Test Team", slug: "test-team" });
  teamHabitatId = createHabitat({ name: "Team Habitat", teamId: team.id }).id;
  personalHabitatId = createHabitat({ name: "Personal Habitat" }).id;
  createColumn({ habitatId: teamHabitatId, name: "Done" });
  createColumn({ habitatId: personalHabitatId, name: "Done" });

  const agent = createAgent({ name: "Local Agent", type: "claude-code", domain: "backend" });
  credentials = {
    member: humanHeaders(memberId, "editor"),
    agent: { "x-agent-api-key": agent.plainApiKey },
    nonmember: humanHeaders("mission-nonmember", "editor"),
    admin: humanHeaders("mission-nonmember-admin", "admin"),
  };
  addMember({ teamId: team.id, userId: memberId, role: "member" });

  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});

afterAll(async () => {
  await app?.close();
  closeDb();
});

function seedCompletedMission(habitatId: string, isArchived: boolean) {
  const mission = createMission({ habitatId, title: "Test Mission", createdBy: memberId });
  const task = createTask({ missionId: mission.id, title: "Child Task", createdBy: memberId });
  updateTaskFixtureForTests(task.id, { status: "done" });
  const completed = updateMission(mission.id, { status: "done", isArchived });
  expect(completed.success).toBe(true);
  return { missionId: mission.id, taskId: task.id };
}

describe.each(["/api/v1", "/api"])("Mission lifecycle access on %s", (prefix) => {
  function mutate(
    action: (typeof actions)[number],
    missionId: string,
    actor: keyof typeof credentials,
  ) {
    const path = `${prefix}/missions/${missionId}`;
    return app.inject({
      method: action === "delete" ? "DELETE" : "POST",
      url: action === "delete" ? path : `${path}/${action}`,
      headers: credentials[actor],
    });
  }

  it.each(actions)("denies %s to human nonmembers and preserves stored rows", async (action) => {
    const { missionId, taskId } = seedCompletedMission(teamHabitatId, action === "unarchive");
    const missionBefore = getMissionById(missionId);
    const taskBefore = getTaskByIdExact(taskId);
    const eventsBefore = getMissionEventsByMissionId(missionId);

    for (const actor of ["nonmember", "admin"] as const) {
      const response = await mutate(action, missionId, actor);
      expect(response.statusCode, actor).toBe(403);
      expect(response.json()).toMatchObject({ code: "BOARD_ACCESS_DENIED" });
      expect(getMissionById(missionId)).toEqual(missionBefore);
      expect(getTaskByIdExact(taskId)).toEqual(taskBefore);
      expect(getMissionEventsByMissionId(missionId)).toEqual(eventsBefore);
    }
  });

  it.each(["member", "agent", "nonmember"] as const)(
    "preserves archive, unarchive, and delete for an admitted %s",
    async (actor) => {
      const habitatId = actor === "nonmember" ? personalHabitatId : teamHabitatId;
      const { missionId, taskId } = seedCompletedMission(habitatId, false);

      const archive = await mutate("archive", missionId, actor);
      expect(archive.statusCode).toBe(200);
      expect(archive.json()).toMatchObject({ mission: { id: missionId, isArchived: true } });
      expect(getMissionById(missionId)?.isArchived).toBe(true);

      const unarchive = await mutate("unarchive", missionId, actor);
      expect(unarchive.statusCode).toBe(200);
      expect(unarchive.json()).toMatchObject({ mission: { id: missionId, isArchived: false } });
      expect(getMissionById(missionId)?.isArchived).toBe(false);

      expect((await mutate("delete", missionId, actor)).statusCode).toBe(204);
      expect(getMissionById(missionId)).toBeNull();
      expect(getTaskByIdExact(taskId)).toBeNull();
    },
  );

  it.each(actions)("returns Mission not found for %s on a missing Mission", async (action) => {
    const response = await mutate(action, randomUUID(), "member");
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: "NOT_FOUND", error: "Mission not found" });
  });
});

describe.each(["/api/v1", "/api"])("Mission list isArchived vocabulary on %s", (prefix) => {
  let activeId: string;
  let archivedId: string;

  beforeAll(() => {
    const active = createMission({ habitatId: teamHabitatId, title: "List Active", priority: "high", createdBy: memberId });
    const archived = createMission({ habitatId: teamHabitatId, title: "List Archived", priority: "low", createdBy: memberId });
    expect(updateMission(archived.id, { isArchived: true }).success).toBe(true);
    expect(getMissionById(archived.id)?.isArchived).toBe(true);
    activeId = active.id;
    archivedId = archived.id;
  });

  const list = (qs: string) =>
    app.inject({ method: "GET", url: `${prefix}/habitats/${teamHabitatId}/missions${qs}`, headers: credentials.member });
  const ids = (body: unknown) => (body as { missions: { id: string }[] }).missions.map((m) => m.id);

  it.each([
    ["?isArchived=true", "archived"],
    ["?isArchived=false", "active"],
    ["", "active"],
  ] as const)("canonical %s returns the %s mission", async (qs, which) => {
    const res = await list(qs);
    expect(res.statusCode).toBe(200);
    const got = ids(res.json());
    expect(got).toContain(which === "archived" ? archivedId : activeId);
    expect(got).not.toContain(which === "archived" ? activeId : archivedId);
  });

  it.each(["yes", "TRUE", "1", "", "true&isArchived=false", "true&isArchived=true"])(
    "rejects noncanonical isArchived=%s with 400 VALIDATION_ERROR",
    async (value) => {
      const res = await list(`?isArchived=${value}`);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: "VALIDATION_ERROR" });
    },
  );

  it("leaves other filters unchanged", async () => {
    const activeRes = await list("?isArchived=false&status=not_started&priority=high&limit=5&offset=0");
    expect(activeRes.statusCode).toBe(200);
    expect(ids(activeRes.json())).toContain(activeId);
    expect(ids(activeRes.json())).not.toContain(archivedId);

    const archivedRes = await list("?isArchived=true&priority=low&limit=5&offset=0");
    expect(archivedRes.statusCode).toBe(200);
    expect(ids(archivedRes.json())).toContain(archivedId);
    expect(ids(archivedRes.json())).not.toContain(activeId);
  });
});
