import Fastify from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import jwt from "jsonwebtoken";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeDb, initTestDb } from "../db/index.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import * as columnRepo from "../repositories/column.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import { habitatAnalyticsRoutes } from "../routes/board-analytics.js";
import { sprintRoutes } from "../routes/sprints.js";
import type { PredictionResponse } from "../services/predictionService.js";
import type { SprintCarryOverReport } from "../services/sprintAnalyticsService.js";
import * as sprintService from "../services/sprintService.js";
import { updateTaskFixtureForTests } from "./helpers/taskFixtures.js";

const NOW = "2026-06-15T11:00:00.000Z";
const TOKEN = jwt.sign({ sub: "u1", username: "u1", role: "admin" }, "test-secret", { issuer: "orcy" });
const withTz = async <T>(tz: string, fn: () => Promise<T>): Promise<T> => {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try { return await fn(); } finally { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; }
};
afterEach(() => { vi.useRealTimers(); closeDb(); });

describe("stored mission deadlines across served routes", () => {
  it("reads offsetless UTC, keeps offsets, enforces boundaries, and rejects unreadable text", async () => {
    await initTestDb();
    vi.useFakeTimers({ toFake: ["Date"] });
    setJwtSecret("test-secret");
    const app = Fastify({ logger: false }).setValidatorCompiler(validatorCompiler).setSerializerCompiler(serializerCompiler);
    await Promise.all([app.register(sprintRoutes, { prefix: "/api" }), app.register(habitatAnalyticsRoutes, { prefix: "/api" })]);
    const habitat = habitatRepo.createHabitat({ name: "TZ Habitat" });
    const col = columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
    const sprint = sprintService.createSprint(habitat.id, { name: "S1", startDate: "2026-06-01", endDate: "2026-06-30" }, "u1");
    const cases: Array<[string | null, number | null, boolean, string[], boolean?]> = [
      ["2026-06-14 12:00:00", -1, true, ["overdue_prediction", "past_due"]],
      ["2026-06-15 12:00:00", 0, false, ["overdue_prediction"]],
      ["2026-06-17T12:00:00", 2, false, []],
      ["2026-06-15T17:30:00+05:30", 0, false, ["overdue_prediction"]],
      ["2026-06-15T11:00:00Z", 0, false, ["overdue_prediction"]],
      [null, null, false, ["no_activity"], true],
      ["not-a-date", null, false, ["no_activity"], true],
    ];
    const seeded = cases.map(([dueAt, daysUntilDue, overdue, risks, stale], i) => {
      vi.setSystemTime(new Date(stale ? "2026-06-13T11:00:00.000Z" : NOW));
      const m = missionRepo.createMission({ habitatId: habitat.id, columnId: col.id, title: `m${i}`, createdBy: "u1", dueAt });
      sprintService.addMissionToSprint(sprint.id, m.id);
      const t = taskRepo.createTask({ missionId: m.id, title: `t${i}`, createdBy: "u1" });
      updateTaskFixtureForTests(t.id, { status: "in_progress" });
      return { dueAt, daysUntilDue, overdue, risks, missionId: m.id, taskId: t.id };
    });
    vi.setSystemTime(new Date(NOW));
    const get = (url: string) => app.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } }).then((r) => { expect(r.statusCode).toBe(200); return r.json(); });
    const fetchBoth = (): Promise<[SprintCarryOverReport, PredictionResponse]> => Promise.all([get(`/api/sprints/${sprint.id}/carry-over`), get(`/api/habitats/${habitat.id}/predictions`)]);
    try {
      const [utcCo, utcPred] = await withTz("UTC", fetchBoth);
      const [istCo, istPred] = await withTz("Asia/Kolkata", fetchBoth);
      expect(istCo.carriedOverMissions).toEqual(utcCo.carriedOverMissions);
      expect(istPred.estimates).toEqual(utcPred.estimates);
      expect(istPred.atRiskTasks).toEqual(utcPred.atRiskTasks);
      for (const c of seeded) {
        expect(utcCo.carriedOverMissions.find((m) => m.missionId === c.missionId)!.reasons.some((r) => r.code === "overdue")).toBe(c.overdue);
        expect(utcPred.estimates.find((e) => e.taskId === c.taskId)).toMatchObject({ dueAt: c.dueAt, daysUntilDue: c.daysUntilDue });
        expect(utcPred.atRiskTasks.filter((r) => r.taskId === c.taskId).map((r) => r.reason)).toEqual(c.risks);
      }
    } finally { await app.close(); }
  });
});
