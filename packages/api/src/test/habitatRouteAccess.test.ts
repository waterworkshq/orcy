import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import {
  columns,
  habitatCodeRepositories,
  habitats,
  habitatSkills,
  habitatSkillSignals,
  missionEvents,
  projectInsights,
  pulseCursors,
  pulseReactions,
  pulses,
  savedFilters,
  taskEvents,
  users,
} from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { createAgent } from "../repositories/agent.js";
import { create as createRepository } from "../repositories/codeEvidenceRepository.js";
import { createColumn } from "../repositories/column.js";
import { createHabitat } from "../repositories/habitat.js";
import { createInsight } from "../repositories/insight.js";
import { create as createConnection } from "../repositories/integrationConnection.js";
import { createMission } from "../repositories/mission.js";
import { createOrganization } from "../repositories/organization.js";
import { createPulse } from "../repositories/pulse.js";
import { createSavedFilter, getSavedFilters, seedBuiltinFilters } from "../repositories/savedFilter.js";
import { createTask } from "../repositories/task.js";
import { createTeam } from "../repositories/team.js";
import { addMember } from "../repositories/teamMember.js";
import { contributeSignal } from "../services/habitatSkillService.js";

const archivesDir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = mkdtempSync(join(tmpdir(), "orcy-habitat-route-archives-"));
  vi.stubEnv("ARCHIVES_DIR", directory);
  return directory;
});

const MEMBER = "route-test-member";
const OUTSIDER = "route-test-outsider";
const ADMIN = "route-test-admin";
type Human = typeof MEMBER | typeof OUTSIDER | typeof ADMIN;
type Operation = [
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  success: number,
  payload?: Record<string, unknown>,
];

let app: HttpRuntimeHandle;
let teamId: string;
let otherHabitatId: string;
let agent: ReturnType<typeof createAgent>;
const humanHeaders = new Map<Human, { authorization: string }>();

beforeAll(async () => {
  await initTestDb();
  const organization = createOrganization({ name: "Route fixtures", slug: "route-fixtures" });
  const targetTeam = createTeam({ organizationId: organization.id, name: "Target", slug: "target" });
  const otherTeam = createTeam({ organizationId: organization.id, name: "Other", slug: "other" });
  teamId = targetTeam.id;

  for (const [id, role] of [[MEMBER, "editor"], [OUTSIDER, "editor"], [ADMIN, "admin"]] as const) {
    getDb().insert(users).values({ id, username: id, passwordHash: "synthetic", role }).run();
    const token = jwt.sign({ sub: id, username: id, role }, getJwtSecret(), {
      expiresIn: "1h",
      issuer: "orcy",
    });
    humanHeaders.set(id, { authorization: `Bearer ${token}` });
  }
  addMember({ teamId, userId: MEMBER, role: "member" });
  addMember({ teamId: otherTeam.id, userId: OUTSIDER, role: "member" });
  otherHabitatId = createHabitat({ name: "Other Habitat", teamId: otherTeam.id }).id;
  agent = createAgent({ name: "Fixture agent", type: "codex", domain: "fullstack" });

  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});

