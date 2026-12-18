import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { createHabitat, getHabitatById, updateHabitatWithClient } from "../repositories/habitat.js";
import * as schedules from "../repositories/scheduledTask.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import jwt from "jsonwebtoken";
import { getJwtSecret } from "../middleware/jwt-verification.js";

let app: HttpRuntimeHandle;
let habitatId: string;
let headers: { authorization: string };

beforeEach(async () => {
  await initTestDb();
  habitatId = createHabitat({ name: "Cadence reference habitat" }).id;
  headers = { authorization: `Bearer ${jwt.sign({ sub: "test", username: "test", role: "admin" }, getJwtSecret(), { issuer: "orcy" })}` };
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});
afterEach(async () => { await app?.close(); closeDb(); vi.restoreAllMocks(); });

const cadenceUrl = (id = habitatId, p = "/api") => `${p}/habitats/${id}/wiki/cadence`;
async function enableCadence(id = habitatId) {
  const r = await app.inject({ method: "PUT", url: cadenceUrl(id), headers, payload: { enabled: true, scheduleType: "interval", intervalMinutes: 60, timezone: "UTC" } });
  expect(r.statusCode, r.body).toBe(200);
  return r.json().cadence as { scheduledTaskId: string; enabled: boolean };
}
async function getCadence(id = habitatId) {
  const r = await app.inject({ method: "GET", url: cadenceUrl(id), headers });
  expect(r.statusCode).toBe(200);
  return r.json().cadence;
}
function makeSchedule(id = habitatId, name = "Other schedule") {
  return schedules.createScheduledTask({ habitatId: id, name, scheduleType: "interval", intervalMinutes: 30, missionTitle: name, nextRunAt: "2090-01-01T00:00:00.000Z", createdBy: "test" });
}
const del = (id: string, p = "/api") => app.inject({ method: "DELETE", url: `${p}/scheduled-tasks/${id}`, headers });

describe("scheduled-task delete vs wiki cadence reference", () => {
  it.each(["/api", "/api/v1"])("refuses deleting the cadence's schedule on %s (409, nothing changes, nothing published)", async (prefix) => {
    const cadence = await enableCadence();
    const beforeSettings = getHabitatById(habitatId)!.wikiSettings;
    const published: string[] = [];
    const spy = vi.spyOn(sseBroadcaster, "publish").mockImplementation((_h, e) => { published.push(e.type); });
    const r = await del(cadence.scheduledTaskId, prefix);
    spy.mockRestore();
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json()).toMatchObject({ code: "SCHEDULE_IN_USE_BY_CADENCE" });
    expect(r.json().error).toContain("wiki cadence");
    expect(r.json().error).toContain("turn the wiki cadence off first");
    expect(r.json().error).toContain("also deletes this schedule");
    expect(r.json().error).toContain("DELETE /habitats/");
    expect(schedules.getScheduledTaskById(cadence.scheduledTaskId)).not.toBeNull();
    expect(await getCadence()).toMatchObject({ enabled: true, scheduledTaskId: cadence.scheduledTaskId });
    expect(getHabitatById(habitatId)!.wikiSettings).toEqual(beforeSettings);
    expect(published).not.toContain("habitat.updated");
  });

  it("deletes a same-Habitat schedule the cadence does not name (204)", async () => {
    await enableCadence();
    const other = makeSchedule();
    expect((await del(other.id)).statusCode).toBe(204);
    expect(schedules.getScheduledTaskById(other.id)).toBeNull();
  });

  it("deletes a schedule of a Habitat without a cadence (204)", async () => {
    const bare = createHabitat({ name: "No cadence habitat" }).id;
    const s = makeSchedule(bare);
    expect((await del(s.id)).statusCode).toBe(204);
    expect(schedules.getScheduledTaskById(s.id)).toBeNull();
  });

  it("deletes a later schedule after the cadence is turned off through its own route (204)", async () => {
    const cadence = await enableCadence();
    expect((await app.inject({ method: "DELETE", url: cadenceUrl(), headers })).statusCode).toBe(200);
    expect(schedules.getScheduledTaskById(cadence.scheduledTaskId)).toBeNull();
    expect(getHabitatById(habitatId)!.wikiSettings?.scheduledTaskId ?? null).toBeNull();
    const later = makeSchedule(habitatId, "Later schedule");
    expect((await del(later.id)).statusCode).toBe(204);
    expect(schedules.getScheduledTaskById(later.id)).toBeNull();
  });

  it("serializes with cadence reconfiguration: a reference committed before the delete transaction opens is seen", async () => {
    const s = makeSchedule();
    const db = getDb();
    const origTx = db.transaction.bind(db);
    let fired = false;
    const txSpy = vi.spyOn(db, "transaction").mockImplementation(((cb: never, opts?: { behavior?: string }) => {
      if (!fired && opts?.behavior === "immediate") {
        fired = true;
        // A concurrent cadence writer commits just before this delete's transaction opens.
        updateHabitatWithClient(db, habitatId, { wikiSettings: { enabled: true, scheduleType: "interval", intervalMinutes: 60, timezone: "UTC", scheduledTaskId: s.id, updatedAt: new Date().toISOString() } });
      }
      return (origTx as (c: never, o?: { behavior?: string }) => unknown)(cb, opts);
    }) as never);
    const r = await del(s.id);
    expect(txSpy.mock.calls.some((c) => (c[1] as { behavior?: string } | undefined)?.behavior === "immediate")).toBe(true);
    expect(fired).toBe(true);
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json()).toMatchObject({ code: "SCHEDULE_IN_USE_BY_CADENCE" });
    expect(schedules.getScheduledTaskById(s.id)).not.toBeNull();
  });
});
