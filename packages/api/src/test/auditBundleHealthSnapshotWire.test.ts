/**
 * Audit bundle `includeHealthSnapshots` — REAL assembled HTTP on BOTH served
 * prefixes (`/api/v1` and the deprecated `/api`), for BOTH bundle targets
 * (Task and Mission), against a disposable SQL.js database.
 *
 * Scope of claims (author evidence):
 *  - Omission and the explicit string `false` never invoke the health
 *    snapshot collector. The claim is asserted on the collector itself, not
 *    inferred from returned rows: bundle entity scope drops Habitat-level
 *    snapshot events either way, so a row-level assertion cannot see the
 *    difference between "not selected" and "collected then filtered".
 *  - Explicit `true` keeps the existing opt-in: the collector is invoked
 *    exactly once for the resolved Habitat with the default selection plus
 *    `health_snapshot`, and the response still carries no snapshot rows.
 *  - Target identity, entity scope (Task vs Mission, direct vs rolled-up),
 *    and route admission (401 anonymous, 403 team-nonmember human, 200
 *    agent/member, 404 unknown entity) are unchanged.
 *  - Identical repeated booleans match their single-value behavior; conflicts
 *    return 400 before collection. Other lexical inputs retain legacy coercion.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, initTestDb } from "../db/index.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import * as organizationRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as teamMemberRepo from "../repositories/teamMember.js";
import * as userRepo from "../repositories/user.js";
import * as agentRepo from "../repositories/agent.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as eventRepo from "../repositories/events/index.js";
import * as habitatHealthRepo from "../repositories/habitatHealth.js";
import { healthSnapshotCollector } from "../services/auditProjection/healthSnapshotCollector.js";

const PREFIXES = ["/api/v1", "/api"] as const;
const TARGET_KINDS = ["task", "mission"] as const;
type TargetKind = (typeof TARGET_KINDS)[number];

/** Shape of the collector request as the catalog dispatches it. */
interface ObservedCollectorRequest {
  habitatId: string;
  selectedEntityTypes: ReadonlySet<string>;
}

interface BundleBody {
  target: { type: TargetKind; id: string; habitatId: string };
  events?: Array<{ entity: { type: string }; id: string }>;
  directMissionEvidence?: Array<{ entity: { type: string }; id: string }>;
  rolledUpTaskEvidence?: Array<{ entity: { type: string }; id: string }>;
}

let app: HttpRuntimeHandle;
let collectSpy: ReturnType<typeof vi.spyOn>;
let agentHeaders: Record<string, string>;
let memberHeaders: Record<string, string>;
let nonmemberHeaders: Record<string, string>;

const ids = {
  habitat: "",
  mission: "",
  task: "",
  siblingTask: "",
  otherMission: "",
  otherTask: "",
};
const eventIds = {
  task: "",
  siblingTask: "",
  otherTask: "",
  mission: "",
};

function mint(userId: string): string {
  return jwt.sign({ sub: userId, username: userId, role: "admin" }, getJwtSecret(), {
    expiresIn: "1h",
    issuer: "orcy",
  });
}

/** Bundle rows as served: Task events, or the Mission direct + rolled-up split. */
function bundleRows(body: BundleBody) {
  return body.events ?? [...body.directMissionEvidence!, ...body.rolledUpTaskEvidence!];
}

function bundlePath(kind: TargetKind, query = ""): string {
  return kind === "task"
    ? `/tasks/${ids.task}/audit/bundle${query}`
    : `/missions/${ids.mission}/audit/bundle${query}`;
}

/**
 * Issues one assembled HTTP request and reports how many times the REAL
 * health snapshot collector was entered while serving it.
 */
async function probe(
  prefix: string,
  path: string,
  headers: Record<string, string> = agentHeaders,
): Promise<{ status: number; body: BundleBody; collectorCalls: number }> {
  collectSpy.mockClear();
  const response = await app.inject({ method: "GET", url: `${prefix}${path}`, headers });
  return {
    status: response.statusCode,
    body: response.json() as BundleBody,
    collectorCalls: collectSpy.mock.calls.length,
  };
}

