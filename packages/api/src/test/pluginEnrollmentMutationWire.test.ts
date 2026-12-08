import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { InjectOptions } from "fastify";
import bcrypt from "bcryptjs";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import {
  habitats,
  organizations,
  pluginEnrollments,
  teams,
  users,
} from "../db/schema/index.js";
import type { PluginEnrollmentRow } from "../db/schema/index.js";
import { createHttpApplication } from "../httpApp.js";
import { createAgent } from "../repositories/agent.js";
import * as enrollmentRepo from "../repositories/pluginEnrollment.js";
import * as runRepo from "../repositories/pluginRun.js";
import { addMember } from "../repositories/teamMember.js";

/**
 * Plugin enrollment mutations through the production HTTP assembly (#266).
 *
 * `PATCH` and `DELETE` on `/habitats/:habitatId/plugins/enrollments/:id`
 * authorize the Habitat named by the route. Their `:id` is the enrollment, so
 * the shared param guard (`requireHabitatAccess`) resolved the enrollment as a
 * Habitat and answered a false `404 "Habitat not found"` to every caller.
 *
 * Enabling and reconfiguring keep the `local_actor` policy and the membership
 * check. Removal is administrator-only (ADR-0016): a human JWT with the admin
 * role that also has access to the Habitat named by the route.
 *
 * Real policy guards, real login route, real storage — no middleware,
 * repository, or registration mocks. Every id below is a stable literal and
 * all differ: an enrollment id that equalled its Habitat id would let the
 * misresolution pass.
 */

const PREFIXES = ["/api", "/api/v1"];
const HOME_TEAM = "enr-wire-team-home";
const OTHER_TEAM = "enr-wire-team-other";
const HOME = "enr-wire-hab-home";
const OTHER = "enr-wire-hab-other";
const HOME_ENROLLMENT = "enr-wire-enr-home";
const OTHER_ENROLLMENT = "enr-wire-enr-other";
const ABSENT = "enr-wire-enr-absent";
/** Administrator and member of the Habitat's Team. */
const OPERATOR = "enr-wire-operator";
/** Administrator with no Team membership. */
const OUTSIDER = "enr-wire-outsider";
/** Editor and member of the Habitat's Team. */
const MEMBER = "enr-wire-member";
/** Editor with no Team membership. */
const STRANGER = "enr-wire-stranger";
const PASSWORD = "enr-wire-password";

type Method = "GET" | "POST" | "PATCH" | "DELETE";

const PASSWORD_HASH = await bcrypt.hash(PASSWORD, 4);

let app: Awaited<ReturnType<typeof createHttpApplication>>;

/** Both seeded enrollments, for before/after comparison across a refused call. */
function snapshot(): Array<PluginEnrollmentRow | null> {
  return [enrollmentRepo.getById(HOME_ENROLLMENT), enrollmentRepo.getById(OTHER_ENROLLMENT)];
}

function enroll(id: string, habitatId: string): void {
  const now = new Date().toISOString();
  getDb()
    .insert(pluginEnrollments)
    .values({
      id,
      habitatId,
      pluginId: "enr-wire-plugin",
      contributionId: "enr-wire-interceptor",
      contributionKind: "lifecycleInterceptor",
      enabled: 0,
      enrolledBy: "enr-wire-seed",
      enrolledAt: now,
      updatedAt: now,
    })
    .run();
}

function enrollmentPath(habitatId: string, enrollmentId: string): string {
  return `/habitats/${habitatId}/plugins/enrollments/${enrollmentId}`;
}

function call(
  prefix: string,
  method: Method,
  path: string,
  headers: Record<string, string> = {},
  payload?: InjectOptions["payload"],
): ReturnType<typeof app.inject> {
  return app.inject({ method, url: `${prefix}${path}`, headers, payload });
}

async function login(userId: string): Promise<Record<string, string>> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username: userId, password: PASSWORD },
  });
  expect(response.statusCode).toBe(200);
  return { authorization: `Bearer ${response.json().token}` };
}

