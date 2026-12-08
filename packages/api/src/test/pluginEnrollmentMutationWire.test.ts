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
 * Real policy guard (`local_actor`), real login route, real storage — no
 * middleware, repository, or registration mocks. Every id below is a stable
 * literal and all differ: an enrollment id that equalled its Habitat id would
 * let the misresolution pass.
 */

const PREFIXES = ["/api", "/api/v1"];
const HOME_TEAM = "enr-wire-team-home";
const OTHER_TEAM = "enr-wire-team-other";
const HOME = "enr-wire-hab-home";
const OTHER = "enr-wire-hab-other";
const HOME_ENROLLMENT = "enr-wire-enr-home";
const OTHER_ENROLLMENT = "enr-wire-enr-other";
const ABSENT = "enr-wire-enr-absent";
const OPERATOR = "enr-wire-operator";
const OUTSIDER = "enr-wire-outsider";
const PASSWORD = "enr-wire-password";

type Method = "GET" | "POST" | "PATCH" | "DELETE";

const PASSWORD_HASH = await bcrypt.hash(PASSWORD, 4);

let app: Awaited<ReturnType<typeof createHttpApplication>>;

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
  // Both humans hold the deployment-wide admin role; only membership separates them.
  for (const id of [OPERATOR, OUTSIDER]) {
    db.insert(users).values({ id, username: id, role: "admin", passwordHash: PASSWORD_HASH }).run();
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

  it.each(PREFIXES)("%s lets an authorized operator enable, reconfigure, and delete the enrollment", async (prefix) => {
    const headers = await login(OPERATOR);
    const path = enrollmentPath(HOME, HOME_ENROLLMENT);

    const enabled = await call(prefix, "PATCH", path, headers, { enabled: true });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json()).toMatchObject({ id: HOME_ENROLLMENT, habitatId: HOME, enabled: 1 });
    expect(enabled.json()).toEqual(enrollmentRepo.getById(HOME_ENROLLMENT));
    expect(await listEnrollments(prefix, headers)).toMatchObject([{ id: HOME_ENROLLMENT, enabled: 1 }]);

    const configured = await call(prefix, "PATCH", path, headers, { config: { threshold: 7 } });
    expect(configured.statusCode).toBe(200);
    expect(configured.json()).toMatchObject({ enabled: 1, config: { threshold: 7 } });
    expect(configured.json()).toEqual(enrollmentRepo.getById(HOME_ENROLLMENT));

    const removed = await call(prefix, "DELETE", path, headers);
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ deleted: true });
    expect(enrollmentRepo.getById(HOME_ENROLLMENT)).toBeNull();
    expect(await listEnrollments(prefix, headers)).toEqual([]);
    expect(enrollmentRepo.getById(OTHER_ENROLLMENT)).toMatchObject({ habitatId: OTHER, enabled: 0 });
  });

  it.each(PREFIXES)("%s admits an authenticated agent key to the same mutations", async (prefix) => {
    const { plainApiKey } = createAgent({
      name: "enr-wire-agent",
      type: "claude-code",
      domain: "fullstack",
    });
    const headers = { "x-agent-api-key": plainApiKey };
    const path = enrollmentPath(HOME, HOME_ENROLLMENT);

    const enabled = await call(prefix, "PATCH", path, headers, { enabled: true });
    expect(enabled.statusCode).toBe(200);
    expect(enrollmentRepo.getById(HOME_ENROLLMENT)?.enabled).toBe(1);

    const removed = await call(prefix, "DELETE", path, headers);
    expect(removed.statusCode).toBe(200);
    expect(enrollmentRepo.getById(HOME_ENROLLMENT)).toBeNull();
  });

  it.each(PREFIXES)("%s rejects an anonymous caller without touching the enrollment", async (prefix) => {
    const path = enrollmentPath(HOME, HOME_ENROLLMENT);

    expect((await call(prefix, "PATCH", path, {}, { enabled: true })).statusCode).toBe(401);
    expect((await call(prefix, "DELETE", path)).statusCode).toBe(401);
    expect(enrollmentRepo.getById(HOME_ENROLLMENT)?.enabled).toBe(0);
  });

  it.each(PREFIXES)("%s denies a human outside the Habitat's Team without touching the enrollment", async (prefix) => {
    const headers = await login(OUTSIDER);
    const before = enrollmentRepo.getById(HOME_ENROLLMENT);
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
    expect(enrollmentRepo.getById(HOME_ENROLLMENT)).toEqual(before);
  });

  it.each(PREFIXES)("%s refuses another Habitat's enrollment even for a human admitted to both", async (prefix) => {
    // Admitted on the URL Habitat: only the enrollment's own Habitat scope refuses.
    addMember({ teamId: OTHER_TEAM, userId: OPERATOR });
    const headers = await login(OPERATOR);
    const before = enrollmentRepo.getById(OTHER_ENROLLMENT);

    for (const [method, payload] of MUTATIONS) {
      const response = await call(prefix, method, enrollmentPath(HOME, OTHER_ENROLLMENT), headers, payload);
      expect(response.statusCode, method).toBe(404);
      expect(response.json()).toMatchObject({ error: "Enrollment not found", code: "NOT_FOUND" });
    }
    expect(enrollmentRepo.getById(OTHER_ENROLLMENT)).toEqual(before);
  });

  it.each(PREFIXES)("%s answers an absent enrollment or Habitat with 404 and no side effects", async (prefix) => {
    const headers = await login(OPERATOR);
    const before = await listEnrollments(prefix, headers);
    const otherBefore = enrollmentRepo.getById(OTHER_ENROLLMENT);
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
    expect(await listEnrollments(prefix, headers)).toEqual(before);
    expect(enrollmentRepo.getById(OTHER_ENROLLMENT)).toEqual(otherBefore);
  });
});
