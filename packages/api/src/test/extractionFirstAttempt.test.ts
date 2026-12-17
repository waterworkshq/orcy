import { fork, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LearningLoopPolicyRow } from "@orcy/shared";
import Database from "better-sqlite3";
import { eq, sql } from "drizzle-orm";
import Fastify from "fastify";
import { validatorCompiler } from "fastify-type-provider-zod";
import jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, initDb } from "../db/index.js";
import {
  columns, extractedFindings, extractionAttempts, extractionWorkItems, habitats,
  learningLoopPolicies, missions, taskEvents, tasks, users,
} from "../db/schema/index.js";
import { registerErrorHandler } from "../errors/plugin.js";
import { logger } from "../lib/logger.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { createAttemptWithClient } from "../repositories/extraction/attempts.js";
import { createPolicyWithClient, updatePolicyWithClient } from "../repositories/extraction/policies.js";
import { reserveWorkItemWithClient } from "../repositories/extraction/workItems.js";
import { extractionRoutes } from "../routes/extraction.js";
import { BUILTIN_EXTRACTOR_KEY, BUILTIN_EXTRACTOR_VERSION } from "../services/extractionExtractors.js";
import {
  runExtractionReconciliationPass,
  startDeferredExtractionRecovery,
  type ExtractionRecoverySummary,
} from "../services/extractionRecovery.js";
import { computeLogicalWorkKey, runExtraction, type ExtractionRunDisposition } from "../services/extractionRunLifecycle.js";
import { runExtractionScan } from "../services/extractionScheduler.js";
import { getAdapter } from "../services/extractionSourceCatalog/index.js";

const NOW = "2026-06-01T00:00:00.000Z";
const FLAG = "ORCY_LEARNING_LOOP_ENABLED";
const WORKER = join(import.meta.dirname, "fixtures", "extraction-first-attempt-worker.ts");

type WorkerResult = ExtractionRecoverySummary | ExtractionRunDisposition;
type WorkerMessage = { type: "ready" | "contending" | "result"; result?: WorkerResult } |
  { type: "error"; message: string };

function receive(child: ChildProcess, type: WorkerMessage["type"]): Promise<WorkerMessage> {
  return new Promise((resolve, reject) => {
    function cleanup() {
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
    }
    function onMessage(message: WorkerMessage) {
      if (message.type === "error") onError(new Error(message.message));
      else if (message.type === type) {
        cleanup();
        resolve(message);
      }
    }
    function onExit(code: number | null, signal: string | null) {
      onError(new Error(`Contender exited before ${type} (code ${code}, signal ${signal})`));
    }
    function onError(error: Error) {
      cleanup();
      reject(error);
    }
    child.on("message", onMessage);
    child.on("exit", onExit);
    child.on("error", onError);
  });
}

async function compete(path: string, policyId: string, modes: [string, string]) {
  const lock = new Database(path);
  const contenders = modes.map((mode) => fork(WORKER, [path, policyId, mode, NOW], {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  }));
  try {
    expect(contenders[0]!.pid).not.toBe(contenders[1]!.pid);
    await Promise.all(contenders.map((child) => receive(child, "ready")));
    lock.exec("BEGIN IMMEDIATE");
    const waits = contenders.map((child) => {
      const contending = receive(child, "contending");
      const result = receive(child, "result");
      child.send("start");
      return { contending, result };
    });
    const results = Promise.all(waits.map(({ result }) => result));
    // Attach both waits immediately so worker failure rejects either phase.
    const release = Promise.all(waits.map(({ contending }) => contending))
      .then(() => lock.exec("COMMIT"));
    const [, completed] = await Promise.all([release, results]);
    return completed.map((message) => "result" in message ? message.result : undefined);
  } finally {
    lock.close();
    for (const child of contenders) child.kill();
  }
}

