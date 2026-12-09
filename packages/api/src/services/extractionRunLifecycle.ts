/**
 * Learning Loop execution lifecycle — the ONE fenced work/attempt mutation
 * seam shared by every caller.
 *
 * Mirrors `automationAttemptLifecycle.attemptRuleRun`'s disciplined step
 * ordering and discriminated disposition. Every production path — scheduled
 * scan, manual `ensure`, human-only reason-required `fresh_rerun`, `dry_run`,
 * and boot recovery — uses the same fenced execution. No extraction ever
 * routes through Automation Rules.
 *
 * The 9-step canonical run flow (architecture §Canonical run flow):
 *   1.  Resolve enabled policy; validate bounded window. Feature-off → `skipped`.
 *   2.  Capture each configured adapter's upper-bound token (before reservation).
 *   3.  Reserve logical work by `logical_work_key`.
 *   4.  Acquire a fenced attempt lease (atomic with new work reservation).
 *   5.  Collect each source up to its captured boundary; record warnings + completeness.
 *   6.  Apply source-specific privacy projection (catalog adapters already do this).
 *   7.  Invoke the pure built-in extractor over the normalized batch.
 *   8.  Validate every candidate (X4 validator); reject invalid ones.
 *   9.  Persist each valid candidate atomically (guarded by attempt fence);
 *       owned terminalization + exactly-once completion emission.
 *
 * Completion emission belongs only to the owned `running → terminal`
 * transition, mirroring `terminalized` discipline: `terminalizeAttempt`
 * reports a closed losing outcome on a lost race, and we emit only on the
 * owned win.
 *
 * See architecture §Canonical run flow + §Failure and recovery for the
 * binding semantics, and PATCH-CONSTRAINTS §6–11, §21–23 for constraints.
 */
