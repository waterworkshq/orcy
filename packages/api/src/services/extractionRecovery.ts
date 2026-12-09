/** Boot reconciliation and finite continuation of deferred first attempts. */
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import type { ExtractionWorkItemRow } from "@orcy/shared";
import { getDb, isDatabaseInitialized } from "../db/index.js";
import { extractedFindings, extractionAttempts, extractionWorkItems } from "../db/schema/extraction.js";
import { isSqliteError } from "../errors/sqlite.js";
import { logger } from "../lib/logger.js";
import {
  BOOT_RECOVERY_LEASE_EXPIRED,
  getLatestAttemptWithClient,
} from "../repositories/extraction/attempts.js";
import { getPolicyByIdWithClient } from "../repositories/extraction/policies.js";
import { terminalizeWorkItemWithClient } from "../repositories/extraction/workItems.js";
import { getChanges, type ExtractionDbClient } from "../repositories/extraction/types.js";
import { resolveFrozenInputs } from "./extractionFrozenInputs.js";
import { isLearningLoopGloballyEnabled, shouldRunExtraction } from "./extractionPolicyService.js";
import {
  isPendingOrdinaryWork,
  reconcilePendingExtractionFirstAttempt,
  runExtraction,
  type ExtractionRunDisposition,
} from "./extractionRunLifecycle.js";

// Reconciliation runs before listen(). Limit new first-attempt admissions,
// including terminal diagnostics, while leaving persisted-parent recovery intact.
const MAX_FIRST_ATTEMPT_ADMISSIONS_PER_BOOT = 8;
const DEFERRED_FIRST_ATTEMPT_DELAY_MS = 25;

interface FirstAttemptRecoveryCounts {
  /** First-attempt replays that completed execution, including partial results. */
  firstAttemptsRecovered: number;
  skippedRecoveries: number;
  unreplayableRecoveries: number;
  deduplicatedRecoveries: number;
  failedRecoveries: number;
}

export interface ExtractionRecoverySummary extends FirstAttemptRecoveryCounts {
  staleAttempts: number;
  failedAttempts: number;
  childAttemptsCreated: number;
  firstAttemptsDeferred: number;
  runningWorkItems: number;
  repairedWorkItems: number;
}

const activeWork = and(
  sql`${extractionWorkItems.status} IN ('running', 'pending')`,
  isNull(extractionWorkItems.completedByAttemptId),
);

function findStaleRunningAttempts(db: ExtractionDbClient, now: string) {
  return db.select({ id: extractionAttempts.id })
    .from(extractionAttempts)
    .where(and(
      eq(extractionAttempts.status, "running"),
      lt(extractionAttempts.leaseExpiresAt, now),
    ))
    .all();
}

function markAttemptFailed(db: ExtractionDbClient, attemptId: string, now: string): boolean {
  db.update(extractionAttempts)
    .set({ status: "failed", error: BOOT_RECOVERY_LEASE_EXPIRED, completedAt: now, updatedAt: now })
    .where(and(
      eq(extractionAttempts.id, attemptId),
      eq(extractionAttempts.status, "running"),
      lt(extractionAttempts.leaseExpiresAt, now),
    ))
    .run();
  return getChanges(db) === 1;
}

/** Include both initial findings and recurrences, even when the tally is zero. */
function hasCommittedFindings(db: ExtractionDbClient, attemptId: string): boolean {
  return db.select({ id: extractedFindings.id })
    .from(extractedFindings)
    .where(sql`${extractedFindings.firstAttemptId} = ${attemptId}
        OR ${extractedFindings.lastSeenAttemptId} = ${attemptId}`)
    .limit(1)
    .all().length > 0;
}

function recordFirstAttemptOutcome(
  counts: FirstAttemptRecoveryCounts,
  workItemId: string,
  result: ExtractionRunDisposition | null,
): void {
  if (result?.kind === "executed") counts.firstAttemptsRecovered++;
  else if (result?.kind === "failed" && result.stage === "first_attempt_admission") {
    counts.unreplayableRecoveries++;
    logger.warn({ workItemId, attemptId: result.attempt?.id }, result.error);
  } else if (result?.kind === "failed") counts.failedRecoveries++;
  else if (result?.kind === "skipped") counts.skippedRecoveries++;
  else if (result?.kind === "deduplicated") counts.deduplicatedRecoveries++;
}

function isWriteContention(error: unknown): boolean {
  const seen = new Set<Error>();
  for (let cause = error; cause instanceof Error && !seen.has(cause); cause = cause.cause) {
    if (isSqliteError(cause) && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(cause.code)) return true;
    seen.add(cause);
  }
  return false;
}

