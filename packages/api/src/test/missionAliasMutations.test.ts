import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { and, eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { findingTriage, governanceScopes, missionEvents, missions } from "../db/schema/index.js";
import { createHabitat } from "../repositories/habitat.js";
import { createColumn } from "../repositories/column.js";
import { createMission } from "../repositories/mission.js";
import { createPulse } from "../repositories/pulse.js";
import { createForPulse } from "../repositories/findingTriage.js";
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
function seed(over: { status?: string; isArchived?: boolean; releaseGateType?: "patch" | "minor" | "major" | null; releaseGateVersion?: string | null } = {}) {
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
/** Links a triaged Finding to an already-renamed (canonical-id) Mission via the
 * corrective column the guards read; renaming after linking would break the
 * RESTRICT FK, so seed() renames first (cf. findingTriageHistoryGuards.test.ts). */
function linkFinding(m: Seed, subject: string) {
  const pulse = createPulse({ habitatId, scope: "habitat", fromType: "human", fromId: "test", signalType: "finding", subject, body: "Alias guard body", metadata: { findingKind: "pre_existing_bug" } });
  const finding = createForPulse(pulse);
  getDb().update(findingTriage).set({ triageMissionId: m.id, status: "triaged", updatedAt: new Date().toISOString() }).where(eq(findingTriage.id, finding.id)).run();
}
const snap = (id: string) => { const r = row(id)!; return { status: r.status, version: r.version, isArchived: r.isArchived, releaseGateType: r.releaseGateType, releaseGateVersion: r.releaseGateVersion }; };
const scopesFor = (id: string) => getDb().select().from(governanceScopes).where(and(eq(governanceScopes.scopeKind, "mission"), eq(governanceScopes.scopeId, id))).all().map((s) => ({ retiredAt: s.retiredAt }));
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
  it("alias delete with a linked Finding is refused like canonical and writes nothing", async () => {
    const control = seed(), aliasM = seed();
    linkFinding(control, "Alias delete control"); linkFinding(aliasM, "Alias delete target");
    const before = snap(aliasM.id), scopes = scopesFor(aliasM.id);
    const c = await call("delete", control.id, control);
    const a = await call("delete", aliasM.alias, aliasM);
    expect(a.statusCode).toBe(c.statusCode); expect(a.statusCode).toBe(409);
    expect(a.json().code).toBe(c.json().code); expect(a.json().code).toBe("MISSION_HAS_FINDING_LINKS");
    expect(snap(aliasM.id)).toEqual(before);
    expect(eventsFor(aliasM.alias)).toHaveLength(0); expect(eventsFor(aliasM.id)).toHaveLength(0);
    expect(scopesFor(aliasM.id)).toEqual(scopes);
    expect(scopesFor(aliasM.id).some((s) => s.retiredAt)).toBe(false);
    expect(scopesFor(aliasM.alias)).toHaveLength(0);
  });
  it("alias archive of a corrective Mission with a non-terminal Finding is refused like canonical", async () => {
    const control = seed({ status: "done" }), aliasM = seed({ status: "done" });
    linkFinding(control, "Alias archive control"); linkFinding(aliasM, "Alias archive target");
    const before = snap(aliasM.id);
    const c = await call("archive", control.id, control);
    const a = await call("archive", aliasM.alias, aliasM);
    expect(a.statusCode).toBe(c.statusCode); expect(a.statusCode).toBe(409);
    expect(a.json().code).toBe(c.json().code); expect(a.json().code).toBe("MISSION_ARCHIVE_HAS_NON_TERMINAL_FINDINGS");
    expect(snap(aliasM.id)).toEqual(before); expect(row(aliasM.id)!.isArchived).toBeFalsy();
    expect(eventsFor(aliasM.alias)).toHaveLength(0); expect(eventsFor(aliasM.id)).toHaveLength(0);
  });
  it("alias gate-clear update with a linked Finding is refused like canonical and writes nothing", async () => {
    const gate = { releaseGateType: "patch" as const, releaseGateVersion: "9.9.9" };
    const control = seed(gate), aliasM = seed(gate);
    linkFinding(control, "Alias gate control"); linkFinding(aliasM, "Alias gate target");
    const headers = { authorization: `Bearer ${token}` };
    const clearGate = (id: string, v: number) => app.inject({ method: "PATCH", url: `/api/v1/missions/${id}`, headers, payload: { releaseGateType: null, releaseGateVersion: null, version: v } });
    const before = snap(aliasM.id);
    const c = await clearGate(control.id, snap(control.id).version);
    const a = await clearGate(aliasM.alias, snap(aliasM.id).version);
    expect(a.statusCode).toBe(c.statusCode); expect(a.statusCode).toBe(409);
    expect(a.json().code).toBe(c.json().code); expect(a.json().code).toBe("MISSION_GATE_CLEAR_BLOCKED");
    expect(snap(aliasM.id)).toEqual(before);
    expect(eventsFor(aliasM.alias)).toHaveLength(0); expect(eventsFor(aliasM.id)).toHaveLength(0);
  });
});
