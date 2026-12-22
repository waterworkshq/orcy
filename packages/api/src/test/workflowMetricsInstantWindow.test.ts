import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { getDb, closeDb, initDb, initTestDb } from "../db/index.js";
import { taskWorkflowGates, failureContexts, workflows } from "../db/schema/index.js";
import { createHabitat } from "../repositories/habitat.js";
import { createColumn } from "../repositories/column.js";
import { createMission } from "../repositories/mission.js";
import { createTask } from "../repositories/taskCrud.js";
import { getWorkflowMetrics } from "../services/workflowMetricsService.js";
import { metricsRoutes } from "../routes/metrics.js";
import { registerErrorHandler } from "../errors/plugin.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";

const NOW = "2026-01-31T12:00:00.123Z";
const CASES = [
  { stored: "2026-01-01 23:00:00", included: true },
  { stored: "2026-01-01T23:00:00.000Z", included: true },
  { stored: "2025-12-31 23:59:59", included: false },
  { stored: "2026-01-01T06:30:00.1234-05:30", included: true },
  { stored: "2026-01-01T17:30:00.1234+0530", included: true },
  { stored: "2026-01-01T06:30:00.1229-05:30", included: false },
  { stored: "2026-01-01T17:30:00.1229+05:30", included: false },
  { stored: "2026-01-01T12:00:00.1234z", included: true },
  { stored: "2026-01-01T12:00:00.1229Z", included: false },
  { stored: "2026-01-01T12:00:00.123Z", included: false },
  { stored: "2026-01-02", included: true },
  { stored: "not-a-timestamp", included: false },
  { stored: "now", included: false },
  { stored: "", included: false },
];

function seed(stored: string) {
  const db = getDb();
  const habitat = createHabitat({ name: "Workflow instant window" });
  const column = createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
  const mission = createMission({ habitatId: habitat.id, columnId: column.id, title: "Metrics", createdBy: "human-1" });
  const [upstream, completed, failed] = ["Upstream", "Completed", "Failed"].map((title) =>
    createTask({ missionId: mission.id, title, createdBy: "human-1" }));
  const workflowId = `wf-${mission.id}`;
  db.insert(workflows).values({ id: workflowId, missionId: mission.id, habitatId: habitat.id, status: "active", createdBy: "admin-1" }).run();
  const gateId = `gate-failed-${mission.id}`;
  const failureId = `context-redeemed-${mission.id}`;
  const common = { workflowId, habitatId: habitat.id };
  db.insert(taskWorkflowGates).values([
    { ...common, id: `gate-completed-${mission.id}`, missionId: mission.id, upstreamTaskId: upstream.id, downstreamTaskId: completed.id, gateType: "on_complete", createdAt: "2026-01-02T12:00:00Z" },
    { ...common, id: gateId, missionId: mission.id, upstreamTaskId: upstream.id, downstreamTaskId: failed.id, gateType: "on_fail", satisfied: true, createdAt: stored },
  ]).run();
  const bundle = { artifacts: [], recentLifecycleEvents: [], experienceSignals: [], retryHistory: [], experienceCategorySummary: {} };
  db.insert(failureContexts).values([
    { ...common, id: `context-unrecoverable-${mission.id}`, failedTaskId: completed.id, failureKind: "lifecycle_failed", bundle, failedAt: "2026-01-02T12:00:00Z", resolvedAt: NOW, resolutionKind: "unrecoverable" },
    { ...common, id: failureId, failedTaskId: failed.id, failureKind: "lifecycle_failed", bundle, failedAt: stored, resolvedAt: NOW, resolutionKind: "redeemed", recoveryDepth: 1 },
  ]).run();
  return { habitatId: habitat.id, gateId, failureId };
}

function expected(included: boolean) {
  return {
    activeWorkflowsCount: 1,
    failureRate: included ? 0.5 : 0,
    recoverySuccessRate: included ? 0.5 : 0,
    recoveryAttemptsByDepth: included ? [{ recoveryDepth: 0, total: 1 }, { recoveryDepth: 1, total: 1 }] : [{ recoveryDepth: 0, total: 1 }],
    generatedAt: NOW,
  };
}

describe.each(["sql.js", "better-sqlite3"])("workflow metrics instant windows on %s", (driver) => {
  let dir: string | undefined;
  let app: FastifyInstance;
  let token: string;
  beforeAll(async () => {
    if (driver === "sql.js") await initTestDb();
    else {
      dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "orcy-workflow-metrics-"));
      await initDb(path.join(dir, "orcy.db"));
    }
    app = Fastify({ logger: false });
    await registerErrorHandler(app);
    await app.register(metricsRoutes);
    await app.ready();
    token = jwt.sign({ sub: "metrics-admin", username: "admin", role: "admin" }, getJwtSecret(), { issuer: "orcy" });
  }, 60_000);
  afterAll(async () => {
    await app?.close();
    closeDb();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(CASES)("places '$stored' by instant ($included)", async ({ stored, included }) => {
    // Freeze only Date: no changes to network or asynchronous timers.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    try {
      const { habitatId, gateId, failureId } = seed(stored);
      expect.soft(getWorkflowMetrics(habitatId, 30)).toEqual(expected(included));
      const request = await app.inject({ method: "GET", url: `/habitats/${habitatId}/workflow-metrics?days=30`, headers: { authorization: `Bearer ${token}` } });
      expect(request.statusCode, request.body).toBe(200);
      expect(request.json()).toEqual(expected(included));
      expect(getWorkflowMetrics(habitatId, 0)).toEqual(expected(true));
      expect(getDb().select({ timestamp: taskWorkflowGates.createdAt }).from(taskWorkflowGates).where(eq(taskWorkflowGates.id, gateId)).get()?.timestamp).toBe(stored);
      expect(getDb().select({ timestamp: failureContexts.failedAt }).from(failureContexts).where(eq(failureContexts.id, failureId)).get()?.timestamp).toBe(stored);
    } finally {
      vi.useRealTimers();
    }
  });
});
