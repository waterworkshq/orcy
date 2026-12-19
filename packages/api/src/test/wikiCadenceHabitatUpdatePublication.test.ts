/** Issue #982 — a cadence disable/replacement publishes `habitat.updated` exactly once after commit, never on rollback.
 * The recorder reads the stored cadence at publish time and whether a transaction is open: before the transaction the
 * stored pair is still old, inside it the depth is still open, only after commit are both the new pair and depth 0 seen. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as scheduledTaskRepo from "../repositories/scheduledTask.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
let app: HttpRuntimeHandle, habitatId: string, headers: { authorization: string };
let seen: { habitatId: string; txDepth: number; cadence: unknown }[], txDepth: number;
beforeEach(async () => {
  await initTestDb();
  habitatId = habitatRepo.createHabitat({ name: "Cadence publication habitat" }).id;
  headers = { authorization: `Bearer ${jwt.sign({ sub: "test", username: "test", role: "admin" }, getJwtSecret(), { issuer: "orcy" })}` };
  seen = []; txDepth = 0;
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]); await app.finalize();
});
afterEach(async () => { await app?.close(); closeDb(); vi.restoreAllMocks(); });
const cadenceUrl = () => `/api/habitats/${habitatId}/wiki/cadence`;
const putCadence = (body: Record<string, unknown>) => app.inject({ method: "PUT", url: cadenceUrl(), headers, payload: body });
const deleteCadence = () => app.inject({ method: "DELETE", url: cadenceUrl(), headers });
const storedCadence = () => habitatRepo.getHabitatById(habitatId)!.wikiSettings;
const publishedHere = () => seen.filter((s) => s.habitatId === habitatId);
async function enableCadence() {
  const r = await putCadence({ enabled: true, scheduleType: "interval", intervalMinutes: 60, timezone: "UTC" });
  expect(r.statusCode, r.body).toBe(200);
  return r.json().cadence as { scheduledTaskId: string };
}
function observePublication(throws = false) {
  const db = getDb();
  const origTx = db.transaction.bind(db);
  vi.spyOn(db, "transaction").mockImplementation(((cb: never, opts?: { behavior?: string }) => {
    txDepth++;
    try { return (origTx as (c: never, o?: { behavior?: string }) => unknown)(cb, opts); } finally { txDepth--; }
  }) as never);
  vi.spyOn(sseBroadcaster, "publish").mockImplementation((id, event) => {
    if (event.type !== "habitat.updated") return;
    const cadence = storedCadence();
    seen.push({ habitatId: id, txDepth, cadence: cadence ? { ...cadence } : null });
    if (throws) throw new Error("injected: habitat.updated publish failed");
  });
}
const DELETE_FAULT = `CREATE TRIGGER cadence_pub_delete_fault BEFORE DELETE ON scheduled_tasks WHEN OLD.name LIKE 'wiki-cadence:%' BEGIN SELECT RAISE(ABORT, 'injected: scheduled_tasks delete failed'); END;`;
const INSERT_FAULT = `CREATE TRIGGER cadence_pub_insert_fault BEFORE INSERT ON scheduled_tasks WHEN NEW.name LIKE 'wiki-cadence:%' BEGIN SELECT RAISE(ABORT, 'injected: scheduled_tasks insert failed'); END;`;
describe("wiki cadence Habitat update publication", () => {
  it("committed cadence disable publishes habitat.updated once, after commit, with the cadence cleared", async () => {
    await enableCadence(); observePublication();
    const r = await deleteCadence();
    expect(r.statusCode, r.body).toBe(200);
    expect(publishedHere()).toEqual([{ habitatId, txDepth: 0, cadence: null }]);
    expect(storedCadence()).toBeNull();
  });
  it("committed cadence replacement publishes habitat.updated once, after commit, with the new pair stored", async () => {
    const original = await enableCadence(); observePublication();
    const r = await putCadence({ enabled: true, scheduleType: "interval", intervalMinutes: 45, timezone: "UTC" });
    expect(r.statusCode, r.body).toBe(200);
    expect(publishedHere()).toHaveLength(1);
    expect(publishedHere()[0]).toMatchObject({ habitatId, txDepth: 0 });
    const atPublish = publishedHere()[0].cadence as { intervalMinutes: number; scheduledTaskId: string };
    expect(atPublish.intervalMinutes).toBe(45); expect(atPublish.scheduledTaskId).not.toBe(original.scheduledTaskId);
    expect(atPublish.scheduledTaskId).toBe(storedCadence()!.scheduledTaskId);
  });
  it("rolled-back cadence disable publishes no habitat.updated and leaves the cadence unchanged", async () => {
    await enableCadence();
    const before = storedCadence();
    observePublication(); getDb().run(sql.raw(DELETE_FAULT));
    const r = await deleteCadence();
    expect(r.statusCode, r.body).toBe(500);
    expect(r.json().code, r.body).toBe("REPOSITORY_ERROR");
    expect(publishedHere()).toEqual([]); expect(storedCadence()).toEqual(before);
  });
  it("rolled-back cadence replacement publishes no habitat.updated and leaves the cadence unchanged", async () => {
    await enableCadence();
    const before = storedCadence();
    observePublication(); getDb().run(sql.raw(INSERT_FAULT));
    const r = await putCadence({ enabled: true, scheduleType: "interval", intervalMinutes: 45, timezone: "UTC" });
    expect(r.statusCode, r.body).toBe(500);
    expect(r.json().code, r.body).toBe("REPOSITORY_ERROR");
    expect(publishedHere()).toEqual([]); expect(storedCadence()).toEqual(before);
    expect(scheduledTaskRepo.getScheduledTaskById(before!.scheduledTaskId!)).not.toBeNull();
  });
  it("a throwing habitat.updated publish on a committed cadence disable errors the call but the cleared cadence stays stored", async () => {
    await enableCadence(); observePublication(true);
    const r = await deleteCadence();
    expect(r.statusCode, r.body).not.toBe(200); expect(storedCadence()).toBeNull();
  });
  it("a cadence read publishes no habitat.updated", async () => {
    await enableCadence(); observePublication();
    const r = await app.inject({ method: "GET", url: cadenceUrl(), headers });
    expect(r.statusCode, r.body).toBe(200);
    expect(publishedHere()).toEqual([]);
  });
});