async function listEnrollments(
  prefix: string,
  headers: Record<string, string>,
): Promise<PluginEnrollmentRow[]> {
  const response = await call(prefix, "GET", `/habitats/${HOME}/plugins/enrollments`, headers);
  expect(response.statusCode).toBe(200);
  return response.json();
}

const MUTATIONS = [
  ["PATCH", { enabled: true }],
  ["DELETE", undefined],
] as const;

beforeEach(async () => {
  await initTestDb();
  const db = getDb();
  // Role and membership vary independently: OPERATOR is the only administrator
  // on the Team, OUTSIDER the only administrator off it, MEMBER the only
  // non-administrator on it.
  for (const [id, role] of [
    [OPERATOR, "admin"],
    [OUTSIDER, "admin"],
    [MEMBER, "editor"],
    [STRANGER, "editor"],
  ] as const) {
    db.insert(users).values({ id, username: id, role, passwordHash: PASSWORD_HASH }).run();
  }
  db.insert(organizations)
    .values({ id: "enr-wire-org", name: "Enrollment wire", slug: "enr-wire-org" })
    .run();
  db.insert(teams)
    .values({ id: HOME_TEAM, organizationId: "enr-wire-org", name: "Home", slug: "enr-wire-home" })
    .run();
  db.insert(teams)
    .values({ id: OTHER_TEAM, organizationId: "enr-wire-org", name: "Other", slug: "enr-wire-other" })
    .run();
  db.insert(habitats).values({ id: HOME, name: "Enrollment wire home", teamId: HOME_TEAM }).run();
  db.insert(habitats).values({ id: OTHER, name: "Enrollment wire other", teamId: OTHER_TEAM }).run();
  addMember({ teamId: HOME_TEAM, userId: OPERATOR });
  addMember({ teamId: HOME_TEAM, userId: MEMBER });
  enroll(HOME_ENROLLMENT, HOME);
  enroll(OTHER_ENROLLMENT, OTHER);
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});

afterEach(async () => {
  await app.close();
  closeDb();
});


