/**
 * Extraction review service — human-only queue/list/detail, CAS decisions,
 * citation re-resolution, and append-only review history.
 *
 * Every decision uses `expectedDecisionVersion` CAS via {@link reviewCasWithClient}:
 * concurrent reviewers receive 409 rather than last-write-wins. Accept/reject
 * require a reason; request_revision records feedback only (does not mutate
 * the finding). Citation re-resolution runs through the source catalog adapter
 * on decision and promotion eligibility, recording resolved states at decision
 * time.
 *
 * Privacy: audit events/SSE payloads carry NO raw source bodies or Experience
 * contributor data. Aggregate-only citations expose bands/caveats only.
 */
import { getDb } from "../db/index.js";
import {
  reviewCasWithClient,
  getReviewsByFindingWithClient,
  getFindingByIdWithClient,
  getFindingsByHabitatWithClient,
  listProposedFindingsPageWithClient,
  getCitationsByFindingWithClient,
  getScopeRefsByFindingWithClient,
  type FindingKeyset,
  type ReviewCasInput,
} from "../repositories/extraction/index.js";
import { getAdapter, type ResolveRef, type ViewerContext } from "./extractionSourceCatalog/index.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import { notFound, conflict, badRequest } from "../errors.js";
import type {
  ExtractedFindingRow,
  ExtractedFindingReviewRow,
  ExtractionReviewDecision,
  CitationResolutionState,
  ExtractionVisibilityClass,
  ExtractionFindingType,
} from "@orcy/shared";

// ---------------------------------------------------------------------------
// Review queue + detail (human-only)
// ---------------------------------------------------------------------------

export interface ReviewQueueEntry {
  id: string;
  findingType: ExtractionFindingType;
  subject: string;
  confidence: number;
  sampleSize: number;
  completeness: string;
  visibilityCeiling: ExtractionVisibilityClass;
  decisionVersion: number;
  firstSeenAt: string;
  lastSeenAt: string;
  occurrenceCount: number;
}

export interface ReviewQueuePage {
  findings: ReviewQueueEntry[];
  /** Token that continues the queue, or null when this page is the last one. */
  nextCursor: string | null;
}

export interface ReviewQueueFilters {
  findingType?: ExtractionFindingType;
  limit?: number;
  /** Position of the last entry served on the previous page. */
  cursor?: FindingKeyset;
}

/**
 * The representation the queue issues for `lastSeenAt`: `Date#toISOString()`,
 * an ISO-8601 UTC instant with milliseconds.
 */
const ISSUED_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * True only for text that `Date#toISOString()` writes. The shape alone is not
 * enough: `Date.parse` accepts `2026-02-30` and `24:00:00` and silently moves
 * them to the next valid instant.
 */
function isIssuedInstant(text: string): boolean {
  if (!ISSUED_INSTANT.test(text)) return false;
  const instant = new Date(text);
  return Number.isFinite(instant.getTime()) && instant.toISOString() === text;
}

/**
 * Parse a continuation token into the position it continues from, or null
 * unless the token has exactly the form this service emits: canonical
 * base64url of `[lastSeenAt, id]` with an instant as the queue issues it.
 *
 * This checks the token's form and structure, not whether it was ever issued:
 * a token built in that form is a position, and what it returns is decided by
 * the caller's Habitat admission and the request's filters.
 */
export function parseReviewQueueCursor(raw: string): FindingKeyset | null {
  try {
    const parts: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (
      Array.isArray(parts) &&
      parts.length === 2 &&
      parts.every((part) => typeof part === "string" && part.length > 0)
    ) {
      const [lastSeenAt, id] = parts as [string, string];
      const position = { lastSeenAt, id };
      // `lastSeenAt` must be an instant as the queue issues it. `id` stays an
      // opaque tie-break key: the findings table does not constrain its text.
      // Decoding is lenient and JSON has many spellings for one value, so the
      // position is encoded again and must reproduce the token: "token!" and
      // "token=" decode to the bytes of "token", and a padded, re-alphabeted or
      // respelled token decodes to the same position.
      return isIssuedInstant(lastSeenAt) && encodeReviewQueueCursor(position) === raw
        ? position
        : null;
    }
  } catch {
    // Undecodable or not JSON.
  }
  return null;
}

function encodeReviewQueueCursor(position: FindingKeyset): string {
  return Buffer.from(JSON.stringify([position.lastSeenAt, position.id])).toString("base64url");
}

/**
 * One page of proposed findings awaiting human review, newest first.
 *
 * Order is lastSeenAt descending, then id descending. A cursor is the position
 * of the last entry served, not a snapshot, and every call reads the queue
 * live: a proposal decided after an earlier page is gone, and one seen again
 * since then has moved ahead of the cursor onto a fresh first page. A traversal
 * never skips a proposal still waiting past its cursor, and never repeats one.
 */