function reserveOrphan(
  policy: LearningLoopPolicyRow,
  intent: "publish" | "dry_run" | "unknown" | "invalid",
  windowTo = NOW,
) {
  const { habitatId, extractorKey, sourceTypes } = policy;
  const window = {
    windowFrom: new Date(Date.parse(windowTo) - policy.lookbackSeconds * 1000).toISOString(),
    windowTo,
  };
  const sourceType = "task_lifecycle_audit";
  const token = getAdapter(sourceType).captureBoundary({ habitatId, ...window });
  const envelope = {
    habitatId, extractorKey, ...window, extractorVersion: BUILTIN_EXTRACTOR_VERSION,
    policyVersion: policy.version, sourceBoundaryTokens: { [sourceType]: token.highWaterMark },
    rerunGeneration: 0,
  };
  const policySnapshot = {
    schedule: policy.schedule,
    windowSeconds: intent === "invalid" ? -1 : policy.windowSeconds,
    lookbackSeconds: policy.lookbackSeconds,
    sourceTypes,
    minConfidence: policy.minConfidence,
    minSampleSize: policy.minSampleSize,
    ...(intent === "unknown" ? {} : { config: policy.config, dryRun: intent === "dry_run" }),
  };
  const reservation = reserveWorkItemWithClient(getDb(), {
    ...envelope, policyId: policy.id, deliveryMode: "scheduled", policySnapshot,
    logicalWorkKey: computeLogicalWorkKey({ ...envelope, sourceTypes }),
  });
  expect(reservation.outcome).toBe("created");
  return reservation.workItem;
}

async function openHumanRoutes(policy: LearningLoopPolicyRow) {
  const app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  await registerErrorHandler(app);
  await app.register(extractionRoutes, { prefix: "/api" });
  const [admin] = getDb().select().from(users).all();
  const token = jwt.sign({ sub: admin!.id, username: admin!.username, role: "admin" }, getJwtSecret(), { issuer: "orcy" });
  const prefix = `/api/habitats/${policy.habitatId}/extraction`;
  return { app, prefix, headers: { authorization: `Bearer ${token}` } };
}