describe("plugin enrollment mutations authorize the route's Habitat", () => {
  it.each(PREFIXES)("%s serves the enrollment list and the sibling lost-run operation (controls)", async (prefix) => {
    const headers = await login(OPERATOR);
    const run = runRepo.startRun({
      habitatId: HOME,
      pluginId: "enr-wire-plugin",
      contributionId: "enr-wire-detector",
      contributionKind: "signalDetector",
      triggerEventId: "enr-wire-event",
      triggerType: "pulseCreated",
      startedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    });

    const lost = await call(prefix, "POST", `/habitats/${HOME}/plugins/runs/${run.id}/lost`, headers);
    expect(lost.statusCode).toBe(200);
    expect(runRepo.getById(run.id)?.status).toBe("lost");

    const listed = await listEnrollments(prefix, headers);
    expect(listed.map((row) => row.id)).toEqual([HOME_ENROLLMENT]);
    expect(listed[0]).toMatchObject({ habitatId: HOME, enabled: 0 });
  });

  it.each(PREFIXES)("%s lets a Team member enable and reconfigure the enrollment, with or without the admin role", async (prefix) => {
    const path = enrollmentPath(HOME, HOME_ENROLLMENT);
    const member = await login(MEMBER);

    const enabled = await call(prefix, "PATCH", path, member, { enabled: true });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json()).toMatchObject({ id: HOME_ENROLLMENT, habitatId: HOME, enabled: 1 });
    expect(enabled.json()).toEqual(enrollmentRepo.getById(HOME_ENROLLMENT));

    // The same non-admin member reconfigures it: a config update needs
    // membership only, like the enabled toggle.
    const configured = await call(prefix, "PATCH", path, member, { config: { threshold: 7 } });
    expect(configured.statusCode).toBe(200);
    expect(configured.json()).toMatchObject({ enabled: 1, config: { threshold: 7 } });
    expect(configured.json()).toEqual(enrollmentRepo.getById(HOME_ENROLLMENT));

    const admin = await login(OPERATOR);
    const reconfigured = await call(prefix, "PATCH", path, admin, { config: { threshold: 9 } });
    expect(reconfigured.statusCode).toBe(200);
    expect(reconfigured.json()).toMatchObject({ enabled: 1, config: { threshold: 9 } });
    expect(reconfigured.json()).toEqual(enrollmentRepo.getById(HOME_ENROLLMENT));

    expect(await listEnrollments(prefix, admin)).toMatchObject([{ id: HOME_ENROLLMENT, enabled: 1 }]);
    expect(await listEnrollments(prefix, member)).toMatchObject([{ id: HOME_ENROLLMENT, enabled: 1 }]);
  });

  it.each(PREFIXES)("%s still admits an authenticated agent key to enable the enrollment", async (prefix) => {
    const { plainApiKey } = createAgent({
      name: "enr-wire-agent",
      type: "claude-code",
      domain: "fullstack",
    });
    const path = enrollmentPath(HOME, HOME_ENROLLMENT);

    const enabled = await call(prefix, "PATCH", path, { "x-agent-api-key": plainApiKey }, { enabled: true });
    expect(enabled.statusCode).toBe(200);
    expect(enrollmentRepo.getById(HOME_ENROLLMENT)?.enabled).toBe(1);
  });

  it.each(PREFIXES)("%s rejects an anonymous caller without touching the enrollments", async (prefix) => {
    const path = enrollmentPath(HOME, HOME_ENROLLMENT);
    const before = snapshot();

    expect((await call(prefix, "PATCH", path, {}, { enabled: true })).statusCode).toBe(401);
    expect((await call(prefix, "DELETE", path)).statusCode).toBe(401);
    expect(snapshot()).toEqual(before);
  });

  it.each(PREFIXES)("%s denies an administrator outside the Habitat's Team without touching the enrollments", async (prefix) => {
    const headers = await login(OUTSIDER);
    const before = snapshot();
    // Membership is decided before any lookup, so an absent id answers the same 403.
    for (const enrollmentId of [HOME_ENROLLMENT, ABSENT]) {
      for (const [method, payload] of MUTATIONS) {
        const response = await call(prefix, method, enrollmentPath(HOME, enrollmentId), headers, payload);
        expect(response.statusCode, `${method} ${enrollmentId}`).toBe(403);
        expect(response.json()).toMatchObject({
          error: "You do not have access to this habitat",
          code: "BOARD_ACCESS_DENIED",
        });
      }
    }
    expect(snapshot()).toEqual(before);
  });

  it.each(PREFIXES)("%s refuses another Habitat's enrollment even for a human admitted to both", async (prefix) => {
    // Admitted on the URL Habitat: only the enrollment's own Habitat scope refuses.
    addMember({ teamId: OTHER_TEAM, userId: OPERATOR });
    const headers = await login(OPERATOR);
    const before = snapshot();

    for (const [method, payload] of MUTATIONS) {
      const response = await call(prefix, method, enrollmentPath(HOME, OTHER_ENROLLMENT), headers, payload);
      expect(response.statusCode, method).toBe(404);
      expect(response.json()).toMatchObject({ error: "Enrollment not found", code: "NOT_FOUND" });
    }
    expect(snapshot()).toEqual(before);
  });

  it.each(PREFIXES)("%s answers an absent enrollment or Habitat with 404 and no side effects", async (prefix) => {
    const headers = await login(OPERATOR);
    const before = snapshot();
    const listedBefore = await listEnrollments(prefix, headers);
    const targets = [
      [enrollmentPath(HOME, ABSENT), "Enrollment not found"],
      [enrollmentPath("enr-wire-hab-absent", HOME_ENROLLMENT), "Habitat not found"],
    ] as const;

    for (const [path, error] of targets) {
      for (const [method, payload] of MUTATIONS) {
        const response = await call(prefix, method, path, headers, payload);
        expect(response.statusCode, `${method} ${path}`).toBe(404);
        expect(response.json()).toMatchObject({ error, code: "NOT_FOUND" });
      }
    }
    expect(snapshot()).toEqual(before);
    expect(await listEnrollments(prefix, headers)).toEqual(listedBefore);
  });
});