export function getReviewQueue(
  habitatId: string,
  filters?: ReviewQueueFilters,
): ReviewQueuePage {
  // The route schema bounds `limit` for HTTP; this bound covers other callers,
  // so a page is always 1 to 100 entries and never reads past that.
  const requested = filters?.limit ?? 50;
  const limit = Number.isNaN(requested) ? 50 : Math.min(Math.max(Math.floor(requested), 1), 100);
  // One row past the limit tells whether another page follows.
  const rows = listProposedFindingsPageWithClient(getDb(), {
    habitatId,
    findingType: filters?.findingType,
    after: filters?.cursor,
    limit: limit + 1,
  });
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const anchor = page.at(-1);

  return {
    findings: page.map((f) => ({
      id: f.id,
      findingType: f.findingType,
      subject: f.subject,
      confidence: f.confidence,
      sampleSize: f.sampleSize,
      completeness: f.completeness,
      visibilityCeiling: f.visibilityCeiling,
      decisionVersion: f.decisionVersion,
      firstSeenAt: f.firstSeenAt,
      lastSeenAt: f.lastSeenAt,
      occurrenceCount: f.occurrenceCount,
    })),
    nextCursor: hasMore && anchor ? encodeReviewQueueCursor(anchor) : null,
  };
}

// ---------------------------------------------------------------------------
// Finding detail with citations (human-only)
// ---------------------------------------------------------------------------

export interface CitationSummary {
  id: string;
  sourceType: string;
  role: string;
  visibilityClass: ExtractionVisibilityClass;
  completeness: string;
  /** Re-resolved state at read time. */
  resolutionState: CitationResolutionState;
  /** Present only for available citations with non-aggregate visibility. */
  occurredAt: string | null;
  entityRefs: Array<{ type: string; id: string }> | null;
}

export interface FindingDetail {
  finding: ExtractedFindingRow;
  citations: CitationSummary[];
  reviews: ExtractedFindingReviewRow[];
  scopeRefs: ReturnType<typeof getScopeRefsByFindingWithClient>;
}

/**
 * Get full finding detail with re-resolved citation states.
 *
 * For aggregate-only citations: entity refs and source IDs are omitted (no
 * drill-down). For unauthorized/dangling citations: only the resolution state
 * marker is shown.
 */
export function getFindingDetail(
  habitatId: string,
  findingId: string,
): FindingDetail {
  const finding = getFindingByIdWithClient(getDb(), findingId);
  if (!finding || finding.habitatId !== habitatId) {
    throw notFound("Finding not found");
  }

  const citations = getCitationsByFindingWithClient(getDb(), findingId);
  const reviews = getReviewsByFindingWithClient(getDb(), findingId);
  const scopeRefs = getScopeRefsByFindingWithClient(getDb(), findingId);
  const citationSummaries = resolveCitationSummaries(citations, habitatId);

  return { finding, citations: citationSummaries, reviews, scopeRefs };
}

// ---------------------------------------------------------------------------
// Human accepted-finding list (broader than agent query — no task bound)
// ---------------------------------------------------------------------------

export interface HumanFindingFilters {
  findingType?: ExtractionFindingType;
  domain?: string;
  maxAgeSeconds?: number;
  limit?: number;
}