describe("ordinary extraction first-attempt admission on file-backed SQLite", () => {
  let dir: string;
  let path: string;
  let policy: LearningLoopPolicyRow;

  beforeEach(async () => {
    vi.stubEnv(FLAG, "true");
    dir = mkdtempSync(join(tmpdir(), "orcy-first-attempt-"));
    path = join(dir, "learning.sqlite");
    await initDb(path);
    const db = getDb();
    db.insert(habitats).values({ id: "habitat", name: "First attempt" }).run();
    const created = createPolicyWithClient(db, {
      habitatId: "habitat", extractorKey: BUILTIN_EXTRACTOR_KEY, sourceTypes: ["task_lifecycle_audit"],
      schedule: "*/5 * * * *", windowSeconds: 3600, lookbackSeconds: 86400, createdByType: "human",
    });
    policy = updatePolicyWithClient(db, { policyId: created.policy.id, expectedVersion: 1, enabled: true }).policy;
  });

  afterEach(() => {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("admits only one first attempt across independent scheduled and manual writers", async () => {
    const work = reserveOrphan(policy, "publish");
    closeDb();
    const results = await compete(path, policy.id, ["scheduled", "manual"]);
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "executed", workItem: expect.objectContaining({ id: work.id }) }),
      expect.objectContaining({ kind: "deduplicated", workItem: expect.objectContaining({ id: work.id }) }),
    ]));
    await initDb(path);
    expect(getDb().select().from(extractionAttempts).all()).toEqual([
      expect.objectContaining({ workItemId: work.id, attemptNo: 1, parentAttemptId: null, leaseGeneration: 1 }),
    ]);
  }, 15_000);

  it("records exactly one terminal diagnostic across independent boot contenders", async () => {
    const work = reserveOrphan(policy, "unknown");
    closeDb();
    const results = await compete(path, policy.id, ["boot", "boot"]);
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ unreplayableRecoveries: 1, firstAttemptsRecovered: 0 }),
      expect.objectContaining({ unreplayableRecoveries: 0, deduplicatedRecoveries: 1 }),
    ]));
    await initDb(path);
    const attempts = getDb().select().from(extractionAttempts).all();
    expect(attempts).toEqual([expect.objectContaining({
      workItemId: work.id, status: "failed", attemptNo: 1, parentAttemptId: null, leaseGeneration: 1,
      startedAt: expect.any(String), completedAt: expect.any(String),
      candidateCount: 0, persistedCount: 0, deduplicatedCount: 0, sourceSnapshot: [],
    })]);
    expect(getDb().select().from(extractionWorkItems).all()).toEqual([
      expect.objectContaining({ id: work.id, status: "failed", completedByAttemptId: attempts[0]!.id }),
    ]);
  }, 15_000);

  it("records the unavailable original policy after SQLite deletes it", async () => {
    const work = reserveOrphan(policy, "publish");
    getDb().delete(learningLoopPolicies).where(eq(learningLoopPolicies.id, policy.id)).run();
    closeDb();
    await initDb(path);
    const db = getDb();
    const adapter = getAdapter("task_lifecycle_audit");
    const capture = vi.spyOn(adapter, "captureBoundary");
    const collect = vi.spyOn(adapter, "collect");
    try {
      expect(runExtractionReconciliationPass()).toMatchObject({
        firstAttemptsRecovered: 0, unreplayableRecoveries: 1,
      });
      const [diagnostic] = db.select().from(extractionAttempts).all();
      expect(diagnostic).toMatchObject({
        workItemId: work.id, status: "failed", attemptNo: 1, parentAttemptId: null,
        candidateCount: 0, persistedCount: 0, deduplicatedCount: 0, sourceSnapshot: [],
        error: expect.stringMatching(/original policy is unavailable.*authorized human.*enabled replacement policy/i),
      });
      expect(db.select().from(extractionWorkItems).all()).toEqual([
        expect.objectContaining({ id: work.id, policyId: null, status: "failed", completedByAttemptId: diagnostic?.id }),
      ]);
      expect(capture).not.toHaveBeenCalled();
      expect(collect).not.toHaveBeenCalled();
      expect(db.select().from(extractedFindings).all()).toEqual([]);
      expect(runExtractionReconciliationPass().unreplayableRecoveries).toBe(0);
    } finally {
      capture.mockRestore();
      collect.mockRestore();
    }
  });

  it("bounds orphan admission per boot and leaves later work retryable without bounding stale parents", async () => {
    const db = getDb();
    const backlog = Array.from({ length: 24 }, (_, i) => reserveOrphan(
      policy, i % 3 === 0 ? "unknown" : "publish",
      new Date(Date.parse(NOW) + i * 1000).toISOString(),
    ));
    const parentWork = reserveOrphan(policy, "publish", "2026-06-02T00:00:00.000Z");
    const { attempt: parent } = createAttemptWithClient(db, {
      workItemId: parentWork.id, deliveryMode: "scheduled", leaseOwner: "expired-fixture",
      leaseGeneration: 1, leaseExpiresAt: "2020-01-01T00:00:00.000Z",
    });
    const legacyFresh = reserveOrphan(policy, "publish", "2026-06-03T00:00:00.000Z");
    db.update(extractionWorkItems).set({ rerunGeneration: 1, freshReason: "Legacy fresh request" })
      .where(eq(extractionWorkItems.id, legacyFresh.id)).run();

    const restart = async () => {
      closeDb();
      await initDb(path);
      return runExtractionReconciliationPass();
    };
    const first = await restart();
    expect(first).toMatchObject({ firstAttemptsDeferred: 16, childAttemptsCreated: 1 });
    expect(first.firstAttemptsRecovered + first.unreplayableRecoveries).toBe(8);
    expect(first.firstAttemptsRecovered).toBeGreaterThan(0);
    expect(first.unreplayableRecoveries).toBeGreaterThan(0);
    const firstAttempts = getDb().select().from(extractionAttempts).all();
    expect(firstAttempts).toHaveLength(10);
    expect(firstAttempts).toContainEqual(expect.objectContaining({ workItemId: parentWork.id, parentAttemptId: parent.id }));
    const deferred = backlog.find((work) => work.policySnapshot.dryRun === false &&
      !firstAttempts.some((attempt) => attempt.workItemId === work.id))!;
    expect(runExtraction({
      habitatId: policy.habitatId, policy, deliveryMode: "manual", actorType: "human", actorId: "operator",
      now: deferred.windowTo,
    })).toMatchObject({ kind: "executed", workItem: { id: deferred.id }, attempt: { attemptNo: 1, parentAttemptId: null } });

    expect(await restart()).toMatchObject({ firstAttemptsDeferred: 7, childAttemptsCreated: 0 });
    expect(await restart()).toMatchObject({ firstAttemptsDeferred: 0, childAttemptsCreated: 0 });
    const done = getDb().select().from(extractionAttempts).all();
    expect(done).toHaveLength(26);
    expect(done.filter((attempt) => attempt.error?.startsWith("Extraction admission failed"))).toHaveLength(8);
    expect(done.some((attempt) => attempt.workItemId === legacyFresh.id)).toBe(false);
    expect(getDb().select().from(extractionWorkItems).where(eq(extractionWorkItems.id, legacyFresh.id)).get())
      .toMatchObject({ status: "pending", rerunGeneration: 1, freshReason: "Legacy fresh request" });
    expect(await restart()).toMatchObject({
      firstAttemptsDeferred: 0, firstAttemptsRecovered: 0, unreplayableRecoveries: 0, childAttemptsCreated: 0,
    });
    expect(getDb().select().from(extractionAttempts).all()).toEqual(done);
  });

  it("paces the startup backlog through contention and a live disable, then cancels remaining work on stop", async () => {
    const db = getDb();
    for (let i = 0; i < 12; i++) {
      reserveOrphan(policy, "publish", new Date(Date.parse(NOW) + i * 1000).toISOString());
    }
    const deferred: string[] = [];
    expect(runExtractionReconciliationPass((id) => deferred.push(id))).toMatchObject({
      firstAttemptsRecovered: 8, firstAttemptsDeferred: 4,
    });
    expect(deferred).toHaveLength(4);
    const [contended, disabled, recovered, cancelled] = deferred;
    const later = reserveOrphan(policy, "publish", "2026-06-04T00:00:00.000Z");
    const attempts = () => getDb().select().from(extractionAttempts).all();
    const timeout = db.get<{ timeout: number }>(sql`PRAGMA busy_timeout`)!.timeout;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const writer = new Database(path);
    const stop = startDeferredExtractionRecovery(deferred);
    try {
      expect(attempts()).toHaveLength(8);
      writer.exec("BEGIN IMMEDIATE");
      vi.advanceTimersToNextTimer();
      expect(attempts()).toHaveLength(8);
      expect(db.get<{ timeout: number }>(sql`PRAGMA busy_timeout`)?.timeout).toBe(timeout);
      writer.exec("COMMIT");

      const disabledPolicy = updatePolicyWithClient(db, {
        policyId: policy.id, expectedVersion: policy.version, enabled: false,
      }).policy;
      vi.advanceTimersToNextTimer();
      expect(attempts()).toHaveLength(8);
      updatePolicyWithClient(db, { policyId: policy.id, expectedVersion: disabledPolicy.version, enabled: true });

      vi.advanceTimersToNextTimer();
      const beforeStop = attempts();
      expect(beforeStop).toHaveLength(9);
      expect(beforeStop).toContainEqual(expect.objectContaining({
        workItemId: recovered, attemptNo: 1, status: "succeeded",
      }));
      const untouched = [contended, disabled, cancelled, later.id];
      expect(beforeStop.filter((attempt) => untouched.includes(attempt.workItemId))).toEqual([]);
      stop?.();
      closeDb();
      expect(vi.getTimerCount()).toBe(0);
      vi.runAllTimers();
      vi.useRealTimers();

      await initDb(path);
      expect(attempts()).toEqual(beforeStop);
      expect(runExtractionReconciliationPass()).toMatchObject({
        firstAttemptsRecovered: 4, firstAttemptsDeferred: 0,
      });
      expect(attempts()).toHaveLength(13);
      expect(attempts().every((attempt) => attempt.attemptNo === 1)).toBe(true);
    } finally {
      stop?.();
      writer.close();
    }
  });

  it.each([
    { commits: 0, recurrence: false, interruption: "busy" },
    { commits: 1, recurrence: false, interruption: "busy" },
    { commits: 1, recurrence: true, interruption: "busy" },
    { commits: 0, recurrence: false, interruption: "progress fence" },
    { commits: 1, recurrence: false, interruption: "terminalization after validation" },
    { commits: 2, recurrence: false, interruption: "terminalization after all writes" },
  ])("accounts for $commits committed deferred findings on $interruption (recurrence: $recurrence)", async ({
    commits, recurrence, interruption,
  }) => {
    const db = getDb();
    db.insert(columns).values({ id: "column", habitatId: policy.habitatId, name: "Todo", order: 0 }).run();
    db.insert(missions).values({
      id: "mission", habitatId: policy.habitatId, columnId: "column", title: "Mission", createdBy: "fixture",
    }).run();
    db.insert(tasks).values({ id: "task", missionId: "mission", title: "Task", createdBy: "fixture" }).run();
    // Five events emit a lesson and a convention, with different identities.
    for (const hour of [17, 18, 19, 20, 21]) {
      db.insert(taskEvents).values({
        id: `event-${hour}`, taskId: "task", action: "created", actorType: "human", actorId: "fixture",
        timestamp: `2026-05-31T${hour}:00:00.000Z`,
      }).run();
    }
    const runAt = (now: string) => runExtraction({
      habitatId: policy.habitatId, policy, deliveryMode: "manual", actorType: "human", actorId: "fixture", now,
    });
    if (recurrence) {
      expect(runAt("2026-05-31T23:59:59.000Z")).toMatchObject({ kind: "executed", candidates: { persisted: 2 } });
    }
    const busy = interruption === "busy";
    const rejectedByValidator = interruption === "terminalization after validation";
    if (rejectedByValidator) {
      // The lesson passes (0.60 confidence), while the convention (0.55) is rejected.
      policy = updatePolicyWithClient(db, {
        policyId: policy.id, expectedVersion: policy.version, minConfidence: 0.58,
      }).policy;
    }
    if (interruption.startsWith("terminalization")) {
      db.run(sql`CREATE TRIGGER interrupt_deferred_terminalization BEFORE UPDATE OF status ON extraction_attempts
        WHEN NEW.status = 'succeeded'
        BEGIN SELECT RAISE(ABORT, 'deferred terminalization interrupted'); END`);
    } else if (!busy) {
      db.run(sql`CREATE TRIGGER block_deferred_progress BEFORE UPDATE OF candidate_count ON extraction_attempts
        WHEN OLD.status = 'running' AND NEW.status = 'running'
        BEGIN SELECT RAISE(IGNORE); END`);
    }
    const work = reserveOrphan(policy, "publish");
    const writer = new Database(path);
    const transact = db.transaction.bind(db);
    let encounteredWriteContention = false;
    let candidateWrites = 0;
    const transaction = vi.spyOn(db, "transaction").mockImplementation((callback, config) => {
      if (!busy || config?.behavior === "immediate" || candidateWrites++ !== commits) return transact(callback, config);
      // Hold a real writer lock only across the candidate write, after
      // admission commits. Release it before execution can finalize.
      writer.exec("BEGIN IMMEDIATE");
      try {
        return transact(callback, config);
      } catch (err) {
        encounteredWriteContention = true;
        // Some drivers wrap the repository or native SQLite error again.
        if (commits && !recurrence) throw new Error("Candidate write interrupted", { cause: err });
        throw err;
      } finally {
        writer.exec("ROLLBACK");
      }
    });
    const info = vi.spyOn(logger, "info");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stop = startDeferredExtractionRecovery([work.id]);
    try {
      vi.runAllTimers();
      expect(encounteredWriteContention).toBe(busy);
      expect(info).toHaveBeenCalledWith(expect.objectContaining({
        firstAttemptsRecovered: 0, contendedRecoveries: Number(busy), failedRecoveries: Number(!busy),
      }), "Deferred extraction first-attempt recovery completed");
      const interrupted = db.select().from(extractionAttempts).where(eq(extractionAttempts.workItemId, work.id)).get();
      expect(interrupted).toMatchObject({
        attemptNo: 1, status: "running", candidateCount: commits ? 2 : 0,
        persistedCount: recurrence ? 0 : commits, deduplicatedCount: recurrence ? commits : 0,
      });
      expect(db.select().from(extractedFindings).all()).toHaveLength(recurrence ? 2 : commits);
      if (recurrence) {
        expect(runAt("2026-06-01T00:00:01.000Z")).toMatchObject({
          kind: "executed", candidates: { deduplicated: 2 },
        });
      }
      const committed = db.select().from(extractedFindings).all();
      // A subsequent run can advance all recurrence pointers before boot.
      if (recurrence) {
        expect(committed.some((row) =>
          row.firstAttemptId === interrupted!.id || row.lastSeenAttemptId === interrupted!.id)).toBe(false);
      }

      db.update(extractionAttempts).set({ leaseExpiresAt: "2020-01-01T00:00:00.000Z" })
        .where(eq(extractionAttempts.id, interrupted!.id)).run();
      closeDb();
      await initDb(path);
      const restarted = getDb();
      const summary = runExtractionReconciliationPass();
      if (commits) {
        expect(summary).toMatchObject({ childAttemptsCreated: 0, repairedWorkItems: 1, failedRecoveries: 0 });
        expect(restarted.select().from(extractionWorkItems).where(eq(extractionWorkItems.id, work.id)).get())
          .toMatchObject({ status: "partial", completedByAttemptId: interrupted!.id });
        expect(restarted.select().from(extractedFindings).all()).toEqual(committed);
        if (rejectedByValidator) {
          // The same two emitted candidates can still produce a successful
          // terminal result when the one rejected candidate is intentional.
          restarted.run(sql`DROP TRIGGER interrupt_deferred_terminalization`);
          const healthy = reserveOrphan(policy, "publish", "2026-06-01T00:00:01.000Z");
          const stopHealthy = startDeferredExtractionRecovery([healthy.id]);
          try {
            vi.runAllTimers();
            expect(restarted.select().from(extractionAttempts).where(eq(extractionAttempts.workItemId, healthy.id)).get())
              .toMatchObject({ status: "succeeded", candidateCount: 2, deduplicatedCount: 1 });
          } finally {
            stopHealthy?.();
          }
        }
      } else {
        expect(summary).toMatchObject({ childAttemptsCreated: 1, failedRecoveries: 0 });
        expect(restarted.select().from(extractionAttempts).all()).toContainEqual(expect.objectContaining({
          workItemId: work.id, attemptNo: 2, parentAttemptId: interrupted!.id, status: "succeeded", persistedCount: 2,
        }));
        expect(restarted.select().from(extractedFindings).all()).toHaveLength(2);
      }
    } finally {
      stop?.();
      transaction.mockRestore();
      info.mockRestore();
      writer.close();
    }
  }, 15_000);

  it("rolls back the admission diagnostic if the work settlement fails, then repairs on reopen", async () => {
    const db = getDb();
    const work = reserveOrphan(policy, "invalid");
    db.run(sql`CREATE TRIGGER interrupt_admission BEFORE UPDATE ON extraction_work_items
      BEGIN SELECT RAISE(ABORT, 'settlement interrupted'); END`);
    expect(runExtractionReconciliationPass()).toMatchObject({ failedRecoveries: 1, unreplayableRecoveries: 0 });
    closeDb();
    await initDb(path);
    const reopened = getDb();
    expect(reopened.select().from(extractionAttempts).all()).toEqual([]);
    expect(reopened.select().from(extractionWorkItems).all()).toEqual([work]);
    reopened.run(sql`DROP TRIGGER interrupt_admission`);
    expect(runExtractionReconciliationPass().unreplayableRecoveries).toBe(1);
    expect(runExtractionReconciliationPass().unreplayableRecoveries).toBe(0);
  });

  it("counts completed first-attempt recovery separately from an admitted run interrupted during execution", async () => {
    const interrupted = reserveOrphan(policy, "publish");
    const healthy = reserveOrphan(policy, "publish", "2026-06-02T00:00:00.000Z");
    getDb().run(sql`CREATE TRIGGER interrupt_recovered_execution BEFORE UPDATE OF status ON extraction_attempts
      WHEN NEW.work_item_id = (SELECT id FROM extraction_work_items ORDER BY window_to LIMIT 1)
      BEGIN SELECT RAISE(ABORT, 'recovered execution interrupted'); END`);
    const result = runExtractionReconciliationPass();

    closeDb();
    await initDb(path);
    const attempts = getDb().select().from(extractionAttempts).all();
    expect(attempts).toHaveLength(2);
    expect(attempts).toContainEqual(expect.objectContaining({
      workItemId: interrupted.id, attemptNo: 1, status: "running",
    }));
    expect(attempts).toContainEqual(expect.objectContaining({
      workItemId: healthy.id, attemptNo: 1, status: "succeeded",
    }));
    expect(result).toMatchObject({ firstAttemptsRecovered: 1, failedRecoveries: 1 });
  });

  it.each(["global", "policy"])("defers boot recovery while the %s switch is off", async (switchName) => {
    const work = reserveOrphan(policy, "publish");
    closeDb();
    await initDb(path);
    const db = getDb();
    if (switchName === "global") {
      vi.stubEnv(FLAG, "false");
    } else {
      policy = updatePolicyWithClient(db, { policyId: policy.id, expectedVersion: policy.version, enabled: false }).policy;
    }
    expect(runExtractionReconciliationPass()).toMatchObject({ skippedRecoveries: 1, firstAttemptsRecovered: 0 });
    expect(db.select().from(extractionAttempts).all()).toEqual([]);
    expect(db.select().from(extractionWorkItems).all()).toEqual([work]);

    if (switchName === "global") {
      vi.stubEnv(FLAG, "true");
    } else {
      updatePolicyWithClient(db, { policyId: policy.id, expectedVersion: policy.version, enabled: true });
    }
    expect(runExtractionReconciliationPass()).toMatchObject({ firstAttemptsRecovered: 1, childAttemptsCreated: 0 });
    expect(db.select().from(extractionAttempts).all()).toEqual([
      expect.objectContaining({ workItemId: work.id, status: "succeeded", attemptNo: 1, parentAttemptId: null }),
    ]);
  });

  it.each([false, true])("checks the live policy again after boundary capture (fresh rerun: %s)", (isFreshRerun) => {
    const work = reserveOrphan(policy, "publish");
    const adapter = getAdapter("task_lifecycle_audit");
    const capture = adapter.captureBoundary.bind(adapter);
    const spy = vi.spyOn(adapter, "captureBoundary").mockImplementationOnce((request) => {
      const writer = new Database(path);
      try {
        writer.prepare("UPDATE learning_loop_policies SET enabled = 0, version = version + 1 WHERE id = ?")
          .run(policy.id);
      } finally {
        writer.close();
      }
      return capture(request);
    });
    try {
      expect(runExtraction({
        habitatId: policy.habitatId, policy, deliveryMode: "manual", actorType: "human", actorId: "test", now: NOW,
        isFreshRerun, freshReason: isFreshRerun ? "Manual retry" : undefined,
      })).toMatchObject({ kind: "skipped", reason: "disabled" });
      expect(getDb().select().from(extractionAttempts).all()).toEqual([]);
      expect(getDb().select().from(extractionWorkItems).all()).toEqual([work]);
    } finally {
      spy.mockRestore();
    }
  });

  it("allows the real scheduled scan to retry the same due window after a first-insert failure", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    getDb().run(sql`CREATE TRIGGER interrupt_first_attempt BEFORE INSERT ON extraction_attempts
      BEGIN SELECT RAISE(ABORT, 'first attempt interrupted'); END`);
    await runExtractionScan();
    closeDb();
    await initDb(path);
    const db = getDb();
    expect(db.select().from(extractionWorkItems).all()).toEqual([]);
    db.run(sql`DROP TRIGGER interrupt_first_attempt`);
    await runExtractionScan();
    await runExtractionScan();
    const [work] = db.select().from(extractionWorkItems).all();
    expect(work).toMatchObject({ windowTo: NOW, deliveryMode: "scheduled" });
    expect(db.select().from(extractionAttempts).all()).toEqual([
      expect.objectContaining({ workItemId: work!.id, attemptNo: 1, status: "succeeded" }),
    ]);
  });

  it("retries failed human ensure and reports legacy admission outcomes through the human routes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    const { app, prefix, headers } = await openHumanRoutes(policy);
    const db = getDb();
    const ensure = () => app.inject({ method: "POST", url: `${prefix}/policies/${policy.id}/ensure`, headers });
    try {
      vi.setSystemTime(new Date("2026-05-31T00:00:00.000Z"));
      db.run(sql`CREATE TRIGGER interrupt_first_attempt BEFORE INSERT ON extraction_attempts
        BEGIN SELECT RAISE(ABORT, 'first attempt interrupted'); END`);
      expect((await ensure()).statusCode).toBe(500);
      expect(db.select().from(extractionWorkItems).all()).toEqual([]);
      expect(db.select().from(extractionAttempts).all()).toEqual([]);
      db.run(sql`DROP TRIGGER interrupt_first_attempt`);
      const retry = await ensure();
      expect(retry.statusCode).toBe(200);
      expect(retry.json().result).toMatchObject({
        kind: "executed", attempt: { attemptNo: 1, parentAttemptId: null, leaseGeneration: 1 },
      });

      vi.setSystemTime(new Date(NOW));
      const work = reserveOrphan(policy, "dry_run");
      const anonymous = await app.inject({ method: "POST", url: `${prefix}/policies/${policy.id}/ensure` });
      expect(anonymous.statusCode).toBe(401);
      const mismatch = await ensure();
      expect(mismatch.statusCode).toBe(200);
      expect(mismatch.json().result).toMatchObject({
        kind: "failed", stage: "first_attempt_intent_mismatch", attempt: null,
      });
      expect(db.select().from(extractionAttempts).all()).toHaveLength(1);
      expect(db.select().from(extractionWorkItems).all()).toContainEqual(work);

      const diagnosticRun = await app.inject({
        method: "POST", url: `${prefix}/policies/${policy.id}/dry-run`, headers,
      });
      expect(diagnosticRun.json().result).toMatchObject({
        kind: "executed", workItem: { id: work.id }, attempt: { attemptNo: 1, persistedCount: 0 },
      });

      const nextWindow = "2026-06-02T00:00:00.000Z";
      vi.setSystemTime(new Date(nextWindow));
      const legacy = reserveOrphan(policy, "unknown", nextWindow);
      const refused = await ensure();
      expect(refused.statusCode).toBe(200);
      expect(refused.json().result).toMatchObject({
        kind: "failed", stage: "first_attempt_admission", workItem: { id: legacy.id, status: "failed" },
      });
      const history = await app.inject({ method: "GET", url: `${prefix}/runs`, headers });
      expect(history.statusCode).toBe(200);
      const runs = history.json<{ runs: { id: string; workItemId: string }[] }>().runs;
      expect(runs).toHaveLength(3);
      const diagnostic = runs.find((run) => run.workItemId === legacy.id);
      expect(diagnostic).toMatchObject({
        workItemId: legacy.id, status: "failed", candidateCount: 0, persistedCount: 0, deduplicatedCount: 0,
        error: expect.stringMatching(/admission.*fresh rerun/i),
      });
      const duplicate = await ensure();
      expect(duplicate.json().result).toMatchObject({
        kind: "deduplicated", attempt: { id: diagnostic?.id },
      });
    } finally {
      await app.close();
    }
  });

  it("rolls a failed human fresh rerun back before allocating the next generation", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    const { app, prefix, headers } = await openHumanRoutes(policy);
    const url = `${prefix}/policies/${policy.id}/fresh-rerun`;
    const rerun = (reason: string) => app.inject({ method: "POST", url, headers, payload: { reason } });
    try {
      const original = await app.inject({ method: "POST", url: `${prefix}/policies/${policy.id}/ensure`, headers });
      expect(original.json().result.kind).toBe("executed");
      const originalId = original.json().result.workItem.id;
      const db = getDb();
      db.run(sql`CREATE TRIGGER interrupt_fresh_attempt BEFORE INSERT ON extraction_attempts
        BEGIN SELECT RAISE(ABORT, 'fresh first attempt interrupted'); END`);
      expect((await rerun("Interrupted fresh request")).statusCode).toBe(500);
      closeDb();
      await initDb(path);
      const reopened = getDb();
      const interrupted = reopened.select().from(extractionWorkItems).all();
      expect(reopened.select().from(extractionAttempts).all()).toHaveLength(1);
      reopened.run(sql`DROP TRIGGER interrupt_fresh_attempt`);

      const retry = await rerun("Retry after interruption");
      expect(retry.statusCode).toBe(200);
      expect(retry.json().result).toMatchObject({
        kind: "executed",
        workItem: { rerunGeneration: 1, supersedesWorkId: originalId, freshReason: "Retry after interruption" },
        attempt: { attemptNo: 1, parentAttemptId: null, leaseGeneration: 1 },
      });
      expect(interrupted.map((work) => work.id)).toEqual([originalId]);
      expect((await app.inject({ method: "POST", url, payload: { reason: "Anonymous" } })).statusCode).toBe(401);
      expect((await rerun("")).statusCode).toBe(400);
      expect((await rerun(" ")).json().result).toMatchObject({ kind: "failed", stage: "fresh_rerun_gate" });
      const next = await rerun("Second authorized generation");
      expect(next.json().result).toMatchObject({
        kind: "executed",
        workItem: { rerunGeneration: 2, supersedesWorkId: retry.json().result.workItem.id },
        attempt: { attemptNo: 1, parentAttemptId: null },
      });
      expect(reopened.select().from(extractionAttempts).all()).toHaveLength(3);
    } finally {
      await app.close();
    }
  });
});
