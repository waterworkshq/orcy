import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import {
  columns, habitats, learningLoopPolicies, missions, taskEvents, tasks, users,
} from "../db/schema/index.js";
import { registerErrorHandler } from "../errors/plugin.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import {
  getFindingsByHabitatWithClient, getLatestAttemptWithClient, getWorkItemsByHabitatWithClient,
} from "../repositories/extraction/index.js";
import { extractionRoutes } from "../routes/extraction.js";
import { BUILTIN_EXTRACTOR_KEY } from "../services/extractionExtractors.js";

const NOW = "2026-06-15T12:00:00.000Z";
const JWT_SECRET = randomBytes(32).toString("hex");
const HABITAT_ID = "hab-execution";
const POLICY_ID = "pol-execution";
const BASE_PATH = `/api/habitats/${HABITAT_ID}/extraction`;

function seedPolicy(habitatId: string, policyId: string, enabled: boolean) {
  const db = getDb();
  db.insert(habitats).values({ id: habitatId, name: habitatId }).run();
  db.insert(learningLoopPolicies).values({
    id: policyId,
    habitatId,
    extractorKey: BUILTIN_EXTRACTOR_KEY,
    enabled: enabled ? 1 : 0,
    sourceTypes: ["task_lifecycle_audit"],
    schedule: "*/5 * * * *",
    windowSeconds: 3600,
    lookbackSeconds: 86400,
    createdByType: "human",
  }).run();
}

function enablePolicy() {
  getDb().update(learningLoopPolicies).set({ enabled: 1 })
    .where(eq(learningLoopPolicies.id, POLICY_ID)).run();
}

function seedTaskLifecycle() {
  const db = getDb();
  db.insert(columns).values({ id: "col", habitatId: HABITAT_ID, name: "Todo", order: 0 }).run();
  db.insert(missions).values({ id: "mis", habitatId: HABITAT_ID, columnId: "col", title: "Mission", createdBy: "reviewer" }).run();
  db.insert(tasks).values({ id: "task", missionId: "mis", title: "Task", createdBy: "reviewer" }).run();
  db.insert(taskEvents).values((["created", "started", "completed"] as const).map((action, index) => ({
    id: `event-${index}`, taskId: "task", actorType: "human" as const, actorId: "reviewer",
    action, timestamp: `2026-06-15T11:0${index}:00.000Z`,
  }))).run();
}

