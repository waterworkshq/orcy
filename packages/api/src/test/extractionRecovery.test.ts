/**
 * Learning Loop boot recovery — integration tests.
 *
 * Proves:
 *   1. Stale running attempts with expired leases are marked failed.
 *   2. Stale attempts without committed findings get a child attempt.
 *   3. Stale attempts WITH committed findings get work-item repair (no re-run).
 *   4. Work items whose finalization failed (running status + terminal attempt
 *      with findings) are reconciled.
 *   5. Fresh DB → empty summary.
 *
 * Each test injects a specific failure condition and proves the recovery
 * handles it correctly.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDb, initDb, initTestDb } from "../db/index.js";
import { v4 as uuid } from "uuid";
import { columns, extractionAttempts, extractionWorkItems, habitats, missions, taskEvents, tasks } from "../db/schema/index.js";
import { eq, sql } from "drizzle-orm";
import {
  createAttemptWithClient,
  getLatestAttemptWithClient,
  terminalizeAttemptWithClient,
} from "../repositories/extraction/attempts.js";
import {
  getFindingsByHabitatWithClient,
  persistCandidateWithClient,
  type CitationInput,
} from "../repositories/extraction/findings.js";
import {
  createPolicyWithClient,
  getPoliciesByHabitatWithClient,
  updatePolicyWithClient,
} from "../repositories/extraction/policies.js";
import { getWorkItemByIdWithClient, reserveWorkItemWithClient } from "../repositories/extraction/workItems.js";
import { getAdapter } from "../services/extractionSourceCatalog/index.js";
import * as extractors from "../services/extractionExtractors.js";
import { runExtractionReconciliationPass } from "../services/extractionRecovery.js";
import { onExtractionRunCompleted, runExtraction } from "../services/extractionRunLifecycle.js";

const ENV_FLAG = "ORCY_LEARNING_LOOP_ENABLED";
let savedEnvFlag: string | undefined;
import { BUILTIN_EXTRACTOR_KEY, BUILTIN_EXTRACTOR_VERSION } from "../services/extractionExtractors.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function setupHabitat(db: ReturnType<typeof getDb>, id = "hab-A"): void {
  db.insert(habitats).values({ id, name: id }).run();
}

function setupPolicy(db: ReturnType<typeof getDb>) {
  const { policy } = createPolicyWithClient(db, {
    habitatId: "hab-A",
    extractorKey: BUILTIN_EXTRACTOR_KEY,
    sourceTypes: ["task_lifecycle_audit"],
    schedule: "0 */5 * * *",
    windowSeconds: 3600,
    lookbackSeconds: 86400,
    createdByType: "human",
  });
  return updatePolicyWithClient(db, { policyId: policy.id, expectedVersion: 1, enabled: true }).policy;
}

function makeWorkItem(
  db: ReturnType<typeof getDb>,
  overrides: Record<string, unknown> = {},
) {
  const policy = getPoliciesByHabitatWithClient(db, "hab-A")[0]!;
  const result = reserveWorkItemWithClient(db, {
    habitatId: "hab-A",
    policyId: policy.id,
    extractorKey: BUILTIN_EXTRACTOR_KEY,
    extractorVersion: BUILTIN_EXTRACTOR_VERSION,
    policyVersion: policy.version,
    windowFrom: "2026-06-01T00:00:00Z",
    windowTo: "2026-06-02T00:00:00Z",
    sourceBoundaryTokens: {},
    logicalWorkKey: `lwkey-${uuid()}`,
    deliveryMode: "scheduled",
    policySnapshot: {
      schedule: "0 */5 * * *",
      windowSeconds: 3600,
      lookbackSeconds: 86400,
      sourceTypes: ["task_lifecycle_audit"],
      minConfidence: null,
      minSampleSize: null,
    },
    ...overrides,
  });
  if (result.outcome !== "created") throw new Error("Work item creation failed");
  return result.workItem;
}