beforeAll(async () => {
  await initTestDb();
  collectSpy = vi.spyOn(healthSnapshotCollector, "collect");

  const org = organizationRepo.createOrganization({
    name: "bundle-org",
    slug: `bundle-org-${Date.now()}`,
  });
  const team = teamRepo.createTeam({
    organizationId: org.id,
    name: "bundle-team",
    slug: `bundle-team-${Date.now()}`,
  });
  ids.habitat = habitatRepo.createHabitat({ name: "Bundle Habitat", teamId: team.id }).id;
  const column = columnRepo.createColumn({
    habitatId: ids.habitat,
    name: "Todo",
    order: 0,
    requiresClaim: false,
  });

  const now = new Date().toISOString();
  for (const userId of ["bundle-member", "bundle-outsider"]) {
    userRepo.createUser({
      id: userId,
      username: userId,
      passwordHash: "not-a-real-hash",
      role: "admin",
      createdAt: now,
      updatedAt: now,
    });
  }
  teamMemberRepo.addMember({ teamId: team.id, userId: "bundle-member", role: "member" });

  const mission = missionRepo.createMission({
    habitatId: ids.habitat,
    columnId: column.id,
    title: "Target Mission",
    createdBy: "bundle-member",
  });
  ids.mission = mission.id;
  const task = taskRepo.createTask({
    missionId: ids.mission,
    title: "Target Task",
    createdBy: "bundle-member",
  });
  ids.task = task.id;
  const siblingTask = taskRepo.createTask({
    missionId: ids.mission,
    title: "Sibling Task",
    createdBy: "bundle-member",
  });
  ids.siblingTask = siblingTask.id;
  const otherMission = missionRepo.createMission({
    habitatId: ids.habitat,
    columnId: column.id,
    title: "Other Mission",
    createdBy: "bundle-member",
  });
  ids.otherMission = otherMission.id;
  const otherTask = taskRepo.createTask({
    missionId: ids.otherMission,
    title: "Other Task",
    createdBy: "bundle-member",
  });
  ids.otherTask = otherTask.id;

  eventIds.task = eventRepo.createEvent({
    taskId: ids.task,
    actorType: "agent",
    actorId: "bundle-agent",
    action: "claimed",
  }).id;
  eventIds.siblingTask = eventRepo.createEvent({
    taskId: ids.siblingTask,
    actorType: "agent",
    actorId: "bundle-agent",
    action: "updated",
  }).id;
  eventIds.otherTask = eventRepo.createEvent({
    taskId: ids.otherTask,
    actorType: "agent",
    actorId: "bundle-agent",
    action: "updated",
  }).id;
  eventIds.mission = eventRepo.createMissionEvent({
    missionId: ids.mission,
    actorType: "human",
    actorId: "bundle-member",
    action: "updated",
  }).id;

  // A snapshot row exists for the Habitat, so a leaking selection would be
  // observable in the response as well as in the collector spy.
  habitatHealthRepo.createHealthSnapshot({
    id: "bundle-snapshot-1",
    habitatId: ids.habitat,
    score: 78,
    grade: "B",
    dimensions: "[]",
    metrics: "{}",
    recommendations: "[]",
    snapshotAt: now,
  });

  const agent = agentRepo.createAgent({
    name: "bundle-reader-agent",
    type: "claude-code",
    domain: "fullstack",
    capabilities: [],
  });
  agentHeaders = { "x-agent-api-key": agent.plainApiKey };
  memberHeaders = { authorization: `Bearer ${mint("bundle-member")}` };
  nonmemberHeaders = { authorization: `Bearer ${mint("bundle-outsider")}` };

  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});

beforeEach(() => {
  collectSpy.mockClear();
});

afterAll(async () => {
  await app?.close();
  vi.restoreAllMocks();
  closeDb();
});

describe("health snapshot selection on the audit bundle option", () => {
  for (const kind of TARGET_KINDS) {
    it.each(PREFIXES)(
      `%s serves the ${kind} bundle without the collector for omission and explicit false`,
      async (prefix) => {
        const omitted = await probe(prefix, bundlePath(kind));
        expect(omitted.status).toBe(200);
        expect(omitted.collectorCalls).toBe(0);
        expect(omitted.body.target).toMatchObject({
          type: kind,
          id: kind === "task" ? ids.task : ids.mission,
          habitatId: ids.habitat,
        });
        expect(bundleRows(omitted.body).map((event) => event.entity.type)).not.toContain(
          "health_snapshot",
        );

        const explicitFalse = await probe(
          prefix,
          bundlePath(kind, "?includeHealthSnapshots=false"),
        );
        expect(explicitFalse.status).toBe(200);
        // The regression pin: truthiness coercion turned this into TRUE and
        // entered the real collector. No row assertion can see that.
        expect(explicitFalse.collectorCalls).toBe(0);
        expect(explicitFalse.body.target).toEqual(omitted.body.target);
        expect(bundleRows(explicitFalse.body).map((event) => event.entity.type)).not.toContain(
          "health_snapshot",
        );
      },
    );

    it.each(PREFIXES)(`%s keeps explicit true as the ${kind} bundle opt-in`, async (prefix) => {
      const opted = await probe(prefix, bundlePath(kind, "?includeHealthSnapshots=true"));
      expect(opted.status).toBe(200);
      expect(opted.collectorCalls).toBe(1);
      const [request] = collectSpy.mock.calls[0] as unknown as [ObservedCollectorRequest];
      expect(request.habitatId).toBe(ids.habitat);
      expect(request.selectedEntityTypes.has("health_snapshot")).toBe(true);
      expect(request.selectedEntityTypes.has("task")).toBe(true);
      expect(opted.body.target).toMatchObject({
        type: kind,
        id: kind === "task" ? ids.task : ids.mission,
      });
      // Opt-in selects the source; it does not widen what the bundle
      // returns. Habitat-level snapshots stay out of Task/Mission scope.
      expect(bundleRows(opted.body).map((event) => event.entity.type)).not.toContain(
        "health_snapshot",
      );
    });
  }
});