describe("Extraction execution routes", () => {
  let app: FastifyInstance;
  let headers: { authorization: string };

  beforeEach(async () => {
    await initTestDb();
    vi.stubEnv("ORCY_LEARNING_LOOP_ENABLED", "true");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    setJwtSecret(JWT_SECRET);
    const admin = getDb().select().from(users).where(eq(users.username, "admin")).get()!;
    const token = jwt.sign(
      { sub: admin.id, username: admin.username, role: admin.role }, JWT_SECRET, { issuer: "orcy" },
    );
    headers = { authorization: `Bearer ${token}` };
    seedPolicy(HABITAT_ID, POLICY_ID, false);

    app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await registerErrorHandler(app);
    await app.register(extractionRoutes, { prefix: "/api" });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    closeDb();
  });

  it("POST /ensure reports a disabled policy without reserving work", async () => {
    const res = await app.inject({
      method: "POST", url: `${BASE_PATH}/policies/${POLICY_ID}/ensure`, headers,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ result: { kind: "skipped", reason: "disabled", policyId: POLICY_ID } });
    expect(getWorkItemsByHabitatWithClient(getDb(), HABITAT_ID)).toEqual([]);
  });

  it("POST /fresh-rerun rejects an empty reason at request validation", async () => {
    enablePolicy();
    const res = await app.inject({
      method: "POST", url: `${BASE_PATH}/policies/${POLICY_ID}/fresh-rerun`, headers,
      payload: { reason: "" },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: "VALIDATION_ERROR" });
    expect(getWorkItemsByHabitatWithClient(getDb(), HABITAT_ID)).toEqual([]);
  });

  it("POST /fresh-rerun records the reason and links the new generation", async () => {
    enablePolicy();
    const original = await app.inject({
      method: "POST", url: `${BASE_PATH}/policies/${POLICY_ID}/ensure`, headers,
    });
    expect(original.statusCode).toBe(200);
    expect(original.json().result).toMatchObject({ kind: "executed", workItem: { rerunGeneration: 0 } });

    const reason = "Data was stale after migration";
    const res = await app.inject({
      method: "POST", url: `${BASE_PATH}/policies/${POLICY_ID}/fresh-rerun`, headers,
      payload: { reason },
    });

    expect(res.statusCode).toBe(200);
    const { result } = res.json();
    expect(result.kind).toBe("executed");
    const workItems = getWorkItemsByHabitatWithClient(getDb(), HABITAT_ID);
    expect(workItems).toHaveLength(2);
    const rerun = workItems.find((item) => item.id === result.workItem.id);
    expect(rerun).toMatchObject({
      policyId: POLICY_ID,
      rerunGeneration: 1,
      supersedesWorkId: original.json().result.workItem.id,
      freshReason: reason,
      deliveryMode: "manual",
      status: "succeeded",
    });
  });

  it("POST /dry-run validates a candidate without publishing a finding", async () => {
    enablePolicy();
    seedTaskLifecycle();
    const res = await app.inject({
      method: "POST", url: `${BASE_PATH}/policies/${POLICY_ID}/dry-run`, headers,
    });

    expect(res.statusCode).toBe(200);
    const { result } = res.json();
    expect(result).toMatchObject({
      kind: "executed", outcome: "succeeded", candidates: { validated: 1, persisted: 0 },
    });
    const db = getDb();
    expect(getLatestAttemptWithClient(db, result.workItem.id)).toMatchObject({
      id: result.attempt.id, status: "succeeded", candidateCount: 1, persistedCount: 0,
    });
    expect(getFindingsByHabitatWithClient(db, HABITAT_ID)).toEqual([]);

    // Move the window endpoint while keeping the same source rows in range.
    vi.setSystemTime(new Date(Date.parse(NOW) + 1000));
    const ensured = await app.inject({
      method: "POST", url: `${BASE_PATH}/policies/${POLICY_ID}/ensure`, headers,
    });
    expect(ensured.statusCode).toBe(200);
    expect(ensured.json().result).toMatchObject({
      kind: "executed", candidates: { validated: 1, persisted: 1 },
    });
    expect(getFindingsByHabitatWithClient(db, HABITAT_ID)).toMatchObject([{ findingType: "lesson" }]);
  });

  it("GET /runs returns persisted attempts and excludes another habitat", async () => {
    enablePolicy();
    seedPolicy("hab-other", "pol-other", true);
    for (const [habitatId, policyId] of [[HABITAT_ID, POLICY_ID], ["hab-other", "pol-other"]]) {
      const run = await app.inject({
        method: "POST",
        url: `/api/habitats/${habitatId}/extraction/policies/${policyId}/ensure`,
        headers,
      });
      expect(run.statusCode).toBe(200);
      expect(run.json().result.kind).toBe("executed");
    }
    const db = getDb();
    const [work] = getWorkItemsByHabitatWithClient(db, HABITAT_ID);
    const attempt = getLatestAttemptWithClient(db, work!.id)!;
    const res = await app.inject({ method: "GET", url: `${BASE_PATH}/runs`, headers });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      runs: [{
        id: attempt.id, workItemId: work!.id, status: "succeeded", deliveryMode: "manual",
        extractorKey: BUILTIN_EXTRACTOR_KEY, candidateCount: 0, persistedCount: 0,
        deduplicatedCount: 0, error: null, startedAt: attempt.startedAt,
        completedAt: attempt.completedAt, createdAt: attempt.createdAt,
      }],
    });
  });

  it("returns a policy-not-found response for a missing policy", async () => {
    const res = await app.inject({
      method: "POST", url: `${BASE_PATH}/policies/nonexistent/ensure`, headers,
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: "NOT_FOUND", error: "Policy not found" });
  });

  it("rejects unauthenticated ensure before reserving work", async () => {
    enablePolicy();
    const res = await app.inject({ method: "POST", url: `${BASE_PATH}/policies/${POLICY_ID}/ensure` });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: "UNAUTHORIZED", error: "Missing authentication token" });
    expect(getWorkItemsByHabitatWithClient(getDb(), HABITAT_ID)).toEqual([]);
  });
});
