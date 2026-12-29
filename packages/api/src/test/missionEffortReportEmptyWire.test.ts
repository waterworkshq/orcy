/**
 * Mission effort report empty state — REAL HTTP wire matrix on BOTH served
 * prefixes (`/api/v1` current, `/api` deprecated).
 *
 * Issue #445: an existing Mission with no Tasks answered `200` with a JSON
 * `null` body, because the aggregation service conflated "no Tasks" with "no
 * Mission". The published contract (`docs/API.md` → `GET
 * /missions/:id/effort-report`) describes a report object and reserves `404`
 * for a missing Mission; the UI client types the response as
 * `MissionEffortReport`.
 *
 * Proof scope:
 *  - Existing empty Mission → `200` report object on every prefix, for both a
 *    human JWT and an agent API key: Mission target, null planned estimate,
 *    zero totals, and empty `tasks` / `byActor` / `warnings` arrays.
 *  - Existing nonempty Mission → aggregates retained (base regression).
 *  - Missing Mission → `404` on every prefix (base regression).
 *  - Anonymous and invalid credentials → `401`; team nonmember humans → `403`.
 *  - Team members and local agents retain access through either Mission URL spelling.
 *  - The wire body is checked against the shared `MissionEffortReport` type that
 *    the UI (`effortApi.getMissionReport`) and MCP clients project, and against
 *    the documented field set.
 *
 * No middleware mocks: every request crosses a real TCP socket into the
 * assembled application. Only the rate limiter's clock advances so this matrix
 * never exhausts one credential's budget.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import net from "node:net";
import jwt from "jsonwebtoken";
import type { MissionEffortReport } from "@orcy/shared";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { missions } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as agentRepo from "../repositories/agent.js";
import * as effortRepo from "../repositories/effortEntry.js";
import * as organizationRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as teamMemberRepo from "../repositories/teamMember.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";

const PREFIXES = ["/api/v1", "/api"] as const;

/** The documented report surface, sorted: the exact key set a client sees. */
const DOCUMENTED_KEYS = ["byActor", "estimate", "target", "tasks", "totals", "warnings"];

const ZERO_TOTALS = {
  loggedEffortMinutes: 0,
  inferredPresenceMinutes: 0,
  correctionAdjustmentMinutes: 0,
  totalAccountedMinutes: 0,
};

let app: HttpRuntimeHandle;
let baseUrl: string;
let emptyMissionId: string;
let populatedMissionId: string;
let shadowControlMissionId: string;
let shadowControlOwnTaskId: string;
const TEAM_MISSION_ALIAS = "merw-team-effort";
const TEAM_MISSION_ID = `mission-${TEAM_MISSION_ALIAS}`;
let teamMemberToken: string;
let humanToken: string;
let agentApiKey: string;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

interface WireResult {
  status: number;
  headers: Headers;
  body: unknown;
  text: string;
}

async function wire(
  prefix: string,
  missionId: string,
  opts: { token?: string; agentKey?: string } = {},
): Promise<WireResult> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.agentKey) headers["x-agent-api-key"] = opts.agentKey;
  const response = await fetch(`${baseUrl}${prefix}/missions/${missionId}/effort-report`, {
    headers,
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* non-JSON body */
  }
  return { status: response.status, headers: response.headers, body, text };
}

function makeMission(title: string): string {
  const habitat = habitatRepo.createHabitat({ name: `merw-habitat-${title}` });
  const column = columnRepo.createColumn({ habitatId: habitat.id, name: `merw-col-${title}` });
  return missionRepo.createMission({
    habitatId: habitat.id,
    columnId: column.id,
    title,
    createdBy: "merw-seed",
  }).id;
}

