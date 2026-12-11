import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { scheduledOccurrences } from "../db/schema/index.js";
import { registerErrorHandler } from "../errors/plugin.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import type { ScheduledTask } from "../models/index.js";
import * as columnRepo from "../repositories/column.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as scheduledTaskRepo from "../repositories/scheduledTask.js";
import * as occurrenceRepo from "../repositories/scheduledOccurrences.js";
import { reserveScheduledOccurrence } from "../repositories/scheduledOccurrenceReservation.js";
import { scheduledTaskRoutes } from "../routes/scheduledTasks.js";
import { processDueTasks } from "../services/scheduledTaskService.js";

const secret = "schedule-consumed-slot-test-secret";
const headers = {
  authorization: `Bearer ${jwt.sign(
    { sub: "schedule-user", username: "scheduler", role: "admin" },
    secret,
    { issuer: "orcy" },
  )}`,
};
const START = "2026-10-18T12:00:05.000Z";
const FIRST = "2026-10-18T12:01:00.000Z";
const SECOND = "2026-10-18T12:02:00.000Z";
const THIRD = "2026-10-18T12:03:00.000Z";
const FOURTH = "2026-10-18T12:04:00.000Z";

let app: FastifyInstance;
let habitatId: string;

beforeEach(async () => {
  await initTestDb();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(START));
  setJwtSecret(secret);
  habitatId = habitatRepo.createHabitat({ name: "Consumed schedule slots" }).id;
  columnRepo.createColumn({ habitatId, name: "Backlog", order: 0, requiresClaim: false });
  app = Fastify({ logger: false });
  await registerErrorHandler(app);
  await app.register(scheduledTaskRoutes, { prefix: "/api/v1" });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  closeDb();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function create(name: string, extra: Record<string, unknown> = {}): Promise<ScheduledTask> {
  const response = await app.inject({
    method: "POST",
    url: `/api/v1/habitats/${habitatId}/scheduled-tasks`,
    headers,
    payload: {
      name,
      scheduleType: "cron",
      cronExpression: "* * * * *",
      timezone: "UTC",
      scheduledAt: FIRST,
      missionTitle: `${name} mission`,
      tasksTemplate: [{ title: `${name} task` }],
      ...extra,
    },
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().scheduledTask as ScheduledTask;
}

async function manualRun(schedule: ScheduledTask) {
  const response = await app.inject({
    method: "POST",
    url: `/api/v1/scheduled-tasks/${schedule.id}/run`,
    headers,
    payload: { expectedScheduledFor: FIRST },
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({ success: true, scheduledFor: FIRST, replayed: false });
}

function occurrenceSlots(id: string) {
  return getDb().select().from(scheduledOccurrences)
    .where(eq(scheduledOccurrences.scheduledTaskId, id)).all()
    .map((row) => row.scheduledFor).sort();
}

function finalState(schedules: ScheduledTask[]) {
  return schedules.map((schedule) => {
    const current = scheduledTaskRepo.getScheduledTaskById(schedule.id)!;
    return {
      name: current.name,
      enabled: current.enabled,
      runCount: current.runCount,
      nextRunAt: current.nextRunAt,
      occurrenceSlots: occurrenceSlots(schedule.id),
    };
  });
}

describe("recurring schedules with a consumed next slot", () => {
  it("keeps unchanged form saves and re-enable ahead of the manual Run through later polls", async () => {
    const untouched = await create("Untouched control");
    const metadata = await create("Metadata control");
    const form = await create("Form save");
    const reenabled = await create("Re-enabled");
    const schedules = [untouched, metadata, form, reenabled];

    for (const schedule of schedules) await manualRun(schedule);
    expect(schedules.map((schedule) => scheduledTaskRepo.getScheduledTaskById(schedule.id)!.nextRunAt))
      .toEqual([SECOND, SECOND, SECOND, SECOND]);

    const metadataResponse = await app.inject({
      method: "PATCH",
      url: `/api/v1/scheduled-tasks/${metadata.id}`,
      headers,
      payload: { name: "Metadata control", missionDescription: "metadata only" },
    });
    expect(metadataResponse.statusCode, metadataResponse.body).toBe(200);

    const currentForm = scheduledTaskRepo.getScheduledTaskById(form.id)!;
    const formResponse = await app.inject({
      method: "PATCH",
      url: `/api/v1/scheduled-tasks/${form.id}`,
      headers,
      payload: {
        name: currentForm.name,
        description: currentForm.description,
        scheduleType: currentForm.scheduleType,
        cronExpression: currentForm.cronExpression,
        intervalMinutes: currentForm.intervalMinutes,
        scheduledAt: "2026-10-18T12:01",
        timezone: currentForm.timezone,
        missionTitle: currentForm.missionTitle,
        missionDescription: currentForm.missionDescription,
        missionPriority: currentForm.missionPriority,
        missionLabels: currentForm.missionLabels,
        missionDomain: currentForm.missionDomain,
        tasksTemplate: currentForm.tasksTemplate,
        enabled: currentForm.enabled,
      },
    });
    expect(formResponse.statusCode, formResponse.body).toBe(200);

    expect((await app.inject({
      method: "POST", url: `/api/v1/scheduled-tasks/${reenabled.id}/disable`, headers,
    })).statusCode).toBe(200);
    const enableResponse = await app.inject({
      method: "POST", url: `/api/v1/scheduled-tasks/${reenabled.id}/enable`, headers,
    });
    expect(enableResponse.statusCode, enableResponse.body).toBe(200);

    const mutationPointers = {
      form: scheduledTaskRepo.getScheduledTaskById(form.id)!.nextRunAt,
      reenabled: scheduledTaskRepo.getScheduledTaskById(reenabled.id)!.nextRunAt,
    };
    const polls: Array<{ at: string; result: { executed: number; failed: number } }> = [];
    for (const at of [
      "2026-10-18T12:01:05.000Z",
      "2026-10-18T12:02:05.000Z",
      "2026-10-18T12:03:05.000Z",
    ]) {
      vi.setSystemTime(new Date(at));
      polls.push({ at, result: processDueTasks() });
    }

    expect({ mutationPointers, polls, schedules: finalState(schedules) }).toEqual({
      mutationPointers: { form: SECOND, reenabled: SECOND },
      polls: [
        { at: "2026-10-18T12:01:05.000Z", result: { executed: 0, failed: 0 } },
        { at: "2026-10-18T12:02:05.000Z", result: { executed: 4, failed: 0 } },
        { at: "2026-10-18T12:03:05.000Z", result: { executed: 4, failed: 0 } },
      ],
      schedules: schedules.map((schedule) => ({
        name: schedule.name,
        enabled: true,
        runCount: 3,
        nextRunAt: FOURTH,
        occurrenceSlots: [FIRST, SECOND, THIRD],
      })),
    });
  });

  it.each(["published", "rejected"] as const)(
    "recovers a wedged %s slot once under competing same-coordinate polls without counting it again",
    async (state) => {
      const schedule = await create(`${state} slot`);
      if (state === "published") {
        await manualRun(schedule);
      } else {
        vi.setSystemTime(new Date(FIRST));
        const reservation = reserveScheduledOccurrence({ scheduleId: schedule.id, nextRunAt: SECOND });
        expect(reservation.outcome).toBe("created");
        if (reservation.outcome !== "created") throw new Error("Reservation fixture failed");
        expect(occurrenceRepo.markOccurrenceRejectedWithClient(getDb(), reservation.occurrence.id, {
          leaseOwner: null,
          result: { reason: "test_failure" },
        }).outcome).toBe("transitioned");
      }
      const original = scheduledTaskRepo.getScheduledTaskById(schedule.id)!;
      expect(original.runCount).toBe(1);
      scheduledTaskRepo.updateScheduledTask(schedule.id, { nextRunAt: FIRST });

      vi.setSystemTime(new Date("2026-10-18T12:01:05.000Z"));
      expect(processDueTasks()).toEqual({ executed: 0, failed: 0 });
      const competingRetry = reserveScheduledOccurrence({
        scheduleId: schedule.id,
        scheduledFor: FIRST,
        nextRunAt: SECOND,
        now: "2026-10-18T12:01:05.000Z",
      });
      expect(competingRetry).toMatchObject({ outcome: "already_exists", advanced: false });
      scheduledTaskRepo.updateScheduledTask(schedule.id, { nextRunAt: FIRST });
      const competingInput = {
        scheduleId: schedule.id,
        scheduledFor: FIRST,
        nextRunAt: SECOND,
        now: "2026-10-18T12:01:05.000Z",
      };
      expect(reserveScheduledOccurrence(competingInput))
        .toMatchObject({ outcome: "already_exists", advanced: true });
      expect(reserveScheduledOccurrence(competingInput))
        .toMatchObject({ outcome: "already_exists", advanced: false });
      expect(scheduledTaskRepo.getScheduledTaskById(schedule.id)).toMatchObject({
        enabled: true,
        runCount: 1,
        nextRunAt: SECOND,
      });
      expect(occurrenceSlots(schedule.id)).toEqual([FIRST]);
      expect(getDb().select().from(scheduledOccurrences)
        .where(eq(scheduledOccurrences.scheduledTaskId, schedule.id)).all()[0].state).toBe(state);

      vi.setSystemTime(new Date("2026-10-18T12:02:05.000Z"));
      expect(processDueTasks()).toEqual({ executed: 1, failed: 0 });
      expect(scheduledTaskRepo.getScheduledTaskById(schedule.id)).toMatchObject({
        runCount: 2,
        nextRunAt: THIRD,
      });
      expect(occurrenceSlots(schedule.id)).toEqual([FIRST, SECOND]);
    },
  );

  it("re-enabling an old wedged row skips its consumed slot without replaying it", async () => {
    const schedule = await create("Old wedged row");
    await manualRun(schedule);
    scheduledTaskRepo.updateScheduledTask(schedule.id, { enabled: false, nextRunAt: FIRST });

    vi.setSystemTime(new Date("2026-10-18T12:01:05.000Z"));
    const response = await app.inject({
      method: "POST", url: `/api/v1/scheduled-tasks/${schedule.id}/enable`, headers,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().scheduledTask).toMatchObject({ enabled: true, runCount: 1, nextRunAt: SECOND });
    expect(occurrenceSlots(schedule.id)).toEqual([FIRST]);
  });

  it("does not misclassify an occupied-slot lookup failure as an invalid schedule", async () => {
    const schedule = await create("Occupied lookup failure");
    const before = scheduledTaskRepo.getScheduledTaskById(schedule.id)!;
    const originalLookup = occurrenceRepo.getOccurrenceByScheduleAndDueWithClient;
    let lookups = 0;
    vi.spyOn(occurrenceRepo, "getOccurrenceByScheduleAndDueWithClient").mockImplementation(
      (db, scheduleId, scheduledFor) => {
        lookups += 1;
        if (lookups === 2) throw new Error("occupied lookup exploded");
        return originalLookup(db, scheduleId, scheduledFor);
      },
    );

    const response = await app.inject({
      method: "POST",
      url: `/api/v1/scheduled-tasks/${schedule.id}/run`,
      headers,
      payload: { expectedScheduledFor: FIRST },
    });
    expect(response.statusCode, response.body).toBe(500);
    expect(response.json()).not.toMatchObject({ code: "SCHEDULE_RUN_INVALID" });
    expect(scheduledTaskRepo.getScheduledTaskById(schedule.id)).toEqual(before);
    expect(occurrenceSlots(schedule.id)).toEqual([]);
  });

  it("fails closed at the occupied-slot scan cap without changing the pointer or adding an occurrence", async () => {
    const schedule = await create("Exhausted slot scan");
    const occupiedRows = Array.from({ length: 1001 }, (_, index) => ({
      id: `occupied-${index}`,
      scheduledTaskId: schedule.id,
      scheduledFor: new Date(Date.parse(FIRST) + (index + 1) * 60_000).toISOString(),
      ordinal: index,
      state: "published" as const,
    }));
    for (let offset = 0; offset < occupiedRows.length; offset += 100) {
      getDb().insert(scheduledOccurrences).values(occupiedRows.slice(offset, offset + 100)).run();
    }
    const before = scheduledTaskRepo.getScheduledTaskById(schedule.id)!;
    expect(occurrenceSlots(schedule.id)).toHaveLength(1001);

    const manual = await app.inject({
      method: "POST",
      url: `/api/v1/scheduled-tasks/${schedule.id}/run`,
      headers,
      payload: { expectedScheduledFor: FIRST },
    });
    expect(manual.statusCode, manual.body).toBe(409);
    expect(manual.json()).toMatchObject({ code: "SCHEDULE_SLOTS_EXHAUSTED" });

    vi.setSystemTime(new Date(FIRST));
    const edited = await app.inject({
      method: "PATCH",
      url: `/api/v1/scheduled-tasks/${schedule.id}`,
      headers,
      payload: { cronExpression: "* * * * *" },
    });
    expect(edited.statusCode, edited.body).toBe(409);
    expect(edited.json()).toMatchObject({ code: "SCHEDULE_SLOTS_EXHAUSTED" });

    const enabled = await app.inject({
      method: "POST", url: `/api/v1/scheduled-tasks/${schedule.id}/enable`, headers,
    });
    expect(enabled.statusCode, enabled.body).toBe(409);
    expect(enabled.json()).toMatchObject({ code: "SCHEDULE_SLOTS_EXHAUSTED" });
    expect(scheduledTaskRepo.getScheduledTaskById(schedule.id)).toEqual(before);
    expect(occurrenceSlots(schedule.id)).toHaveLength(1001);

    const healthy = await create("Healthy row after exhausted scan");
    vi.setSystemTime(new Date("2026-10-18T12:01:05.000Z"));
    expect(processDueTasks()).toEqual({ executed: 1, failed: 1 });
    expect(scheduledTaskRepo.getScheduledTaskById(schedule.id)).toEqual(before);
    expect(occurrenceSlots(schedule.id)).toHaveLength(1001);
    expect(scheduledTaskRepo.getScheduledTaskById(healthy.id)).toMatchObject({ runCount: 1, nextRunAt: SECOND });
    expect(occurrenceSlots(healthy.id)).toEqual([FIRST]);
  });

  it("a changed cadence skips a consumed candidate and does not backfill it", async () => {
    const schedule = await create("Changed cadence", {
      scheduleType: "interval",
      cronExpression: null,
      intervalMinutes: 1,
    });
    await manualRun(schedule);

    const response = await app.inject({
      method: "PATCH",
      url: `/api/v1/scheduled-tasks/${schedule.id}`,
      headers,
      payload: {
        scheduleType: "cron",
        cronExpression: "* * * * *",
        intervalMinutes: null,
        timezone: "UTC",
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().scheduledTask).toMatchObject({ runCount: 1, nextRunAt: SECOND });
    expect(occurrenceSlots(schedule.id)).toEqual([FIRST]);

    vi.setSystemTime(new Date("2026-10-18T12:01:05.000Z"));
    expect(processDueTasks()).toEqual({ executed: 0, failed: 0 });
    vi.setSystemTime(new Date("2026-10-18T12:02:05.000Z"));
    expect(processDueTasks()).toEqual({ executed: 1, failed: 0 });
    expect(occurrenceSlots(schedule.id)).toEqual([FIRST, SECOND]);
  });
});
