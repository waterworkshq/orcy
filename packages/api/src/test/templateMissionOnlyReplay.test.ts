import { afterEach, beforeEach, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { missions, workflows, missionOnlyTemplateReceipts, tasks } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as templateRepo from "../repositories/template.js";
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
