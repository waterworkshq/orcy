/**
 * Issue #391 — a REJECTED cadence replacement must leave the existing enabled Wiki
 * settings and their scheduled Task intact and runnable.
 *
 * Everything here runs through the real registered HTTP routes
 * (`createHttpApplication` + `installPluginRoutes` + `finalize`, authenticated with
 * a real JWT) against a real SQL.js database, and the survival proof runs the
 * surviving schedule id through the real production handler registrar
 * (`initWikiScheduler`) and the real scheduled-task executor. No route mocks, no
 * repository stubs: the only injected fault is a database-level trigger, so the
 * storage-failure case exercises the actual transaction boundary.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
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
import * as scheduler from "../services/wikiSchedulerService.js";
import { executeScheduledTask } from "../services/scheduledTaskService.js";

type App = Awaited<ReturnType<typeof createHttpApplication>>;

describe("Wiki cadence replacement (issue #391)", () => {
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

    habitatId = habitatRepo.createHabitat({ name: "Cadence replacement habitat" }).id;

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

  async function getCadence(id = habitatId) {
    const response = await app.inject({ method: "GET", url: cadenceUrl(id), headers: auth });
    expect(response.statusCode).toBe(200);
    return response.json().cadence;
  }

  function cadenceRows(id = habitatId) {
    return scheduledTaskRepo.getScheduledTasksByHabitatId(id);
  }

  async function createEnabledIntervalCadence(id = habitatId): Promise<{
    settings: {
      enabled: boolean;
      scheduleType?: string;
      intervalMinutes?: number;
      timezone: string;
      scheduledTaskId?: string;
      updatedAt: string;
    };
    scheduleId: string;
  }> {
    const response = await putCadence(
      { enabled: true, scheduleType: "interval", intervalMinutes: 60, timezone: "UTC" },
      id,
    );
    expect(response.statusCode).toBe(200);
    const settings = response.json().cadence;
    expect(settings.enabled).toBe(true);
    expect(typeof settings.scheduledTaskId).toBe("string");

    const schedule = scheduledTaskRepo.getScheduledTaskById(settings.scheduledTaskId);
    expect(schedule).not.toBeNull();
    expect(schedule!.handlerKey).toBe("wiki-cadence");
    expect(schedule!.enabled).toBe(true);

    return { settings, scheduleId: settings.scheduledTaskId };
  }

  /** Every rejection shape that reaches cadence validation (not merely route schema validation). */
  const rejectingReplacements = [
    {
      label: "missing intervalMinutes",
      body: { enabled: true, scheduleType: "interval", timezone: "UTC" },
    },
    {
      label: "invalid cron expression",
      body: { enabled: true, scheduleType: "cron", cronExpression: "every other tuesday-ish" },
    },
    {
      label: "unknown timezone",
      body: {
        enabled: true,
        scheduleType: "cron",
        cronExpression: "0 9 * * *",
        timezone: "Mars/Olympus_Mons",
      },
    },
  ];

  it.each(rejectingReplacements)(
    "rejected replacement ($label) leaves the enabled settings and scheduled Task runnable",
    async ({ body }) => {
      const { settings: original, scheduleId } = await createEnabledIntervalCadence();
      const originalRow = scheduledTaskRepo.getScheduledTaskById(scheduleId)!;

      const rejected = await putCadence(body);
      expect(rejected.statusCode).toBe(400);

      // Settings byte-identical (same enabled flag, same schedule id, same updatedAt).
      expect(await getCadence()).toEqual(original);

      // The original schedule row survived untouched and still owns the cadence.
      const survivor = scheduledTaskRepo.getScheduledTaskById(scheduleId);
      expect(survivor).not.toBeNull();
      expect(survivor!.enabled).toBe(true);
      expect(survivor!.nextRunAt).toBe(originalRow.nextRunAt);
      expect(survivor!.name).toBe(originalRow.name);
      expect(cadenceRows()).toHaveLength(1);

      // …and it is still runnable through the REAL registered handler.
      scheduler.initWikiScheduler();
      const db = getDb();
      db.insert(pulses)
        .values({
          id: `p-published-${scheduleId}`,
          habitatId,
          scope: "habitat",
          fromType: "human",
          fromId: "h-1",
          signalType: "context",
          subject: "Old pulse",
          body: "x",
          metadata: {},
          createdAt: new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString(),
          pinned: 0,
          isAuto: false,
        })
        .run();
      db.update(scheduledTasks)
        .set({ nextRunAt: new Date(Date.now() - 1000).toISOString() })
        .where(eq(scheduledTasks.id, scheduleId))
        .run();

      const run = executeScheduledTask(scheduleId);
      expect(run.success).toBe(true);

      const authoringRows = cadenceRows().filter((row) => row.name.startsWith("wiki-authoring:"));
      expect(authoringRows.length).toBeGreaterThan(0);
      expect(scheduledTaskRepo.getScheduledTaskById(scheduleId)!.enabled).toBe(true);
    },
  );

  it("an invalid FIRST save establishes no schedule at all", async () => {
    const response = await putCadence({ enabled: true, scheduleType: "interval" });
    expect(response.statusCode).toBe(400);

    expect(await getCadence()).toBeNull();
    expect(cadenceRows()).toHaveLength(0);
    expect(habitatRepo.getHabitatById(habitatId)!.wikiSettings).toBeNull();
  });

  it("an invalid first cron save with a bad expression establishes no schedule", async () => {
    const response = await putCadence({
      enabled: true,
      scheduleType: "cron",
      cronExpression: "not a cron expression",
    });
    expect(response.statusCode).toBe(400);

    expect(await getCadence()).toBeNull();
    expect(cadenceRows()).toHaveLength(0);
  });

  it("a valid replacement activates its new schedule and retires the prior one", async () => {
    const { scheduleId: priorScheduleId } = await createEnabledIntervalCadence();

    const response = await putCadence({
      enabled: true,
      scheduleType: "cron",
      cronExpression: "0 9 * * *",
      timezone: "UTC",
    });
    expect(response.statusCode).toBe(200);

    const settings = (await getCadence()) as { scheduledTaskId: string; cronExpression: string };
    expect(settings.scheduledTaskId).not.toBe(priorScheduleId);
    expect(settings.cronExpression).toBe("0 9 * * *");

    expect(scheduledTaskRepo.getScheduledTaskById(priorScheduleId)).toBeNull();
    const replacement = scheduledTaskRepo.getScheduledTaskById(settings.scheduledTaskId);
    expect(replacement).not.toBeNull();
    expect(replacement!.enabled).toBe(true);
    expect(replacement!.scheduleType).toBe("cron");
    expect(replacement!.cronExpression).toBe("0 9 * * *");
    expect(replacement!.handlerKey).toBe("wiki-cadence");
    expect(cadenceRows()).toHaveLength(1);
  });

  it("intentional disable via PUT removes the active cadence and its schedule", async () => {
    const { scheduleId } = await createEnabledIntervalCadence();

    const response = await putCadence({ enabled: false });
    expect(response.statusCode).toBe(200);

    const settings = (await getCadence()) as { enabled: boolean; scheduledTaskId?: string };
    expect(settings.enabled).toBe(false);
    expect(settings.scheduledTaskId).toBeUndefined();
    expect(scheduledTaskRepo.getScheduledTaskById(scheduleId)).toBeNull();
    expect(cadenceRows()).toHaveLength(0);
  });

  it("intentional disable via DELETE clears the cadence and its schedule", async () => {
    const { scheduleId } = await createEnabledIntervalCadence();

    const response = await app.inject({
      method: "DELETE",
      url: cadenceUrl(),
      headers: auth,
    });
    expect(response.statusCode).toBe(200);

    expect(await getCadence()).toBeNull();
    expect(scheduledTaskRepo.getScheduledTaskById(scheduleId)).toBeNull();
    expect(cadenceRows()).toHaveLength(0);
  });

  it("keeps the unknown-Habitat 404 ahead of cadence validation", async () => {
    const response = await putCadence(
      { enabled: true, scheduleType: "interval" },
      "missing-habitat-id",
    );
    expect(response.statusCode).toBe(404);
  });

  it("refuses and rolls back when the Habitat write target disappears under the swap", async () => {
    const { settings: original, scheduleId } = await createEnabledIntervalCadence();

    const db = getDb();
    // FK enforcement is pinned OFF for this test only so the trigger can actually
    // remove the Habitat row mid-swap: with FKs on, the pending schedule insert
    // would fail first and the interesting branch — the settings WRITE TARGET
    // vanishing between the in-transaction read and the write — would never run.
    db.run(sql.raw("PRAGMA foreign_keys = OFF"));
    db.run(
      sql.raw(
        `CREATE TRIGGER cadence_vanish_fault BEFORE INSERT ON scheduled_tasks
         WHEN NEW.name LIKE 'wiki-cadence:%'
         BEGIN DELETE FROM habitats WHERE id = NEW.habitat_id; END;`,
      ),
    );

    const refused = await putCadence({
      enabled: true,
      scheduleType: "interval",
      intervalMinutes: 45,
      timezone: "UTC",
    });
    expect(refused.statusCode).toBe(404);

    // Refusal is a refusal: nothing was half-applied, and the rollback restored
    // both the Habitat row the trigger removed and the prior schedule.
    expect(await getCadence()).toEqual(original);
    const survivor = scheduledTaskRepo.getScheduledTaskById(scheduleId);
    expect(survivor).not.toBeNull();
    expect(survivor!.enabled).toBe(true);
    expect(survivor!.intervalMinutes).toBe(60);
    expect(cadenceRows()).toHaveLength(1);
  });

  it("a storage failure during replacement rolls the settings/schedule pair back", async () => {
    const { settings: original, scheduleId } = await createEnabledIntervalCadence();

    // Real storage fault: the database refuses the replacement schedule insert.
    const db = getDb();
    db.run(
      sql.raw(
        `CREATE TRIGGER cadence_insert_fault BEFORE INSERT ON scheduled_tasks
         WHEN NEW.name LIKE 'wiki-cadence:%'
         BEGIN SELECT RAISE(ABORT, 'injected: scheduled_tasks insert failed'); END;`,
      ),
    );

    const failed = await putCadence({
      enabled: true,
      scheduleType: "interval",
      intervalMinutes: 45,
      timezone: "UTC",
    });
    expect(failed.statusCode).toBe(500);

    // Nothing half-applied: settings unchanged, prior schedule restored by the rollback.
    expect(await getCadence()).toEqual(original);
    const survivor = scheduledTaskRepo.getScheduledTaskById(scheduleId);
    expect(survivor).not.toBeNull();
    expect(survivor!.enabled).toBe(true);
    expect(survivor!.intervalMinutes).toBe(60);
    expect(cadenceRows()).toHaveLength(1);

    // The pair is not wedged: once storage recovers, the same replacement applies.
    db.run(sql.raw("DROP TRIGGER cadence_insert_fault"));
    const applied = await putCadence({
      enabled: true,
      scheduleType: "interval",
      intervalMinutes: 45,
      timezone: "UTC",
    });
    expect(applied.statusCode).toBe(200);
    const next = (await getCadence()) as { scheduledTaskId: string; intervalMinutes: number };
    expect(next.intervalMinutes).toBe(45);
    expect(next.scheduledTaskId).not.toBe(scheduleId);
    expect(scheduledTaskRepo.getScheduledTaskById(scheduleId)).toBeNull();
    expect(cadenceRows()).toHaveLength(1);
  });
});