describe("plugin enrollment removal is administrator-only", () => {
  const denied = { error: "Insufficient permissions", code: "INSUFFICIENT_PERMISSIONS" };

  it.each(PREFIXES)("%s lets an administrator on the Team delete the enrollment", async (prefix) => {
    const headers = await login(OPERATOR);
    const sibling = snapshot()[1];
    const removed = await call(prefix, "DELETE", enrollmentPath(HOME, HOME_ENROLLMENT), headers);

    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ deleted: true });
    // Only the addressed row is gone; the other Habitat's enrollment is untouched.
    expect(snapshot()).toEqual([null, sibling]);
    expect(await listEnrollments(prefix, headers)).toEqual([]);
  });

  it.each(PREFIXES)("%s refuses a Team member without the admin role and leaves the enrollment in place", async (prefix) => {
    const path = enrollmentPath(HOME, HOME_ENROLLMENT);
    const member = await login(MEMBER);
    // The same member enables the enrollment: only removal is gated on the role.
    expect((await call(prefix, "PATCH", path, member, { enabled: true })).statusCode).toBe(200);
    const before = snapshot();

    for (const enrollmentId of [HOME_ENROLLMENT, ABSENT]) {
      const response = await call(prefix, "DELETE", enrollmentPath(HOME, enrollmentId), member);
      expect(response.statusCode, enrollmentId).toBe(403);
      expect(response.json()).toMatchObject({
        ...denied,
        details: { required: ["admin"], current: "editor" },
      });
    }
    expect(snapshot()).toEqual(before);
    expect(await listEnrollments(prefix, member)).toMatchObject([{ id: HOME_ENROLLMENT, enabled: 1 }]);
  });

  it.each(PREFIXES)("%s refuses a non-administrator outside the Team before any lookup, so nothing is disclosed", async (prefix) => {
    // The admin gate runs ahead of the Habitat and enrollment lookups: an
    // existing enrollment, an absent one, and an unknown Habitat all answer alike.
    const stranger = await login(STRANGER);
    const before = snapshot();

    for (const path of [
      enrollmentPath(HOME, HOME_ENROLLMENT),
      enrollmentPath(HOME, ABSENT),
      enrollmentPath("enr-wire-hab-absent", ABSENT),
    ]) {
      const response = await call(prefix, "DELETE", path, stranger);
      expect(response.statusCode, path).toBe(403);
      expect(response.json()).toMatchObject({ ...denied, details: { required: ["admin"], current: "editor" } });
    }
    expect(snapshot()).toEqual(before);
  });

  it.each(PREFIXES)("%s refuses an agent key on its own and leaves the enrollment in place", async (prefix) => {
    const { plainApiKey } = createAgent({
      name: "enr-wire-agent",
      type: "claude-code",
      domain: "fullstack",
    });
    const path = enrollmentPath(HOME, HOME_ENROLLMENT);
    const agent = { "x-agent-api-key": plainApiKey };
    // The same agent enables the enrollment: only removal refuses the credential.
    expect((await call(prefix, "PATCH", path, agent, { enabled: true })).statusCode).toBe(200);
    const before = snapshot();

    const response = await call(prefix, "DELETE", path, agent);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: "UNAUTHORIZED" });
    expect(snapshot()).toEqual(before);

    // The route authenticates humans only, so an administrator's JWT is what
    // counts when the request also carries that agent key.
    const both = await call(prefix, "DELETE", path, { ...agent, ...(await login(OPERATOR)) });
    expect(both.statusCode).toBe(200);
    expect(snapshot()).toEqual([null, before[1]]);
  });

  it.each(PREFIXES)("%s refuses another Habitat's enrollment for an administrator admitted to both", async (prefix) => {
    addMember({ teamId: OTHER_TEAM, userId: OPERATOR });
    const before = snapshot();

    const response = await call(prefix, "DELETE", enrollmentPath(HOME, OTHER_ENROLLMENT), await login(OPERATOR));
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: "Enrollment not found", code: "NOT_FOUND" });
    expect(snapshot()).toEqual(before);
  });
});
