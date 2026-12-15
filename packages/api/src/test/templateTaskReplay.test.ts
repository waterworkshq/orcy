import { afterEach, beforeEach, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { stableHash, stableStringify } from "@orcy/shared";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import {
  missions, tasks, workflows, taskCreationAttempts, taskCreationEnvelopes,
  taskCreationAssignmentReservations, taskCreationGovernanceDecisions,
} from "../db/schema/index.js";
import { createHabitat } from "../repositories/habitat.js";
import { createColumn } from "../repositories/column.js";
import { createMission, getMissionById } from "../repositories/mission.js";
import { createTemplate, getTemplateById } from "../repositories/template.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";

const attemptKey = "task-template";
let app: HttpRuntimeHandle;
let bareId: string;
let legacyId: string;
let templateId: string;
let habitatId: string;
let columnId: string;
let token: string;

beforeEach(async () => {
  await initTestDb();
  habitatId = createHabitat({ name: "Template replay" }).id;
  columnId = createColumn({ habitatId, name: "Backlog" }).id;
  bareId = createMission({ habitatId, columnId, title: "Context", createdBy: "test" }).id;
  legacyId = `mission-${bareId}`;
  getDb().update(missions).set({ id: legacyId }).where(eq(missions.id, bareId)).run();
  templateId = createTemplate({
    habitatId: null,
    name: "Task template",
    titlePattern: "New Mission",
    tasksTemplate: [{ title: "First", order: 0 }, { title: "Second", order: 1 }],
    workflowTemplate: { gates: [] },
    createdBy: "test",
  }).id;
  token = jwt.sign({ sub: "test", username: "test", role: "admin" }, getJwtSecret(), { issuer: "orcy" });
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});

afterEach(async () => {
  await app?.close();
  closeDb();
});

function apply(contextId: string, key = attemptKey, title?: string, authenticated = true) {
  return app.inject({
    method: "POST",
    url: `/api/v1/missions/${contextId}/apply-template/${templateId}`,
    headers: authenticated ? { authorization: `Bearer ${token}` } : {},
    payload: { attemptKey: key, title },
  });
}

function readPublicationState() {
  const db = getDb();
  return {
    usage: getTemplateById(templateId)?.usageCount,
    missions: db.select().from(missions).all(),
    tasks: db.select().from(tasks).all(),
    workflows: db.select().from(workflows).all(),
    attempts: db.select().from(taskCreationAttempts).all(),
    envelopes: db.select().from(taskCreationEnvelopes).all(),
    reservations: db.select().from(taskCreationAssignmentReservations).all(),
    governance: db.select().from(taskCreationGovernanceDecisions).all(),
  };
}

function restrictHabitat(id: string) {
  const db = getDb();
  db.run("INSERT INTO organizations (id, name, slug) VALUES ('org-replay', 'Replay', 'org-replay')");
  db.run("INSERT INTO teams (id, organization_id, name, slug) VALUES ('team-replay', 'org-replay', 'Replay', 'team-replay')");
  db.run(`UPDATE habitats SET team_id = 'team-replay' WHERE id = '${id}'`);
}

function expectCounts(publications: number, contexts = 1) {
  const db = getDb();
  expect(db.select().from(missions).all()).toHaveLength(publications + contexts);
  expect(db.select().from(tasks).all()).toHaveLength(publications * 2);
  expect(db.select().from(workflows).all()).toHaveLength(publications);
  expect(db.select().from(taskCreationAttempts).all()).toHaveLength(publications * 2);
  expect(getTemplateById(templateId)?.usageCount).toBe(publications);
}

// Simulate persisted pre-deployment reservations while retaining the real
// publication's attempts, checkpoints, Tasks, and envelopes.
async function seedLegacyResult(rawId: string) {
  const result = await apply(rawId, `seed-${rawId}`);
  expect(result.statusCode).toBe(201);
  const fingerprint = "route_template:" + stableHash(stableStringify({
    templateId,
    missionId: rawId,
    overrides: { title: "", description: "", priority: "medium", labels: [], variables: {} },
  }));
  const db = getDb();
  const attempts = db.select().from(taskCreationAttempts)
    .where(eq(taskCreationAttempts.committedMissionId, result.json().mission.id)).all();
  expect(attempts).toHaveLength(2);
  for (const [index, task] of result.json().tasks.entries()) {
    const attempt = attempts.find((row) => row.committedTaskId === task.id)!;
    db.update(taskCreationAttempts).set({
      sourceScopeId: rawId,
      requestFingerprint: fingerprint,
      attemptKey: `${templateId}-${index}-${fingerprint}-${attemptKey}`,
    }).where(eq(taskCreationAttempts.id, attempt.id)).run();
  }
  return result;
}

describe("keyed Task-bearing template application", () => {
  it.each(["bare", "prefixed"])("replays a new publication first requested with the %s spelling", async (firstSpelling) => {
    const first = await apply(firstSpelling === "bare" ? bareId : legacyId);
    expect(first.statusCode).toBe(201);
    expect(first.json().workflow.missionId).toBe(first.json().mission.id);
    const replay = await apply(firstSpelling === "bare" ? legacyId : bareId);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    expectCounts(1);
    expect(getDb().select().from(taskCreationAttempts).all().map((row) => row.sourceScopeId))
      .toEqual([legacyId, legacyId]);
  });

  it.each(["bare", "prefixed"])("finds the old %s result on a literal retry", async (seedSpelling) => {
    const spelling = seedSpelling === "bare" ? bareId : legacyId;
    const first = await seedLegacyResult(spelling);
    const replay = await apply(spelling);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    expectCounts(1);
  });

  it("preserves both literal retries when both legacy spellings committed", async () => {
    const bare = await seedLegacyResult(bareId);
    const prefixed = await seedLegacyResult(legacyId);
    for (const [spelling, result] of [[bareId, bare], [legacyId, prefixed]] as const) {
      const replay = await apply(spelling);
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual(result.json());
    }
    expectCounts(2);
  });

  it("replays an old exact prefixed result through a currently admitted bare alias", async () => {
    const old = await seedLegacyResult(legacyId);
    const replay = await apply(bareId);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(old.json());
    expectCounts(1);

    const shadow = createMission({ habitatId, columnId, title: "Exact ID", createdBy: "test" });
    getDb().update(missions).set({ id: bareId }).where(eq(missions.id, shadow.id)).run();
    const distinct = await apply(bareId);
    expect(distinct.statusCode).toBe(201);
    expect(distinct.json().mission.id).not.toBe(old.json().mission.id);
    expectCounts(2, 2);
  });

  it.each(["bare alias", "deleted exact shadow"])("returns a stable conflict for old bare history from a %s", async (history) => {
    const db = getDb();
    if (history === "deleted exact shadow") {
      const shadow = createMission({ habitatId, columnId, title: "Exact ID", createdBy: "test" });
      db.update(missions).set({ id: bareId }).where(eq(missions.id, shadow.id)).run();
    }
    expect(getMissionById(bareId)?.id).toBe(history === "bare alias" ? legacyId : bareId);
    const old = await seedLegacyResult(bareId);
    if (history === "deleted exact shadow") {
      db.delete(missions).where(eq(missions.id, bareId)).run();
    }
    expectCounts(1);
    const before = readPublicationState();
    const first = await apply(legacyId);
    const retry = await apply(legacyId);
    expect(first.statusCode).toBe(409);
    expect(first.json()).toMatchObject({ code: "TEMPLATE_APPLICATION_LEGACY_AMBIGUOUS" });
    expect(first.body).not.toContain(old.json().mission.id);
    expect(retry.statusCode).toBe(409);
    expect(retry.json()).toEqual(first.json());
    expect((await apply(legacyId, attemptKey, undefined, false)).statusCode).toBe(401);
    const literal = await apply(bareId);
    expect(literal.statusCode).toBe(200);
    expect(literal.json()).toEqual(old.json());
    restrictHabitat(habitatId);
    const denied = await apply(legacyId);
    expect(denied.statusCode).toBe(403);
    expect(denied.body).not.toContain(old.json().mission.id);
    expect(readPublicationState()).toEqual(before);
  });

  it("replays a canonical result when matching old bare history also exists", async () => {
    const canonical = await apply(legacyId);
    expect(canonical.statusCode).toBe(201);
    const old = await seedLegacyResult(bareId);
    const replay = await apply(legacyId);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(canonical.json());
    expect((await apply(bareId)).json()).toEqual(old.json());
    expectCounts(2);
  });

  it("keeps a different key or fingerprint independent of old bare history", async () => {
    await seedLegacyResult(bareId);
    expect((await apply(legacyId, "different-key")).statusCode).toBe(201);
    expect((await apply(legacyId, attemptKey, "Different override")).statusCode).toBe(201);
    expectCounts(3);
  });

  it("keeps old bare history in a different Habitat independent", async () => {
    const other = createHabitat({ name: "Other" });
    const column = createColumn({ habitatId: other.id, name: "Backlog" });
    const shadow = createMission({ habitatId: other.id, columnId: column.id, title: "Other exact ID", createdBy: "test" });
    const db = getDb();
    db.update(missions).set({ id: bareId }).where(eq(missions.id, shadow.id)).run();
    const old = await seedLegacyResult(bareId);
    db.delete(missions).where(eq(missions.id, bareId)).run();
    const independent = await apply(legacyId);
    expect(independent.statusCode).toBe(201);
    expect(independent.json().mission.id).not.toBe(old.json().mission.id);
    expectCounts(2);
  });

  it("keeps old bare history separate when that spelling still resolves to an exact shadow", async () => {
    const shadow = createMission({ habitatId, columnId, title: "Exact ID", createdBy: "test" });
    getDb().update(missions).set({ id: bareId }).where(eq(missions.id, shadow.id)).run();
    const old = await seedLegacyResult(bareId);
    const independent = await apply(legacyId);
    expect(independent.statusCode).toBe(201);
    expect(independent.json().mission.id).not.toBe(old.json().mission.id);
    expectCounts(2, 2);
  });

  it("keeps an exact-ID shadow independent of a formerly equivalent spelling", async () => {
    const first = await apply(bareId);
    expect(first.statusCode).toBe(201);
    const shadow = createMission({ habitatId, columnId, title: "Exact ID", createdBy: "test" });
    getDb().update(missions).set({ id: bareId }).where(eq(missions.id, shadow.id)).run();

    const distinct = await apply(bareId);
    expect(distinct.statusCode).toBe(201);
    expect(distinct.json().mission.id).not.toBe(first.json().mission.id);
    expect((await apply(legacyId)).json()).toEqual(first.json());
    expect((await apply(bareId)).json()).toEqual(distinct.json());
    expectCounts(2, 2);
  });

  it("enforces admission for an exact shadow before looking up a replay", async () => {
    const first = await apply(bareId);
    expect(first.statusCode).toBe(201);
    const restricted = createHabitat({ name: "Restricted" });
    const column = createColumn({ habitatId: restricted.id, name: "Backlog" });
    const shadow = createMission({
      habitatId: restricted.id, columnId: column.id, title: "Restricted exact ID", createdBy: "test",
    });
    const db = getDb();
    restrictHabitat(restricted.id);
    db.update(missions).set({ id: bareId }).where(eq(missions.id, shadow.id)).run();

    const denied = await apply(bareId);
    expect(denied.statusCode).toBe(403);
    expect(denied.body).not.toContain(first.json().mission.id);
    const replay = await apply(legacyId);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    expectCounts(1, 2);
  });

  it("returns the active replacement Workflow on replay after the original was detached", async () => {
    const first = await apply(bareId);
    expect(first.statusCode).toBe(201);
    const originalWorkflowId = first.json().workflow.id;

    const detached = await app.inject({
      method: "DELETE",
      url: `/api/v1/workflows/${originalWorkflowId}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(detached.statusCode).toBe(200);

    const [upstream, downstream] = first.json().tasks;
    const attached = await app.inject({
      method: "POST",
      url: `/api/v1/missions/${first.json().mission.id}/workflow`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        definition: {
          gates: [{ upstreamTaskKey: upstream.id, downstreamTaskKey: downstream.id, gateType: "on_complete" }],
        },
      },
    });
    expect(attached.statusCode).toBe(201);
    const replacement = attached.json().workflow;
    expect(replacement.id).not.toBe(originalWorkflowId);

    const before = readPublicationState();
    const replay = await apply(bareId);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({
      mission: first.json().mission,
      tasks: first.json().tasks,
      workflow: replacement,
    });
    expect(readPublicationState()).toEqual(before);
  });

  it("returns workflow: null on replay when the result Mission has only detached Workflow history", async () => {
    const first = await apply(bareId);
    expect(first.statusCode).toBe(201);

    const detached = await app.inject({
      method: "DELETE",
      url: `/api/v1/workflows/${first.json().workflow.id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(detached.statusCode).toBe(200);

    const before = readPublicationState();
    const replay = await apply(bareId);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({
      mission: first.json().mission,
      tasks: first.json().tasks,
      workflow: null,
    });
    expect(readPublicationState()).toEqual(before);
    expectCounts(1);
  });

  it.each(["new", "legacy"] as const)(
    "keeps the published Mission and active Workflow on %s keyed replay after all generated Tasks are deleted",
    async (mode) => {
      const first = mode === "new" ? await apply(bareId) : await seedLegacyResult(legacyId);
      expect(first.statusCode).toBe(201);

      for (const task of first.json().tasks) {
        const deleted = await app.inject({
          method: "DELETE",
          url: `/api/v1/tasks/${task.id}`,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(deleted.statusCode).toBe(200);
      }

      const before = readPublicationState();
      const replay = await apply(bareId);
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual({
        mission: first.json().mission,
        tasks: [],
        workflow: first.json().workflow,
      });
      expect(readPublicationState()).toEqual(before);
      expect(before.missions).toHaveLength(2);
      expect(before.tasks).toHaveLength(0);
      expect(before.attempts).toHaveLength(2);
      expect(before.usage).toBe(1);
    },
  );

  it("keeps the surviving Task, published Mission, and active Workflow when one Task is deleted", async () => {
    const first = await apply(bareId);
    expect(first.statusCode).toBe(201);

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/v1/tasks/${first.json().tasks[0].id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(deleted.statusCode).toBe(200);

    const before = readPublicationState();
    const replay = await apply(bareId);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({
      mission: first.json().mission,
      tasks: [first.json().tasks[1]],
      workflow: first.json().workflow,
    });
    expect(readPublicationState()).toEqual(before);
  });
});