export function runExtractionReconciliationPass(
  onFirstAttemptDeferred?: (workItemId: string) => void,
): ExtractionRecoverySummary {
  const db = getDb();
  const now = new Date().toISOString();
  const stale = findStaleRunningAttempts(db, now);
  const summary: ExtractionRecoverySummary = {
    staleAttempts: stale.length,
    failedAttempts: 0,
    childAttemptsCreated: 0,
    firstAttemptsRecovered: 0,
    firstAttemptsDeferred: 0,
    runningWorkItems: 0,
    repairedWorkItems: 0,
    skippedRecoveries: 0,
    unreplayableRecoveries: 0,
    deduplicatedRecoveries: 0,
    failedRecoveries: 0,
  };

  // Close expired attempts even on settled work. For the latest attempt on
  // active work, the failure marker also makes the handoff durable.
  for (const { id } of stale) {
    if (markAttemptFailed(db, id, now)) summary.failedAttempts++;
  }

  const unfinalized = db.select().from(extractionWorkItems).where(activeWork).all();
  summary.runningWorkItems = unfinalized.length;
  let firstAttemptAdmissions = 0;
  for (const row of unfinalized) {
    const work = { ...row, deliveryMode: row.deliveryMode as ExtractionWorkItemRow["deliveryMode"] };
    const latest = getLatestAttemptWithClient(db, work.id);
    if (!latest) {
      if (!isPendingOrdinaryWork(work)) continue;
      if (!isLearningLoopGloballyEnabled()) {
        summary.skippedRecoveries++;
        continue;
      }
      if (firstAttemptAdmissions >= MAX_FIRST_ATTEMPT_ADMISSIONS_PER_BOOT) {
        summary.firstAttemptsDeferred++;
        onFirstAttemptDeferred?.(work.id);
        continue;
      }

      try {
        // A disabled policy must not consume a slot on every boot. Admission
        // still rechecks both switches under the SQLite writer lock.
        const live = work.policyId ? getPolicyByIdWithClient(db, work.policyId) : null;
        if (live && !shouldRunExtraction(live)) {
          summary.skippedRecoveries++;
          continue;
        }
        firstAttemptAdmissions++;
        recordFirstAttemptOutcome(summary, work.id, reconcilePendingExtractionFirstAttempt(work.id));
      } catch (err) {
        summary.failedRecoveries++;
        logger.error({ err, workItemId: work.id }, "Failed to reconcile extraction first attempt");
      }
      continue;
    }
    if (latest.status === "running") continue;

    // Settlement and child reservation both check the latest attempt under
    // SQLite's writer lock; a losing pass cannot settle a winner's work.
    const settle = (status: "succeeded" | "partial" | "failed" | "skipped") =>
      db.transaction((tx) => {
        if (getLatestAttemptWithClient(tx, work.id)?.id !== latest.id) return false;
        return terminalizeWorkItemWithClient(tx, {
          workItemId: work.id, attemptId: latest.id, status,
        }).outcome === "terminalized";
      }, { behavior: "immediate" });

    if (latest.status !== "failed") {
      if (settle(latest.status)) summary.repairedWorkItems++;
      continue;
    }

    if (latest.error !== BOOT_RECOVERY_LEASE_EXPIRED) {
      const status = latest.persistedCount > 0 || hasCommittedFindings(db, latest.id) ? "partial" : "failed";
      if (settle(status)) summary.repairedWorkItems++;
      continue;
    }

    // Deferred first attempts commit progress with each write. A later run
    // can advance a finding's last-seen pointer after a committed recurrence.
    const deferredProgress = latest.deliveryMode === "boot_recovery" && latest.parentAttemptId === null
      ? latest.persistedCount + latest.deduplicatedCount
      : 0;
    if (deferredProgress > 0 || hasCommittedFindings(db, latest.id)) {
      // Deferred progress proves which writes committed. Completion and source
      // diagnostics are recorded only by terminalization.
      const incomplete = deferredProgress > 0 ||
        (latest.persistedCount > 0 && latest.candidateCount > latest.persistedCount);
      const status = incomplete ? "partial" : "succeeded";
      if (settle(status)) summary.repairedWorkItems++;
      continue;
    }

    try {
      if (!isLearningLoopGloballyEnabled()) {
        if (settle("skipped")) summary.skippedRecoveries++;
        continue;
      }
      const live = work.policyId ? getPolicyByIdWithClient(db, work.policyId) : null;
      if (live && !shouldRunExtraction(live)) {
        if (settle("skipped")) summary.skippedRecoveries++;
        continue;
      }

      const frozen = live ? resolveFrozenInputs(work, live, true) : null;
      if (!frozen) {
        if (settle("failed")) {
          summary.unreplayableRecoveries++;
          logger.warn({ workItemId: work.id, attemptId: latest.id }, "Cannot establish frozen extraction inputs for boot recovery");
        }
        continue;
      }

      const result = runExtraction({
        ...frozen,
        habitatId: work.habitatId,
        deliveryMode: "boot_recovery",
        actorType: "system",
        actorId: `boot_recovery:${process.pid}`,
        recovery: {
          workItem: work,
          parentAttemptId: latest.id,
          onChildCreated: () => { summary.childAttemptsCreated++; },
        },
      });
      if (result.kind === "skipped") {
        if (result.reason === "window_invalid") {
          if (settle("failed")) {
            summary.unreplayableRecoveries++;
            logger.warn({ workItemId: work.id, attemptId: latest.id }, "Invalid frozen extraction window or sources");
          }
        } else if (settle("skipped")) {
          summary.skippedRecoveries++;
        }
      }
      if (result.kind === "deduplicated") {
        summary.deduplicatedRecoveries++;
        logger.debug({ workItemId: work.id, parentAttemptId: latest.id }, "Boot recovery claim superseded");
      }
      if (result.kind === "failed") summary.failedRecoveries++;
    } catch (err) {
      // A transient failure before claiming the child leaves the handoff open.
      summary.failedRecoveries++;
      logger.error({ err, workItemId: work.id, attemptId: latest.id }, "Failed to resume extraction during boot recovery");
    }
  }

  if (summary.staleAttempts || summary.childAttemptsCreated || summary.firstAttemptsRecovered ||
      summary.firstAttemptsDeferred || summary.repairedWorkItems ||
      summary.skippedRecoveries || summary.unreplayableRecoveries || summary.deduplicatedRecoveries ||
      summary.failedRecoveries) {
    logger.info(summary, "Extraction boot recovery reconciliation completed");
  }
  return summary;
}

