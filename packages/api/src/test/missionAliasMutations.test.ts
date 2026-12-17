import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { and, eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { governanceScopes, missionEvents, missions } from "../db/schema/index.js";
import { createHabitat } from "../repositories/habitat.js";
import { createColumn } from "../repositories/column.js";
import { createMission } from "../repositories/mission.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
let app: HttpRuntimeHandle;
let habitatId: string, columnId: string, col2Id: string, token: string;
beforeEach(async () => {
  await initTestDb();
  habitatId = createHabitat({ name: "Alias mutations" }).id;
  columnId = createColumn({ habitatId, name: "Backlog" }).id;
  col2Id = createColumn({ habitatId, name: "Doing", order: 1 }).id;
  token = jwt.sign({ sub: "test", username: "test", role: "admin" }, getJwtSecret(), { issuer: "orcy" });
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});
afterEach(async () => { await app?.close(); closeDb(); });
function seed(over: { status?: string; isArchived?: boolean } = {}) {
  const bare = createMission({ habitatId, columnId, title: "M", createdBy: "test" }).id;
  const id = `mission-${bare}`;
  getDb().update(missions).set({ id, ...over }).where(eq(missions.id, bare)).run();
  return { id, alias: bare, version: 1 };
}
type Seed = ReturnType<typeof seed>;
async function call(kind: string, id: string, m: Seed) {
  const headers = { authorization: `Bearer ${token}` };
  const base = `/api/v1/missions/${id}`;
  if (kind === "update") return app.inject({ method: "PATCH", url: base, headers, payload: { title: "Renamed", version: m.version } });
  if (kind === "move") return app.inject({ method: "POST", url: `${base}/move`, headers, payload: { columnId: col2Id, expectedVersion: m.version } });
  if (kind === "archive") return app.inject({ method: "POST", url: `${base}/archive`, headers });
  if (kind === "unarchive") return app.inject({ method: "POST", url: `${base}/unarchive`, headers });
  return app.inject({ method: "DELETE", url: base, headers });
}
const row = (id: string) => getDb().select().from(missions).where(eq(missions.id, id)).get();
const eventsFor = (id: string) => getDb().select().from(missionEvents).where(eq(missionEvents.missionId, id)).all();
describe("Mission mutations by bare legacy alias", () => {
  it.each([
    ["update", {}], ["move", {}], ["archive", { status: "done" }], ["unarchive", { isArchived: true }],
  ])("alias %s matches its canonical control", async (kind, over) => {
    const control = seed(over), aliasM = seed(over);
    const c = await call(kind, control.id, control);
    const seen: string[] = [];
    const pub = vi.spyOn(sseBroadcaster, "publish").mockImplementation((_h, e) => { seen.push(e.type === "mission.moved" ? (e.data as { missionId: string }).missionId : e.type === "mission.updated" ? (e.data as { id: string }).id : ""); });
    const a = await call(kind, aliasM.alias, aliasM);
    pub.mockRestore();
    expect(a.statusCode, a.body).toBe(c.statusCode);
    expect(a.statusCode).toBe(200);
    expect(a.json().mission.id).toBe(aliasM.id);
    expect(c.json().mission.id).toBe(control.id);
    expect(eventsFor(aliasM.alias)).toHaveLength(0);
    expect(eventsFor(aliasM.id)).toHaveLength(1);
    expect(seen).toContain(aliasM.id);
    expect(seen).not.toContain(aliasM.alias);
  });
  it("alias delete matches canonical control and records only under the canonical id", async () => {
    const control = seed(), aliasM = seed();
    const deletedPayloads: Array<{ missionId?: string }> = [];
    const publish = vi.spyOn(sseBroadcaster, "publish").mockImplementation((_h, e) => { if (e.type === "mission.deleted") deletedPayloads.push(e.data as { missionId?: string }); });
    try {
      expect((await call("delete", control.id, control)).statusCode).toBe(204);
      const a = await call("delete", aliasM.alias, aliasM);
      expect(a.statusCode, a.body).toBe(204);
    } finally { publish.mockRestore(); }
    expect(row(control.id)).toBeUndefined();
    expect(row(aliasM.id)).toBeUndefined();
    expect(eventsFor(aliasM.alias)).toHaveLength(0);
    expect(eventsFor(aliasM.id).filter((e) => e.action === "deleted")).toHaveLength(1);
    expect(getDb().select().from(governanceScopes).where(and(eq(governanceScopes.scopeKind, "mission"), eq(governanceScopes.scopeId, aliasM.id))).all().some((s) => s.retiredAt)).toBe(true);
    expect(deletedPayloads).toEqual([{ missionId: control.id }, { missionId: aliasM.id }]);
  });
  it("alias delete with a dependent is refused like the canonical delete (featureServiceDeleteOrdering.test.ts) and writes no deletion event", async () => {
    const target = seed();
    createMission({ habitatId, columnId, title: "Dependent", createdBy: "test", dependsOn: [target.id] });
    expect((await call("delete", target.id, target)).statusCode).toBe(409);
    expect((await call("delete", target.alias, target)).statusCode).toBe(409);
    expect(row(target.id)).toBeDefined();
    expect(eventsFor(target.id).filter((e) => e.action === "deleted")).toHaveLength(0);
    expect(eventsFor(target.alias)).toHaveLength(0);
  });
  it("a literal id wins over the mission- fallback on delete", async () => {
    const literal = seed();
    const bareId = createMission({ habitatId, columnId, title: "Shadow", createdBy: "test" }).id;
    getDb().update(missions).set({ id: literal.alias }).where(eq(missions.id, bareId)).run();
    expect((await call("delete", literal.alias, literal)).statusCode).toBe(204);
    expect(row(literal.alias)).toBeUndefined();
    expect(row(literal.id)).toBeDefined();
  });
});