afterAll(async () => {
  try {
    await app?.close();
  } finally {
    closeDb();
    rmSync(archivesDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});

function seedHabitat(name: string, owningTeam?: string) {
  const { id: habitatId } = createHabitat({ name, teamId: owningTeam });
  const root = `/habitats/${habitatId}`;
  const column = createColumn({ habitatId, name: "Open", order: 1 });
  const mission = createMission({ habitatId, columnId: column.id, title: "Sample mission", createdBy: MEMBER });
  const task = createTask({ missionId: mission.id, title: "Sample task", createdBy: MEMBER });
  const pulse = createPulse({
    habitatId, scope: "habitat", fromType: "human", fromId: MEMBER,
    signalType: "question", subject: "Sample signal",
  });
  createPulse({
    habitatId, scope: "habitat", fromType: "human", fromId: MEMBER,
    signalType: "answer", subject: "Sample reply", replyToId: pulse.id,
  });
  createInsight({
    habitatId, sourcePulseId: pulse.id, signalType: "question",
    subject: "Sample insight", body: "Sample body", promotedBy: MEMBER,
  });
  const signal = contributeSignal(habitatId, { insight: "Sample convention", skillCategory: "convention" })!;
  seedBuiltinFilters(habitatId);
  const filter = createSavedFilter(habitatId, MEMBER, "Sample filter", { priority: "low" });
  createRepository({ habitatId, provider: "github", repoSlug: "sample/existing", displayName: "Original" });
  const worktreeSettings = { path: "/synthetic/worktree", repoSlug: "sample/worktree", provider: "local" };
  getDb().update(habitats)
    .set({ gitWorktreeSettings: sql`${JSON.stringify(worktreeSettings)}` })
    .where(eq(habitats.id, habitatId))
    .run();
  createConnection({
    habitatId, provider: "github", name: "Sample integration", authMethod: "pat",
    repositoryOwner: "sample", repositoryName: "integration", enabled: true, createdBy: MEMBER,
  });
  getDb().insert(taskEvents).values({
    id: `old-event-${habitatId}`, taskId: task.id, actorType: "human", actorId: MEMBER,
    action: "updated", metadata: {}, timestamp: "2000-01-01T00:00:00.000Z",
  }).run();

  // Indirect routes have an unrelated, accessible Habitat in the query.
  // Admission still follows the resource selected by the path.
  const decoy = `?habitatId=${otherHabitatId}`;
  const suggestions = `/agents/${agent.agent.id}/suggestions`;
  const archivePath = `${root}/archive-events`;
  const pulseBody = { signalType: "finding", subject: "New sample signal" };
  const filterBody = { name: "New filter name", filterConfig: { priority: "high" } };

  const localActor: Operation[] = [
    ["GET", `${suggestions}?habitatId=${habitatId}`, 200],
    ["GET", `${root}/repository`, 200],
    ["GET", `${root}/skill`, 200],
    ["POST", `${root}/skill/refresh`, 200],
    ["POST", `${root}/skill/contribute`, 201, { insight: "New convention" }],
    ["POST", `/missions/${mission.id}/pulse${decoy}`, 201, pulseBody],
    ["POST", `${root}/pulse`, 201, pulseBody],
    ["GET", `${root}/pulse`, 200],
    ["GET", `${root}/pulse/digest`, 200],
    ["GET", `/pulse/${pulse.id}/replies${decoy}`, 200],
    ["POST", `/pulse/${pulse.id}/react${decoy}`, 200, { reaction: "ack" }],
    ["GET", `${root}/insights`, 200],
    ["POST", `${root}/insights`, 201, { sourcePulseId: pulse.id }],
    ["GET", `${root}/saved-filters`, 200],
    ["POST", `${root}/saved-filters`, 201, filterBody],
    ["PUT", `/saved-filters/${filter.id}${decoy}`, 200, filterBody],
    ["DELETE", `/saved-filters/${filter.id}${decoy}`, 204],
  ];
  const humanOnly: Operation[] = [
    ["POST", `${root}/columns`, 201, { name: "Done", order: 2 }],
    ["PATCH", `/columns/${column.id}${decoy}`, 200, { name: "In progress" }],
    ["PUT", `${root}/repository`, 200, { displayName: "Updated repository" }],
    ["POST", `${root}/repository/infer-from-worktree`, 200, {}],
    ["POST", `${root}/repository/infer-from-integration`, 200, {}],
    ["GET", `${root}/skill/signals`, 200],
    ["DELETE", `${root}/skill/signals/${signal.id}`, 200],
    ["POST", archivePath, 200],
  ];

  return { habitatId, root, task, pulse, signal, suggestions, archivePath, localActor, humanOnly };
}

function snapshotRows() {
  const db = getDb();
  return {
    columns: db.select().from(columns).all(),
    repositorySettings: db.select().from(habitatCodeRepositories).all(),
    skills: db.select().from(habitatSkills).all(),
    skillSignals: db.select().from(habitatSkillSignals).all(),
    pulses: db.select().from(pulses).all(),
    cursors: db.select().from(pulseCursors).all(),
    reactions: db.select().from(pulseReactions).all(),
    insights: db.select().from(projectInsights).all(),
    filters: db.select().from(savedFilters).all(),
    taskEvents: db.select().from(taskEvents).all(),
    missionEvents: db.select().from(missionEvents).all(),
  };
}

describe.each(["/api/v1", "/api"])("Habitat route access on %s", (prefix) => {
  const send = ([method, path, , payload]: Operation, headers?: Record<string, string>) =>
    app.inject({ method, url: prefix + path, payload, headers });

  async function expectAllowed(
    fixture: ReturnType<typeof seedHabitat>,
    operations: Operation[],
    headers: Record<string, string>,
  ) {
    for (const operation of operations) {
      const [method, path, status] = operation;
      const response = await send(operation, headers);
      expect(response.statusCode, `${method} ${path}: ${response.body}`).toBe(status);
      if (path.startsWith(fixture.suggestions)) {
        expect(response.json().suggestions).toContainEqual(expect.objectContaining({ taskId: fixture.task.id }));
      }
      if (path === fixture.archivePath) {
        expect(response.json().archivedCount).toBe(1);
        expect(existsSync(response.json().archivePath)).toBe(true);
      }
    }
  }

  it("requires Team membership across the scoped operations before any mutation", async () => {
    const fixture = seedHabitat(`Team fixture on ${prefix}`, teamId);
    const operations = [...fixture.localActor, ...fixture.humanOnly];
    const before = snapshotRows();
    for (const actor of [OUTSIDER, ADMIN] as const) {
      for (const operation of operations) {
        const [method, path] = operation;
        const label = `${actor} ${method} ${path}`;
        const response = await send(operation, humanHeaders.get(actor));
        expect(response.statusCode, label).toBe(403);
        expect(response.json().code, label).toBe("BOARD_ACCESS_DENIED");
        expect(snapshotRows(), label).toEqual(before);
      }
    }
    expect(existsSync(join(archivesDir, fixture.habitatId))).toBe(false);
    await expectAllowed(fixture, operations, humanHeaders.get(MEMBER)!);
  });

  it("admits an authenticated human on a personal Habitat", async () => {
    const fixture = seedHabitat(`Personal fixture on ${prefix}`);
    await expectAllowed(fixture, [...fixture.localActor, ...fixture.humanOnly], humanHeaders.get(OUTSIDER)!);
  });

  it("preserves local agent admission and human-only routes", async () => {
    const fixture = seedHabitat(`Agent fixture on ${prefix}`, teamId);
    const headers = { "x-agent-api-key": agent.plainApiKey };
    const before = snapshotRows();
    for (const operation of fixture.humanOnly) {
      const [method, path] = operation;
      expect((await send(operation, headers)).statusCode, `${method} ${path}`).toBe(401);
    }
    expect(snapshotRows()).toEqual(before);
    await expectAllowed(fixture, fixture.localActor, headers);
  });

  it("preserves missing-object, validation, containment, and Pulse author checks", async () => {
    const fixture = seedHabitat(`Validation fixture on ${prefix}`, teamId);
    const personal = seedHabitat(`Other validation fixture on ${prefix}`);
    const builtin = getSavedFilters(fixture.habitatId, MEMBER).find((filter) => filter.isBuiltin)!;
    const writeFilter = { name: "Updated", filterConfig: {} };
    const operations: Operation[] = [
      ["GET", fixture.suggestions, 400],
      ["GET", `${fixture.suggestions}?habitatId=${fixture.habitatId}&habitatId=${personal.habitatId}`, 400],
      ["GET", `${fixture.suggestions}?habitatId=missing`, 404],
      ["PATCH", "/columns/missing", 404, { name: "Updated" }],
      ["POST", "/missions/missing/pulse", 404, { signalType: "finding", subject: "Sample" }],
      ["GET", "/pulse/missing/replies", 404],
      ["POST", "/pulse/missing/react", 404, { reaction: "ack" }],
      ["POST", `/pulse/${fixture.pulse.id}/react`, 400, { reaction: "unsupported" }],
      ["PUT", "/saved-filters/missing", 404, writeFilter],
      ["DELETE", "/saved-filters/missing", 404],
      ["PUT", `/saved-filters/${builtin.id}`, 403, writeFilter],
      ["DELETE", `/saved-filters/${builtin.id}`, 403],
      ["POST", "/habitats/missing/archive-events", 404],
      ["POST", `${fixture.root}/insights`, 400, { sourcePulseId: personal.pulse.id }],
      ["DELETE", `${fixture.root}/skill/signals/${personal.signal.id}`, 403],
    ];

    const before = snapshotRows();
    for (const operation of operations) {
      const [method, path, status] = operation;
      expect((await send(operation, humanHeaders.get(MEMBER))).statusCode, `${method} ${path}`).toBe(status);
    }
    const deletePulse: Operation = ["DELETE", `/pulse/${personal.pulse.id}`, 204];
    expect((await send(deletePulse, humanHeaders.get(OUTSIDER))).statusCode).toBe(403);
    expect(snapshotRows()).toEqual(before);
    expect((await send(deletePulse, humanHeaders.get(MEMBER))).statusCode).toBe(204);
  });
});