export interface HumanFindingSummary {
  id: string;
  findingType: ExtractionFindingType;
  subject: string;
  confidence: number;
  sampleSize: number;
  completeness: string;
  visibilityCeiling: ExtractionVisibilityClass;
  citationCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

/** Human-only list of accepted findings in the habitat (no task predicate). */
export function listAcceptedFindings(
  habitatId: string,
  filters?: HumanFindingFilters,
): HumanFindingSummary[] {
  const limit = Math.min(filters?.limit ?? 25, 100);
  let findings = getFindingsByHabitatWithClient(getDb(), habitatId)
    .filter((f) => f.status === "accepted" && f.completeness !== "stale");

  if (filters?.findingType) {
    findings = findings.filter((f) => f.findingType === filters.findingType);
  }
  if (filters?.domain) {
    const domain = filters.domain.toLowerCase();
    findings = findings.filter((f) =>
      getScopeRefsByFindingWithClient(getDb(), f.id).some(
        (r) => r.scopeType === "domain" && r.scopeId.toLowerCase() === domain,
      ),
    );
  }
  if (filters?.maxAgeSeconds) {
    const cutoff = new Date(Date.now() - filters.maxAgeSeconds * 1000).toISOString();
    findings = findings.filter((f) => f.lastSeenAt >= cutoff);
  }

  return findings
    .toSorted((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
    .slice(0, limit)
    .map((f) => ({
      id: f.id,
      findingType: f.findingType,
      subject: f.subject,
      confidence: f.confidence,
      sampleSize: f.sampleSize,
      completeness: f.completeness,
      visibilityCeiling: f.visibilityCeiling,
      citationCount: getCitationsByFindingWithClient(getDb(), f.id).length,
      firstSeenAt: f.firstSeenAt,
      lastSeenAt: f.lastSeenAt,
    }));
}

// ---------------------------------------------------------------------------
// Decisions (human-only, CAS-protected)
// ---------------------------------------------------------------------------

export interface DecisionInput {
  habitatId: string;
  findingId: string;
  reviewerId: string;
  expectedDecisionVersion: number;
  reason?: string;
}

/** Accept a proposed finding. Reason required. Re-resolves citations at decision time. */
export function acceptFinding(input: DecisionInput): ExtractedFindingRow {
  if (!input.reason?.trim()) {
    throw badRequest("A reason is required for accept decisions");
  }
  return executeDecision(input, "accept");
}

/** Reject a proposed finding. Reason required. */
export function rejectFinding(input: DecisionInput): ExtractedFindingRow {
  if (!input.reason?.trim()) {
    throw badRequest("A reason is required for reject decisions");
  }
  return executeDecision(input, "reject");
}

/**
 * Request revision: records feedback only. Does NOT mutate the finding status
 * or decision version in a breaking way. A new immutable revision must supersede.
 */
export function requestRevision(input: DecisionInput): { recorded: true } {
  const finding = getFindingByIdWithClient(getDb(), input.findingId);
  if (!finding || finding.habitatId !== input.habitatId) {
    throw notFound("Finding not found");
  }

  const resolvedStates = resolveCitationStates(input.habitatId, input.findingId);
  const db = getDb();

  const casInput: ReviewCasInput = {
    findingId: input.findingId,
    decision: "request_revision",
    reason: input.reason ?? null,
    reviewerType: "human",
    reviewerId: input.reviewerId,
    expectedDecisionVersion: input.expectedDecisionVersion,
    resolvedCitationStates: resolvedStates,
  };

  const result = db.transaction((tx) => reviewCasWithClient(tx, casInput));
  if (result.outcome === "version_conflict") {
    throw conflict("Finding decision version mismatch — another reviewer acted first");
  }
  if (result.outcome === "illegal_source_state") {
    throw conflict(
      `Finding cannot be request_revision from status "${result.fromState}"`,
    );
  }

  emitDecisionSSE(input.habitatId, input.findingId, "request_revision");
  return { recorded: true };
}

/**
 * Withdraw a finding (privacy/integrity invalidation). Status → withdrawn.
 * Uses the state-machine CAS path: only succeeds from `accepted` status with
 * the expected decision version. The `withdraw` decision is distinct from
 * `reject` so audit history distinguishes privacy invalidation from human rejection.
 * Wrapped in a transaction so the status CAS and review INSERT are atomic.
 */
export function withdrawFinding(input: DecisionInput): ExtractedFindingRow {
  const finding = getFindingByIdWithClient(getDb(), input.findingId);
  if (!finding || finding.habitatId !== input.habitatId) {
    throw notFound("Finding not found");
  }

  const resolvedStates = resolveCitationStates(input.habitatId, input.findingId);
  const db = getDb();

  const casInput: ReviewCasInput = {
    findingId: input.findingId,
    decision: "withdraw",
    reason: input.reason ?? "Withdrawn",
    reviewerType: "human",
    reviewerId: input.reviewerId,
    expectedDecisionVersion: input.expectedDecisionVersion,
    resolvedCitationStates: resolvedStates,
  };

  const result = db.transaction((tx) => reviewCasWithClient(tx, casInput));
  if (result.outcome === "version_conflict") {
    throw conflict("Finding decision version mismatch — another reviewer acted first");
  }
  if (result.outcome === "illegal_source_state") {
    throw conflict(
      `Finding cannot be withdrawn from status "${result.fromState}" — only accepted findings can be withdrawn`,
    );
  }

  emitDecisionSSE(input.habitatId, input.findingId, "withdrawn");
  return result.finding;
}

// ---------------------------------------------------------------------------
// Citation state refresh
// ---------------------------------------------------------------------------

/** Re-resolve and return current citation states for a finding. */
export function refreshCitationStates(
  habitatId: string,
  findingId: string,
): Array<{ sourceId: string; state: CitationResolutionState }> {
  const finding = getFindingByIdWithClient(getDb(), findingId);
  if (!finding || finding.habitatId !== habitatId) {
    throw notFound("Finding not found");
  }
  return resolveCitationStates(habitatId, findingId);
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function executeDecision(
  input: DecisionInput,
  decision: ExtractionReviewDecision,
): ExtractedFindingRow {
  const finding = getFindingByIdWithClient(getDb(), input.findingId);
  if (!finding || finding.habitatId !== input.habitatId) {
    throw notFound("Finding not found");
  }

  const resolvedStates = resolveCitationStates(input.habitatId, input.findingId);
  const db = getDb();

  const casInput: ReviewCasInput = {
    findingId: input.findingId,
    decision,
    reason: input.reason ?? null,
    reviewerType: "human",
    reviewerId: input.reviewerId,
    expectedDecisionVersion: input.expectedDecisionVersion,
    resolvedCitationStates: resolvedStates,
  };

  // Wrap status-CAS + review-INSERT in one service-owned transaction.
  const result = db.transaction((tx) => reviewCasWithClient(tx, casInput));

  if (result.outcome === "version_conflict") {
    throw conflict("Finding decision version mismatch — another reviewer acted first");
  }
  if (result.outcome === "illegal_source_state") {
    throw conflict(
      `Finding cannot be ${decision} from status "${result.fromState}"`,
    );
  }

  emitDecisionSSE(input.habitatId, input.findingId, decision);
  return result.finding;
}

/** Resolve citation states through the source catalog adapters. */
function resolveCitationStates(
  habitatId: string,
  findingId: string,
): Array<{ sourceId: string; state: CitationResolutionState }> {
  const citations = getCitationsByFindingWithClient(getDb(), findingId);
  const viewer: ViewerContext = { habitatId };

  // Group by source type for adapter resolution
  const byType = new Map<string, ResolveRef[]>();
  for (const c of citations) {
    const group = byType.get(c.sourceType) ?? [];
    group.push({
      sourceType: c.sourceType,
      sourceId: c.sourceId,
      sourceVersion: c.sourceVersion,
      sourceDigest: c.sourceDigest,
    });
    byType.set(c.sourceType, group);
  }

  const result: Array<{ sourceId: string; state: CitationResolutionState }> = [];
  for (const [sourceType, refs] of byType) {
    try {
      const adapter = getAdapter(sourceType as never);
      const resolved = adapter.resolveByRefs(refs, viewer);
      for (const r of resolved) {
        result.push({ sourceId: r.ref.sourceId, state: r.state });
      }
    } catch {
      for (const r of refs) {
        result.push({ sourceId: r.sourceId, state: "dangling" });
      }
    }
  }

  return result;
}

/** Build citation summaries with re-resolved states, respecting aggregate-only privacy. */
function resolveCitationSummaries(
  citations: ReturnType<typeof getCitationsByFindingWithClient>,
  habitatId: string,
): CitationSummary[] {
  const viewer: ViewerContext = { habitatId };

  // Group by source type for adapter resolution
  const byType = new Map<string, ResolveRef[]>();
  for (const c of citations) {
    const group = byType.get(c.sourceType) ?? [];
    group.push({
      sourceType: c.sourceType,
      sourceId: c.sourceId,
      sourceVersion: c.sourceVersion,
      sourceDigest: c.sourceDigest,
    });
    byType.set(c.sourceType, group);
  }

  const stateMap = new Map<string, CitationResolutionState>();
  for (const [sourceType, refs] of byType) {
    try {
      const adapter = getAdapter(sourceType as never);
      const resolved = adapter.resolveByRefs(refs, viewer);
      for (const r of resolved) {
        stateMap.set(r.ref.sourceId, r.state);
      }
    } catch {
      for (const r of refs) {
        stateMap.set(r.sourceId, "dangling");
      }
    }
  }

  return citations.map((c) => {
    const state = stateMap.get(c.sourceId) ?? "dangling";
    const isAggregate = c.visibilityClass === "aggregate_only";
    const showDetails = state === "available" && !isAggregate;

    return {
      id: c.id,
      sourceType: c.sourceType,
      role: c.role,
      visibilityClass: c.visibilityClass,
      completeness: c.completeness,
      resolutionState: state,
      occurredAt: showDetails ? c.occurredAt : null,
      entityRefs: showDetails ? c.entityRefs : null,
    };
  });
}

/** Emit a decision-changed or withdrawal SSE event (IDs + bounded state only). */
function emitDecisionSSE(
  habitatId: string,
  findingId: string,
  decision: string,
): void {
  try {
    if (decision === "withdrawn") {
      sseBroadcaster.publish(habitatId, {
        type: "extraction.finding_withdrawn",
        data: { habitatId, findingId },
      });
    } else {
      sseBroadcaster.publish(habitatId, {
        type: "extraction.decision_changed",
        data: { habitatId, findingId, decision },
      });
    }
  } catch {
    // SSE broadcast failure is non-fatal
  }
}