/** Admit each deferred startup reservation at most once, after listen succeeds. */
export function startDeferredExtractionRecovery(workItemIds: readonly string[]): (() => void) | undefined {
  if (workItemIds.length === 0) return;
  const db = getDb();
  let backlog = workItemIds;
  let nextIndex = 0;
  let timer: NodeJS.Timeout | undefined;
  const counts = {
    queued: backlog.length,
    firstAttemptsRecovered: 0,
    skippedRecoveries: 0,
    unreplayableRecoveries: 0,
    deduplicatedRecoveries: 0,
    contendedRecoveries: 0,
    failedRecoveries: 0,
  };

  function stop(): void {
    clearTimeout(timer);
    timer = undefined;
    backlog = [];
  }

  function scheduleNext(): void {
    timer = setTimeout(runNext, DEFERRED_FIRST_ATTEMPT_DELAY_MS).unref();
  }

  function runNext(): void {
    if (!isDatabaseInitialized() || getDb() !== db) {
      stop();
      return;
    }

    const workItemId = backlog[nextIndex++]!;
    try {
      if (!isLearningLoopGloballyEnabled()) {
        counts.skippedRecoveries++;
      } else {
        // This unit is synchronous. Restore the connection's normal wait
        // before yielding so only background writes decline a busy writer.
        const priorTimeout = db.get<{ timeout: number }>(sql`PRAGMA busy_timeout`)!.timeout;
        db.run(sql`PRAGMA busy_timeout = 0`);
        try {
          const result = reconcilePendingExtractionFirstAttempt(workItemId, { recordDeferredProgress: true });
          if (result) recordFirstAttemptOutcome(counts, workItemId, result);
          else counts.skippedRecoveries++;
        } finally {
          db.run(sql`PRAGMA busy_timeout = ${sql.raw(String(priorTimeout))}`);
        }
      }
    } catch (err) {
      if (isWriteContention(err)) {
        counts.contendedRecoveries++;
      } else {
        counts.failedRecoveries++;
        logger.error({ err, workItemId }, "Failed to reconcile deferred extraction first attempt");
      }
    }

    if (nextIndex < backlog.length) scheduleNext();
    else {
      stop();
      logger.info(counts, "Deferred extraction first-attempt recovery completed");
    }
  }

  scheduleNext();
  return stop;
}
