/**
 * B10 — better-sqlite3 parity suite for Learning Loop ledger.
 *
 * Proves the driver-sensitive behaviors (SELECT changes(), UNIQUE race
 * classification, transaction rollback, CAS) work identically on the
 * production better-sqlite3 driver — not just sql.js.
 *
 * Uses `initDb()` (production startup) with file-backed temp databases,
 * matching the pattern in `productionMigrationChain.test.ts`.
 *
 * Coverage:
 *   1. Work reservation + forced post-precheck UNIQUE on logical_work_key.
 *   2. Attempt lease fencing (CAS on lease_owner + lease_generation).
 *   3. Review CAS + rollback (transactional atomicity).
 *   4. Candidate atomic rollback (subordinate INSERT failure rolls back finding).
 *   5. Wrapped UNIQUE classification (isUniqueConstraintViolation).
 *   6. Review queue keyset paging (text order, ties, filters before the limit).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { eq, and } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { v4 as uuid } from "uuid";
import { closeDb, initDb, getDb } from "../db/index.js";
import { join } from "node:path";
import { existsSync, unlinkSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import Database from "better-sqlite3";
import {
  reserveWorkItemWithClient,
  createAttemptWithClient,
  terminalizeAttemptWithClient,
  persistCandidateWithClient,
  reviewCasWithClient,
  listProposedFindingsPageWithClient,
  getChanges,
  isUniqueConstraintViolation,
  type CitationInput,
  type FindingKeyset,
} from "../repositories/extraction/index.js";
import {
  learningLoopPolicies,
  extractionWorkItems,
  extractionAttempts,
  extractedFindings,
  extractedFindingSources,
  extractedFindingReviews,
  habitats,
} from "../db/schema/index.js";
import { isSqliteError } from "../errors/sqlite.js";
import { requestRevision } from "../services/extractionReviewService.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import { FailingDbClient } from "./helpers/failingDbClient.js";
import type { ExtractionDbClient } from "../repositories/extraction/types.js";

const PACKAGE_ROOT = join(import.meta.dirname, "..", "..");
// Per-invocation ownership (mkdtemp): two concurrent Vitest invocations of
// this suite each get a unique temp directory, so neither can unlink the
// other's live database. Torn down in afterAll — this invocation's dir only.
const TEMP_DIR = mkdtempSync(join(PACKAGE_ROOT, ".test-b10-parity-"));
afterAll(() => {
  rmSync(TEMP_DIR, { recursive: true, force: true });
});

function ensureTempDir(): void {
  if (!existsSync(TEMP_DIR)) mkdirSync(TEMP_DIR, { recursive: true });
}

function cleanupDb(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(`${dbPath}${suffix}`)) {
      try { unlinkSync(`${dbPath}${suffix}`); } catch { /* ignore */ }
    }
  }
}

const DB_PATH = join(TEMP_DIR, "b10-parity.db");

