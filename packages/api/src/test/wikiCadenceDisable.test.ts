/**
 * Issue #796 — turning a cadence OFF must be all-or-nothing.
 *
 * Disable used to make two separate writes: delete the registered schedule, then clear the
 * Habitat's wiki settings. A failed delete was logged and swallowed, so the route still answered
 * `200 {"success":true}` with the settings cleared and the schedule still registered — an orphan
 * that keeps firing and holds the cadence's stable name, which makes turning the cadence back on
 * fail with `UNIQUE constraint failed: scheduled_tasks.habitat_id, scheduled_tasks.name`.
 *
 * Everything here runs through the real registered HTTP routes (a real JWT, a real SQL.js
 * database). The only injected fault is a database-level trigger, so the failure case exercises
 * the actual transaction boundary rather than a stubbed repository.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import {
  habitats,
  pulses,
  scheduledOccurrences,
  scheduledTasks,
  taskCreationAttempts,
} from "../db/schema/index.js";
import { createHttpApplication } from "../httpApp.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as scheduledTaskRepo from "../repositories/scheduledTask.js";

type App = Awaited<ReturnType<typeof createHttpApplication>>;

describe("Wiki cadence disable (issue #796)", () => {
  let app: App;
  let habitatId: string;
  let auth: { authorization: string };

  beforeEach(async () => {
    await initTestDb();
    const db = getDb();
    // FKs first: occurrences + creation attempts point at schedules.
    db.delete(scheduledOccurrences).run();
    db.delete(taskCreationAttempts).run();
    db.delete(scheduledTasks).run();
    db.delete(pulses).run();
    db.delete(habitats).run();

    habitatId = habitatRepo.createHabitat({ name: "Cadence disable habitat" }).id;

    app = await createHttpApplication({ logger: false });
    await app.installPluginRoutes([]);
    await app.finalize();

    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "admin", password: "admin123" },
    });
    expect(login.statusCode).toBe(200);
    auth = { authorization: `Bearer ${login.json().token}` };
  });

  afterEach(async () => {
    if (app) await app.close();
    closeDb();
  });

  function cadenceUrl(id = habitatId): string {
    return `/api/habitats/${id}/wiki/cadence`;
  }

  async function putCadence(body: Record<string, unknown>, id = habitatId) {
    return app.inject({ method: "PUT", url: cadenceUrl(id), headers: auth, payload: body });
  }

  async function deleteCadence(id = habitatId) {
    return app.inject({ method: "DELETE", url: cadenceUrl(id), headers: auth });
  }

  async function getCadence(id = habitatId) {
    const response = await app.inject({ method: "GET", url: cadenceUrl(id), headers: auth });
    expect(response.statusCode).toBe(200);
    return response.json().cadence;
  }

  function cadenceRows(id = habitatId) {
    return scheduledTaskRepo.getScheduledTasksByHabitatId(id);
  }

  async function createEnabledCadence(): Promise<{ scheduleId: string }> {
    const response = await putCadence({
      enabled: true,
      scheduleType: "interval",
      intervalMinutes: 60,
      timezone: "UTC",
    });
    expect(response.statusCode).toBe(200);
    const settings = response.json().cadence;
    expect(settings.enabled).toBe(true);
    expect(typeof settings.scheduledTaskId).toBe("string");
    expect(cadenceRows()).toHaveLength(1);
    return { scheduleId: settings.scheduledTaskId };
  }

  it("turning the cadence off clears the settings and removes the schedule", async () => {
    await createEnabledCadence();

    const disabled = await deleteCadence();
    expect(disabled.statusCode).toBe(200);

    expect(await getCadence()).toBeNull();
    expect(cadenceRows()).toHaveLength(0);
  });

  it("a failed schedule delete leaves the cadence enabled and runnable, never half-cleared", async () => {
    const { scheduleId } = await createEnabledCadence();

    // Real storage fault: the database refuses the schedule delete.
    const db = getDb();
    db.run(
      sql.raw(
        `CREATE TRIGGER cadence_delete_fault BEFORE DELETE ON scheduled_tasks
         WHEN OLD.name LIKE 'wiki-cadence:%'
         BEGIN SELECT RAISE(ABORT, 'injected: scheduled_tasks delete failed'); END;`,
      ),
    );

    const failed = await deleteCadence();
    expect(failed.statusCode).not.toBe(200);

    // Nothing half-applied: the settings still describe the live schedule, so the pair is
    // still consistent and the cadence is still on.
    const survivor = await getCadence();
    expect(survivor).not.toBeNull();
    expect(survivor.enabled).toBe(true);
    expect(survivor.scheduledTaskId).toBe(scheduleId);
    expect(cadenceRows()).toHaveLength(1);
    expect(scheduledTaskRepo.getScheduledTaskById(scheduleId)).not.toBeNull();

    // And it is not wedged: once storage recovers, the same disable applies cleanly, which is
    // what the orphaned schedule used to prevent with a UNIQUE constraint failure.
    db.run(sql.raw("DROP TRIGGER cadence_delete_fault"));
    const applied = await deleteCadence();
    expect(applied.statusCode).toBe(200);
    expect(await getCadence()).toBeNull();
    expect(cadenceRows()).toHaveLength(0);

    const reEnabled = await putCadence({
      enabled: true,
      scheduleType: "interval",
      intervalMinutes: 30,
      timezone: "UTC",
    });
    expect(reEnabled.statusCode).toBe(200);
    expect(cadenceRows()).toHaveLength(1);
  });

  it("a failed settings write rolls the schedule delete back too", async () => {
    const { scheduleId } = await createEnabledCadence();

    const db = getDb();
    db.run(
      sql.raw(
        `CREATE TRIGGER cadence_settings_fault BEFORE UPDATE ON habitats
         WHEN NEW.wiki_settings IS NULL AND OLD.wiki_settings IS NOT NULL
         BEGIN SELECT RAISE(ABORT, 'injected: habitats update failed'); END;`,
      ),
    );

    const failed = await deleteCadence();
    expect(failed.statusCode).not.toBe(200);

    // The schedule the delete removed inside the transaction is restored by the rollback.
    expect(scheduledTaskRepo.getScheduledTaskById(scheduleId)).not.toBeNull();
    expect(cadenceRows()).toHaveLength(1);
    const survivor = await getCadence();
    expect(survivor).not.toBeNull();
    expect(survivor.scheduledTaskId).toBe(scheduleId);
  });
});