function makeRunningAttempt(
  db: ReturnType<typeof getDb>,
  workItemId: string,
  overrides: Record<string, unknown> = {},
) {
  const result = createAttemptWithClient(db, {
    workItemId,
    deliveryMode: "scheduled",
    leaseOwner: "owner-1",
    leaseGeneration: 1,
    leaseExpiresAt: "2026-12-31T23:59:59Z",
    ...overrides,
  });
  if (result.outcome !== "created") throw new Error("Attempt creation failed");
  return result.attempt;
}

function makeCitation(overrides: Partial<CitationInput> = {}): CitationInput {
  return {
    id: uuid(),
    sourceType: "task_lifecycle_audit",
    sourceId: `task_event:${uuid()}`,
    sourceVersion: "v1",
    role: "supporting",
    visibilityClass: "habitat_member",
    ...overrides,
  };
}

function expectReconciliationToMakeNoWrites(db: ReturnType<typeof getDb>): void {
  const before = db.get<{ count: number }>(sql`SELECT total_changes() AS count`)!;
  expect(runExtractionReconciliationPass()).toMatchObject({
    runningWorkItems: 0, childAttemptsCreated: 0, repairedWorkItems: 0,
  });
  expect(db.get(sql`SELECT total_changes() AS count`)).toEqual(before);
}

function seedTaskEvidence(db: ReturnType<typeof getDb>) {
  db.insert(columns).values({ id: "col-A", habitatId: "hab-A", name: "Todo", order: 0 }).run();
  db.insert(missions).values({ id: "mis-A", habitatId: "hab-A", columnId: "col-A", title: "Mission", createdBy: "test" }).run();
  db.insert(tasks).values({ id: "task-A", missionId: "mis-A", title: "Task", createdBy: "test" }).run();
  for (const hour of [3, 4, 5]) addTaskEvent(db, hour);
}

function addTaskEvent(db: ReturnType<typeof getDb>, hour: number) {
  db.insert(taskEvents).values({
    id: `event-${hour}`, taskId: "task-A", action: "created", actorType: "human", actorId: "test",
    timestamp: `2020-01-01T0${hour}:00:00.000Z`,
  }).run();
}

