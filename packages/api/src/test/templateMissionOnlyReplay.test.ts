import { afterEach, beforeEach, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { missions, workflows, missionOnlyTemplateReceipts, tasks } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskCrudRepo from "../repositories/taskCrud.js";
import * as templateRepo from "../repositories/template.js";
import { getWorkflowForMission } from "../services/workflowService.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";

let app: HttpRuntimeHandle;
let missionId: string;
let templateId: string;
let token: string;

beforeEach(async () => {
  await initTestDb();
  const habitat = habitatRepo.createHabitat({ name: "Replay habitat" });
  const column = columnRepo.createColumn({ habitatId: habitat.id, name: "Backlog" });
  missionId = missionRepo.createMission({ habitatId: habitat.id, columnId: column.id, title: "Parent", createdBy: "test" }).id;
  templateId = templateRepo.createTemplate({ habitatId: habitat.id, name: "Empty", titlePattern: "Child", tasksTemplate: [], workflowTemplate: { gates: [] }, createdBy: "test" }).id;
  token = jwt.sign({ sub: "test", username: "test", role: "admin" }, getJwtSecret(), { issuer: "orcy" });
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});
afterEach(async () => { await app?.close(); await closeDb(); });

describe("keyed Mission-only template application", () => {
  it("replays the committed Mission without another publication or usage", async () => {
    const apply = () => app.inject({ method: "POST", url: `/api/v1/missions/${missionId}/apply-template/${templateId}`, headers: { authorization: `Bearer ${token}` }, payload: { attemptKey: "same" } });
    const first = await apply();
    const second = await apply();
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(getDb().select().from(missions).all()).toHaveLength(2);
    expect(first.json().workflow.missionId).toBe(first.json().mission.id);
    expect(getDb().select().from(workflows).all()).toHaveLength(1);
    expect(templateRepo.getTemplateById(templateId)?.usageCount).toBe(1);
  });
  it("replays across equivalent Mission URL spellings and keeps a shadowing Mission distinct", async () => {
    const db = getDb();
    const canonicalId = `mission-${missionId}`;
    db.update(missions).set({ id: canonicalId }).where(eq(missions.id, missionId)).run();
    const apply = (contextId: string) => app.inject({
      method: "POST",
      url: `/api/v1/missions/${contextId}/apply-template/${templateId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { attemptKey: "context-alias" },
    });

    const first = await apply(missionId);
    const replay = await apply(canonicalId);
    expect(first.statusCode).toBe(201);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    expect(templateRepo.getTemplateById(templateId)?.usageCount).toBe(1);

    const context = missionRepo.getMissionById(canonicalId)!;
    const shadow = missionRepo.createMission({
      habitatId: context.habitatId,
      columnId: context.columnId,
      title: "Distinct exact context",
      createdBy: "test",
    });
    db.update(missions).set({ id: missionId }).where(eq(missions.id, shadow.id)).run();
    const distinct = await apply(missionId);
    expect(distinct.statusCode).toBe(201);
    expect(distinct.json().mission.id).not.toBe(first.json().mission.id);
    expect(db.select().from(missionOnlyTemplateReceipts).all()).toHaveLength(2);
    expect(templateRepo.getTemplateById(templateId)?.usageCount).toBe(2);
  });

  it("replays the committed result after the template gains a Task", async () => {
    const apply = () => app.inject({ method: "POST", url: `/api/v1/missions/${missionId}/apply-template/${templateId}`, headers: { authorization: `Bearer ${token}` }, payload: { attemptKey: "edited" } });
    const first = await apply();
    expect(first.statusCode).toBe(201);
    templateRepo.updateTemplate(templateId, { tasksTemplate: [{ title: "New Task", order: 0 }] });
    const replay = await apply();
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    expect(getDb().select().from(missions).all()).toHaveLength(2);
    expect(templateRepo.getTemplateById(templateId)?.usageCount).toBe(1);
  });

  it("checks access to the result Mission before replay", async () => {
    const apply = () => app.inject({ method: "POST", url: `/api/v1/missions/${missionId}/apply-template/${templateId}`, headers: { authorization: `Bearer ${token}` }, payload: { attemptKey: "access" } });
    const first = await apply();
    expect(first.statusCode).toBe(201);
    // Synthetic scope change: retain access to the source, but place the result
    // in a team-bound Habitat whose members do not include this caller.
    const other = habitatRepo.createHabitat({ name: "Other" });
    const db = getDb();
    db.run(`INSERT INTO organizations (id, name, slug) VALUES ('org-access', 'Org', 'org-access')`);
    db.run(`INSERT INTO teams (id, organization_id, name, slug) VALUES ('team-access', 'org-access', 'Team', 'team-access')`);
    db.run(`UPDATE habitats SET team_id = 'team-access' WHERE id = '${other.id}'`);
    db.update(missions).set({ habitatId: other.id }).where(eq(missions.id, first.json().mission.id)).run();
    const replay = await apply();
    expect(replay.statusCode).toBe(403);
    expect(replay.body).not.toContain(first.json().mission.id);
    expect(templateRepo.getTemplateById(templateId)?.usageCount).toBe(1);
  });

  it("retains the consumed key without replaying a surviving legacy Mission alias", async () => {
    const apply = () => app.inject({
      method: "POST",
      url: `/api/v1/missions/${missionId}/apply-template/${templateId}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { attemptKey: "deleted-result" },
    });
    const created = await apply();
    expect(created.statusCode).toBe(201);
    const publishedId: string = created.json().mission.id;
    const db = getDb();
    db.delete(missions).where(eq(missions.id, publishedId)).run();
    expect((await apply()).statusCode).toBe(404);

    const parent = missionRepo.getMissionById(missionId)!;
    const other = missionRepo.createMission({
      habitatId: parent.habitatId,
      columnId: parent.columnId,
      title: "A different legacy Mission",
      createdBy: "test",
    });
    db.update(missions).set({ id: `mission-${publishedId}` }).where(eq(missions.id, other.id)).run();

    const replay = await apply();
    expect(replay.statusCode).toBe(404);
    expect(db.select().from(missions).all()).toHaveLength(2);
    const receipts = db.select().from(missionOnlyTemplateReceipts).all();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.missionId).toBe(publishedId);
    expect(templateRepo.getTemplateById(templateId)?.usageCount).toBe(1);
  });

  it("still requires human authentication on replay", async () => {
    const url = `/api/v1/missions/${missionId}/apply-template/${templateId}`;
    const payload = { attemptKey: "auth" };
    expect((await app.inject({ method: "POST", url, headers: { authorization: `Bearer ${token}` }, payload })).statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url, payload })).statusCode).toBe(401);
    expect(templateRepo.getTemplateById(templateId)?.usageCount).toBe(1);
  });

  it("publishes again for a different key and preserves unkeyed behavior", async () => {
    const apply = (payload: object) => app.inject({ method: "POST", url: `/api/v1/missions/${missionId}/apply-template/${templateId}`, headers: { authorization: `Bearer ${token}` }, payload });
    const a = await apply({ attemptKey: "a" });
    const b = await apply({ attemptKey: "b" });
    const unkeyed = await apply({});
    const unkeyedAgain = await apply({});
    expect([a.statusCode, b.statusCode, unkeyed.statusCode, unkeyedAgain.statusCode]).toEqual([201, 201, 201, 201]);
    expect(new Set([a, b, unkeyed, unkeyedAgain].map(r => r.json().mission.id)).size).toBe(4);
    expect(templateRepo.getTemplateById(templateId)?.usageCount).toBe(4);
  });

  it("rolls back the aggregate and receipt if receipt storage fails, then permits retry", async () => {
    const db = getDb();
    db.run(`CREATE TRIGGER receipt_fault BEFORE INSERT ON mission_only_template_receipts BEGIN SELECT RAISE(ABORT, 'receipt fault'); END`);
    const apply = () => app.inject({ method: "POST", url: `/api/v1/missions/${missionId}/apply-template/${templateId}`, headers: { authorization: `Bearer ${token}` }, payload: { attemptKey: "retry" } });
    const failed = await apply();
    expect(failed.statusCode).toBe(500);
    expect(db.select().from(missions).all()).toHaveLength(1);
    expect(db.select().from(workflows).all()).toHaveLength(0);
    expect(db.select().from(missionOnlyTemplateReceipts).all()).toHaveLength(0);
    expect(templateRepo.getTemplateById(templateId)?.usageCount).toBe(0);
    db.run(`DROP TRIGGER receipt_fault`);
    expect((await apply()).statusCode).toBe(201);
    expect((await apply()).statusCode).toBe(200);
    expect(templateRepo.getTemplateById(templateId)?.usageCount).toBe(1);
  });

  it("replays the original committed Workflow after it is detached and replaced", async () => {
    const apply = () => app.inject({ method: "POST", url: `/api/v1/missions/${missionId}/apply-template/${templateId}`, headers: { authorization: `Bearer ${token}` }, payload: { attemptKey: "original-workflow" } });
    const first = await apply();
    expect(first.statusCode).toBe(201);
    const original = first.json().workflow;
    expect(original).not.toBeNull();
    const resultMissionId = first.json().mission.id;

    const detached = await app.inject({ method: "DELETE", url: `/api/v1/workflows/${original.id}`, headers: { authorization: `Bearer ${token}` } });
    expect(detached.statusCode).toBe(200);

    const upstream = taskCrudRepo.createTask({ missionId: resultMissionId, title: "Upstream", createdBy: "test" }).id;
    const downstream = taskCrudRepo.createTask({ missionId: resultMissionId, title: "Downstream", createdBy: "test" }).id;
    const attached = await app.inject({
      method: "POST",
      url: `/api/v1/missions/${resultMissionId}/workflow`,
      headers: { authorization: `Bearer ${token}` },
      payload: { definition: { gates: [{ upstreamTaskKey: upstream, downstreamTaskKey: downstream, gateType: "on_complete" }] } },
    });
    expect(attached.statusCode).toBe(201);
    const replacement = attached.json().workflow;
    expect(replacement.id).not.toBe(original.id);

    const replay = await apply();
    expect(replay.statusCode).toBe(200);
    expect(replay.json().mission).toEqual(first.json().mission);
    expect(replay.json().tasks).toEqual([]);
    expect(replay.json().workflow.id).toBe(original.id);
    expect(replay.json().workflow.status).toBe("detached");
    expect(getWorkflowForMission(resultMissionId)).toEqual(replacement);
    const db = getDb();
    expect(db.select().from(missions).all()).toHaveLength(2);
    expect(db.select().from(workflows).all()).toHaveLength(2);
    expect(templateRepo.getTemplateById(templateId)?.usageCount).toBe(1);
  });

  it("preserves Task-bearing replay", async () => {
    templateRepo.updateTemplate(templateId, { tasksTemplate: [{ title: "Task", order: 0 }], workflowTemplate: null });
    const apply = () => app.inject({ method: "POST", url: `/api/v1/missions/${missionId}/apply-template/${templateId}`, headers: { authorization: `Bearer ${token}` }, payload: { attemptKey: "task" } });
    const first = await apply();
    const replay = await apply();
    expect(first.statusCode).toBe(201);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    expect(getDb().select().from(tasks).all()).toHaveLength(1);
    expect(templateRepo.getTemplateById(templateId)?.usageCount).toBe(1);
  });

});
