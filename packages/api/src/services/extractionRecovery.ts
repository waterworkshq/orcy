/** Boot-only reconciliation of stale leases and incomplete extraction finalization. */
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import type { ExtractionWorkItemRow, LearningLoopPolicyRow } from "@orcy/shared";
import { EXTRACTION_SOURCE_TYPES } from "@orcy/shared";
import { getDb } from "../db/index.js";
import { extractedFindings, extractionAttempts, extractionWorkItems } from "../db/schema/extraction.js";
import { logger } from "../lib/logger.js";
import {
  BOOT_RECOVERY_LEASE_EXPIRED,
  getLatestAttemptWithClient,
} from "../repositories/extraction/attempts.js";
import { getPolicyByIdWithClient } from "../repositories/extraction/policies.js";
import { terminalizeWorkItemWithClient } from "../repositories/extraction/workItems.js";
import { getChanges, type ExtractionDbClient } from "../repositories/extraction/types.js";
import { BUILTIN_EXTRACTOR_KEY, BUILTIN_EXTRACTOR_VERSION } from "./extractionExtractors.js";
import { isLearningLoopGloballyEnabled, shouldRunExtraction } from "./extractionPolicyService.js";
import { runExtraction } from "./extractionRunLifecycle.js";

export interface ExtractionRecoverySummary {
  staleAttempts: number;
  failedAttempts: number;
  childAttemptsCreated: number;
  runningWorkItems: number;
  repairedWorkItems: number;
  skippedRecoveries: number;
  unreplayableRecoveries: number;
  deduplicatedRecoveries: number;
  failedRecoveries: number;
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

const replaySnapshot = z.object({
  schedule: z.string(),
  windowSeconds: z.number(),
  lookbackSeconds: z.number(),
  sourceTypes: z.array(z.enum(EXTRACTION_SOURCE_TYPES)).min(1),
  minConfidence: z.number().nullable(),
  minSampleSize: z.number().nullable(),
  config: z.record(z.string(), z.unknown()).optional(),
  dryRun: z.boolean().optional(),
});
const replayTokens = z.partialRecord(z.enum(EXTRACTION_SOURCE_TYPES), z.string());

function resolveFrozenInputs(
  work: ExtractionWorkItemRow,
  live: LearningLoopPolicyRow,
): { policy: LearningLoopPolicyRow; dryRun: boolean } | null {
  if (live.habitatId !== work.habitatId || live.extractorKey !== work.extractorKey ||
      work.extractorKey !== BUILTIN_EXTRACTOR_KEY || work.extractorVersion !== BUILTIN_EXTRACTOR_VERSION) {
    return null;
  }
  if (!(Date.parse(work.windowFrom) < Date.parse(work.windowTo))) return null;

  const snapshot = replaySnapshot.safeParse(work.policySnapshot);
  const tokens = replayTokens.safeParse(work.sourceBoundaryTokens);
  if (!snapshot.success || !tokens.success ||
      Object.keys(tokens.data).some((source) => !snapshot.data.sourceTypes.some((type) => type === source))) {
    return null;
  }
  const { config, dryRun, ...frozen } = snapshot.data;
  if (config !== undefined && dryRun !== undefined) {
    return { policy: { ...live, ...frozen, config, version: work.policyVersion }, dryRun };
  }

  // Older work recorded neither config nor dry-run intent. Served scheduled
  // delivery always persisted; the policy version CAS proves config unchanged.
  if (config === undefined && dryRun === undefined &&
      work.deliveryMode === "scheduled" && live.version === work.policyVersion) {
    return { policy: { ...live, ...frozen }, dryRun: false };
  }

  return null;
}

export function runExtractionReconciliationPass(): ExtractionRecoverySummary {
  const db = getDb();
  const now = new Date().toISOString();
  const stale = findStaleRunningAttempts(db, now);
  const summary: ExtractionRecoverySummary = {
    staleAttempts: stale.length,
    failedAttempts: 0,
    childAttemptsCreated: 0,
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
  for (const row of unfinalized) {
    const work = { ...row, deliveryMode: row.deliveryMode as ExtractionWorkItemRow["deliveryMode"] };
    const latest = getLatestAttemptWithClient(db, work.id);
    if (!latest || latest.status === "running") continue;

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

    if (hasCommittedFindings(db, latest.id)) {
      const status = latest.persistedCount > 0 && latest.candidateCount > latest.persistedCount
        ? "partial" : "succeeded";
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

      const frozen = live ? resolveFrozenInputs(work, live) : null;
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

  if (summary.staleAttempts || summary.childAttemptsCreated || summary.repairedWorkItems ||
      summary.skippedRecoveries || summary.unreplayableRecoveries || summary.deduplicatedRecoveries ||
      summary.failedRecoveries) {
    logger.info(summary, "Extraction boot recovery reconciliation completed");
  }
  return summary;
}