describe("B10 — better-sqlite3 parity suite", () => {
  beforeEach(async () => {
    ensureTempDir();
    cleanupDb(DB_PATH);
    await initDb(DB_PATH);
    const db = getDb();
    db.insert(habitats).values({ id: "hab-parity", name: "Parity" }).run();
  });
  afterEach(() => {
    closeDb();
    cleanupDb(DB_PATH);
  });

  // ── 1. Work reservation + unique-race ───────────────────────────

  describe("work reservation + unique-race", () => {
    it("reserves a work item and rejects duplicate logical_work_key", () => {
      const db = getDb();
      const logicalKey = `lwkey-${uuid()}`;

      const r1 = reserveWorkItemWithClient(db, {
        habitatId: "hab-parity", policyId: null,
        extractorKey: "test", extractorVersion: 1, policyVersion: 1,
        windowFrom: "2026-06-01T00:00:00Z", windowTo: "2026-06-02T00:00:00Z",
        sourceBoundaryTokens: {}, logicalWorkKey: logicalKey,
        deliveryMode: "scheduled",
      });
      expect(r1.outcome).toBe("created");

      // Second reservation with same key → already_exists.
      const r2 = reserveWorkItemWithClient(db, {
        habitatId: "hab-parity", policyId: null,
        extractorKey: "test", extractorVersion: 1, policyVersion: 1,
        windowFrom: "2026-06-01T00:00:00Z", windowTo: "2026-06-02T00:00:00Z",
        sourceBoundaryTokens: {}, logicalWorkKey: logicalKey,
        deliveryMode: "scheduled",
      });
      expect(r2.outcome).toBe("already_exists");
      expect(r2.workItem.id).toBe(r1.workItem.id);
    });
  });

  // ── 2. Attempt lease fencing ────────────────────────────────────

  describe("attempt lease fencing (CAS)", () => {
    it("terminalizeAttempt succeeds with correct lease, fails with stale", () => {
      const db = getDb();
      const workItem = reserveWorkItemWithClient(db, {
        habitatId: "hab-parity", policyId: null,
        extractorKey: "test", extractorVersion: 1, policyVersion: 1,
        windowFrom: "2026-06-01T00:00:00Z", windowTo: "2026-06-02T00:00:00Z",
        sourceBoundaryTokens: {}, logicalWorkKey: `lwkey-${uuid()}`,
        deliveryMode: "scheduled",
      });
      if (workItem.outcome !== "created") throw new Error("setup failed");

      const attempt = createAttemptWithClient(db, {
        workItemId: workItem.workItem.id, deliveryMode: "scheduled",
        leaseOwner: "owner-1", leaseGeneration: 1,
        leaseExpiresAt: "2099-01-01T00:00:00Z",
      });
      if (attempt.outcome !== "created") throw new Error("attempt failed");

      // Correct lease → terminalizes.
      const ok = terminalizeAttemptWithClient(db, {
        attemptId: attempt.attempt.id, workItemId: workItem.workItem.id,
        leaseOwner: "owner-1", leaseGeneration: 1, status: "succeeded",
      });
      expect(ok.outcome).toBe("terminalized");

      // Create a second attempt with lease generation 2.
      const attempt2 = createAttemptWithClient(db, {
        workItemId: workItem.workItem.id, deliveryMode: "scheduled",
        leaseOwner: "owner-2", leaseGeneration: 2,
        leaseExpiresAt: "2099-01-01T00:00:00Z",
      });
      if (attempt2.outcome !== "created") throw new Error("attempt2 failed");

      // Stale lease (generation 1) → fence_mismatch.
      const stale = terminalizeAttemptWithClient(db, {
        attemptId: attempt2.attempt.id, workItemId: workItem.workItem.id,
        leaseOwner: "owner-1", leaseGeneration: 1, // STALE
        status: "succeeded",
      });
      expect(stale.outcome).toBe("fence_mismatch");
    });
  });

  // ── 3. Review CAS + rollback ────────────────────────────────────

  describe("review CAS + transactional rollback", () => {
    it("review CAS updates status and appends review row atomically", () => {
      const db = getDb();
      const findingId = uuid();
      const now = new Date().toISOString();
      const attemptId = `att-${uuid()}`;

      db.insert(extractedFindings).values({
        id: findingId, habitatId: "hab-parity",
        firstAttemptId: attemptId, lastSeenAttemptId: attemptId,
        lineageRootId: findingId, supersedesFindingId: null, revision: 1,
        extractorKey: "test", extractorVersion: 1,
        findingType: "lesson" as const,
        subject: "CAS test", body: "Body", structuredPayload: null,
        confidence: 0.8, sampleSize: 5,
        completeness: "complete" as const,
        visibilityCeiling: "habitat_member" as const,
        fingerprint: `fp-${findingId}`, evidenceDigest: `ed-${findingId}`,
        status: "proposed" as const, decisionVersion: 1,
        firstSeenAt: now, lastSeenAt: now, occurrenceCount: 1, caveats: [],
      }).run();

      // CAS: accept with correct version.
      const result = db.transaction((tx) =>
        reviewCasWithClient(tx, {
          findingId, decision: "accept", reason: "Good",
          reviewerType: "human", reviewerId: "reviewer-1",
          expectedDecisionVersion: 1,
        }),
      );
      expect(result.outcome).toBe("decided");

      // Verify status changed and review row exists.
      const finding = db.select().from(extractedFindings)
        .where(eq(extractedFindings.id, findingId)).all()[0];
      expect(finding?.status).toBe("accepted");
      expect(finding?.decisionVersion).toBe(2);
    });

    it("wrong version CAS returns version_conflict, no mutation", () => {
      const db = getDb();
      const findingId = uuid();
      const now = new Date().toISOString();
      const attemptId = `att-${uuid()}`;

      db.insert(extractedFindings).values({
        id: findingId, habitatId: "hab-parity",
        firstAttemptId: attemptId, lastSeenAttemptId: attemptId,
        lineageRootId: findingId, supersedesFindingId: null, revision: 1,
        extractorKey: "test", extractorVersion: 1,
        findingType: "lesson" as const,
        subject: "Conflict test", body: "Body", structuredPayload: null,
        confidence: 0.8, sampleSize: 5,
        completeness: "complete" as const,
        visibilityCeiling: "habitat_member" as const,
        fingerprint: `fp-${findingId}`, evidenceDigest: `ed-${findingId}`,
        status: "proposed" as const, decisionVersion: 5, // Already at version 5.
        firstSeenAt: now, lastSeenAt: now, occurrenceCount: 1, caveats: [],
      }).run();

      // CAS with wrong version (1 instead of 5) → version_conflict.
      const result = db.transaction((tx) =>
        reviewCasWithClient(tx, {
          findingId, decision: "accept", reason: "Wrong version",
          reviewerType: "human", reviewerId: "reviewer-1",
          expectedDecisionVersion: 1,
        }),
      );
      expect(result.outcome).toBe("version_conflict");

      // Verify no mutation.
      const finding = db.select().from(extractedFindings)
        .where(eq(extractedFindings.id, findingId)).all()[0];
      expect(finding?.decisionVersion).toBe(5); // Unchanged.
    });
  });

  it("refuses a second reviewer's stale revision request while the finding remains proposed", () => {
    const habitatId = "hab-parity";
    const findingId = uuid();
    const attemptId = uuid();
    const now = new Date().toISOString();
    getDb().insert(extractedFindings).values({
      id: findingId, habitatId,
      firstAttemptId: attemptId, lastSeenAttemptId: attemptId,
      lineageRootId: findingId, revision: 1,
      extractorKey: "test", extractorVersion: 1,
      findingType: "lesson", subject: "Revision feedback", body: "Body",
      confidence: 0.8, sampleSize: 5,
      completeness: "complete", visibilityCeiling: "habitat_member",
      fingerprint: `fp-${findingId}`, evidenceDigest: `ed-${findingId}`,
      status: "proposed", decisionVersion: 1,
      firstSeenAt: now, lastSeenAt: now, occurrenceCount: 1, caveats: [],
    }).run();

    function readStoredState() {
      const connection = new Database(DB_PATH, { readonly: true });
      try {
        const reader = drizzle(connection);
        return {
          finding: reader.select().from(extractedFindings)
            .where(eq(extractedFindings.id, findingId)).get(),
          reviews: reader.select().from(extractedFindingReviews)
            .where(eq(extractedFindingReviews.findingId, findingId)).all(),
        };
      } finally {
        connection.close();
      }
    }

    function prepareReview(reviewerId: string, reason: string) {
      const { finding } = readStoredState();
      if (!finding) throw new Error("Reviewer could not read the seeded finding");
      return { habitatId, findingId, reviewerId, reason, expectedDecisionVersion: finding.decisionVersion };
    }

    // Capture both reviewers' versions before either writes.
    const firstReview = prepareReview("reviewer-a", "Clarify the supporting evidence");
    const secondReview = prepareReview("reviewer-b", "Clarify the conclusion");
    expect(firstReview.expectedDecisionVersion).toBe(1);
    expect(secondReview.expectedDecisionVersion).toBe(1);

    const publish = vi.spyOn(sseBroadcaster, "publish");
    try {
      expect(requestRevision(firstReview)).toEqual({ recorded: true });
      const committedState = readStoredState();
      expect(committedState.finding).toMatchObject({ status: "proposed", decisionVersion: 2 });
      expect(committedState.reviews).toEqual([
        expect.objectContaining({
          findingId,
          decision: "request_revision",
          reason: firstReview.reason,
          reviewerType: "human",
          reviewerId: firstReview.reviewerId,
          expectedDecisionVersion: 1,
          resultingDecisionVersion: 2,
          resolvedCitationStates: [],
        }),
      ]);

      expect(() => requestRevision(secondReview)).toThrow(expect.objectContaining({
        statusCode: 409,
        code: "CONFLICT",
        message: "Finding decision version mismatch — another reviewer acted first",
      }));
      expect(readStoredState()).toEqual(committedState);
      expect(publish.mock.calls).toEqual([
        [habitatId, {
          type: "extraction.decision_changed",
          data: { habitatId, findingId, decision: "request_revision" },
        }],
      ]);
    } finally {
      publish.mockRestore();
    }
  });

  // ── 4. Candidate atomic rollback ────────────────────────────────

  describe("candidate atomic rollback", () => {
    it("citation INSERT failure rolls back the finding INSERT", () => {
      const db = getDb();

      const workItem = reserveWorkItemWithClient(db, {
        habitatId: "hab-parity", policyId: null,
        extractorKey: "test", extractorVersion: 1, policyVersion: 1,
        windowFrom: "2026-06-01T00:00:00Z", windowTo: "2026-06-02T00:00:00Z",
        sourceBoundaryTokens: {}, logicalWorkKey: `lwkey-${uuid()}`,
        deliveryMode: "scheduled",
      });
      if (workItem.outcome !== "created") throw new Error("setup failed");

      const attempt = createAttemptWithClient(db, {
        workItemId: workItem.workItem.id, deliveryMode: "scheduled",
        leaseOwner: "owner-1", leaseGeneration: 1,
        leaseExpiresAt: "2099-01-01T00:00:00Z",
      });
      if (attempt.outcome !== "created") throw new Error("attempt failed");

      // Persist with a citation that has a duplicate unique key to trigger failure.
      // First insert succeeds, second should fail inside the transaction.
      const citationId = uuid();
      const citation: CitationInput = {
        id: citationId, sourceType: "task_lifecycle_audit",
        sourceId: "task_event:rollback-test", sourceVersion: "v1",
        role: "supporting", visibilityClass: "habitat_member",
      };

      // First call: succeeds.
      const r1 = db.transaction((tx) =>
        persistCandidateWithClient(tx, {
          attemptId: attempt.attempt.id, workItemId: workItem.workItem.id,
          leaseOwner: "owner-1", leaseGeneration: 1,
          habitatId: "hab-parity", firstAttemptId: attempt.attempt.id,
          fingerprint: "fp-rollback", evidenceDigest: "ed-rollback",
          extractorKey: "test", extractorVersion: 1,
          findingType: "lesson" as const,
          subject: "Rollback test", body: "Body",
          confidence: 0.8, sampleSize: 5,
          completeness: "complete" as const,
          visibilityCeiling: "habitat_member" as const, caveats: [],
          citations: [citation], scopeRefs: [],
        }),
      );
      expect(r1.outcome).toBe("created");

      // Second call with the SAME citation unique key → UNIQUE violation → rollback.
      expect(() =>
        db.transaction((tx) =>
          persistCandidateWithClient(tx, {
            attemptId: attempt.attempt.id, workItemId: workItem.workItem.id,
            leaseOwner: "owner-1", leaseGeneration: 1,
            habitatId: "hab-parity", firstAttemptId: attempt.attempt.id,
            fingerprint: "fp-rollback-2", evidenceDigest: "ed-rollback-2",
            extractorKey: "test", extractorVersion: 1,
            findingType: "lesson" as const,
            subject: "Rollback test 2", body: "Body",
            confidence: 0.8, sampleSize: 5,
            completeness: "complete" as const,
            visibilityCeiling: "habitat_member" as const, caveats: [],
            citations: [citation], // Same citation ID → UNIQUE violation.
            scopeRefs: [],
          }),
        ),
      ).toThrow();

      // Verify the second finding was NOT persisted (rolled back).
      const findings = db.select().from(extractedFindings)
        .where(eq(extractedFindings.fingerprint, "fp-rollback-2")).all();
      expect(findings.length).toBe(0);
    });
  });

  // ── 5. UNIQUE constraint classification ─────────────────────────

  describe("wrapped UNIQUE classification", () => {
    it("classifies better-sqlite3 UNIQUE errors correctly", () => {
      const db = getDb();
      const id = uuid();

      // Insert a work item.
      db.insert(extractionWorkItems).values({
        id, habitatId: "hab-parity", policyId: null,
        extractorKey: "test", extractorVersion: 1, policyVersion: 1,
        windowFrom: "2026-01-01T00:00:00Z", windowTo: "2026-01-02T00:00:00Z",
        sourceBoundaryTokens: {}, logicalWorkKey: `unique-${uuid()}`,
        deliveryMode: "scheduled", rerunGeneration: 0, status: "pending",
      }).run();

      // Insert with same id → UNIQUE violation.
      let caughtError: unknown = null;
      try {
        db.insert(extractionWorkItems).values({
          id, habitatId: "hab-parity", policyId: null,
          extractorKey: "test2", extractorVersion: 1, policyVersion: 1,
          windowFrom: "2026-02-01T00:00:00Z", windowTo: "2026-02-02T00:00:00Z",
          sourceBoundaryTokens: {}, logicalWorkKey: `unique2-${uuid()}`,
          deliveryMode: "scheduled", rerunGeneration: 0, status: "pending",
        }).run();
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toBeTruthy();
      expect(isUniqueConstraintViolation(caughtError)).toBe(true);
    });

    it("SELECT changes() works on better-sqlite3", () => {
      const db = getDb();
      const id = uuid();

      db.insert(extractionWorkItems).values({
        id, habitatId: "hab-parity", policyId: null,
        extractorKey: "test-changes", extractorVersion: 1, policyVersion: 1,
        windowFrom: "2026-01-01T00:00:00Z", windowTo: "2026-01-02T00:00:00Z",
        sourceBoundaryTokens: {}, logicalWorkKey: `changes-${uuid()}`,
        deliveryMode: "scheduled", rerunGeneration: 0, status: "pending",
      }).run();

      // SELECT changes() right after INSERT should return 1.
      const changes = getChanges(db);
      expect(changes).toBeGreaterThanOrEqual(1);

      // An UPDATE that matches.
      db.update(extractionWorkItems)
        .set({ status: "running" })
        .where(eq(extractionWorkItems.id, id))
        .run();
      const updateChanges = getChanges(db);
      expect(updateChanges).toBe(1);

      // An UPDATE that does NOT match.
      db.update(extractionWorkItems)
        .set({ status: "succeeded" })
        .where(eq(extractionWorkItems.id, "nonexistent-id"))
        .run();
      const noChanges = getChanges(db);
      expect(noChanges).toBe(0);
    });
  });

  // ── 6. Review CAS + rollback (transactional atomicity proof) ────

  describe("review CAS + rollback", () => {
    it("review-row INSERT failure rolls back the CAS status update", () => {
      const db = getDb();
      const now = new Date().toISOString();
      const findingId = uuid();
      const attemptId = `att-${uuid()}`;

      // Insert a proposed finding.
      db.insert(extractedFindings).values({
        id: findingId, habitatId: "hab-parity",
        firstAttemptId: attemptId, lastSeenAttemptId: attemptId,
        lineageRootId: findingId, supersedesFindingId: null, revision: 1,
        extractorKey: "test", extractorVersion: 1,
        findingType: "lesson" as const,
        subject: "CAS rollback test", body: "Body", structuredPayload: null,
        confidence: 0.8, sampleSize: 5,
        completeness: "complete" as const,
        visibilityCeiling: "habitat_member" as const,
        fingerprint: `fp-${findingId}`, evidenceDigest: `ed-${findingId}`,
        status: "proposed" as const, decisionVersion: 1,
        firstSeenAt: now, lastSeenAt: now, occurrenceCount: 1, caveats: [],
      }).run();

      let failingClient: FailingDbClient | null = null;
      expect(() =>
        db.transaction((tx) => {
          failingClient = new FailingDbClient(tx as never, {
            failAtWriteN: 2,
            errorFactory: () => new Error("B10_REVIEW_INSERT_FAILURE"),
          });
          return reviewCasWithClient(
            failingClient as unknown as ExtractionDbClient,
            {
              findingId,
              decision: "accept",
              reason: "Exercise real CAS then fail review INSERT",
              reviewerType: "human",
              reviewerId: "reviewer-b10",
              expectedDecisionVersion: 1,
            },
          );
        }),
      ).toThrow();

      expect(failingClient).not.toBeNull();
      expect(failingClient!.writeCount).toBe(2);
      expect(failingClient!.writes[0]!.table).toBe(extractedFindings);
      expect(failingClient!.writes[1]!.table).toBe(extractedFindingReviews);

      // Verify the finding was NOT mutated by the failed transaction.
      const finding = db.select().from(extractedFindings)
        .where(eq(extractedFindings.id, findingId)).all()[0];
      expect(finding?.status).toBe("proposed");
      expect(finding?.decisionVersion).toBe(1);
      expect(db.select().from(extractedFindingReviews).all()).toHaveLength(0);
    });
  });

  // ── 7. Wrapped repository UNIQUE error classification ──────────

  describe("wrapped repository UNIQUE", () => {
    it("repository classifies a genuine wrapped UNIQUE after a raced pre-check", () => {
      const db = getDb();
      const logicalKey = `lwkey-wrapped-${uuid()}`;

      // First reservation succeeds.
      const r1 = reserveWorkItemWithClient(db, {
        habitatId: "hab-parity", policyId: null,
        extractorKey: "test", extractorVersion: 1, policyVersion: 1,
        windowFrom: "2026-01-01T00:00:00Z", windowTo: "2026-01-02T00:00:00Z",
        sourceBoundaryTokens: {}, logicalWorkKey: logicalKey,
        deliveryMode: "scheduled",
      });
      expect(r1.outcome).toBe("created");

      // Force the repository's second caller to observe an empty pre-check even
      // though the row exists. Its INSERT then hits the real better-sqlite3
      // UNIQUE, which Drizzle wraps; the repository must classify and re-read.
      let suppressFirstSelect = true;
      const wrapSelectChain = (builder: object): object => new Proxy(builder, {
        get(target, property, receiver) {
          if (property === "all" && suppressFirstSelect) {
            return () => {
              suppressFirstSelect = false;
              return [];
            };
          }
          const value = Reflect.get(target, property, receiver);
          if (typeof value === "function") {
            return (...args: unknown[]) => {
              const next = value.apply(target, args);
              return next && typeof next === "object" ? wrapSelectChain(next) : next;
            };
          }
          return value;
        },
      });
      const racedDb = new Proxy(db, {
        get(target, property, receiver) {
          if (property === "select") {
            return (...args: unknown[]) => wrapSelectChain(
              (target.select as (...selectArgs: unknown[]) => object)(...args),
            );
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as ExtractionDbClient;

      const r2 = reserveWorkItemWithClient(racedDb, {
        habitatId: "hab-parity", policyId: null,
        extractorKey: "test", extractorVersion: 1, policyVersion: 1,
        windowFrom: "2026-01-01T00:00:00Z", windowTo: "2026-01-02T00:00:00Z",
        sourceBoundaryTokens: {}, logicalWorkKey: logicalKey,
        deliveryMode: "scheduled",
      });
      expect(r2.outcome).toBe("already_exists");
      expect(r2.workItem.id).toBe(r1.workItem.id);
      expect(suppressFirstSelect).toBe(false);
    });
  });

  // ── 6. Review queue keyset paging ───────────────────────────────

  describe("review queue keyset paging", () => {
    interface Seeded {
      id: string;
      lastSeenAt: string;
      findingType: "lesson" | "risk";
      status: "proposed" | "accepted";
    }

    function seed(habitatId: string, rows: Seeded[]): void {
      for (const row of rows) {
        const attemptId = `att-${uuid()}`;
        getDb().insert(extractedFindings).values({
          id: row.id, habitatId,
          firstAttemptId: attemptId, lastSeenAttemptId: attemptId,
          lineageRootId: row.id, supersedesFindingId: null, revision: 1,
          extractorKey: "test", extractorVersion: 1,
          findingType: row.findingType,
          subject: "Queue page test", body: "Body", structuredPayload: null,
          confidence: 0.8, sampleSize: 5,
          completeness: "complete" as const,
          visibilityCeiling: "habitat_member" as const,
          fingerprint: `fp-${row.id}`, evidenceDigest: `ed-${row.id}`,
          status: row.status, decisionVersion: 1,
          firstSeenAt: row.lastSeenAt, lastSeenAt: row.lastSeenAt,
          occurrenceCount: 1, caveats: [],
        }).run();
      }
    }

    /**
     * Independent order oracle: newest first by `lastSeenAt`, then by `id`,
     * compared as bytes the way SQLite's BINARY collation compares TEXT.
     */
    const queueOrder = (rows: Seeded[]): string[] =>
      rows
        .toSorted((a, b) =>
          a.lastSeenAt < b.lastSeenAt ? 1 : a.lastSeenAt > b.lastSeenAt ? -1
          : a.id < b.id ? 1 : a.id > b.id ? -1 : 0,
        )
        .map((row) => row.id);

    /** Follows the keyset to the end, keeping the filters on every page. */
    function walk(
      filters: { habitatId: string; findingType?: "lesson" | "risk" },
      pageSize: number,
    ): string[] {
      const served: string[] = [];
      let after: FindingKeyset | undefined;
      for (let guard = 0; guard < 100; guard++) {
        const rows = listProposedFindingsPageWithClient(getDb(), {
          ...filters, after, limit: pageSize,
        });
        served.push(...rows.map((row) => row.id));
        const last = rows.at(-1);
        if (rows.length < pageSize || !last) return served;
        after = { lastSeenAt: last.lastSeenAt, id: last.id };
      }
      throw new Error("walk did not terminate");
    }

    it("serves a tie-split queue once each in (last_seen_at, id) order", () => {
      const baseMs = Date.UTC(2026, 5, 1);
      const minuteMs = 60_000;
      const at = (ms: number): string => new Date(ms).toISOString();
      const id = (ns: string, rank: number): string =>
        `${ns}-0000-4000-8000-${String(rank).padStart(12, "0")}`;

      // Ranks 8–10 share one millisecond and were stored in rank order. With
      // two-row pages, the edge after position 8 cuts inside that group.
      const proposals: Seeded[] = [];
      for (let rank = 1; rank <= 30; rank++) {
        const bucket = rank >= 8 && rank <= 10 ? 8 : rank;
        proposals.push({
          id: id("00000000", rank),
          lastSeenAt: at(baseMs - (bucket - 1) * minuteMs),
          findingType: rank % 2 === 1 ? "risk" : "lesson",
          status: "proposed",
        });
      }
      // Noise the queue must skip: accepted findings and another Habitat's
      // proposals, both newer than every proposal under test.
      const accepted: Seeded[] = Array.from({ length: 5 }, (_, i) => ({
        id: id("aaaaaaaa", i + 1),
        lastSeenAt: at(baseMs + (5 - i) * minuteMs),
        findingType: "risk", status: "accepted",
      }));
      getDb().insert(habitats).values({ id: "hab-parity-other", name: "Other" }).run();
      const elsewhere: Seeded[] = Array.from({ length: 4 }, (_, i) => ({
        id: id("bbbbbbbb", i + 1),
        lastSeenAt: at(baseMs + (20 - i) * minuteMs),
        findingType: "lesson", status: "proposed",
      }));
      seed("hab-parity", [...proposals, ...accepted]);
      seed("hab-parity-other", elsewhere);

      const served = walk({ habitatId: "hab-parity" }, 2);

      expect(served).toEqual(queueOrder(proposals));
      expect(new Set(served).size).toBe(30);
      expect(served.slice(7, 10)).toEqual([10, 9, 8].map((rank) => id("00000000", rank)));

      // The type filter applies before the limit on every page of its own queue.
      const risks = proposals.filter((row) => row.findingType === "risk");
      expect(walk({ habitatId: "hab-parity", findingType: "risk" }, 4)).toEqual(
        queueOrder(risks),
      );
    });
  });
});
