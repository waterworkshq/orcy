import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import jwt from "jsonwebtoken";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { auditExportSchedules, users } from "../db/schema/index.js";
import { registerErrorHandler } from "../errors/plugin.js";
import { auditExportRoutes } from "../routes/auditExport.js";
import * as habitatService from "../services/habitatService.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as eventRepo from "../repositories/events/index.js";
import * as auditExportService from "../services/auditExportService.js";
import * as scheduledTaskService from "../services/scheduledTaskService.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import { logger } from "../lib/logger.js";

const SECRET = "audit-export-schedule-exec-test-secret";
const TOKEN = jwt.sign(
  { sub: "audit-sched-user", username: "audit-scheduler", role: "admin" },
  SECRET,
  { issuer: "orcy" },
);
const HEADERS = { authorization: `Bearer ${TOKEN}` };

let app: FastifyInstance;
let habitatId: string;
let taskId: string;
let exportRoot: string;

beforeEach(async () => {
  await initTestDb();
  setJwtSecret(SECRET);

  const now = new Date().toISOString();
  getDb()
    .insert(users)
    .values({
      id: "audit-sched-user",
      username: "audit-scheduler",
      passwordHash: "hash",
      displayName: "Audit Scheduler",
      role: "admin",
      createdAt: now,
      updatedAt: now,
    })
    .run();

  const { habitat, columns } = habitatService.createHabitat({
    name: "Scheduled Audit Exports",
    defaultColumns: true,
  });
  habitatId = habitat.id;
  const mission = missionRepo.createMission({
    habitatId,
    columnId: columns[0].id,
    title: "Audit Mission",
    createdBy: "audit-sched-user",
  });
  const task = taskRepo.createTask({
    missionId: mission.id,
    title: "Audit Task",
    createdBy: "audit-sched-user",
  });
  taskId = task.id;

  exportRoot = mkdtempSync(join(tmpdir(), "orcy-audit-sched-exec-"));
  // Isolate local disk artifacts to a per-test temp root; DB, Fastify, auth, and cron are real.
  vi.spyOn(process, "cwd").mockReturnValue(exportRoot);

  app = Fastify({ logger: false });
  await registerErrorHandler(app);
  await app.register(auditExportRoutes);
  await app.ready();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await app.close();
  closeDb();
  rmSync(exportRoot, { recursive: true, force: true });
});

function habitatExportDir(id: string = habitatId): string {
  return join(exportRoot, "exports", id);
}