describe("health snapshot repeated values and lexical compatibility", () => {
  it.each(PREFIXES)("%s keeps legacy readings for other lexical values", async (prefix) => {
    const legacyTruthy = await probe(prefix, bundlePath("task", "?includeHealthSnapshots=1"));
    expect(legacyTruthy.status).toBe(200);
    expect(legacyTruthy.collectorCalls).toBe(1);

    const empty = await probe(prefix, bundlePath("task", "?includeHealthSnapshots="));
    expect(empty.status).toBe(200);
    expect(empty.collectorCalls).toBe(0);
  });

  for (const kind of TARGET_KINDS) {
    it.each(PREFIXES)(`%s applies repeated boolean policy to the ${kind} bundle`, async (prefix) => {
      for (const [query, status, calls] of [
        ["true&includeHealthSnapshots=true", 200, 1],
        ["false&includeHealthSnapshots=false", 200, 0],
        ["true&includeHealthSnapshots=false", 400, 0],
        ["false&includeHealthSnapshots=true", 400, 0],
        ["true&includeHealthSnapshots=1&includeHealthSnapshots=false", 400, 0],
        ["false&includeHealthSnapshots=1", 200, 1],
      ] as const) {
        const result = await probe(prefix, bundlePath(kind, `?includeHealthSnapshots=${query}`));
        expect(result.status, query).toBe(status);
        expect(result.collectorCalls, query).toBe(calls);
        if (status === 200) {
          expect(bundleRows(result.body).map((event) => event.entity.type)).not.toContain(
            "health_snapshot",
          );
        }
      }
    });
  }
});

describe("bundle target scope and route admission", () => {
  it.each(PREFIXES)("%s keeps the Task bundle scoped to its own Task", async (prefix) => {
    const bundle = await probe(prefix, bundlePath("task", "?includeHealthSnapshots=false"));
    expect(bundle.status).toBe(200);
    const rowIds = bundleRows(bundle.body).map((event) => event.id);
    expect(rowIds).toContain(`task_event:${eventIds.task}`);
    expect(rowIds).not.toContain(`task_event:${eventIds.siblingTask}`);
    expect(rowIds).not.toContain(`task_event:${eventIds.otherTask}`);
    expect(rowIds).not.toContain(`mission_event:${eventIds.mission}`);
  });

  it.each(PREFIXES)("%s keeps the Mission direct/rolled-up split", async (prefix) => {
    const bundle = await probe(prefix, bundlePath("mission"));
    expect(bundle.status).toBe(200);
    const direct = bundle.body.directMissionEvidence!.map((event) => event.id);
    const rolledUp = bundle.body.rolledUpTaskEvidence!.map((event) => event.id);
    expect(direct).toContain(`mission_event:${eventIds.mission}`);
    expect(rolledUp).toContain(`task_event:${eventIds.task}`);
    expect(rolledUp).toContain(`task_event:${eventIds.siblingTask}`);
    expect(rolledUp).not.toContain(`task_event:${eventIds.otherTask}`);
  });

  it.each(PREFIXES)("%s keeps agent/human admission and denials", async (prefix) => {
    const anonymous = await app.inject({
      method: "GET",
      url: `${prefix}${bundlePath("task")}`,
    });
    expect(anonymous.statusCode).toBe(401);

    const outsider = await app.inject({
      method: "GET",
      url: `${prefix}${bundlePath("mission")}`,
      headers: nonmemberHeaders,
    });
    expect(outsider.statusCode).toBe(403);
    expect(outsider.json().code).toBe("BOARD_ACCESS_DENIED");

    const member = await app.inject({
      method: "GET",
      url: `${prefix}${bundlePath("task", "?includeHealthSnapshots=false")}`,
      headers: memberHeaders,
    });
    expect(member.statusCode).toBe(200);
    expect(member.json().target).toMatchObject({ type: "task", id: ids.task });

    const missing = await app.inject({
      method: "GET",
      url: `${prefix}/tasks/task-does-not-exist/audit/bundle`,
      headers: agentHeaders,
    });
    expect(missing.statusCode).toBe(404);
  });
});