function interruptOriginalRun(input: Parameters<typeof runExtraction>[0]) {
  const db = getDb();
  // Keep the real work and running attempt. These fixtures reach finalization
  // with no candidate writes before the interrupted attempt UPDATE.
  const interruption = new Error("original interrupted");
  const write = vi.spyOn(db, "update").mockImplementationOnce(() => { throw interruption; });
  expect(() => runExtraction(input)).toThrow(expect.objectContaining({ cause: interruption }));
  write.mockRestore();
  const [work] = db.select().from(extractionWorkItems).all();
  expect(getLatestAttemptWithClient(db, work!.id)?.status).toBe("running");
  return work!;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Learning Loop boot recovery", () => {
  beforeEach(async () => {
    savedEnvFlag = process.env[ENV_FLAG];
    process.env[ENV_FLAG] = "true";
    await initTestDb();
    const db = getDb();
    setupHabitat(db);
    setupPolicy(db);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (savedEnvFlag === undefined) delete process.env[ENV_FLAG];
    else process.env[ENV_FLAG] = savedEnvFlag;
    closeDb();
  });

  // -------------------------------------------------------------------------
  // 1. Fresh DB → empty summary
  // -------------------------------------------------------------------------

  it("returns empty summary on a fresh DB with no stale attempts", () => {
    const summary = runExtractionReconciliationPass();

    expect(summary.staleAttempts).toBe(0);
    expect(summary.failedAttempts).toBe(0);
    expect(summary.childAttemptsCreated).toBe(0);
    expect(summary.runningWorkItems).toBe(0);
    expect(summary.repairedWorkItems).toBe(0);
  });

  it.each(["scheduled", "manual"] as const)(
    "retries the same %s work after an interrupted first insert and database reopen",
    async (deliveryMode) => {
      const dir = mkdtempSync(join(tmpdir(), "orcy-extraction-first-attempt-"));
      const path = join(dir, "recovery.sqlite");
      closeDb();
      try {
        await initDb(path);
        const db = getDb();
        setupHabitat(db);
        const policy = setupPolicy(db);
        const input = {
          habitatId: policy.habitatId, policy, deliveryMode, actorId: "test",
          actorType: deliveryMode === "scheduled" ? "system" as const : "human" as const,
          now: "2026-06-01T00:00:00.000Z",
        };
        db.run(sql`CREATE TRIGGER interrupt_first_attempt BEFORE INSERT ON extraction_attempts
          BEGIN SELECT RAISE(ABORT, 'first attempt interrupted'); END`);
        let failed: unknown;
        try {
          runExtraction(input);
        } catch (err) {
          failed = err;
        }
        // The trigger's text stays on the cause; the details keep only stable fields.
        expect(failed).toMatchObject({
          cause: { message: "first attempt interrupted" },
          details: { causeCode: "SQLITE_CONSTRAINT_TRIGGER" },
        });
        expect(failed).not.toHaveProperty("details.causeMessage");
        closeDb();

        await initDb(path);
        const reopened = getDb();
        const interruptedWork = reopened.select().from(extractionWorkItems).all();
        expect(reopened.select().from(extractionAttempts).all()).toEqual([]);
        reopened.run(sql`DROP TRIGGER interrupt_first_attempt`);

        // A distinct window works on the same policy even on the broken base.
        const healthy = runExtraction({ ...input, now: "2026-06-02T00:00:00.000Z" });
        expect(healthy.kind).toBe("executed");

        const retry = runExtraction(input);
        expect(retry).toMatchObject({
          kind: "executed",
          attempt: { attemptNo: 1, parentAttemptId: null, leaseGeneration: 1 },
        });
        expect(interruptedWork).toEqual([]);
        expect(runExtraction(input)).toMatchObject({
          kind: "deduplicated",
          attempt: { id: "attempt" in retry ? retry.attempt?.id : undefined },
        });
        expect(reopened.select().from(extractionWorkItems).all()).toHaveLength(2);
        expect(reopened.select().from(extractionAttempts).all()).toHaveLength(2);
      } finally {
        closeDb();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("resumes after the stale failure commits and the database is reopened", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orcy-extraction-restart-"));
    const path = join(dir, "recovery.sqlite");
    closeDb();
    try {
      await initDb(path);
      const db = getDb();
      setupHabitat(db);
      setupPolicy(db);
      const work = makeWorkItem(db);
      const parent = makeRunningAttempt(db, work.id, { leaseExpiresAt: "2020-01-01T00:00:00Z" });

      // Interrupt the pass at SELECT changes(), immediately after the failure UPDATE commits.
      vi.spyOn(db, "get").mockImplementationOnce(() => { throw new Error("interrupted after failure write"); });
      expect(() => runExtractionReconciliationPass()).toThrow("interrupted after failure write");
      expect(getLatestAttemptWithClient(db, work.id)).toMatchObject({ id: parent.id, status: "failed" });
      closeDb();

      await initDb(path);
      expect(runExtractionReconciliationPass()).toMatchObject({ staleAttempts: 0, childAttemptsCreated: 1 });
      expect(getLatestAttemptWithClient(getDb(), work.id)).toMatchObject({
        parentAttemptId: parent.id, attemptNo: 2, leaseGeneration: 2, status: "partial",
      });
      closeDb();

      await initDb(path);
      expect(runExtractionReconciliationPass().childAttemptsCreated).toBe(0);
      expect(getLatestAttemptWithClient(getDb(), work.id)?.attemptNo).toBe(2);
    } finally {
      closeDb();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replays a pending manual dry run using only its frozen inputs", () => {
    const db = getDb();
    seedTaskEvidence(db);
    const work = makeWorkItem(db, {
      deliveryMode: "manual",
      windowFrom: "2019-12-31T08:00:00.000Z",
      windowTo: "2020-01-01T08:00:00.000Z",
      sourceBoundaryTokens: { task_lifecycle_audit: "2020-01-01T05:00:00.000Z" },
    });
    const config = { detector: { mode: "original" } };
    db.update(extractionWorkItems).set({ policySnapshot: { ...work.policySnapshot, config, dryRun: true } })
      .where(eq(extractionWorkItems.id, work.id)).run();
    addTaskEvent(db, 6);
    expect(updatePolicyWithClient(db, {
      policyId: work.policyId!, expectedVersion: work.policyVersion,
      sourceTypes: ["mission_lifecycle_audit"], config: { detector: { mode: "edited" } },
    }).outcome).toBe("updated");

    const adapter = getAdapter("task_lifecycle_audit");
    const capture = vi.spyOn(adapter, "captureBoundary");
    const extract = vi.spyOn(extractors, "runBuiltinExtractor");
    runExtractionReconciliationPass();

    expect(capture).not.toHaveBeenCalled();
    expect(extract).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ policyConfig: config }));
    expect(getLatestAttemptWithClient(db, work.id)).toMatchObject({
      deliveryMode: "boot_recovery", attemptNo: 1, parentAttemptId: null, leaseGeneration: 1,
      candidateCount: 1, persistedCount: 0,
      sourceSnapshot: [expect.objectContaining({ sourceType: "task_lifecycle_audit", observationCount: 3 })],
    });
    expect(getFindingsByHabitatWithClient(db, work.habitatId)).toHaveLength(0);
  });

  it.each(["scheduled", "manual"] as const)(
    "records one admission failure for a legacy %s reservation with unknown intent",
    (deliveryMode) => {
      const db = getDb();
      const work = makeWorkItem(db, { deliveryMode });
      const adapter = getAdapter("task_lifecycle_audit");
      const capture = vi.spyOn(adapter, "captureBoundary");
      const collect = vi.spyOn(adapter, "collect");
      const extract = vi.spyOn(extractors, "runBuiltinExtractor");
      const complete = vi.fn();
      const unsubscribe = onExtractionRunCompleted(complete);
      try {
        expect(runExtractionReconciliationPass().unreplayableRecoveries).toBe(1);
        expect(runExtractionReconciliationPass().unreplayableRecoveries).toBe(0);
        const attempt = getLatestAttemptWithClient(db, work.id);
        expect(attempt).toMatchObject({
          status: "failed", attemptNo: 1, parentAttemptId: null, leaseGeneration: 1,
          candidateCount: 0, persistedCount: 0, deduplicatedCount: 0, sourceSnapshot: [],
          error: expect.stringMatching(/admission.*fresh rerun/i),
        });
        expect(getWorkItemByIdWithClient(db, work.id)).toMatchObject({
          status: "failed", completedByAttemptId: attempt?.id, policySnapshot: work.policySnapshot,
        });
        expect(capture).not.toHaveBeenCalled();
        expect(collect).not.toHaveBeenCalled();
        expect(extract).not.toHaveBeenCalled();
        expect(complete).not.toHaveBeenCalled();
        expect(getFindingsByHabitatWithClient(db, work.habitatId)).toHaveLength(0);
      } finally {
        unsubscribe();
      }
    },
  );

  // -------------------------------------------------------------------------
  // 2. Stale running attempt → marked failed + child attempt created
  // -------------------------------------------------------------------------

  it("marks a stale running attempt as failed and resumes via runExtraction", () => {
    const db = getDb();
    const workItem = makeWorkItem(db);
    const attempt = makeRunningAttempt(db, workItem.id, {
      leaseExpiresAt: "2020-01-01T00:00:00Z", // Expired long ago.
    });

    const summary = runExtractionReconciliationPass();

    expect(summary.staleAttempts).toBe(1);
    expect(summary.failedAttempts).toBe(1);
    expect(summary.childAttemptsCreated).toBe(1);

    // Verify the original attempt is now failed.
    const reloaded = db
      .select()
      .from(extractionAttempts)
      .where(eq(extractionAttempts.id, attempt.id))
      .all()[0];
    expect(reloaded?.status).toBe("failed");
    expect(reloaded?.error).toContain("lease_expired");

    // B7 fix: Verify a child attempt was created through runExtraction
    // (not an inert running child — the canonical lifecycle actually executed).
    const latest = getLatestAttemptWithClient(db, workItem.id);
    expect(latest).toBeTruthy();
    expect(latest!.id).not.toBe(attempt.id);
    expect(latest!.parentAttemptId).toBe(attempt.id);
    expect(latest!.deliveryMode).toBe("boot_recovery");
    // The child must be terminal (not inert/running).
    expect(["succeeded", "partial", "failed", "skipped"]).toContain(latest!.status);
  });

  it("rejects a duplicate claimant that selected the same parent before the child was reserved", () => {
    const db = getDb();
    const work = makeWorkItem(db);
    const parent = makeRunningAttempt(db, work.id, { leaseExpiresAt: "2020-01-01T00:00:00Z" });
    vi.spyOn(db, "get").mockImplementationOnce(() => { throw new Error("interrupted after failure write"); });
    expect(() => runExtractionReconciliationPass()).toThrow("interrupted after failure write");

    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce((callback, config) => {
      const update = vi.spyOn(db, "update").mockImplementationOnce(() => { throw new Error("child interrupted"); });
      expect(runExtractionReconciliationPass()).toMatchObject({ childAttemptsCreated: 1, failedRecoveries: 1 });
      update.mockRestore();
      expect(getWorkItemByIdWithClient(db, work.id)?.status).toBe("pending");
      return transaction(callback, config);
    });

    expect(runExtractionReconciliationPass()).toMatchObject({
      staleAttempts: 0, childAttemptsCreated: 0, deduplicatedRecoveries: 1, failedRecoveries: 0,
    });
    expect(getLatestAttemptWithClient(db, work.id)).toMatchObject({
      parentAttemptId: parent.id, attemptNo: 2, status: "running",
    });
  });

  it("rejects a claim if the work was settled after selection", () => {
    const db = getDb();
    const work = makeWorkItem(db);
    const parent = makeRunningAttempt(db, work.id, { leaseExpiresAt: "2020-01-01T00:00:00Z" });
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce((callback, config) => {
      db.update(extractionWorkItems).set({ status: "skipped", completedByAttemptId: parent.id })
        .where(eq(extractionWorkItems.id, work.id)).run();
      return transaction(callback, config);
    });

    expect(runExtractionReconciliationPass().childAttemptsCreated).toBe(0);
    expect(getLatestAttemptWithClient(db, work.id)).toMatchObject({ id: parent.id, attemptNo: 1 });
    expect(getWorkItemByIdWithClient(db, work.id)?.status).toBe("skipped");
  });

  it("closes an expired attempt on settled work without creating a child", () => {
    const db = getDb();
    const work = makeWorkItem(db);
    const parent = makeRunningAttempt(db, work.id, { leaseExpiresAt: "2020-01-01T00:00:00Z" });
    db.update(extractionWorkItems).set({ status: "succeeded", completedByAttemptId: parent.id })
      .where(eq(extractionWorkItems.id, work.id)).run();

    expect(runExtractionReconciliationPass()).toMatchObject({
      staleAttempts: 1, failedAttempts: 1, childAttemptsCreated: 0, repairedWorkItems: 0,
    });
    expect(getLatestAttemptWithClient(db, work.id)).toMatchObject({ id: parent.id, status: "failed" });
    expect(getWorkItemByIdWithClient(db, work.id)).toMatchObject({ status: "succeeded", completedByAttemptId: parent.id });
  });

  it.each(["confidence", "sample size"])("uses the frozen %s floor, sources, window, token and config", (floor) => {
    const db = getDb();
    seedTaskEvidence(db);
    const [initial] = getPoliciesByHabitatWithClient(db, "hab-A");
    const config = { detector: { mode: "original" } };
    const { policy } = updatePolicyWithClient(db, {
      policyId: initial!.id, expectedVersion: initial!.version,
      minConfidence: floor === "confidence" ? 0.9 : null,
      minSampleSize: floor === "sample size" ? 4 : null,
      config,
    });
    const work = interruptOriginalRun({
      habitatId: "hab-A", policy, deliveryMode: "scheduled", actorType: "system", actorId: "test",
      now: "2020-01-01T08:00:00.000Z",
    });
    addTaskEvent(db, 6); // Within the window, after the original source boundary.
    expect(updatePolicyWithClient(db, {
      policyId: policy.id, expectedVersion: policy.version,
      minConfidence: 0.5, minSampleSize: 1, lookbackSeconds: 3600,
      sourceTypes: ["mission_lifecycle_audit"], config: { detector: { mode: "edited" } },
    }).outcome).toBe("updated");

    const adapter = getAdapter("task_lifecycle_audit");
    const capture = vi.spyOn(adapter, "captureBoundary");
    const collect = vi.spyOn(adapter, "collect");
    const otherCollect = vi.spyOn(getAdapter("mission_lifecycle_audit"), "collect");
    const extract = vi.spyOn(extractors, "runBuiltinExtractor");
    expect(runExtractionReconciliationPass().childAttemptsCreated).toBe(1);
    expect(capture).not.toHaveBeenCalled();
    expect(otherCollect).not.toHaveBeenCalled();
    expect(collect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      windowFrom: "2019-12-31T08:00:00.000Z",
      windowTo: "2020-01-01T08:00:00.000Z",
      boundaryToken: expect.objectContaining({ highWaterMark: "2020-01-01T05:00:00.000Z" }),
    }));
    expect(extract).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ policyConfig: config }));
    expect(getLatestAttemptWithClient(db, work.id)).toMatchObject({
      candidateCount: 1, persistedCount: 0,
      sourceSnapshot: [expect.objectContaining({ sourceType: "task_lifecycle_audit", observationCount: 3 })],
    });
    expect(getFindingsByHabitatWithClient(db, "hab-A")).toHaveLength(0);
  });

  it("replays a manual dry-run without publishing a finding", () => {
    const db = getDb();
    seedTaskEvidence(db);
    const [policy] = getPoliciesByHabitatWithClient(db, "hab-A");
    const manual = { habitatId: "hab-A", policy: policy!, deliveryMode: "manual", actorType: "human", actorId: "test",
      now: "2020-01-01T08:00:00.000Z" } as const;
    const work = interruptOriginalRun({ ...manual, dryRun: true });
    expect(runExtractionReconciliationPass().childAttemptsCreated).toBe(1);
    expect(getLatestAttemptWithClient(db, work.id)).toMatchObject({ candidateCount: 1, persistedCount: 0 });
    expect(getFindingsByHabitatWithClient(db, "hab-A")).toHaveLength(0);

    // The same evidence passes validation and publishes in a permitted fresh rerun.
    expect(runExtraction({ ...manual, isFreshRerun: true, freshReason: "publication control" }))
      .toMatchObject({ kind: "executed", candidates: { validated: 1, persisted: 1 } });
  });

  it.each(["manual", "changed_config", "missing_policy", "invalid_window"])("fails closed on legacy work with %s", (reason) => {
    const db = getDb();
    const work = makeWorkItem(db, {
      ...(reason === "manual" ? { deliveryMode: "manual" } : {}),
      ...(reason === "missing_policy" ? { policyId: null } : {}),
      sourceBoundaryTokens: { task_lifecycle_audit: "2026-06-01T12:00:00Z" },
    });
    if (reason === "changed_config") {
      updatePolicyWithClient(db, { policyId: work.policyId!, expectedVersion: work.policyVersion, config: { revised: true } });
    }
    if (reason === "invalid_window") {
      db.update(extractionWorkItems).set({ policySnapshot: { ...work.policySnapshot, windowSeconds: 0 } })
        .where(eq(extractionWorkItems.id, work.id)).run();
    }
    const parent = makeRunningAttempt(db, work.id, { leaseExpiresAt: "2020-01-01T00:00:00Z" });
    const collect = vi.spyOn(getAdapter("task_lifecycle_audit"), "collect");
    expect(runExtractionReconciliationPass()).toMatchObject({
      childAttemptsCreated: 0, unreplayableRecoveries: 1, skippedRecoveries: 0,
    });
    expect(collect).not.toHaveBeenCalled();
    expect(getWorkItemByIdWithClient(db, work.id)).toMatchObject({ status: "failed", completedByAttemptId: parent.id });
  });

  it.each(["global", "policy", "policy at claim"])("reports a durable skip under the live %s kill switch", (killSwitch) => {
    const db = getDb();
    const work = makeWorkItem(db, { sourceBoundaryTokens: { task_lifecycle_audit: "2026-06-01T12:00:00Z" } });
    const parent = makeRunningAttempt(db, work.id, { leaseExpiresAt: "2020-01-01T00:00:00Z" });
    const disablePolicy = () => updatePolicyWithClient(db, {
      policyId: work.policyId!, expectedVersion: work.policyVersion, enabled: false,
    });
    if (killSwitch === "global") process.env[ENV_FLAG] = "false";
    else if (killSwitch === "policy") disablePolicy();
    else {
      const transaction = db.transaction.bind(db);
      vi.spyOn(db, "transaction").mockImplementationOnce((callback, config) => {
        disablePolicy();
        return transaction(callback, config);
      });
    }

    const adapter = getAdapter("task_lifecycle_audit");
    const capture = vi.spyOn(adapter, "captureBoundary");
    const collect = vi.spyOn(adapter, "collect");
    expect(runExtractionReconciliationPass()).toMatchObject({
      childAttemptsCreated: 0, skippedRecoveries: 1, unreplayableRecoveries: 0,
    });
    expect(capture).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
    expect(getFindingsByHabitatWithClient(db, "hab-A")).toHaveLength(0);
    expect(getWorkItemByIdWithClient(db, work.id)).toMatchObject({ status: "skipped", completedByAttemptId: parent.id });
    expect(getLatestAttemptWithClient(db, work.id)).toMatchObject({ id: parent.id, attemptNo: 1, status: "failed" });
  });

  // -------------------------------------------------------------------------
  // 3. Stale attempt WITH committed findings → work-item repair (no re-run)
  // -------------------------------------------------------------------------

  it("settles work as succeeded when a stale attempt had already committed its result", () => {
    const db = getDb();
    const workItem = makeWorkItem(db);
    const attempt = makeRunningAttempt(db, workItem.id, {
      leaseExpiresAt: "2020-01-01T00:00:00Z", // Expired.
    });

    // Persist a finding under this attempt (simulating crash-after-commit).
    const persistResult = persistCandidateWithClient(db, {
      attemptId: attempt.id,
      workItemId: workItem.id,
      leaseOwner: attempt.leaseOwner,
      leaseGeneration: attempt.leaseGeneration,
      habitatId: "hab-A",
      firstAttemptId: attempt.id,
      fingerprint: "fp-committed",
      evidenceDigest: "ed-committed",
      extractorKey: BUILTIN_EXTRACTOR_KEY,
      extractorVersion: BUILTIN_EXTRACTOR_VERSION,
      findingType: "lesson",
      subject: "Committed before crash",
      body: "This finding was committed but not finalized.",
      confidence: 0.8,
      sampleSize: 5,
      completeness: "complete",
      visibilityCeiling: "habitat_member",
      caveats: [],
      lineageRootId: uuid(),
      revision: 1,
      citations: [makeCitation()],
      scopeRefs: [],
    });
    expect(persistResult.outcome).toBe("created");

    const committedFindings = getFindingsByHabitatWithClient(db, "hab-A");
    expect(committedFindings).toHaveLength(1);
    expect(getLatestAttemptWithClient(db, workItem.id)?.persistedCount).toBe(0);

    // Interrupt the handoff with committed findings, then repair from the marker.
    vi.spyOn(db, "get").mockImplementationOnce(() => { throw new Error("interrupted after failure write"); });
    expect(() => runExtractionReconciliationPass()).toThrow("interrupted after failure write");

    expect(runExtractionReconciliationPass()).toMatchObject({
      staleAttempts: 0, failedAttempts: 0, childAttemptsCreated: 0, repairedWorkItems: 1,
    });
    expect(getWorkItemByIdWithClient(db, workItem.id)).toMatchObject({
      status: "succeeded", completedByAttemptId: attempt.id,
    });
    expect(getLatestAttemptWithClient(db, workItem.id)).toMatchObject({
      id: attempt.id, attemptNo: 1, status: "failed",
    });
    expect(getFindingsByHabitatWithClient(db, "hab-A")).toEqual(committedFindings);
    expectReconciliationToMakeNoWrites(db);
  });

  // -------------------------------------------------------------------------
  // 4. Work item in running status with terminal attempt → reconciled
  // -------------------------------------------------------------------------

  it.each(["succeeded", "partial", "skipped"] as const)(
    "copies the latest attempt's %s status to unsettled work", (status) => {
      const db = getDb();
      const workItem = makeWorkItem(db);
      const attempt = makeRunningAttempt(db, workItem.id);

      // Terminalize the attempt as succeeded, but leave the work item in running.
      const termResult = terminalizeAttemptWithClient(db, {
        attemptId: attempt.id,
        workItemId: workItem.id,
        leaseOwner: attempt.leaseOwner,
        leaseGeneration: attempt.leaseGeneration,
        status: "succeeded",
        candidateCount: 1,
        persistedCount: 1,
      });
      expect(termResult.outcome).toBe("terminalized");

      // The work item should still be in pending/running status.
      const wiBefore = db
        .select()
        .from(extractionWorkItems)
        .where(eq(extractionWorkItems.id, workItem.id))
        .all()[0];
      expect(wiBefore?.status).oneOf(["pending", "running"]);

      // Persist a finding so the work item has committed data.
      // (We need to create a second attempt since the first is terminalized.)
      const attempt2 = createAttemptWithClient(db, {
        workItemId: workItem.id,
        deliveryMode: "manual",
        leaseOwner: "owner-2",
        leaseGeneration: 2,
        leaseExpiresAt: "2026-12-31T23:59:59Z",
      });

      if (status !== "skipped") {
        expect(persistCandidateWithClient(db, {
          attemptId: attempt2.attempt.id,
          workItemId: workItem.id,
          leaseOwner: "owner-2",
          leaseGeneration: 2,
          habitatId: "hab-A",
          firstAttemptId: attempt2.attempt.id,
          fingerprint: "fp-recon",
          evidenceDigest: "ed-recon",
          extractorKey: BUILTIN_EXTRACTOR_KEY,
          extractorVersion: BUILTIN_EXTRACTOR_VERSION,
          findingType: "lesson",
          subject: "Reconciliation test",
          body: "Finding committed before work-item finalization.",
          confidence: 0.8,
          sampleSize: 5,
          completeness: "complete",
          visibilityCeiling: "habitat_member",
          caveats: [],
          lineageRootId: uuid(),
          revision: 1,
          citations: [makeCitation()],
          scopeRefs: [],
        }).outcome).toBe("created");
      }
      const committedFindings = getFindingsByHabitatWithClient(db, "hab-A");
      expect(committedFindings).toHaveLength(status === "skipped" ? 0 : 1);

      expect(terminalizeAttemptWithClient(db, {
        attemptId: attempt2.attempt.id,
        workItemId: workItem.id,
        leaseOwner: "owner-2",
        leaseGeneration: 2,
        status,
        candidateCount: status === "partial" ? 2 : committedFindings.length,
        persistedCount: committedFindings.length,
      }).outcome).toBe("terminalized");

      expect(runExtractionReconciliationPass()).toMatchObject({
        childAttemptsCreated: 0, repairedWorkItems: 1,
      });
      expect(getWorkItemByIdWithClient(db, workItem.id)).toMatchObject({
        status, completedByAttemptId: attempt2.attempt.id,
      });
      expect(getLatestAttemptWithClient(db, workItem.id)).toMatchObject({
        id: attempt2.attempt.id, attemptNo: 2, status,
      });
      expect(getFindingsByHabitatWithClient(db, "hab-A")).toEqual(committedFindings);
      expectReconciliationToMakeNoWrites(db);
    },
  );

  // -------------------------------------------------------------------------
  // 5. Non-stale running attempt is NOT touched
  // -------------------------------------------------------------------------

  it("does not touch a running attempt whose lease is still valid", () => {
    const db = getDb();
    const workItem = makeWorkItem(db);
    makeRunningAttempt(db, workItem.id, {
      leaseExpiresAt: "2099-12-31T23:59:59Z", // Far future.
    });

    const summary = runExtractionReconciliationPass();

    expect(summary.staleAttempts).toBe(0);
    expect(summary.failedAttempts).toBe(0);
  });
});