describe("scheduled audit export execution (#240 / #241)", () => {
  it("refuses invalid cron expressions via authenticated HTTP without persisting and keeps valid schedules immediately eligible", async () => {
    const unauth = await app.inject({
      method: "POST",
      url: `/habitats/${habitatId}/audit/schedule`,
      payload: { name: "No Auth", format: "json", schedule: "0 0 * * *" },
    });
    expect(unauth.statusCode).toBe(401);

    for (const invalidSchedule of ["not a cron", "   ", "0 0 31 2 *", "60 * * * *", "*/0 * * * *"]) {
      const res = await app.inject({
        method: "POST",
        url: `/habitats/${habitatId}/audit/schedule`,
        headers: HEADERS,
        payload: {
          name: "Bad Cron",
          format: "json",
          filters: { actions: "created" },
          schedule: invalidSchedule,
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        code: "VALIDATION_ERROR",
        error: "Invalid schedule configuration",
      });
    }

    const listedAfterInvalid = await app.inject({
      method: "GET",
      url: `/habitats/${habitatId}/audit/schedules`,
      headers: HEADERS,
    });
    expect(listedAfterInvalid.statusCode).toBe(200);
    expect(listedAfterInvalid.json().schedules).toEqual([]);
    expect(getDb().select().from(auditExportSchedules).all()).toEqual([]);

    const beforeCreate = Date.now();
    const validRes = await app.inject({
      method: "POST",
      url: `/habitats/${habitatId}/audit/schedule`,
      headers: HEADERS,
      payload: {
        name: "Valid Immediate",
        format: "json",
        filters: { actions: "created" },
        schedule: "0 9 * * *",
      },
    });
    expect(validRes.statusCode).toBe(201);
    const created = validRes.json().schedule;
    expect(created).toMatchObject({
      habitatId,
      name: "Valid Immediate",
      format: "json",
      schedule: "0 9 * * *",
      enabled: true,
      lastRunAt: null,
      lastScheduledFor: null,
      lastExportPath: null,
    });
    expect(new Date(created.nextRunAt).getTime()).toBeGreaterThanOrEqual(beforeCreate - 1000);
    expect(new Date(created.nextRunAt).getTime()).toBeLessThanOrEqual(Date.now() + 1000);

    eventRepo.createEvent({
      taskId,
      actorType: "human",
      actorId: "audit-sched-user",
      action: "created",
    });

    const tick = scheduledTaskService.processDueAuditExports();
    expect(tick).toEqual({ executed: 1, failed: 0 });

    const listedAfterRun = await app.inject({
      method: "GET",
      url: `/habitats/${habitatId}/audit/schedules`,
      headers: HEADERS,
    });
    expect(listedAfterRun.statusCode).toBe(200);
    expect(listedAfterRun.json().schedules).toHaveLength(1);
    const saved = listedAfterRun.json().schedules[0];
    expect(saved.lastRunAt).toBeTruthy();
    expect(saved.lastScheduledFor).toBe(created.nextRunAt);
    expect(saved.lastExportPath).toBe(
      auditExportService.getScheduledExportRelativePath(habitatId, created.id, created.nextRunAt, "json"),
    );
    expect(existsSync(join(exportRoot, saved.lastExportPath))).toBe(true);
    expect(new Date(saved.nextRunAt).getTime()).toBeGreaterThan(Date.now());

    const del = await app.inject({
      method: "DELETE",
      url: `/audit/schedules/${created.id}`,
      headers: HEADERS,
    });
    expect(del.statusCode).toBe(204);
  });

  it("isolates legacy invalid cron rows without creating directories or modifying sentinel files across repeated ticks", async () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    const dueAt = "2026-06-04T00:00:00.000Z";

    // First verify zero-directory-side-effect when only invalid legacy rows are due.
    getDb().run(sql`INSERT INTO audit_export_schedules
      (id, habitat_id, name, format, filters, schedule, destination_config, enabled, next_run_at, created_by, created_at)
      VALUES ('legacy-empty', ${habitatId}, 'Legacy Empty', 'json', '{}', '', '{}', 1, ${dueAt}, 'legacy', ${dueAt})`);

    expect(scheduledTaskService.processDueAuditExports()).toEqual({ executed: 0, failed: 1 });
    expect(existsSync(join(exportRoot, "exports"))).toBe(false);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ scheduleId: "legacy-empty", error: expect.any(String) }),
      "Error executing audit export schedule",
    );

    // Replace with a sentinel file + legacy invalid row FIRST + healthy row SECOND.
    getDb().delete(auditExportSchedules).run();
    const dir = habitatExportDir();
    mkdirSync(dir, { recursive: true });
    const sentinelPath = join(dir, `audit-${habitatId.slice(0, 8)}-2026-06-04.json`);
    const sentinelContent = '{"sentinel":"must-stay-untouched"}';
    writeFileSync(sentinelPath, sentinelContent, "utf-8");

    getDb().run(sql`INSERT INTO audit_export_schedules
      (id, habitat_id, name, format, filters, schedule, destination_config, enabled, next_run_at, created_by, created_at)
      VALUES ('legacy-bad-cron', ${habitatId}, 'Legacy Bad', 'json', '{}', 'not a cron', '{}', 1, ${dueAt}, 'legacy', ${dueAt})`);
    getDb().run(sql`INSERT INTO audit_export_schedules
      (id, habitat_id, name, format, filters, schedule, destination_config, enabled, next_run_at, created_by, created_at)
      VALUES ('healthy-in-pass', ${habitatId}, 'Healthy', 'json', '{}', '0 0 * * *', '{}', 1, ${dueAt}, 'legacy', ${dueAt})`);

    eventRepo.createEvent({
      taskId,
      actorType: "human",
      actorId: "audit-sched-user",
      action: "created",
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-04T12:00:00.000Z"));
    errorSpy.mockClear();

    const tick1 = scheduledTaskService.processDueAuditExports();
    expect(tick1).toEqual({ executed: 1, failed: 1 });
    expect(readFileSync(sentinelPath, "utf-8")).toBe(sentinelContent);
    expect(readdirSync(dir).sort()).toEqual([
      `audit-${habitatId.slice(0, 8)}-2026-06-04.json`,
      auditExportService.getScheduledExportFilename(habitatId, "healthy-in-pass", dueAt, "json"),
    ]);

    const badAfterTick1 = auditExportService.getScheduleById("legacy-bad-cron")!;
    expect(badAfterTick1.lastRunAt).toBeNull();
    expect(badAfterTick1.lastScheduledFor).toBeNull();
    expect(badAfterTick1.lastExportPath).toBeNull();
    expect(badAfterTick1.nextRunAt).toBe(dueAt);

    const healthyAfterTick1 = auditExportService.getScheduleById("healthy-in-pass")!;
    expect(healthyAfterTick1.lastRunAt).toBe("2026-06-04T12:00:00.000Z");
    expect(healthyAfterTick1.lastScheduledFor).toBe(dueAt);
    expect(healthyAfterTick1.nextRunAt).toBe("2026-06-05T00:00:00.000Z");
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ scheduleId: "legacy-bad-cron", error: expect.any(String) }),
      "Error executing audit export schedule",
    );

    // Repeated tick: invalid row still fails with diagnostics, leaves sentinel and directory state untouched.
    errorSpy.mockClear();
    vi.setSystemTime(new Date("2026-06-04T12:05:00.000Z"));
    const tick2 = scheduledTaskService.processDueAuditExports();
    expect(tick2).toEqual({ executed: 0, failed: 1 });
    expect(readFileSync(sentinelPath, "utf-8")).toBe(sentinelContent);
    expect(readdirSync(dir)).toHaveLength(2);
    expect(auditExportService.getScheduleById("legacy-bad-cron")).toEqual(badAfterTick1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ scheduleId: "legacy-bad-cron", error: expect.any(String) }),
      "Error executing audit export schedule",
    );
  });

  it("preserves distinct discoverable artifacts for two disjoint same-day schedules in the same habitat and format", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const creationInstant = new Date("2026-06-04T09:00:00.000Z");
    vi.setSystemTime(creationInstant);

    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});

    const resA = await app.inject({
      method: "POST",
      url: `/habitats/${habitatId}/audit/schedule`,
      headers: HEADERS,
      payload: {
        name: "Created Only",
        format: "json",
        filters: { actions: "created" },
        schedule: "0 0 * * *",
      },
    });
    const resB = await app.inject({
      method: "POST",
      url: `/habitats/${habitatId}/audit/schedule`,
      headers: HEADERS,
      payload: {
        name: "Claimed Only",
        format: "json",
        filters: { actions: "claimed" },
        schedule: "0 0 * * *",
      },
    });
    expect(resA.statusCode).toBe(201);
    expect(resB.statusCode).toBe(201);
    const schedA = resA.json().schedule;
    const schedB = resB.json().schedule;
    // Same UTC creation instant -> identical nextRunAt, same habitat, same UTC date, same format.
    expect(schedA.nextRunAt).toBe(schedB.nextRunAt);

    eventRepo.createEvent({
      taskId,
      actorType: "human",
      actorId: "audit-sched-user",
      action: "created",
    });
    eventRepo.createEvent({
      taskId,
      actorType: "agent",
      actorId: "agent-1",
      action: "claimed",
    });

    const tick = scheduledTaskService.processDueAuditExports();
    expect(tick).toEqual({ executed: 2, failed: 0 });

    const files = readdirSync(habitatExportDir()).sort();
    expect(files).toHaveLength(2);

    const listed = (
      await app.inject({
        method: "GET",
        url: `/habitats/${habitatId}/audit/schedules`,
        headers: HEADERS,
      })
    ).json().schedules;

    const loadedA = listed.find((s: { id: string }) => s.id === schedA.id);
    const loadedB = listed.find((s: { id: string }) => s.id === schedB.id);
    expect(loadedA.lastExportPath).not.toBe(loadedB.lastExportPath);
    expect(loadedA.lastScheduledFor).toBe(schedA.nextRunAt);
    expect(loadedB.lastScheduledFor).toBe(schedB.nextRunAt);

    const eventsA = JSON.parse(readFileSync(join(exportRoot, loadedA.lastExportPath), "utf-8"));
    const eventsB = JSON.parse(readFileSync(join(exportRoot, loadedB.lastExportPath), "utf-8"));
    expect(eventsA.length).toBeGreaterThan(0);
    expect(eventsA.every((e: { action: string }) => e.action === "created")).toBe(true);
    expect(eventsB).toHaveLength(1);
    expect(eventsB[0].action).toBe("claimed");

    expect(infoSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        scheduleId: schedA.id,
        scheduledFor: schedA.nextRunAt,
        artifactPath: loadedA.lastExportPath,
      }),
      "Audit export schedule executed",
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        scheduleId: schedB.id,
        scheduledFor: schedB.nextRunAt,
        artifactPath: loadedB.lastExportPath,
      }),
      "Audit export schedule executed",
    );
  });

  it("preserves distinct artifacts across two same-day occurrences of one recurring schedule and safely replaces only the replayed occurrence", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const morningDue = "2026-06-04T08:00:00.000Z";
    vi.setSystemTime(new Date(morningDue));

    const createRes = await app.inject({
      method: "POST",
      url: `/habitats/${habitatId}/audit/schedule`,
      headers: HEADERS,
      payload: {
        name: "Twice Daily",
        format: "json",
        filters: { actions: "updated" },
        schedule: "0 8,16 * * *",
      },
    });
    expect(createRes.statusCode).toBe(201);
    const schedule = createRes.json().schedule;
    expect(schedule.nextRunAt).toBe(morningDue);

    eventRepo.createEvent({
      taskId,
      actorType: "human",
      actorId: "audit-sched-user",
      action: "updated",
      metadata: { batch: "morning" },
    });

    expect(scheduledTaskService.processDueAuditExports()).toEqual({ executed: 1, failed: 0 });
    const afterMorning = auditExportService.getScheduleById(schedule.id)!;
    expect(afterMorning.lastScheduledFor).toBe(morningDue);
    expect(afterMorning.nextRunAt).toBe("2026-06-04T16:00:00.000Z");
    const morningPath = join(exportRoot, afterMorning.lastExportPath!);
    const morningSnapshot = readFileSync(morningPath, "utf-8");
    expect(JSON.parse(morningSnapshot)).toHaveLength(1);

    // Advance to the afternoon occurrence on the same UTC date and add a second event.
    const afternoonDue = "2026-06-04T16:00:00.000Z";
    vi.setSystemTime(new Date(afternoonDue));
    eventRepo.createEvent({
      taskId,
      actorType: "human",
      actorId: "audit-sched-user",
      action: "updated",
      metadata: { batch: "afternoon" },
    });

    expect(scheduledTaskService.processDueAuditExports()).toEqual({ executed: 1, failed: 0 });
    const afterAfternoon = auditExportService.getScheduleById(schedule.id)!;
    expect(afterAfternoon.lastScheduledFor).toBe(afternoonDue);
    expect(afterAfternoon.nextRunAt).toBe("2026-06-05T08:00:00.000Z");
    const afternoonPath = join(exportRoot, afterAfternoon.lastExportPath!);
    expect(afternoonPath).not.toBe(morningPath);

    const filesAfterTwoRuns = readdirSync(habitatExportDir());
    expect(filesAfterTwoRuns).toHaveLength(2);
    expect(readFileSync(morningPath, "utf-8")).toBe(morningSnapshot);
    expect(JSON.parse(readFileSync(afternoonPath, "utf-8"))).toHaveLength(2);

    // Same-occurrence replay: simulate a third occurrence where DB advance failed after atomic write,
    // then replay that exact same occurrence and verify it replaces only its own artifact without duplicates.
    const eveningDue = "2026-06-04T20:00:00.000Z";
    vi.setSystemTime(new Date(eveningDue));
    getDb()
      .update(auditExportSchedules)
      .set({ nextRunAt: eveningDue, lastRunAt: afternoonDue })
      .where(eqScheduleId(schedule.id))
      .run();

    const db = getDb();
    const realUpdate = db.update.bind(db);
    const updateSpy = vi.spyOn(db, "update").mockImplementationOnce(() => {
      throw new Error("simulated post-write commit failure");
    });
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});

    expect(scheduledTaskService.processDueAuditExports()).toEqual({ executed: 0, failed: 1 });
    updateSpy.mockRestore();
    errorSpy.mockRestore();

    const eveningPath = join(
      exportRoot,
      auditExportService.getScheduledExportRelativePath(habitatId, schedule.id, eveningDue, "json"),
    );
    expect(existsSync(eveningPath)).toBe(true);
    expect(readdirSync(habitatExportDir())).toHaveLength(3);
    const stuckRow = auditExportService.getScheduleById(schedule.id)!;
    expect(stuckRow.nextRunAt).toBe(eveningDue);
    expect(stuckRow.lastScheduledFor).toBe(afternoonDue);

    // Add one more event before the same-occurrence retry so we prove atomic replacement converges to fresh output.
    eventRepo.createEvent({
      taskId,
      actorType: "human",
      actorId: "audit-sched-user",
      action: "updated",
      metadata: { batch: "retry" },
    });

    expect(scheduledTaskService.processDueAuditExports()).toEqual({ executed: 1, failed: 0 });
    const filesAfterReplay = readdirSync(habitatExportDir());
    expect(filesAfterReplay).toHaveLength(3);
    expect(filesAfterReplay.some((name) => name.startsWith(".tmp-"))).toBe(false);
    expect(readFileSync(morningPath, "utf-8")).toBe(morningSnapshot);
    expect(JSON.parse(readFileSync(afternoonPath, "utf-8"))).toHaveLength(2);
    expect(JSON.parse(readFileSync(eveningPath, "utf-8"))).toHaveLength(3);

    const finalRow = auditExportService.getScheduleById(schedule.id)!;
    expect(finalRow.lastScheduledFor).toBe(eveningDue);
    expect(finalRow.lastExportPath).toBe(
      auditExportService.getScheduledExportRelativePath(habitatId, schedule.id, eveningDue, "json"),
    );
    expect(finalRow.nextRunAt).toBe("2026-06-05T08:00:00.000Z");
    void realUpdate;
  });

  it("preserves HTTP ad hoc export filenames, future/disabled controls, and csv/json/jsonl scheduled formats", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-04T12:00:00.000Z"));

    eventRepo.createEvent({
      taskId,
      actorType: "human",
      actorId: "audit-sched-user",
      action: "created",
    });

    // Preservation control: HTTP ad hoc download retains date-stamped attachment naming.
    for (const format of ["csv", "json", "jsonl"] as const) {
      const download = await app.inject({
        method: "GET",
        url: `/habitats/${habitatId}/audit/export?format=${format}`,
        headers: HEADERS,
      });
      expect(download.statusCode).toBe(200);
      expect(download.headers["content-disposition"]).toBe(
        `attachment; filename="audit-${habitatId.slice(0, 8)}-2026-06-04.${format}"`,
      );
      expect(download.headers["x-audit-result-truncated"]).toBe("false");
      expect(download.headers["x-audit-result-partial"]).toBe("false");
    }

    // Preservation control: future and disabled schedules do not execute.
    getDb().run(sql`INSERT INTO audit_export_schedules
      (id, habitat_id, name, format, filters, schedule, destination_config, enabled, next_run_at, created_by, created_at)
      VALUES ('future-sched', ${habitatId}, 'Future', 'json', '{}', '0 0 * * *', '{}', 1, '2026-06-05T00:00:00.000Z', 'user', '2026-06-04T12:00:00.000Z')`);
    getDb().run(sql`INSERT INTO audit_export_schedules
      (id, habitat_id, name, format, filters, schedule, destination_config, enabled, next_run_at, created_by, created_at)
      VALUES ('disabled-sched', ${habitatId}, 'Disabled', 'csv', '{}', '0 0 * * *', '{}', 0, '2026-06-04T00:00:00.000Z', 'user', '2026-06-04T12:00:00.000Z')`);
    expect(scheduledTaskService.processDueAuditExports()).toEqual({ executed: 0, failed: 0 });
    expect(existsSync(habitatExportDir())).toBe(false);

    // Preservation control: all three formats execute and produce distinct, valid artifacts.
    for (const format of ["csv", "json", "jsonl"] as const) {
      const res = await app.inject({
        method: "POST",
        url: `/habitats/${habitatId}/audit/schedule`,
        headers: HEADERS,
        payload: { name: `Format ${format}`, format, schedule: "0 0 * * *" },
      });
      expect(res.statusCode).toBe(201);
    }

    expect(scheduledTaskService.processDueAuditExports()).toEqual({ executed: 3, failed: 0 });
    const files = readdirSync(habitatExportDir());
    expect(files).toHaveLength(3);
    expect(files.some((f) => f.endsWith(".csv"))).toBe(true);
    expect(files.some((f) => f.endsWith(".json"))).toBe(true);
    expect(files.some((f) => f.endsWith(".jsonl"))).toBe(true);
  });
});

function eqScheduleId(id: string) {
  return sql`${auditExportSchedules.id} = ${id}`;
}