import { createHash } from "node:crypto";
import { v4 as uuid } from "uuid";
import { eq, sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { extractionWorkItems } from "../db/schema/index.js";
import { logger } from "../lib/logger.js";
import {
  BOOT_RECOVERY_LEASE_EXPIRED,
  createAttemptWithClient,
  type CreateAttemptInput,
  recordDeferredAttemptProgressWithClient,
  terminalizeAttemptWithClient,
  getLatestAttemptWithClient,
} from "../repositories/extraction/attempts.js";
import {
  getWorkItemByIdWithClient,
  reserveWorkItemWithClient,
  terminalizeWorkItemWithClient,
} from "../repositories/extraction/workItems.js";
import { getPolicyByIdWithClient } from "../repositories/extraction/policies.js";
import type { ExtractionDbClient } from "../repositories/extraction/types.js";
import {
  persistCandidateWithClient,
  type CitationInput,
  type ScopeRefInput,
  type PersistCandidateInput,
} from "../repositories/extraction/findings.js";
import {
  selectAdapters,
  getAdapter,
  canonicalStringify,
  computeDigest,
  projectScopeRefs,
  type ExtractionObservation,
  type SourceBatch,
  type SourceBoundaryToken,
  type SourceWindowRequest,
} from "./extractionSourceCatalog/index.js";
import {
  isLearningLoopGloballyEnabled,
  shouldRunExtraction,
  validatePolicyWindow,
  validateSourceTypes,
} from "./extractionPolicyService.js";
import {
  runBuiltinExtractor,
  BUILTIN_EXTRACTOR_VERSION,
} from "./extractionExtractors.js";
import { resolveFrozenInputs } from "./extractionFrozenInputs.js";
import { validateCandidate } from "./extractionValidator.js";
import type {
  ExtractionCandidate,
  ExtractionDeliveryMode,
  ExtractionFindingCompleteness,
  ExtractionSourceType,
  ExtractionVisibilityClass,
  ExtractionWorkItemRow,
  ExtractionAttemptRow,
  LearningLoopPolicyRow,
} from "@orcy/shared";

// ---------------------------------------------------------------------------
// Disposition (4-kind discriminated result)
// ---------------------------------------------------------------------------

/** Per-source diagnostics recorded on the attempt's source snapshot. */
export interface SourceSnapshotEntry {
  sourceType: ExtractionSourceType;
  completeness: "complete" | "partial";
  observationCount: number;
  warnings: string[];
  /** Whether this source's watermark advanced (only on successful collection). */
  watermarkAdvanced: boolean;
}

/**
 * The 4-kind discriminated result. The disposition is the only authoritative
 * source for the run's outcome.
 *
 *  - `executed`     — extraction ran; `outcome` is the composite run status.
 *  - `skipped`      — terminal skip; `reason` explains why (feature-off,
 *                     no enabled policy, invalid window).
 *  - `deduplicated` — duplicate delivery for an existing work item; the
 *                     returned work item/attempt are the EXISTING rows,
 *                     not mutated by this call.
 *  - `failed`       — extraction attempted but failed at a named stage.
 */
export type ExtractionRunDisposition =
  | {
      kind: "executed";
      workItem: ExtractionWorkItemRow;
      attempt: ExtractionAttemptRow;
      outcome: "succeeded" | "partial";
      sources: SourceSnapshotEntry[];
      candidates: { emitted: number; validated: number; persisted: number; deduplicated: number; rejected: number };
    }
  | {
      kind: "skipped";
      reason: "disabled" | "no_enabled_policy" | "window_invalid";
      policyId: string | null;
    }
  | {
      kind: "deduplicated";
      workItem: ExtractionWorkItemRow;
      attempt: ExtractionAttemptRow | null;
    }
  | {
      kind: "failed";
      workItem: ExtractionWorkItemRow | null;
      attempt: ExtractionAttemptRow | null;
      stage: string;
      error: string;
    };

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/**
 * Input to `runExtraction`. All callers — scheduled, manual ensure,
 * fresh_rerun, dry_run, and boot recovery — build this shape.
 */
export interface RunExtractionInput {
  /** Owning Habitat. */
  habitatId: string;
  /** Policy to run under. Must belong to `habitatId`. */
  policy: LearningLoopPolicyRow;
  /** Channel through which this attempt was delivered. Diagnostic only. */
  deliveryMode: ExtractionDeliveryMode;
  /** Actor initiating this run. */
  actorType: "human" | "agent" | "system";
  actorId: string;

  // --- fresh_rerun gating ---

  /**
   * If `true`, create a new `rerun_generation` with a linked logical key.
   * Requires `actorType === "human"` and a non-empty `freshReason`.
   */
  isFreshRerun?: boolean;
  /** Required for fresh_rerun. Must be non-empty. */
  freshReason?: string;
  /** Prior work item to supersede (for fresh_rerun linkage). */
  supersedesWorkId?: string | null;

  // --- dry_run ---

  /**
   * If `true`, exercise collection/extraction/validation and write work/attempt
   * diagnostics, but persist NO findings.
   */
  dryRun?: boolean;

  // --- boot_recovery ---

  /** Boot recovery may claim only this failed parent on the existing work. */
  recovery?: {
    workItem: ExtractionWorkItemRow;
    parentAttemptId: string;
    onChildCreated: () => void;
  };

  /** Override for "now" (tests). */
  now?: string;
}

// ---------------------------------------------------------------------------
// Completion emission (exactly-once, owned transition only)
// ---------------------------------------------------------------------------

/** Hook invoked once per owned `running → terminal` transition. */
type ExtractionRunCompletedHook = (opts: {
  habitatId: string;
  workItem: ExtractionWorkItemRow;
  attempt: ExtractionAttemptRow;
  outcome: "succeeded" | "partial" | "failed";
}) => void;

const extractionRunCompletedHooks: ExtractionRunCompletedHook[] = [];

/**
 * Register a completion hook. Returns an unsubscribe function.
 * Mirrors `onAutomationRunCompleted`.
 */
export function onExtractionRunCompleted(hook: ExtractionRunCompletedHook): () => void {
  extractionRunCompletedHooks.push(hook);
  return () => {
    const idx = extractionRunCompletedHooks.indexOf(hook);
    if (idx >= 0) extractionRunCompletedHooks.splice(idx, 1);
  };
}

/**
 * Emit one in-process completion callback. Per-hook errors are swallowed
 * so one bad subscriber cannot block the others (mirrors automation pattern).
 */
function notifyExtractionRunCompleted(opts: Parameters<ExtractionRunCompletedHook>[0]): void {
  for (const hook of extractionRunCompletedHooks) {
    try {
      hook(opts);
    } catch (err) {
      logger.warn({ err }, "Extraction run completed hook failed");
    }
  }
}

// ---------------------------------------------------------------------------
// Lease configuration
// ---------------------------------------------------------------------------

/** Default lease duration: 5 minutes. */
const DEFAULT_LEASE_SECONDS = 300;

/** Process-level lease owner identifier. */
function makeLeaseOwner(actorType: string, actorId: string): string {
  return `extraction:${actorType}:${actorId}:${process.pid ?? "unknown"}`;
}

// ---------------------------------------------------------------------------
// Logical-work-key computation
// ---------------------------------------------------------------------------

/**
 * Compute the deterministic `logical_work_key`. Hashes Habitat, extractor/
 * version, policy/version, normalized window, source types, source boundary
 * tokens, and `rerun_generation`. **Delivery mode is deliberately excluded**
 * so scheduled and manual `ensure` converge (architecture §extraction_work_items).
 */
export function computeLogicalWorkKey(input: {
  habitatId: string;
  extractorKey: string;
  extractorVersion: number;
  policyVersion: number;
  windowFrom: string;
  windowTo: string;
  sourceTypes: readonly ExtractionSourceType[];
  sourceBoundaryTokens: Record<string, unknown>;
  rerunGeneration: number;
}): string {
  const canonical = canonicalStringify({
    habitatId: input.habitatId,
    extractorKey: input.extractorKey,
    extractorVersion: input.extractorVersion,
    policyVersion: input.policyVersion,
    windowFrom: input.windowFrom,
    windowTo: input.windowTo,
    sourceTypes: input.sourceTypes.toSorted(),
    sourceBoundaryTokens: input.sourceBoundaryTokens,
    rerunGeneration: input.rerunGeneration,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

// ---------------------------------------------------------------------------
// Fingerprint + evidence digest
// ---------------------------------------------------------------------------

/** Claim identity: hash of finding type + subject + body. */
function computeFingerprint(candidate: ExtractionCandidate): string {
  return computeDigest({
    findingType: candidate.findingType,
    subject: candidate.subject,
    body: candidate.body,
  });
}

/** Exact cited-evidence identity: hash of sorted observation digests. */
function computeEvidenceDigest(
  citedObservations: readonly ExtractionObservation[],
): string {
  const digests = citedObservations.map((o) => o.digest).toSorted();
  return computeDigest(digests);
}

// ---------------------------------------------------------------------------
// Source window helpers
// ---------------------------------------------------------------------------

/**
 * Compute the window boundaries from the policy's lookback/window settings.
 */
function computeWindow(
  policy: LearningLoopPolicyRow,
  nowIso: string,
): { windowFrom: string; windowTo: string } {
  const nowMs = Date.parse(nowIso);
  const fromMs = nowMs - policy.lookbackSeconds * 1000;
  return {
    windowFrom: new Date(fromMs).toISOString(),
    windowTo: new Date(nowMs).toISOString(),
  };
}

/**
 * Build a serializable boundary-token map for the logical-work-key.
 * Only the `highWaterMark` is included — it determines data identity (which
 * rows are in scope). The `capturedAt` timestamp is metadata and MUST NOT
 * be part of the logical key, or duplicate deliveries would never converge.
 */
function serializeBoundaryTokens(
  tokens: readonly SourceBoundaryToken[],
): Record<string, unknown> {
  const map: Record<string, unknown> = {};
  for (const t of tokens) {
    map[t.sourceType] = t.highWaterMark;
  }
  return map;
}

// ---------------------------------------------------------------------------
// Candidate → citation/scope-ref mapping
// ---------------------------------------------------------------------------

/**
 * Resolve a candidate's observation-ID citations to catalog-issued citation
 * inputs. Uses `adapter.canonicalIdentity(obs)` for the stable source
 * reference.
 */
function buildCitationInputs(
  candidate: ExtractionCandidate,
  batchById: Map<string, ExtractionObservation>,
): { citations: CitationInput[]; observations: ExtractionObservation[] } {
  const citations: CitationInput[] = [];
  const observations: ExtractionObservation[] = [];

  for (const cite of candidate.citations) {
    const obs = batchById.get(cite.observationId);
    if (!obs) continue;

    const adapter = getAdapter(obs.sourceType);
    const ref = adapter.canonicalIdentity(obs);

    citations.push({
      id: uuid(),
      sourceType: ref.sourceType,
      sourceId: ref.sourceId,
      sourceVersion: ref.sourceVersion,
      role: cite.role,
      sourceDigest: ref.digest,
      occurredAt: obs.occurredAt,
      entityRefs: obs.entityRefs,
      completeness: "complete",
      visibilityClass: obs.visibilityClass,
    });
    observations.push(obs);
  }

  return { citations, observations };
}

/**
 * Build scope-ref inputs from cited observations using `projectScopeRefs`.
 * Maps `DerivedScopeRef` → `ScopeRefInput` by resolving `derivedFromSourceId`
 * to the citation row ID.
 */
function buildScopeRefInputs(
  citedObservations: ExtractionObservation[],
  citations: CitationInput[],
  owningHabitatId: string,
): ScopeRefInput[] {
  // Build observation → citation ID mapping for scope derivation linkage.
  const obsToCitationId = new Map<string, string>();
  for (let i = 0; i < citedObservations.length; i++) {
    const obs = citedObservations[i];
    const citation = citations[i];
    if (obs && citation) {
      obsToCitationId.set(obs.observationId, citation.id);
    }
  }

  // Build task-mission links from cited observations' entity refs.
  // The runner has no DB access inside the projection; we extract links
  // from the already-collected observations.
  const taskMissionLinks = extractTaskMissionLinks(citedObservations, owningHabitatId);

  const scopeProjectionObs = citedObservations.map((obs) => ({
    observationId: obs.observationId,
    entityRefs: obs.entityRefs,
    domains: obs.domains,
    habitatId: obs.habitatId,
  }));

  const derived = projectScopeRefs(scopeProjectionObs, owningHabitatId, taskMissionLinks);

  return derived.map((d) => ({
    scopeType: d.scopeType,
    scopeId: d.scopeId,
    derivedFromSourceId: obsToCitationId.get(d.derivedFromSourceId) ?? d.derivedFromSourceId,
  }));
}

/**
 * Extract Task → Mission links from cited observations' entity refs.
 * When an observation has both a task and mission entity ref, the link
 * is extracted. This avoids a DB lookup inside the scope projection.
 */
function extractTaskMissionLinks(
  observations: readonly ExtractionObservation[],
  owningHabitatId: string,
): Array<{ taskId: string; missionId: string; habitatId: string }> {
  const links: Array<{ taskId: string; missionId: string; habitatId: string }> = [];
  const seen = new Set<string>();

  for (const obs of observations) {
    if (obs.habitatId !== owningHabitatId) continue;
    const taskRef = obs.entityRefs.find((r) => r.type === "task");
    const missionRef = obs.entityRefs.find((r) => r.type === "mission");
    if (taskRef && missionRef) {
      const key = `${taskRef.id}:${missionRef.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        links.push({
          taskId: taskRef.id,
          missionId: missionRef.id,
          habitatId: owningHabitatId,
        });
      }
    }
  }

  return links;
}

type FirstAttemptLease = Omit<CreateAttemptInput, "workItemId" | "parentAttemptId">;

export function isPendingOrdinaryWork(work: ExtractionWorkItemRow): boolean {
  return work.status === "pending" && work.completedByAttemptId === null &&
    work.rerunGeneration === 0 && work.freshReason === null &&
    (work.deliveryMode === "manual" || work.deliveryMode === "scheduled");
}

function getLivePolicyForAdmission(
  db: ExtractionDbClient,
  policy: LearningLoopPolicyRow,
  habitatId: string,
) {
  const live = getPolicyByIdWithClient(db, policy.id);
  return live && live.habitatId === habitatId && live.extractorKey === policy.extractorKey &&
    shouldRunExtraction(live) ? live : null;
}

function snapshotPolicy(policy: LearningLoopPolicyRow, dryRun: boolean) {
  return {
    schedule: policy.schedule,
    windowSeconds: policy.windowSeconds,
    lookbackSeconds: policy.lookbackSeconds,
    sourceTypes: policy.sourceTypes,
    minConfidence: policy.minConfidence,
    minSampleSize: policy.minSampleSize,
    config: policy.config,
    dryRun,
  };
}

function restoreBoundaryTokens(work: ExtractionWorkItemRow): Map<string, SourceBoundaryToken> {
  const tokens = new Map<string, SourceBoundaryToken>();
  for (const [sourceType, highWaterMark] of Object.entries(work.sourceBoundaryTokens ?? {})) {
    if (typeof highWaterMark === "string") {
      tokens.set(sourceType, {
        sourceType: sourceType as ExtractionSourceType,
        highWaterMark,
        capturedAt: work.createdAt,
      });
    }
  }
  return tokens;
}

function resolveFrozenFirstAttemptInputs(work: ExtractionWorkItemRow, live: LearningLoopPolicyRow | null) {
  const frozen = live ? resolveFrozenInputs(work, live) : null;
  if (!frozen) return null;
  try {
    validatePolicyWindow(frozen.policy);
  } catch {
    return null;
  }
  const windowMs = Date.parse(work.windowTo) - Date.parse(work.windowFrom);
  return windowMs <= frozen.policy.lookbackSeconds * 1000 ? frozen : null;
}

/** Call under the writer lock after confirming the work has no attempts. */
function createFirstAttempt(db: ExtractionDbClient, workItem: ExtractionWorkItemRow, lease: FirstAttemptLease) {
  const result = createAttemptWithClient(db, { ...lease, workItemId: workItem.id });
  const rows = { workItem, attempt: result.attempt };
  return result.outcome === "created"
    ? { kind: "admitted", ...rows } as const
    : { kind: "deduplicated", ...rows } as const;
}

/** Persist the admission failure in run history without executing extraction. */
function recordAdmissionFailure(
  db: ExtractionDbClient,
  work: ExtractionWorkItemRow,
  lease: FirstAttemptLease,
  error = "Extraction admission failed: original inputs or run intent cannot be verified. An authorized human can request a fresh rerun once the policy is enabled.",
): ExtractionRunDisposition {
  const result = createFirstAttempt(db, work, lease);
  if (result.kind === "deduplicated") return result;
  const attempt = terminalizeAttemptWithClient(db, {
    ...lease,
    workItemId: work.id,
    attemptId: result.attempt.id,
    status: "failed",
    error,
  });
  const settled = terminalizeWorkItemWithClient(db, {
    workItemId: work.id, attemptId: result.attempt.id, status: "failed",
  });
  if (attempt.outcome !== "terminalized" || settled.outcome !== "terminalized") {
    throw new Error("Could not settle extraction admission failure");
  }
  return { kind: "failed", stage: "first_attempt_admission", error, workItem: settled.workItem, attempt: attempt.attempt };
}

/** Boot recovery of ordinary reservations created before first-attempt admission was atomic. */
export function reconcilePendingExtractionFirstAttempt(
  workItemId: string,
  options?: { recordDeferredProgress: boolean },
): ExtractionRunDisposition | null {
  const db = getDb();
  const lease: FirstAttemptLease = {
    deliveryMode: "boot_recovery",
    leaseOwner: makeLeaseOwner("system", "boot_recovery"),
    leaseExpiresAt: new Date(Date.now() + DEFAULT_LEASE_SECONDS * 1000).toISOString(),
    leaseGeneration: 1,
  };
  const admission = db.transaction((tx) => {
    const work = getWorkItemByIdWithClient(tx, workItemId);
    if (!work) return null;
    const latest = getLatestAttemptWithClient(tx, work.id);
    if (latest) return { kind: "deduplicated", workItem: work, attempt: latest } as const;
    if (!isPendingOrdinaryWork(work)) return null;

    const live = work.policyId ? getPolicyByIdWithClient(tx, work.policyId) : null;
    if (!isLearningLoopGloballyEnabled() || (live && !shouldRunExtraction(live))) {
      return { kind: "skipped", reason: "disabled", policyId: work.policyId } as const;
    }
    if (!live) {
      return recordAdmissionFailure(
        tx, work, lease,
        "Extraction admission failed: the original policy is unavailable. An authorized human can start new extraction work under an enabled replacement policy.",
      );
    }
    const frozen = resolveFrozenFirstAttemptInputs(work, live);
    if (!frozen) return recordAdmissionFailure(tx, work, lease);

    return { ...createFirstAttempt(tx, work, lease), frozen };
  }, { behavior: "immediate" });
  if (admission?.kind !== "admitted") return admission;

  return executeExtractionAttempt(
    db, admission.frozen.policy, admission.workItem, admission.attempt,
    restoreBoundaryTokens(admission.workItem), admission.frozen.dryRun, options?.recordDeferredProgress,
  );
}

// ---------------------------------------------------------------------------
// Canonical seam — runExtraction
// ---------------------------------------------------------------------------

/**
 * Run the canonical extraction lifecycle for one input.
 *
 * The returned disposition is the only authoritative source for the run's
 * outcome. Dedupe losers never emit completion and never mutate the existing
 * work item/attempt.
 */
export function runExtraction(input: RunExtractionInput): ExtractionRunDisposition {
  const nowIso = input.now ?? new Date().toISOString();
  const db = getDb();
  const { policy, habitatId, recovery } = input;

  // -------------------------------------------------------------------------
  // Step 0 — fresh_rerun gating.
  // -------------------------------------------------------------------------

  if (input.isFreshRerun) {
    if (input.actorType !== "human") {
      return {
        kind: "failed",
        workItem: null,
        attempt: null,
        stage: "fresh_rerun_gate",
        error: "fresh_rerun requires a human actor",
      };
    }
    if (!input.freshReason || input.freshReason.trim().length === 0) {
      return {
        kind: "failed",
        workItem: null,
        attempt: null,
        stage: "fresh_rerun_gate",
        error: "fresh_rerun requires a non-empty reason",
      };
    }
  }

  // -------------------------------------------------------------------------
  // Step 1 — resolve enabled policy; validate bounded window. Feature-off → skipped.
  // -------------------------------------------------------------------------

  if (!shouldRunExtraction(policy)) {
    return {
      kind: "skipped",
      reason: "disabled",
      policyId: policy.id,
    };
  }

  try {
    validatePolicyWindow({
      schedule: policy.schedule,
      windowSeconds: policy.windowSeconds,
      lookbackSeconds: policy.lookbackSeconds,
    });
  } catch {
    return {
      kind: "skipped",
      reason: "window_invalid",
      policyId: policy.id,
    };
  }

  // Source-type validation (defensive — should already be valid from CRUD).
  try {
    validateSourceTypes(policy.sourceTypes);
  } catch {
    return {
      kind: "skipped",
      reason: "window_invalid",
      policyId: policy.id,
    };
  }

  // -------------------------------------------------------------------------
  // Step 2 — capture each configured adapter's upper-bound token (before reservation).
  // -------------------------------------------------------------------------

  const selectedSourceTypes = new Set(policy.sourceTypes);
  const adapters = selectAdapters(selectedSourceTypes);

  // B7(a) fix: When resuming an existing work item (boot recovery), reuse its
  // captured window and boundary tokens — do NOT recompute or recapture.
  // Logical-work identity must be replay-safe: the same window, tokens, and
  // policy snapshot as the original run. Recomputing would collect different
  // data under the old logical-work identity.
  let window: { windowFrom: string; windowTo: string };
  const boundaryTokenMap = recovery
    ? restoreBoundaryTokens(recovery.workItem)
    : new Map<string, SourceBoundaryToken | null>();

  if (recovery) {
    const stored = recovery.workItem;
    window = { windowFrom: stored.windowFrom, windowTo: stored.windowTo };
  } else {
    window = computeWindow(policy, nowIso);
    // I3 fix: Store tokens in a Map keyed by sourceType so capture failures
    // don't shift tokens onto the wrong adapter's position.
    for (const adapter of adapters) {
      try {
        const token = adapter.captureBoundary({
          habitatId,
          windowFrom: window.windowFrom,
          windowTo: window.windowTo,
        });
        boundaryTokenMap.set(adapter.type, token);
      } catch (err) {
        // Boundary capture failure → store null so this source is NOT missing
        // from the map (which would shift subsequent adapters' tokens).
        boundaryTokenMap.set(adapter.type, null);
        logger.warn(
          { err, sourceType: adapter.type, habitatId },
          "Extraction boundary capture failed",
        );
      }
    }
  }

  // Build the serializable boundary token map from successful captures only.
  const boundaryTokens: SourceBoundaryToken[] = [];
  for (const [, token] of boundaryTokenMap) {
    if (token) boundaryTokens.push(token);
  }

  const serializedTokens = serializeBoundaryTokens(boundaryTokens);

  const leaseOwner = makeLeaseOwner(input.actorType, input.actorId);
  const leaseExpiresAt = new Date(
    Date.parse(nowIso) + DEFAULT_LEASE_SECONDS * 1000,
  ).toISOString();
  const firstLease = { deliveryMode: input.deliveryMode, leaseOwner, leaseExpiresAt, leaseGeneration: 1 };

  // -------------------------------------------------------------------------
  // Step 3 — reserve logical work by `logical_work_key`.
  // -------------------------------------------------------------------------

  // B9 fix: Derive rerunGeneration monotonically from MAX(rerun_generation)+1
  // for this policy. Fresh-rerun allocation uses BEGIN IMMEDIATE so SQLite
  // reserves the write lock before read-MAX; a contending connection waits for
  // the first allocation to commit, then reads the new MAX.
  const extractorVersion = BUILTIN_EXTRACTOR_VERSION;
  const policyVersion = policy.version;
  const policySnapshotData = snapshotPolicy(policy, input.dryRun === true);

  let workItem: ExtractionWorkItemRow;

  if (recovery) {
    workItem = recovery.workItem;
  } else if (input.isFreshRerun) {
    // Allocate generation and lineage with attempt 1 under the same writer lock.
    const admission = db.transaction((tx) => {
      if (!getLivePolicyForAdmission(tx, policy, habitatId)) {
        return { kind: "skipped", reason: "disabled", policyId: policy.id } as const;
      }
      const maxGenRow = tx
        .select({ maxGen: sql<number>`COALESCE(MAX(${extractionWorkItems.rerunGeneration}), 0)` })
        .from(extractionWorkItems)
        .where(eq(extractionWorkItems.policyId, policy.id))
        .all()[0];
      const gen = (maxGenRow?.maxGen ?? 0) + 1;

      let supersedes = input.supersedesWorkId ?? null;
      if (!supersedes) {
        const latestWork = tx
          .select()
          .from(extractionWorkItems)
          .where(eq(extractionWorkItems.policyId, policy.id))
          .orderBy(sql`${extractionWorkItems.rerunGeneration} DESC`)
          .all()[0];
        if (latestWork) {
          supersedes = latestWork.id;
        }
      }

      const key = computeLogicalWorkKey({
        habitatId,
        extractorKey: policy.extractorKey,
        extractorVersion,
        policyVersion,
        windowFrom: window.windowFrom,
        windowTo: window.windowTo,
        sourceTypes: policy.sourceTypes,
        sourceBoundaryTokens: serializedTokens,
        rerunGeneration: gen,
      });

      const reservation = reserveWorkItemWithClient(tx, {
        habitatId,
        policyId: policy.id,
        extractorKey: policy.extractorKey,
        extractorVersion,
        policyVersion,
        windowFrom: window.windowFrom,
        windowTo: window.windowTo,
        sourceBoundaryTokens: serializedTokens,
        logicalWorkKey: key,
        deliveryMode: input.deliveryMode,
        rerunGeneration: gen,
        supersedesWorkId: supersedes,
        freshReason: input.freshReason ?? null,
        policySnapshot: policySnapshotData,
      });

      const work = reservation.workItem;
      if (reservation.outcome === "already_exists") {
        return { kind: "deduplicated", workItem: work, attempt: getLatestAttemptWithClient(tx, work.id) } as const;
      }
      return createFirstAttempt(tx, work, firstLease);
    }, { behavior: "immediate" });

    if (admission.kind !== "admitted") return admission;
    return executeExtractionAttempt(
      db, policy, admission.workItem, admission.attempt, boundaryTokenMap, input.dryRun === true,
    );
  } else {
    // Normal (non-fresh-rerun, non-boot-recovery) path.
    const logicalWorkKey = computeLogicalWorkKey({
      habitatId,
      extractorKey: policy.extractorKey,
      extractorVersion,
      policyVersion,
      windowFrom: window.windowFrom,
      windowTo: window.windowTo,
      sourceTypes: policy.sourceTypes,
      sourceBoundaryTokens: serializedTokens,
      rerunGeneration: 0,
    });

    // Reserve and acquire on the same connection before releasing the writer lock.
    const admission = db.transaction((tx) => {
      const live = getLivePolicyForAdmission(tx, policy, habitatId);
      if (!live) {
        return { kind: "skipped", reason: "disabled", policyId: policy.id } as const;
      }
      const reservation = reserveWorkItemWithClient(tx, {
        habitatId,
        policyId: policy.id,
        extractorKey: policy.extractorKey,
        extractorVersion,
        policyVersion,
        ...window,
        sourceBoundaryTokens: serializedTokens,
        logicalWorkKey,
        deliveryMode: input.deliveryMode,
        supersedesWorkId: input.supersedesWorkId ?? null,
        policySnapshot: policySnapshotData,
      });
      const work = reservation.workItem;
      if (reservation.outcome === "created") {
        return createFirstAttempt(tx, work, firstLease);
      }

      const latest = getLatestAttemptWithClient(tx, work.id);
      if (latest || !isPendingOrdinaryWork(work)) {
        return { kind: "deduplicated", workItem: work, attempt: latest } as const;
      }

      // A matching key excludes both policy ID and dry-run intent. Check the
      // persisted envelope and require explicit, equivalent frozen inputs.
      const mismatch = {
        kind: "failed", workItem: work, attempt: null,
        stage: "first_attempt_intent_mismatch",
        error: "Pending extraction has different frozen inputs or intent. Retry the original request or wait for boot recovery.",
      } as const;
      if (work.policyId !== policy.id || work.habitatId !== habitatId ||
          work.extractorKey !== policy.extractorKey || work.extractorVersion !== extractorVersion ||
          work.policyVersion !== policyVersion || work.windowFrom !== window.windowFrom ||
          work.windowTo !== window.windowTo ||
          canonicalStringify(work.sourceBoundaryTokens) !== canonicalStringify(serializedTokens)) {
        return mismatch;
      }

      const frozen = resolveFrozenFirstAttemptInputs(work, live);
      if (!frozen) return recordAdmissionFailure(tx, work, firstLease);
      if (canonicalStringify(snapshotPolicy(frozen.policy, frozen.dryRun)) !== canonicalStringify(policySnapshotData)) {
        return mismatch;
      }

      return { ...createFirstAttempt(tx, work, firstLease), frozen };
    }, { behavior: "immediate" });

    if (admission.kind !== "admitted") return admission;
    const frozen = "frozen" in admission ? admission.frozen : undefined;
    return executeExtractionAttempt(
      db,
      frozen?.policy ?? policy,
      admission.workItem,
      admission.attempt,
      frozen ? restoreBoundaryTokens(admission.workItem) : boundaryTokenMap,
      frozen?.dryRun ?? (input.dryRun === true),
    );
  }

  // -------------------------------------------------------------------------
  // Step 4 — acquire a fenced attempt lease.
  // -------------------------------------------------------------------------

  // The latest-parent check and child insert must share the writer lock. A
  // unique attempt number alone also permits two sequential children.
  const attemptResult = db.transaction((tx) => {
    const currentWork = getWorkItemByIdWithClient(tx, workItem.id);
    const parent = getLatestAttemptWithClient(tx, workItem.id);
    if (!currentWork || (currentWork.status !== "pending" && currentWork.status !== "running") ||
        currentWork.completedByAttemptId !== null || parent?.id !== recovery.parentAttemptId ||
        parent.status !== "failed" || parent.error !== BOOT_RECOVERY_LEASE_EXPIRED) {
      return null;
    }

    // Policy updates may race snapshot resolution. Check the live authority
    // again under the reservation lock while keeping the original run inputs.
    const live = currentWork.policyId ? getPolicyByIdWithClient(tx, currentWork.policyId) : null;
    if (!live || !shouldRunExtraction(live)) return "disabled" as const;

    return createAttemptWithClient(tx, {
      ...firstLease,
      workItemId: workItem.id,
      parentAttemptId: parent.id,
      leaseGeneration: parent.leaseGeneration + 1,
    });
  }, { behavior: "immediate" });

  if (attemptResult === "disabled") {
    return { kind: "skipped", reason: "disabled", policyId: policy.id };
  }
  if (attemptResult?.outcome !== "created") {
    return {
      kind: "deduplicated",
      workItem,
      attempt: null,
    };
  }
  const attempt = attemptResult.attempt;
  recovery.onChildCreated();
  return executeExtractionAttempt(db, policy, workItem, attempt, boundaryTokenMap, input.dryRun === true);
}

function executeExtractionAttempt(
  db: ExtractionDbClient,
  policy: LearningLoopPolicyRow,
  workItem: ExtractionWorkItemRow,
  attempt: ExtractionAttemptRow,
  boundaryTokenMap: ReadonlyMap<string, SourceBoundaryToken | null>,
  dryRun: boolean,
  recordDeferredProgress = false,
): ExtractionRunDisposition {
  const { habitatId, extractorVersion, windowFrom, windowTo } = workItem;
  const { leaseOwner, leaseGeneration } = attempt;
  const adapters = selectAdapters(new Set(policy.sourceTypes));

  // -------------------------------------------------------------------------
  // Step 5 — collect each source up to its captured boundary.
  // -------------------------------------------------------------------------

  const sourceSnapshots: SourceSnapshotEntry[] = [];
  const allObservations: ExtractionObservation[] = [];

  for (let i = 0; i < adapters.length; i++) {
    const adapter = adapters[i]!;
    // I3 fix: Look up token by sourceType from the Map, not by position.
    const token = boundaryTokenMap.get(adapter.type);
    if (token == null) {
      sourceSnapshots.push({
        sourceType: adapter.type,
        completeness: "partial",
        observationCount: 0,
        warnings: ["boundary_capture_failed"],
        watermarkAdvanced: false,
      });
      continue;
    }

    let batch: SourceBatch;
    try {
      const request: SourceWindowRequest = {
        habitatId,
        windowFrom,
        windowTo,
        boundaryToken: token,
      };
      batch = adapter.collect(request);
    } catch (err) {
      // Source collection failure → partial snapshot + warning, NEVER empty success.
      // The source's watermark does NOT advance.
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(
        { err: message, sourceType: adapter.type, habitatId },
        "Extraction source collection failed",
      );
      sourceSnapshots.push({
        sourceType: adapter.type,
        completeness: "partial",
        observationCount: 0,
        warnings: ["source_unavailable"],
        watermarkAdvanced: false,
      });
      continue;
    }

    // B8 fix: Use the batch's collectionOutcome discriminator to determine
    // watermark advancement. Only `collected` advances; `failed` does NOT.
    const isFailed = batch.collectionOutcome === "failed";
    const hasWarnings = batch.warnings.length > 0;
    const completeness = (isFailed || hasWarnings || batch.completeness === "partial")
      ? "partial"
      : "complete";

    sourceSnapshots.push({
      sourceType: adapter.type,
      completeness: completeness as "complete" | "partial",
      observationCount: batch.observations.length,
      warnings: batch.warnings,
      watermarkAdvanced: !isFailed, // Failed sources do NOT advance their watermark.
    });

    allObservations.push(...batch.observations);
  }

  // Build batch-by-ID map for validator + citation resolution.
  const batchById = new Map<string, ExtractionObservation>();
  for (const obs of allObservations) {
    batchById.set(obs.observationId, obs);
  }

  // -------------------------------------------------------------------------
  // Step 6 — privacy projection is already applied by catalog adapters.
  // (Experience observations are aggregate-only; lifecycle observations carry
  // full entity refs. No additional projection needed here.)
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Step 7 — invoke the pure built-in extractor.
  // -------------------------------------------------------------------------

  let candidates: ExtractionCandidate[];
  // B8(b)/I2 fix: Track extractor partiality separately — detector failures
  // must NOT be fabricated as a fake experience_aggregate source snapshot.
  // They contribute to the composite outcome as partial, not via watermark.
  let extractorPartial = false;
  try {
    const extractorResult = runBuiltinExtractor({
      observations: allObservations,
      policyConfig: policy.config,
      habitatId,
    });
    candidates = extractorResult.candidates;
    if (extractorResult.completeness === "partial") {
      extractorPartial = true;
      if (extractorResult.diagnostics.length > 0) {
        logger.warn(
          { diagnostics: extractorResult.diagnostics, habitatId },
          "Extraction detector failures recorded",
        );
      }
    }
  } catch (err) {
    // Extractor throw → no findings persisted; terminalize failed.
    const message = err instanceof Error ? err.message : String(err);
    return terminalizeFailed(db, workItem, attempt, "extractor_throw", message, sourceSnapshots, 0, 0, 0, 0);
  }

  // -------------------------------------------------------------------------
  // Step 8 — validate every candidate; reject invalid ones.
  // -------------------------------------------------------------------------

  let validated = 0;
  let rejected = 0;
  const validCandidates: ExtractionCandidate[] = [];

  for (const candidate of candidates) {
    const result = validateCandidate(candidate, batchById, policy, habitatId);
    if (result.valid) {
      validated++;
      validCandidates.push(candidate);
    } else {
      rejected++;
      logger.debug(
        { errors: result.errors, clientKey: candidate.clientKey },
        "Extraction candidate rejected by validator",
      );
    }
  }

  // -------------------------------------------------------------------------
  // Step 9 — persist valid candidates; terminalize; emit completion.
  // -------------------------------------------------------------------------

  // dry_run: persist NO findings, but terminalize the attempt with diagnostics.
  if (dryRun) {
    const outcome = extractorPartial || sourceSnapshots.some((s) => s.completeness === "partial")
      ? "partial"
      : "succeeded";

    return terminalizeWithDiagnostics(
      db,
      workItem,
      attempt,
      outcome,
      sourceSnapshots,
      { emitted: candidates.length, validated, persisted: 0, deduplicated: 0, rejected },
      true,
    );
  }

  let persisted = 0;
  let deduplicated = 0;

  for (const candidate of validCandidates) {
    // Resolve citations to citation inputs.
    const { citations, observations: citedObs } = buildCitationInputs(candidate, batchById);

    if (citations.length === 0) {
      rejected++;
      continue;
    }

    // Compute identity hashes.
    const fingerprint = computeFingerprint(candidate);
    const evidenceDigest = computeEvidenceDigest(citedObs);

    // Derive scope refs.
    const scopeRefs = buildScopeRefInputs(citedObs, citations, habitatId);

    // Determine visibility ceiling.
    const obsVisibilities = citedObs.map((o) => o.visibilityClass);
    const visibilityCeiling = obsVisibilities.length > 0
      ? mostRestrictiveVisibility(obsVisibilities)
      : "human_reviewer" as ExtractionVisibilityClass;

    // Determine completeness.
    const hasPartialSources = sourceSnapshots.some((s) => s.completeness === "partial");
    const completeness: ExtractionFindingCompleteness =
      candidate.completeness === "partial" || hasPartialSources ? "partial" : "complete";

    const persistInput: PersistCandidateInput = {
      attemptId: attempt.id,
      workItemId: workItem.id,
      leaseOwner,
      leaseGeneration,
      habitatId,
      firstAttemptId: attempt.id,
      fingerprint,
      evidenceDigest,
      extractorKey: policy.extractorKey,
      extractorVersion,
      findingType: candidate.findingType,
      subject: candidate.subject,
      body: candidate.body,
      structuredPayload: candidate.structuredPayload ?? null,
      confidence: candidate.confidence,
      sampleSize: candidate.sampleSize,
      completeness,
      visibilityCeiling,
      caveats: candidate.caveats,
      // lineageRootId and revision are now derived by the repository:
      // revision 1 self-roots (lineage_root_id = finding id), and changed
      // evidence creates a linked revision of the prior finding.
      citations,
      scopeRefs,
    };

    try {
      const result = db.transaction((tx) => {
        const write = persistCandidateWithClient(tx, persistInput);
        if (recordDeferredProgress && write.outcome !== "fence_mismatch") {
          recordDeferredAttemptProgressWithClient(tx, persistInput, {
            candidateCount: candidates.length,
            persistedCount: persisted + Number(write.outcome === "created"),
            deduplicatedCount: deduplicated + Number(write.outcome === "recurrence"),
          });
        }
        return write;
      });

      if (result.outcome === "fence_mismatch") {
        // Stale fence — cannot persist. This attempt lost ownership.
        return terminalizeFailed(
          db, workItem, attempt, "fence_mismatch_during_persist",
          "Attempt fence mismatch during candidate persistence",
          sourceSnapshots, candidates.length, validated, persisted, rejected,
        );
      }

      if (result.outcome === "recurrence") {
        deduplicated++;
      } else {
        persisted++;
      }
    } catch (err) {
      // Deferred writes do not wait for a busy SQLite writer. Keep the attempt
      // recoverable instead of treating a failed write as a rejected candidate.
      if (recordDeferredProgress) throw err;
      // Per-finding persistence failure: roll back that finding and continue.
      // The transaction rollback ensures no partial rows.
      logger.warn(
        { err, clientKey: candidate.clientKey },
        "Extraction candidate persistence failed",
      );
      rejected++;
    }
  }

  // Determine composite outcome. Partial if any source failed (watermark
  // not advanced) OR the extractor reported partial completeness (detector
  // failures). Otherwise succeeded — even with zero findings (an honest
  // empty result, not an error).
  const finalOutcome: "succeeded" | "partial" =
    extractorPartial || sourceSnapshots.some((s) => !s.watermarkAdvanced)
      ? "partial"
      : "succeeded";

  return terminalizeWithDiagnostics(
    db,
    workItem,
    attempt,
    finalOutcome,
    sourceSnapshots,
    { emitted: candidates.length, validated, persisted, deduplicated, rejected },
  );
}

// ---------------------------------------------------------------------------
// Terminalization helpers
// ---------------------------------------------------------------------------

/**
 * Terminalize the attempt and work item with diagnostics. Emits completion
 * exactly once — only if the owned `running → terminal` transition succeeds.
 */
function terminalizeWithDiagnostics(
  db: ReturnType<typeof getDb>,
  workItem: ExtractionWorkItemRow,
  attempt: ExtractionAttemptRow,
  outcome: "succeeded" | "partial",
  sources: SourceSnapshotEntry[],
  candidates: { emitted: number; validated: number; persisted: number; deduplicated: number; rejected: number },
  dryRun = false,
): ExtractionRunDisposition {
  // B8(4) fix: candidateCount is the emitted count, NOT validated + rejected
  // (which double-counts post-validation rejections).
  const candidateCount = candidates.emitted;
  const attemptStatus = outcome === "succeeded" ? "succeeded" as const : "partial" as const;
  const workStatus = outcome === "succeeded" ? "succeeded" as const : "partial" as const;

  // Terminalize the attempt (owned transition only) with source snapshot (B8(1)).
  const attemptResult = terminalizeAttemptWithClient(db, {
    attemptId: attempt.id,
    workItemId: workItem.id,
    leaseOwner: attempt.leaseOwner,
    leaseGeneration: attempt.leaseGeneration,
    status: attemptStatus,
    candidateCount,
    persistedCount: candidates.persisted,
    deduplicatedCount: candidates.deduplicated,
    sourceSnapshot: sources as unknown as Record<string, unknown>[],
  });

  if (attemptResult.outcome !== "terminalized") {
    // Lost the race — another finalizer won. Do not emit completion.
    logger.warn(
      { attemptId: attempt.id, outcome: attemptResult.outcome },
      "Extraction attempt terminalization lost the race",
    );
    return {
      kind: "failed",
      workItem,
      attempt: attemptResult.outcome === "not_found" ? null : (attemptResult as { attempt: ExtractionAttemptRow }).attempt,
      stage: "terminalization_race",
      error: `Attempt terminalization outcome: ${attemptResult.outcome}`,
    };
  }

  const terminalAttempt = attemptResult.attempt;

  // B8(3) fix: Terminalize the work item in ALL cases, including dry-run.
  // Previously dry-run skipped work-item terminalization, leaving a pending
  // work row forever. Now dry-run terminalizes with a truthful status.
  {
    const workResult = terminalizeWorkItemWithClient(db, {
      workItemId: workItem.id,
      attemptId: attempt.id,
      status: workStatus,
    });

    if (workResult.outcome !== "terminalized") {
      logger.warn(
        { workItemId: workItem.id, outcome: workResult.outcome, dryRun },
        "Extraction work item terminalization failed — recovery will reconcile",
      );
    }
  }

  // Emit exactly-once completion (owned transition).
  notifyExtractionRunCompleted({
    habitatId: workItem.habitatId,
    workItem,
    attempt: terminalAttempt,
    outcome,
  });

  return {
    kind: "executed",
    workItem,
    attempt: terminalAttempt,
    outcome,
    sources,
    candidates,
  };
}

/**
 * Terminalize a failed attempt. Emits completion with `failed` outcome
 * only on the owned transition.
 */
function terminalizeFailed(
  db: ReturnType<typeof getDb>,
  workItem: ExtractionWorkItemRow,
  attempt: ExtractionAttemptRow,
  stage: string,
  error: string,
  sources: SourceSnapshotEntry[],
  emitted: number,
  validated: number,
  persisted: number,
  _rejected: number,
): ExtractionRunDisposition {
  const candidateCount = emitted;

  const attemptResult = terminalizeAttemptWithClient(db, {
    attemptId: attempt.id,
    workItemId: workItem.id,
    leaseOwner: attempt.leaseOwner,
    leaseGeneration: attempt.leaseGeneration,
    status: "failed",
    candidateCount,
    persistedCount: persisted,
    error,
    sourceSnapshot: sources as unknown as Record<string, unknown>[],
  });

  if (attemptResult.outcome === "terminalized") {
    terminalizeWorkItemWithClient(db, {
      workItemId: workItem.id,
      attemptId: attempt.id,
      status: "failed",
    });
    notifyExtractionRunCompleted({
      habitatId: workItem.habitatId,
      workItem,
      attempt: attemptResult.attempt,
      outcome: "failed",
    });
  }

  return {
    kind: "failed",
    workItem,
    attempt: attemptResult.outcome === "terminalized" ? attemptResult.attempt : attempt,
    stage,
    error,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Compute the most-restrictive visibility from a list.
 */
function mostRestrictiveVisibility(
  classes: ExtractionVisibilityClass[],
): ExtractionVisibilityClass {
  const rank: Record<ExtractionVisibilityClass, number> = {
    aggregate_only: 0,
    human_reviewer: 1,
    habitat_member: 2,
  };
  if (classes.length === 0) return "human_reviewer";
  let result = classes[0]!;
  for (const cls of classes) {
    if (rank[cls] < rank[result]) result = cls;
  }
  return result;
}