beforeAll(async () => {
  await initTestDb({ foreignKeys: false });
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  const port = await freePort();
  await app.listen({ port, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${port}`;

  humanToken = jwt.sign(
    { sub: "merw-human", username: "merw-human", role: "admin" },
    getJwtSecret(),
    { expiresIn: "1h", issuer: "orcy" },
  );
  agentApiKey = agentRepo.createAgent({
    name: "merw-agent",
    type: "claude-code",
    domain: "fullstack",
    capabilities: [],
  }).plainApiKey;

  const organization = organizationRepo.createOrganization({
    name: "merw-organization",
    slug: "merw-organization",
  });
  const team = teamRepo.createTeam({
    organizationId: organization.id,
    name: "merw-team",
    slug: "merw-team",
  });
  teamMemberRepo.addMember({ teamId: team.id, userId: "merw-team-member", role: "member" });
  teamMemberToken = jwt.sign(
    { sub: "merw-team-member", username: "merw-team-member", role: "viewer" },
    getJwtSecret(),
    { expiresIn: "1h", issuer: "orcy" },
  );
  const teamHabitat = habitatRepo.createHabitat({ name: "merw-team-habitat", teamId: team.id });
  const teamColumn = columnRepo.createColumn({ habitatId: teamHabitat.id, name: "merw-team-column" });
  getDb().insert(missions).values({
    id: TEAM_MISSION_ID,
    habitatId: teamHabitat.id,
    columnId: teamColumn.id,
    title: "merw team mission",
    createdBy: "merw-seed",
  }).run();
  taskRepo.createTask({
    missionId: TEAM_MISSION_ID,
    title: "merw team task",
    createdBy: "merw-seed",
  });

  emptyMissionId = makeMission("merw-empty");
  expect(taskRepo.getTasksByMissionId(emptyMissionId)).toEqual([]);

  populatedMissionId = makeMission("merw-populated");
  const first = taskRepo.createTask({
    missionId: populatedMissionId,
    title: "merw task one",
    createdBy: "merw-seed",
    estimatedMinutes: 90,
  });
  const second = taskRepo.createTask({
    missionId: populatedMissionId,
    title: "merw task two",
    createdBy: "merw-seed",
    estimatedMinutes: 30,
  });
  effortRepo.createEffortEntry({
    taskId: first.id,
    actorType: "human",
    minutes: 20,
    source: "human_manual",
  });
  effortRepo.createEffortEntry({
    taskId: second.id,
    actorType: "human",
    minutes: 30,
    source: "human_manual",
  });

  // FK-valid alias-separation control: a Mission row literally named
  // `miss-<id>` is a distinct Mission; its 40 minutes must not enter this
  // Mission's 10-minute aggregate. No application path creates such ids, so
  // the row is seeded directly.
  shadowControlMissionId = makeMission("merw-shadow-control");
  shadowControlOwnTaskId = taskRepo.createTask({
    missionId: shadowControlMissionId,
    title: "merw own shadow-control task",
    createdBy: "merw-seed",
  }).id;
  const shadowMission = missionRepo.getMissionById(shadowControlMissionId)!;
  const shadowId = `miss-${shadowControlMissionId}`;
  getDb()
    .insert(missions)
    .values({
      id: shadowId,
      habitatId: shadowMission.habitatId,
      columnId: shadowMission.columnId,
      title: "merw alias shadow",
      createdBy: "merw-seed",
    })
    .run();
  const shadowTask = taskRepo.createTask({
    missionId: shadowId,
    title: "merw foreign shadow task",
    createdBy: "merw-seed",
  });
  effortRepo.createEffortEntry({
    taskId: shadowControlOwnTaskId,
    actorType: "human",
    minutes: 10,
    source: "human_manual",
  });
  effortRepo.createEffortEntry({
    taskId: shadowTask.id,
    actorType: "human",
    minutes: 40,
    source: "human_manual",
  });
});

let requestWindow = Date.now();
beforeEach(() => {
  requestWindow += 61_000;
  vi.spyOn(Date, "now").mockReturnValue(requestWindow);
});
afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await app?.close();
  await closeDb();
});

describe.each(PREFIXES)("Mission effort report at %s", (prefix) => {
  it("returns the documented empty report for an existing Mission without Tasks (human)", async () => {
    const res = await wire(prefix, emptyMissionId, { token: humanToken });
    expect(res.status).toBe(200);
    expect(res.text).not.toBe("null");

    const report: MissionEffortReport = res.body as MissionEffortReport;
    expect(Object.keys(report).sort()).toEqual(DOCUMENTED_KEYS);
    expect(report.target).toEqual({ type: "mission", id: emptyMissionId });
    expect(report.estimate).toEqual({ plannedMinutes: null });
    expect(report.totals).toEqual(ZERO_TOTALS);
    expect(report.tasks).toEqual([]);
    expect(report.byActor).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it("returns the same empty report for an agent credential", async () => {
    const res = await wire(prefix, emptyMissionId, { agentKey: agentApiKey });
    expect(res.status).toBe(200);

    const report: MissionEffortReport = res.body as MissionEffortReport;
    expect(report.target).toEqual({ type: "mission", id: emptyMissionId });
    expect(report.estimate.plannedMinutes).toBeNull();
    expect(report.totals).toEqual(ZERO_TOTALS);
    expect(report.tasks).toEqual([]);
    expect(report.byActor).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it("retains aggregates for a Mission with Tasks", async () => {
    const res = await wire(prefix, populatedMissionId, { token: humanToken });
    expect(res.status).toBe(200);

    const report: MissionEffortReport = res.body as MissionEffortReport;
    expect(Object.keys(report).sort()).toEqual(DOCUMENTED_KEYS);
    expect(report.target).toEqual({ type: "mission", id: populatedMissionId });
    expect(report.estimate).toEqual({ plannedMinutes: 120 });
    expect(report.totals.loggedEffortMinutes).toBe(50);
    expect(report.totals.totalAccountedMinutes).toBe(50);
    expect(report.tasks).toHaveLength(2);
    expect(report.tasks.map((t) => t.taskTitle)).toEqual(["merw task one", "merw task two"]);
    expect(report.byActor).toHaveLength(1);
    expect(report.byActor[0]!.loggedEffortMinutes).toBe(50);
    expect(report.warnings).toEqual([]);
  });

  it("keeps 404 for a missing Mission", async () => {
    const res = await wire(prefix, "merw-missing-mission", { token: humanToken });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "Mission not found", code: "NOT_FOUND" });
  });

  it("excludes Tasks owned by a distinct Mission named miss-<id>", async () => {
    const res = await wire(prefix, shadowControlMissionId, { token: humanToken });
    expect(res.status).toBe(200);

    const report: MissionEffortReport = res.body as MissionEffortReport;
    expect(report.target).toEqual({ type: "mission", id: shadowControlMissionId });
    expect(report.tasks.map((task) => task.taskId)).toEqual([shadowControlOwnTaskId]);
    expect(report.totals.loggedEffortMinutes).toBe(10);
  });

  it.each([TEAM_MISSION_ID, TEAM_MISSION_ALIAS])(
    "checks access to the resolved Mission for %s",
    async (missionId) => {
      const denied = await wire(prefix, missionId, { token: humanToken });
      expect(denied.status).toBe(403);
      expect(denied.body).toMatchObject({ code: "BOARD_ACCESS_DENIED" });
      expect(denied.body).not.toHaveProperty("tasks");

      const member = await wire(prefix, missionId, { token: teamMemberToken });
      const agent = await wire(prefix, missionId, { agentKey: agentApiKey });
      expect(member.status).toBe(200);
      expect(member.body).toMatchObject({
        target: { type: "mission", id: TEAM_MISSION_ID },
        tasks: [{ taskTitle: "merw team task" }],
      });
      expect(agent.status).toBe(200);
      expect(agent.body).toEqual(member.body);
    },
  );

  it("refuses anonymous and invalid credentials with 401", async () => {
    const anonymous = await wire(prefix, emptyMissionId);
    expect(anonymous.status).toBe(401);

    const invalid = await wire(prefix, emptyMissionId, { token: "not-a-valid-token" });
    expect(invalid.status).toBe(401);
  });
});

describe("Prefix identity", () => {
  it("serves the same empty report from both prefixes and marks only /api deprecated", async () => {
    const current = await wire("/api/v1", emptyMissionId, { token: humanToken });
    const deprecated = await wire("/api", emptyMissionId, { token: humanToken });
    expect(current.status).toBe(200);
    expect(deprecated.status).toBe(200);
    expect(current.body).toEqual(deprecated.body);
    expect(current.headers.get("deprecation")).toBeNull();
    expect(deprecated.headers.get("deprecation")).toBe("true");
  });
});
