/**
 * T9B Phase 2 — `recoverExpiredOccurrenceLeases` + the resume entry point
 * focused tests.
 *
 * Proves the three Phase-2 guarantees (the deterministic-takeover primitive):
 *
 *  (a) DETERMINISTIC TAKEOVER — a `publishing` occurrence with an expired
 *      lease (a crashed worker) → the recovery worker reclaims + resumes →
 *      the occurrence reaches a terminal state (`published` on success). The
 *      reclaimed owner is authoritative (T9A-08 fencing — the stale worker
 *      can't terminalize after takeover).
 *  (b) NO-HOT-LOOP CIRCUIT-BREAKER — a `publishing` occurrence whose
 *      publication keeps failing resumable (a persistent
 *      `schedule_guard_mismatch`) → after `maxReclaims` recovery reclaims
 *      without reaching terminal, the circuit-breaker terminalizes the
 *      occurrence `rejected` with a `recovery_exhausted` result (the
 *      occurrence stops re-firing — the no-hot-loop guardrail).
 *  (c) CONCURRENT RECOVERY WORKERS — two workers scan the same expired-lease
 *      occurrence → one reclaims (`reclaimed`), the other gets `not_expired`
 *      (the first's new active lease) → only one resumes.
 *  (d) TERMINAL EXCLUSION — `published`/`rejected` occurrences are never
 *      scanned (the scan is `state='publishing'`) + never reclaimed
 *      (`illegal_source_state`).
 *  (e) RECURRING-INDEPENDENCE — a rejected occurrence does NOT suppress the
 *      next tick's reservation (the UNIQUE index is per-`(schedule,
 *      scheduledFor)`; each firing gets its own row).
 *  (f) LIVE — the recovery worker has been boot-registered since the
 *      Task-creation cutover (T11) landed in v0.32.0; this section still
 *      guards the lease-recovery contract.
 *
 * Out of scope: T9B Phase 3 (retry endpoint), the legacy `executeScheduledTask`
 * path (unchanged as outer dispatcher).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import {
  missions,
  tasks,
  taskEvents,
  taskCreationAttempts,
  taskCreationEnvelopes,
  scheduledOccurrences,
  scheduledTasks,
  missionTemplates,
  columns as columnsTable,
  habitats,
} from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as scheduledTaskRepo from "../repositories/scheduledTask.js";
import * as templateRepo from "../repositories/template.js";
import * as pluginManager from "../plugins/pluginManager.js";
import * as enrollmentRepo from "../repositories/pluginEnrollment.js";
import * as occurrenceRepo from "../repositories/scheduledOccurrences.js";
import { registerScheduledTaskHandler } from "../repositories/scheduledHandlerRegistry.js";
import {
  reserveScheduledOccurrence,
  type ReserveScheduledOccurrenceInput,
} from "../repositories/scheduledOccurrenceReservation.js";
import {
  markOccurrencePublishingWithClient,
  markOccurrencePublishedWithClient,
  reacquireExpiredOccurrenceLeaseWithClient,
  reclaimAndStampOccurrenceWithClient,
  getOccurrenceWithClient,
  listOccurrencesWithExpiredLeasesWithClient,
  listClaimableReservedOccurrencesWithClient,
} from "../repositories/scheduledOccurrences.js";
import {
  listPendingTaskCreationAttemptsForScopeWithClient,
  reserveAttemptWithClient,
} from "../repositories/taskCreationAttempts.js";
import {
  publishScheduledOccurrence,
  terminalRejectOccurrenceWithCoordination,
  type PublishScheduledOccurrenceInput,
} from "../services/scheduledOccurrencePublication.js";
// GROUND: T1 Step 3 — namespace views for call-through routing spies (no
// mocked implementations) so frozen-shape adapter selection is observable
// alongside the real database assertions below.
import * as templatePublication from "../services/scheduledOccurrencePublication.js";
import * as handlerPublication from "../services/scheduledHandlerDispatch.js";
// GROUND: T4 Steps 3–4 — namespace view for call-through cutover spies so
// expired-lease resume delegation to the unified execution module is
// observable alongside the real database assertions below.
import * as occurrenceExecution from "../services/scheduledOccurrenceExecution.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import {
  createRecoveryWorkerId,
  recoverExpiredOccurrenceLeases,
  recoverReservedOccurrences,
  startOccurrenceLeaseRecoveryWorker,
} from "../services/scheduledOccurrenceRecovery.js";
import type { TaskPriority, TaskTemplateEntry } from "@orcy/shared";

// --- Mocks: the recovery worker emits NO pre-commit effects (SSE/hooks). ---
vi.mock("../sse/broadcaster.js", () => ({
  sseBroadcaster: { publish: vi.fn() },
}));
vi.mock("../lib/logger.js", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("../services/pulseService.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/pulseService.js")>();
  return { ...actual, onPulseCreated: vi.fn() };
});
vi.mock("../services/tasks/task-lifecycle.js", () => ({ onTaskEvent: vi.fn() }));
vi.mock("../services/commentService.js", () => ({ onCommentCreated: vi.fn() }));

// --- Shared fixtures ---
let habitatId: string;
let columnId: string;

beforeEach(async () => {
  await initTestDb();
  pluginManager.resetPlugins();
  if (!process.env.ORCY_PLUGIN_QUARANTINE_THRESHOLD) {
    process.env.ORCY_PLUGIN_QUARANTINE_THRESHOLD = "1000";
  }
  const db = getDb();
  // Wipe the seeded globals so the test habitat is a clean slate.
  db.delete(scheduledOccurrences).run();
  db.delete(scheduledTasks).run();
  db.delete(taskCreationEnvelopes).run();
  db.delete(taskCreationAttempts).run();
  db.delete(taskEvents).run();
  db.delete(tasks).run();
  db.delete(missions).run();
  db.delete(missionTemplates).run();
  db.delete(columnsTable).run();
  db.delete(habitats).run();

  const habitat = habitatRepo.createHabitat({ name: "Recovery Test Habitat" });
  habitatId = habitat.id;
  const column = columnRepo.createColumn({
    habitatId,
    name: "Backlog",
    order: 0,
    requiresClaim: false,
  });
  columnId = column.id;
});

afterEach(async () => {
  pluginManager.resetPlugins();
  closeDb();
  delete process.env.ORCY_PLUGIN_QUARANTINE_THRESHOLD;
});

// ---------------------------------------------------------------------------
// Helpers (mirror scheduledOccurrencePublication.test.ts)
// ---------------------------------------------------------------------------

const NOW_ISO = "2026-07-19T12:00:00.000Z";
const NEXT_RUN_INTERVAL = "2026-07-19T13:00:00.000Z"; // 1h after NOW
const LEASE_FUTURE = "2099-01-01T00:00:00.000Z";
const LEASE_PAST = "2020-01-01T00:00:00.000Z"; // expired (crashed worker)

/**
 * A PAST timestamp used as the recovery function's `now` parameter. The
 * reclaim primitive (phase-1) computes its OWN `now = new Date().toISOString()`
 * (wall clock) inside its CAS predicate. For the reclaim to succeed, the
 * occurrence's `leaseExpiresAt` must be expired relative to the WALL CLOCK
 * (not the test's `now`). Using a past `now` for the recovery function
 * ensures the new leases the reclaim sets (`now + leaseDurationMs`) ALSO
 * stay in the past (before the wall clock), so multi-pass tests work:
 *   - Scan uses the test's `now` (past) → finds `leaseExpiresAt < now`.
 *   - Reclaim uses the wall clock (~2026) → sees past leases as expired. ✓
 */
const RECOVERY_NOW = "2020-06-01T00:00:00.000Z";

/** Creates a real mission template (1+ tasks) the schedule will reference. */
function createMissionTemplate(
  overrides: {
    tasksTemplate?: TaskTemplateEntry[];
    titlePattern?: string;
  } = {},
): { id: string } {
  const tpl = templateRepo.createTemplate({
    habitatId,
    name: "Recovery Test Template",
    titlePattern: overrides.titlePattern ?? "Scheduled Mission",
    descriptionPattern: "## Goal\nComplete the work",
    priority: "medium" as TaskPriority,
    labels: ["scheduled"],
    requiredDomain: "backend",
    requiredCapabilities: ["typescript"],
    tasksTemplate: overrides.tasksTemplate ?? [
      { title: "First task", description: "desc", priority: "medium" as TaskPriority, order: 0 },
      { title: "Second task", description: "desc", priority: "medium" as TaskPriority, order: 1 },
    ],
    createdBy: "test",
  });
  return { id: tpl.id };
}

/** Creates a schedule row referencing a template; defaults to interval, due NOW. */
function createSchedule(overrides: Partial<scheduledTaskRepo.CreateScheduledTaskInput> = {}): {
  id: string;
} {
  const tpl = createMissionTemplate();
  const schedule = scheduledTaskRepo.createScheduledTask({
    habitatId,
    templateId: tpl.id,
    name: "Test Schedule",
    scheduleType: "interval",
    intervalMinutes: 60,
    missionTitle: "Scheduled Mission",
    missionDescription: "Auto-generated by the scheduler.",
    missionPriority: "medium" as TaskPriority,
    missionLabels: ["scheduled"],
    tasksTemplate: [],
    nextRunAt: NOW_ISO,
    createdBy: "test",
    ...overrides,
  });
  return { id: schedule.id };
}

/**
 * Reserves an occurrence via Phase 2 (the producer for the publisher).
 * Returns the occurrence id (state `reserved`).
 */
function reserveOccurrenceForSchedule(
  scheduleId: string,
  overrides: Partial<ReserveScheduledOccurrenceInput> = {},
): { id: string } {
  const result = reserveScheduledOccurrence({
    scheduleId,
    nextRunAt: NEXT_RUN_INTERVAL,
    now: NOW_ISO,
    ...overrides,
  });
  if (result.outcome !== "created") throw new Error(`fixture reserve failed: ${result.outcome}`);
  return { id: result.occurrence.id };
}

/** Reads the current occurrence row by id; throws if vanished. */
function readOccurrence(id: string) {
  const row = getOccurrenceWithClient(getDb(), id);
  if (!row) throw new Error(`occurrence ${id} vanished`);
  return row;
}

/**
 * Simulates a CRASHED WORKER — transitions a `reserved` occurrence to
 * `publishing` with an EXPIRED lease (the worker started publication but
 * crashed before terminalizing; the lease has since expired). The recovery
 * worker scans + reclaims this occurrence.
 */
function simulateCrashedWorker(
  occurrenceId: string,
  leaseOwner = "crashed-worker",
  leaseExpiresAt = LEASE_PAST,
): void {
  const db = getDb();
  const result = markOccurrencePublishingWithClient(db, occurrenceId, {
    leaseOwner,
    leaseExpiresAt,
  });
  if (result.outcome !== "transitioned") {
    throw new Error(`simulateCrashedWorker failed: ${result.outcome}`);
  }
}

/** Count helper for atomicity assertions. */
function countRows() {
  const db = getDb();
  return {
    missions: db
      .select({ count: sql<number>`COUNT(*)` })
      .from(missions)
      .get()!.count,
    tasks: db
      .select({ count: sql<number>`COUNT(*)` })
      .from(tasks)
      .get()!.count,
    attempts: db
      .select({ count: sql<number>`COUNT(*)` })
      .from(taskCreationAttempts)
      .get()!.count,
  };
}

// ===========================================================================
// 1. DETERMINISTIC TAKEOVER (the load-bearing proof)
// ===========================================================================

describe("recoverExpiredOccurrenceLeases — deterministic takeover", () => {
  it("reclaims an expired-lease publishing occurrence + resumes → published (the crashed-worker recovery)", () => {
    const { id: scheduleId } = createSchedule();
    const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);

    // Simulate a crashed worker: the occurrence is `publishing` with an
    // expired lease. The worker started publication but crashed before
    // terminalizing; the lease has since expired.
    simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);
    const before = countRows();

    // The recovery worker scans + reclaims + resumes.
    const result = recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      leaseDurationMs: 30_000,
      now: RECOVERY_NOW,
    });

    // **Failure mode**: if the recovery worker could NOT reclaim the expired
    // lease (e.g. the reclaim CAS failed) OR could NOT resume the publication
    // (e.g. the resume entry point was missing), the occurrence would stay
    // `publishing` forever — a stuck occurrence that never reaches terminal.
    expect(result.scanned).toBe(1);
    expect(result.reclaimed).toBe(1);
    expect(result.terminalized).toBe(1);
    expect(result.resumable).toBe(0);
    expect(result.skipped).toBe(0);

    // The occurrence reached terminal `published`.
    const occurrence = readOccurrence(occurrenceId);
    expect(occurrence.state).toBe("published");
    expect(occurrence.leaseOwner).toBeNull(); // retired by terminal transition.
    expect(occurrence.leaseExpiresAt).toBeNull();
    expect(occurrence.createdMissionId).not.toBeNull();

    // The aggregate committed (Mission + Tasks).
    const after = countRows();
    expect(after.missions).toBe(before.missions + 1);
    expect(after.tasks).toBe(before.tasks + 2); // 2 tasks in the template.

    // The detail record carries the resume outcome.
    expect(result.details).toHaveLength(1);
    expect(result.details[0].occurrenceId).toBe(occurrenceId);
    expect(result.details[0].reclaim).toBe("reclaimed");
    expect(result.details[0].resume).toBe("published");
  });

  it("T9A-08 fencing: after the recovery worker reclaims, the STALE worker's terminalization returns not_owner (the reclaimed owner is authoritative)", () => {
    const { id: scheduleId } = createSchedule();
    const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
    simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);

    // The recovery worker reclaims the lease FIRST (before the stale worker
    // wakes up + tries to terminalize).
    const result = recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      now: RECOVERY_NOW,
    });
    expect(result.reclaimed).toBe(1);

    // The STALE worker (crashed-worker) belatedly tries to terminalize the
    // occurrence as `published`. The fenced CAS checks `leaseOwner = expected`
    // → the stale worker's `crashed-worker` ≠ the row's `recovery-worker` →
    // `not_owner`. The stale worker CANNOT interfere with the recovery.
    //
    // NOTE: by this point the recovery worker ALREADY terminalized the
    // occurrence (the resume succeeded → `published`). So the stale worker's
    // terminalization hits the terminal fast-path → `no_op` (the occurrence
    // is already `published`). To isolate the FENCING (not the terminal
    // fast-path), we test the fencing on a SEPARATE occurrence that the
    // recovery worker reclaimed but did NOT terminalize.
    //
    // For THIS occurrence (already `published`), the stale worker gets `no_op`:
    const staleTerminal = markOccurrencePublishedWithClient(getDb(), occurrenceId, {
      leaseOwner: "crashed-worker",
      createdMissionId: "stale-mission-id",
    });
    expect(staleTerminal.outcome).toBe("no_op");
  });

  it("fencing in isolation: stale worker's terminalization refused BEFORE the recovery completes (not_owner, not no_op)", () => {
    // Isolate the FENCING from the terminal fast-path. Set up a `publishing`
    // occurrence, reclaim it via the phase-1 primitive (NOT the full recovery
    // — so the occurrence is still `publishing`), then assert the stale
    // worker's terminalization returns `not_owner` (NOT `no_op` — the
    // occurrence is NOT terminal, just re-leased).
    const { id: scheduleId } = createSchedule();
    const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
    simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);

    // Reclaim directly (phase-1 primitive) — the recovery worker takes the lease.
    const db = getDb();
    const reclaim = reacquireExpiredOccurrenceLeaseWithClient(db, occurrenceId, {
      leaseOwner: "recovery-worker",
      leaseExpiresAt: LEASE_FUTURE,
    });
    expect(reclaim.outcome).toBe("reclaimed");

    // The occurrence is STILL `publishing` (the recovery worker reclaimed but
    // hasn't resumed yet). The stale worker's terminalization → `not_owner`
    // (the fenced CAS catches the owner mismatch — DISTINCT from `no_op`
    // which would mean the occurrence is already terminal).
    const staleTerminal = markOccurrencePublishedWithClient(db, occurrenceId, {
      leaseOwner: "crashed-worker",
      createdMissionId: "stale-mission-id",
    });
    expect(staleTerminal.outcome).toBe("not_owner");
    if (staleTerminal.outcome !== "not_owner") throw new Error("unreachable");
    expect(staleTerminal.occurrence.state).toBe("publishing"); // still publishing, not terminal.

    // The recovery worker's terminalization succeeds (it's the current owner).
    const recoveryTerminal = markOccurrencePublishedWithClient(db, occurrenceId, {
      leaseOwner: "recovery-worker",
      createdMissionId: "recovery-mission-id",
    });
    expect(recoveryTerminal.outcome).toBe("transitioned");
    if (recoveryTerminal.outcome !== "transitioned") throw new Error("unreachable");
    expect(recoveryTerminal.occurrence.state).toBe("published");
    expect(recoveryTerminal.occurrence.createdMissionId).toBe("recovery-mission-id");
  });
});

// ===========================================================================
// 1b. UNIFIED EXECUTION-MODULE RESUME CUTOVER (T4)
// ===========================================================================
// GROUND: T4 Steps 3–4 / DESIGN D3 — the expired-lease resume selector and
// outcome mapping delegate to scheduledOccurrenceExecution
// (`resumeOccurrencePublication` + `classifyRecoveryOutcome`); the local
// four-branch adapter selector and Set-based classifier are the pre-cutover
// bypass these tests forbid (R10 cutover completeness). Call-through spies
// (no mocked implementations) alongside real database assertions, mirroring
// the T1 discriminator pattern.
describe("recoverExpiredOccurrenceLeases — unified execution-module resume cutover", () => {
  it("resumes a template occurrence through resumeOccurrencePublication and counts the bucket via classifyRecoveryOutcome", () => {
    const executionResume = vi.spyOn(occurrenceExecution, "resumeOccurrencePublication");
    const executionClassify = vi.spyOn(occurrenceExecution, "classifyRecoveryOutcome");
    vi.mocked(sseBroadcaster.publish).mockClear();
    try {
      const { id: scheduleId } = createSchedule();
      const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
      simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);

      const result = recoverExpiredOccurrenceLeases({
        leaseOwner: "execution-cutover-worker",
        now: RECOVERY_NOW,
      });

      // R10: no adapter bypass — the resume handed the LIVE schedule reread
      // row to the execution module (exact T4 Step 3 input contract).
      expect(executionResume).toHaveBeenCalledTimes(1);
      expect(executionResume).toHaveBeenCalledWith({
        occurrenceId: occurrenceId,
        leaseOwner: "execution-cutover-worker",
        schedule: expect.objectContaining({ id: scheduleId, templateId: expect.any(String) }),
      });
      // DESIGN D5: counters come from the exhaustive classifier, not a local
      // Set accepting unknown names as an ordinary skip.
      expect(executionClassify).toHaveBeenCalledTimes(1);
      expect(executionClassify).toHaveBeenCalledWith(expect.objectContaining({ outcome: "published" }));

      // R4/R8: raw details/counters unchanged by the cutover.
      expect(result).toMatchObject({ scanned: 1, reclaimed: 1, terminalized: 1, resumable: 0, skipped: 0 });
      expect(result.details).toEqual([{ occurrenceId: occurrenceId, reclaim: "reclaimed", resume: "published" }]);
      expect(readOccurrence(occurrenceId)).toMatchObject({ state: "published", leaseOwner: null });
      expect(readOccurrence(occurrenceId).createdMissionId).not.toBeNull();
      // R7: recovery emits no Scheduled Task events.
      expect(sseBroadcaster.publish).not.toHaveBeenCalled();
    } finally {
      executionResume.mockRestore();
      executionClassify.mockRestore();
    }
  });

  it("routes a live handlerKey schedule through the execution module (handler precedence, one dispatch)", () => {
    const handlerKey = "execution-cutover-handler";
    const handler = vi.fn(() => ({ success: true }));
    registerScheduledTaskHandler(handlerKey, handler);
    const executionResume = vi.spyOn(occurrenceExecution, "resumeOccurrencePublication");
    try {
      const { id: scheduleId } = createSchedule({
        handlerKey,
        tasksTemplate: [{ title: "Inline fallback", order: 0 }],
      });
      const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
      simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);

      const result = recoverExpiredOccurrenceLeases({
        leaseOwner: "handler-cutover-worker",
        now: RECOVERY_NOW,
      });

      // DESIGN D4: truthy handlerKey wins over template/inline — decided
      // INSIDE the module from the handed-over live row, not pre-selected.
      expect(executionResume).toHaveBeenCalledTimes(1);
      expect(executionResume).toHaveBeenCalledWith({
        occurrenceId: occurrenceId,
        leaseOwner: "handler-cutover-worker",
        schedule: expect.objectContaining({ id: scheduleId, handlerKey }),
      });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ terminalized: 1, resumable: 0, skipped: 0 });
      expect(result.details).toEqual([{ occurrenceId: occurrenceId, reclaim: "reclaimed", resume: "dispatched" }]);
      expect(readOccurrence(occurrenceId)).toMatchObject({ state: "published", createdMissionId: null });
      expect(getDb().select().from(missions).all()).toHaveLength(0);
    } finally {
      executionResume.mockRestore();
      registerScheduledTaskHandler(handlerKey, () => ({ success: true }));
    }
  });

  it("classifies a schedule_guard_mismatch resume as resumable through classifyRecoveryOutcome", () => {
    const executionResume = vi.spyOn(occurrenceExecution, "resumeOccurrencePublication");
    const executionClassify = vi.spyOn(occurrenceExecution, "classifyRecoveryOutcome");
    try {
      const { id: scheduleId } = createSchedule();
      const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
      simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);
      getDb()
        .update(scheduledTasks)
        .set({ missionTitle: "EDITED — cutover guard mismatch" })
        .where(eq(scheduledTasks.id, scheduleId))
        .run();

      const result = recoverExpiredOccurrenceLeases({
        leaseOwner: "resumable-cutover-worker",
        now: RECOVERY_NOW,
      });

      expect(executionResume).toHaveBeenCalledTimes(1);
      expect(executionClassify).toHaveBeenCalledTimes(1);
      expect(executionClassify).toHaveBeenCalledWith(expect.objectContaining({ outcome: "schedule_guard_mismatch" }));
      // R4/R8: resumable bucket + raw detail unchanged; the occurrence stays
      // publishing under the recovery worker's lease.
      expect(result).toMatchObject({ terminalized: 0, resumable: 1, skipped: 0 });
      expect(result.details).toEqual([
        { occurrenceId: occurrenceId, reclaim: "reclaimed", resume: "schedule_guard_mismatch" },
      ]);
      expect(readOccurrence(occurrenceId)).toMatchObject({
        state: "publishing",
        leaseOwner: "resumable-cutover-worker",
      });
      expect(getDb().select().from(missions).all()).toHaveLength(0);
    } finally {
      executionResume.mockRestore();
      executionClassify.mockRestore();
    }
  });

  it("hands a missing live schedule row to the execution module (template resume fallback → schedule_missing terminal)", () => {
    const executionResume = vi.spyOn(occurrenceExecution, "resumeOccurrencePublication");
    const executionClassify = vi.spyOn(occurrenceExecution, "classifyRecoveryOutcome");
    try {
      const { id: scheduleId } = createSchedule();
      const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
      simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);
      getDb().delete(scheduledTasks).where(eq(scheduledTasks.id, scheduleId)).run();

      const result = recoverExpiredOccurrenceLeases({
        leaseOwner: "missing-schedule-cutover-worker",
        now: RECOVERY_NOW,
      });

      // DESIGN D4: missing/null live source → template resume fallback INSIDE
      // the module — `schedule: undefined` passes through to the module
      // rather than being pre-selected into a template adapter call here.
      expect(executionResume).toHaveBeenCalledTimes(1);
      expect(executionResume.mock.calls[0][0]).toEqual({
        occurrenceId: occurrenceId,
        leaseOwner: "missing-schedule-cutover-worker",
        schedule: undefined,
      });
      expect(executionClassify).toHaveBeenCalledTimes(1);
      expect(executionClassify).toHaveBeenCalledWith(expect.objectContaining({ outcome: "schedule_missing" }));
      expect(result).toMatchObject({ terminalized: 1, resumable: 0, skipped: 0 });
      expect(result.details).toEqual([
        { occurrenceId: occurrenceId, reclaim: "reclaimed", resume: "schedule_missing" },
      ]);
      expect(readOccurrence(occurrenceId).state).toBe("rejected");
    } finally {
      executionResume.mockRestore();
      executionClassify.mockRestore();
    }
  });
});

// ===========================================================================
// 2. NO-HOT-LOOP CIRCUIT-BREAKER (the guardrail)
// ===========================================================================

describe("recoverExpiredOccurrenceLeases — no-hot-loop circuit-breaker", () => {
  it("a persistently-resumable occurrence (schedule_guard_mismatch) terminalizes recovery_exhausted after maxReclaims", () => {
    const { id: scheduleId } = createSchedule();
    const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
    simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);

    // Edit the schedule's missionTitle BETWEEN reservation and publication →
    // the schedule-guard pre-check fires → `schedule_guard_mismatch` on every
    // resume. The occurrence stays `publishing`; the count advances per pass.
    const db = getDb();
    db.update(scheduledTasks)
      .set({ missionTitle: "EDITED — guard mismatch trigger" })
      .where(eq(scheduledTasks.id, scheduleId))
      .run();

    // Run 3 recovery passes (maxReclaims=3). Each pass: reclaim → stamp
    // (count advances) → resume → schedule_guard_mismatch → resumable.
    // Between passes, advance `now` past the lease expiry so the scan
    // re-finds the occurrence.
    const LEASE_MS = 30_000;
    // Use a PAST base time so the reclaim's new leases (now + LEASE_MS) stay
    // behind the wall clock — the reclaim primitive uses `new Date().toISOString()`
    // internally for its CAS predicate. See RECOVERY_NOW's rationale.
    let nowMs = Date.parse(RECOVERY_NOW);

    // Pass 1: count 0 → 1. Resumable.
    let result = recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      leaseDurationMs: LEASE_MS,
      maxReclaims: 3,
      now: new Date(nowMs).toISOString(),
    });
    expect(result.reclaimed).toBe(1);
    expect(result.resumable).toBe(1);
    expect(result.terminalized).toBe(0);
    let occurrence = readOccurrence(occurrenceId);
    expect(occurrence.state).toBe("publishing");
    expect((occurrence.result as { reclaimCount?: number }).reclaimCount).toBe(1);

    // Pass 2: count 1 → 2. Resumable.
    nowMs += LEASE_MS + 1000; // advance past the lease expiry.
    result = recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      leaseDurationMs: LEASE_MS,
      maxReclaims: 3,
      now: new Date(nowMs).toISOString(),
    });
    expect(result.resumable).toBe(1);
    occurrence = readOccurrence(occurrenceId);
    expect((occurrence.result as { reclaimCount?: number }).reclaimCount).toBe(2);

    // Pass 3: count 2 → 3. Resumable (3 = maxReclaims, NOT exceeded).
    nowMs += LEASE_MS + 1000;
    result = recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      leaseDurationMs: LEASE_MS,
      maxReclaims: 3,
      now: new Date(nowMs).toISOString(),
    });
    expect(result.resumable).toBe(1);
    occurrence = readOccurrence(occurrenceId);
    expect((occurrence.result as { reclaimCount?: number }).reclaimCount).toBe(3);

    // Pass 4: count 3 → 4 > maxReclaims(3) → CIRCUIT-BREAKER terminalizes
    // `rejected` with `recovery_exhausted`. The occurrence STOPS re-firing.
    nowMs += LEASE_MS + 1000;
    result = recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      leaseDurationMs: LEASE_MS,
      maxReclaims: 3,
      now: new Date(nowMs).toISOString(),
    });
    expect(result.exhausted).toBe(1);
    expect(result.terminalized).toBe(1);
    expect(result.resumable).toBe(0);

    // **Failure mode (the guardrail):** without the circuit-breaker, the
    // occurrence would loop forever (reclaim → resume → schedule_guard_mismatch
    // → lease expires → reclaim → ...). The `recovery_exhausted` terminal
    // BREAKS the loop — the occurrence reaches `rejected` + the lease is
    // retired. Future scans skip it (state is `rejected`, not `publishing`).
    //
    // T9B-02: the fused reclaim+stamp stamps `newCount` BEFORE the breaker
    // fires (atomicity — see `reclaimAndStampOccurrenceWithClient`). The
    // breaker's terminal result records `reclaimCount: newCount` (the count
    // that TRIPPED the breaker, not the prior count). Pre-T9B-02 the stamp
    // ran AFTER the breaker check, so the breaker's result recorded the
    // prior count; now it records the new count — the count semantics is
    // "the count at which the breaker tripped", which is the diagnostic
    // signal operators want.
    occurrence = readOccurrence(occurrenceId);
    expect(occurrence.state).toBe("rejected");
    expect(occurrence.leaseOwner).toBeNull();
    expect(occurrence.leaseExpiresAt).toBeNull();
    expect((occurrence.result as { reason?: string }).reason).toBe("recovery_exhausted");
    expect((occurrence.result as { reclaimCount?: number }).reclaimCount).toBe(4);

    // Pass 5: the terminalized occurrence is NO LONGER scanned (state is
    // `rejected`, not `publishing`). No more reclaims.
    nowMs += LEASE_MS + 1000;
    result = recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      leaseDurationMs: LEASE_MS,
      maxReclaims: 3,
      now: new Date(nowMs).toISOString(),
    });
    expect(result.scanned).toBe(0);
    expect(result.reclaimed).toBe(0);
  });
});

// ===========================================================================
// 3. CONCURRENT RECOVERY WORKERS
// ===========================================================================

describe("recoverExpiredOccurrenceLeases — concurrent workers", () => {
  it("two workers scan the same expired-lease occurrence → one reclaims, the other skips (not_expired)", () => {
    const { id: scheduleId } = createSchedule();
    const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
    simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);

    // Worker A runs FIRST → reclaims + resumes → occurrence reaches `published`.
    const resultA = recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker-A",
      now: RECOVERY_NOW,
    });
    expect(resultA.reclaimed).toBe(1);
    expect(resultA.terminalized).toBe(1);

    // Worker B runs AFTER worker A's lease is set (a future expiry). The
    // scan finds ZERO occurrences (the occurrence is now `published` —
    // terminal, not `publishing`). Worker B has nothing to reclaim.
    //
    // NOTE: this is the realistic concurrent-workers scenario — by the time
    // worker B's scan runs, worker A has ALREADY terminalized the occurrence.
    // The scan's `state='publishing'` filter excludes terminal occurrences.
    const resultB = recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker-B",
      now: RECOVERY_NOW,
    });
    expect(resultB.scanned).toBe(0);
    expect(resultB.reclaimed).toBe(0);

    // The occurrence is `published` exactly once (worker A's resume).
    const occurrence = readOccurrence(occurrenceId);
    expect(occurrence.state).toBe("published");
  });

  it("two workers race on the same expired-lease publishing occurrence (before either resumes) → one reclaims, the other gets not_expired", () => {
    // Isolate the RACE (before either worker resumes). Use the phase-1
    // reclaim primitive directly: two concurrent reclaims on the same
    // expired-lease occurrence. SQLite serializes writers: the first CAS
    // matches + sets a future expiry; the second CAS predicate
    // `leaseExpiresAt < now` no longer matches → `not_expired`.
    const { id: scheduleId } = createSchedule();
    const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
    simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);

    const db = getDb();

    // Worker A reclaims FIRST → succeeds.
    const reclaimA = reacquireExpiredOccurrenceLeaseWithClient(db, occurrenceId, {
      leaseOwner: "recovery-worker-A",
      leaseExpiresAt: LEASE_FUTURE, // far-future (Worker A's new lease).
    });
    expect(reclaimA.outcome).toBe("reclaimed");
    if (reclaimA.outcome !== "reclaimed") throw new Error("unreachable");
    expect(reclaimA.occurrence.leaseOwner).toBe("recovery-worker-A");

    // Worker B reclaims AFTER worker A → `not_expired` (worker A's lease is
    // active). Worker B MUST NOT proceed (worker A owns the work).
    const reclaimB = reacquireExpiredOccurrenceLeaseWithClient(db, occurrenceId, {
      leaseOwner: "recovery-worker-B",
      leaseExpiresAt: LEASE_FUTURE,
    });
    expect(reclaimB.outcome).toBe("not_expired");
    if (reclaimB.outcome !== "not_expired") throw new Error("unreachable");
    expect(reclaimB.occurrence.leaseOwner).toBe("recovery-worker-A"); // unchanged.
  });
});

// ===========================================================================
// 4. TERMINAL EXCLUSION
// ===========================================================================

describe("recoverExpiredOccurrenceLeases — terminal exclusion", () => {
  it("a published occurrence is never scanned + never reclaimed", () => {
    const { id: scheduleId } = createSchedule();
    const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);

    // Run the initial publication to completion → `published`.
    const pub = publishScheduledOccurrence({
      occurrenceId,
      leaseOwner: "initial-worker",
      leaseExpiresAt: LEASE_FUTURE,
    });
    expect(pub.outcome).toBe("published");

    // The scan finds ZERO occurrences (the occurrence is `published`, not
    // `publishing`). The recovery worker has nothing to reclaim.
    const result = recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      now: RECOVERY_NOW,
    });
    expect(result.scanned).toBe(0);
    expect(result.reclaimed).toBe(0);
  });

  it("a rejected occurrence is never scanned + never reclaimed", () => {
    const { id: scheduleId } = createSchedule();
    const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
    simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);

    // DELETE the schedule row → the resume's body STEP 2 (read live schedule)
    // returns null → `schedule_missing` → terminal `rejected`. This fires
    // BEFORE the schedule-guard pre-check (STEP 3), so the guard doesn't
    // intercept as `schedule_guard_mismatch`.
    getDb().delete(scheduledTasks).where(eq(scheduledTasks.id, scheduleId)).run();

    const result = recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      now: RECOVERY_NOW,
    });
    // The resume hits `schedule_missing` (no schedule row) → terminal.
    expect(result.terminalized).toBe(1);
    expect(readOccurrence(occurrenceId).state).toBe("rejected");

    // A SECOND recovery pass scans ZERO occurrences (the occurrence is
    // `rejected`, not `publishing`).
    const result2 = recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      now: RECOVERY_NOW,
    });
    expect(result2.scanned).toBe(0);
  });
});

// ===========================================================================
// 5. RECURRING-INDEPENDENCE
// ===========================================================================

describe("recoverExpiredOccurrenceLeases — recurring-independence", () => {
  it("a rejected occurrence does NOT suppress the next tick's reservation (each firing gets its own row)", () => {
    const { id: scheduleId } = createSchedule();

    // Reserve the FIRST occurrence (tick 1).
    const { id: occurrenceId1 } = reserveOccurrenceForSchedule(scheduleId);
    simulateCrashedWorker(occurrenceId1, "crashed-worker", LEASE_PAST);

    // Edit the schedule → `schedule_guard_mismatch` on the resume.
    const db = getDb();
    db.update(scheduledTasks)
      .set({ missionTitle: "EDITED" })
      .where(eq(scheduledTasks.id, scheduleId))
      .run();

    // Run recovery with maxReclaims=1 → the occurrence terminalizes
    // `recovery_exhausted` quickly (1 reclaim + 1 circuit-breaker).
    // Use a PAST base time so the reclaim's new leases stay behind the
    // wall clock (see RECOVERY_NOW's rationale).
    let nowMs = Date.parse(RECOVERY_NOW);
    // Pass 1: reclaim → stamp (count=1) → resume → schedule_guard_mismatch → resumable.
    recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      leaseDurationMs: 30_000,
      maxReclaims: 1,
      now: new Date(nowMs).toISOString(),
    });
    // Pass 2: count=2 > maxReclaims=1 → recovery_exhausted.
    nowMs += 31_000;
    recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      leaseDurationMs: 30_000,
      maxReclaims: 1,
      now: new Date(nowMs).toISOString(),
    });

    // Occurrence 1 is `rejected` (recovery_exhausted).
    const occ1 = readOccurrence(occurrenceId1);
    expect(occ1.state).toBe("rejected");

    // **The load-bearing claim**: the rejected occurrence does NOT suppress
    // the NEXT tick's reservation. The UNIQUE index is per-
    // `(scheduledTaskId, scheduledFor)`; each firing gets its own row. A
    // SUBSEQUENT reservation for the SAME schedule at a DIFFERENT
    // `scheduledFor` succeeds → a NEW occurrence row is created.
    //
    // NOTE: the `now` must be >= the schedule's current `nextRunAt` (advanced
    // to "13:00" by the first reservation), otherwise the reservation refuses
    // with `schedule_not_due`.
    const { id: occurrenceId2 } = reserveOccurrenceForSchedule(scheduleId, {
      nextRunAt: "2026-07-19T14:00:00.000Z", // different scheduledFor (tick 2).
      now: "2026-07-19T13:30:00.000Z", // after the schedule's current nextRunAt.
    });
    expect(occurrenceId2).not.toBe(occurrenceId1);
    const occ2 = readOccurrence(occurrenceId2);
    expect(occ2.state).toBe("reserved"); // fresh, unaffected by occ1's rejection.

    // BOTH occurrences exist (the rejected one + the new reserved one).
    const all = getDb().select().from(scheduledOccurrences).all();
    expect(all).toHaveLength(2);
    expect(all.map((o) => o.id).toSorted()).toEqual([occurrenceId1, occurrenceId2].toSorted());
  });
});

// ===========================================================================
// 6. LIVE + BOOT-REGISTRATION (since v0.32.0)
// ===========================================================================

describe("startOccurrenceLeaseRecoveryWorker — boot-registration (live since v0.32.0)", () => {
  it("exports the recovery function and the worker starter", () => {
    expect(typeof recoverExpiredOccurrenceLeases).toBe("function");
    expect(typeof startOccurrenceLeaseRecoveryWorker).toBe("function");
  });

  it("returns a NodeJS.Timeout handle (setInterval) the caller can clear", () => {
    const handle = startOccurrenceLeaseRecoveryWorker(60_000);
    expect(handle).toBeDefined();
    expect(typeof handle.ref).toBe("function"); // NodeJS.Timeout has .ref/.unref.
    expect(typeof handle.unref).toBe("function");
    clearInterval(handle);
  });

  it("the setInterval polls recoverExpiredOccurrenceLeases on each tick", () => {
    // Use fake timers to verify the interval polls without waiting.
    vi.useFakeTimers();
    try {
      const { id: scheduleId } = createSchedule();
      const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
      simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);

      // Start the worker (1s interval for fast testing).
      const handle = startOccurrenceLeaseRecoveryWorker(1_000, {
        leaseOwner: "test-worker",
      });

      // Advance 1s → the first tick fires → the recovery runs.
      vi.advanceTimersByTime(1_000);

      // The occurrence was recovered (the worker polled + reclaimed + resumed).
      const occurrence = readOccurrence(occurrenceId);
      expect(occurrence.state).toBe("published");

      clearInterval(handle);
    } finally {
      vi.useRealTimers();
    }
  });

  it("completes a reserved inline one-shot on a worker tick without consuming its slot again", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_ISO));
    let handle: ReturnType<typeof startOccurrenceLeaseRecoveryWorker> | undefined;
    try {
      const db = getDb();
      const schedule = scheduledTaskRepo.createScheduledTask({
        habitatId,
        name: "Reserved inline one-shot",
        scheduleType: "once",
        scheduledAt: NOW_ISO,
        nextRunAt: NOW_ISO,
        missionTitle: "Recovered reserved mission",
        tasksTemplate: [{ title: "Recovered reserved task", order: 0 }],
        createdBy: "test",
      });
      const { id: occurrenceId } = reserveOccurrenceForSchedule(schedule.id, {
        nextRunAt: "9999-12-31T23:59:59.000Z",
      });
      const reserved = readOccurrence(occurrenceId);
      const consumed = scheduledTaskRepo.getScheduledTaskById(schedule.id)!;
      expect(reserved.state).toBe("reserved");
      expect(reserved.leaseOwner).toBeNull();
      expect(reserved.attemptId).not.toBeNull();
      expect(consumed).toMatchObject({ enabled: false, runCount: 1 });
      expect(db.select().from(missions).all()).toHaveLength(0);

      handle = startOccurrenceLeaseRecoveryWorker(1_000, { leaseOwner: "reserved-recovery-worker" });
      vi.advanceTimersByTime(1_000);

      const completed = readOccurrence(occurrenceId);
      expect(completed.state).toBe("published");
      expect(completed).toMatchObject({
        id: reserved.id,
        scheduledTaskId: reserved.scheduledTaskId,
        scheduledFor: reserved.scheduledFor,
        ordinal: reserved.ordinal,
        attemptId: reserved.attemptId,
        scheduleRevision: reserved.scheduleRevision,
      });
      const createdMissions = db.select().from(missions).all();
      expect(createdMissions).toHaveLength(1);
      expect(completed.createdMissionId).toBe(createdMissions[0].id);
      expect(db.select().from(tasks).all()).toHaveLength(1);
      expect(db.select().from(scheduledOccurrences).all()).toHaveLength(1);
      expect(scheduledTaskRepo.getScheduledTaskById(schedule.id)).toMatchObject({
        enabled: consumed.enabled,
        runCount: consumed.runCount,
        nextRunAt: consumed.nextRunAt,
        lastRunAt: consumed.lastRunAt,
      });
    } finally {
      if (handle !== undefined) clearInterval(handle);
      vi.useRealTimers();
    }
  });
});

describe("reserved occurrence automatic recovery", () => {
  it("publishes a template reservation with the original coordination attempt and no second advance", () => {
    const { id: scheduleId } = createSchedule();
    const { id } = reserveOccurrenceForSchedule(scheduleId);
    const reserved = readOccurrence(id);
    const consumed = scheduledTaskRepo.getScheduledTaskById(scheduleId)!;
    const result = recoverReservedOccurrences({ leaseOwner: "template-recovery" });
    expect(result).toMatchObject({ scanned: 1, terminalized: 1, resumable: 0, skipped: 0 });
    expect(result.details).toEqual([{ occurrenceId: id, publication: "published" }]);
    expect(readOccurrence(id)).toMatchObject({ state: "published", attemptId: reserved.attemptId,
      scheduledFor: reserved.scheduledFor, ordinal: reserved.ordinal, scheduleRevision: reserved.scheduleRevision });
    expect(getDb().select().from(missions).all()).toHaveLength(1);
    expect(getDb().select().from(tasks).all()).toHaveLength(2);
    expect(scheduledTaskRepo.getScheduledTaskById(scheduleId)).toMatchObject({
      runCount: consumed.runCount, nextRunAt: consumed.nextRunAt, enabled: consumed.enabled,
    });
    expect(recoverReservedOccurrences({ leaseOwner: "second-worker" }).scanned).toBe(0);
  });

  it("honors handler precedence over template and inline work and dispatches only once", () => {
    const handlerKey = "reserved-recovery-precedence";
    const handler = vi.fn(() => ({ success: true }));
    registerScheduledTaskHandler(handlerKey, handler);
    try {
      const { id: scheduleId } = createSchedule({ handlerKey, tasksTemplate: [{ title: "Inline fallback", order: 0 }] });
      const { id } = reserveOccurrenceForSchedule(scheduleId);
      const attemptId = readOccurrence(id).attemptId;
      const result = recoverReservedOccurrences({ leaseOwner: "handler-recovery" });
      expect(result.details).toEqual([{ occurrenceId: id, publication: "dispatched" }]);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(readOccurrence(id)).toMatchObject({ state: "published", attemptId, createdMissionId: null,
        result: { kind: "handler_dispatched", handlerKey } });
      expect(getDb().select().from(taskCreationAttempts).where(eq(taskCreationAttempts.id, attemptId!)).get())
        .toMatchObject({ state: "created" });
      expect(getDb().select().from(missions).all()).toHaveLength(0);
      recoverReservedOccurrences({ leaseOwner: "second-handler-worker" });
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      registerScheduledTaskHandler(handlerKey, () => ({ success: true }));
    }
  });

  it("completes an early manual future slot while retaining its original actor and consumption", () => {
    const future = "2090-01-01T00:00:00.000Z";
    const trigger = { actorId: "original-manual-actor", requestedAt: NOW_ISO, scheduledFor: future };
    const { id: scheduleId } = createSchedule({ templateId: null, scheduleType: "once", intervalMinutes: null,
      scheduledAt: future, nextRunAt: future, tasksTemplate: [{ title: "Future manual task", order: 0 }] });
    const { id } = reserveOccurrenceForSchedule(scheduleId, { admission: "manual", scheduledFor: future,
      manualTrigger: trigger, nextRunAt: "9999-12-31T23:59:59.000Z" });
    const reserved = readOccurrence(id);
    expect(recoverReservedOccurrences({ leaseOwner: "future-slot-worker", now: NOW_ISO }).terminalized).toBe(1);
    expect(readOccurrence(id)).toMatchObject({ state: "published", scheduledFor: future, ordinal: reserved.ordinal,
      attemptId: reserved.attemptId, scheduleRevision: { _manualTrigger: trigger } });
    expect(scheduledTaskRepo.getScheduledTaskById(scheduleId)).toMatchObject({ enabled: false, runCount: 1,
      nextRunAt: "9999-12-31T23:59:59.000Z" });
  });

  it("retains snapshot guards and hands resumable work to the existing durable reclaim budget", () => {
    const { id: scheduleId } = createSchedule();
    const { id } = reserveOccurrenceForSchedule(scheduleId);
    const frozen = readOccurrence(id).scheduleRevision;
    scheduledTaskRepo.updateScheduledTask(scheduleId, { missionTitle: "Changed after reservation" });
    const result = recoverReservedOccurrences({ leaseOwner: "initial-recovery", now: RECOVERY_NOW });
    expect(result.details).toEqual([{ occurrenceId: id, publication: "schedule_guard_mismatch" }]);
    expect(result.resumable).toBe(1);
    expect(readOccurrence(id)).toMatchObject({ state: "publishing", leaseOwner: "initial-recovery", scheduleRevision: frozen });
    expect(readOccurrence(id).result?.reclaimCount).toBeUndefined();
    expect(getDb().select().from(missions).all()).toHaveLength(0);
    const reclaimed = recoverExpiredOccurrenceLeases({ leaseOwner: "expired-recovery", maxReclaims: 0,
      now: new Date(Date.parse(RECOVERY_NOW) + 60_000).toISOString() });
    expect(reclaimed).toMatchObject({ reclaimed: 1, exhausted: 1, terminalized: 1 });
    expect(readOccurrence(id)).toMatchObject({ state: "rejected", result: { reason: "recovery_exhausted", reclaimCount: 1 } });
  });

  it("rejects a deleted schedule through the existing publisher and terminalizes its original coordination", () => {
    const { id: scheduleId } = createSchedule({ templateId: null, tasksTemplate: [{ title: "Lost schedule task", order: 0 }] });
    const { id } = reserveOccurrenceForSchedule(scheduleId);
    const attemptId = readOccurrence(id).attemptId!;
    getDb().delete(scheduledTasks).where(eq(scheduledTasks.id, scheduleId)).run();
    const result = recoverReservedOccurrences({ leaseOwner: "missing-schedule-recovery" });
    expect(result.details).toEqual([{ occurrenceId: id, publication: "schedule_missing" }]);
    expect(readOccurrence(id)).toMatchObject({ state: "rejected", attemptId, result: { reason: "schedule_missing" } });
    expect(getDb().select().from(taskCreationAttempts).where(eq(taskCreationAttempts.id, attemptId)).get())
      .toMatchObject({ state: "batch_rejected" });
  });

  it("handles an absent snapshot through existing typed validation instead of throwing before the claim", () => {
    const { id: scheduleId } = createSchedule();
    const { id } = reserveOccurrenceForSchedule(scheduleId);
    getDb().update(scheduledOccurrences).set({ scheduleRevision: null }).where(eq(scheduledOccurrences.id, id)).run();
    const result = recoverReservedOccurrences({ leaseOwner: "legacy-snapshot-worker" });
    expect(result.details).toEqual([{ occurrenceId: id, publication: "rejected_validation" }]);
    expect(readOccurrence(id).state).toBe("rejected");
    expect(getDb().select().from(missions).all()).toHaveLength(0);
  });

  it("applies governance vetoes during automatic completion without creating a Mission", async () => {
    const directory = await mkdtemp(join(tmpdir(), "reserved-recovery-veto-"));
    try {
      await writeFile(join(directory, "reserved-veto.mjs"), `export default {
        manifest: { id: 'reserved-veto', version: '1.0.0', description: 'recovery veto', contributions: [
          { kind: 'lifecycleInterceptor', scope: 'habitat', interceptorId: 'deny', phase: 'pre', event: 'taskCreated', priority: 1, requires: [] }
        ] }, interceptors: { deny: () => ({ allow: false, reason: 'automatic completion denied' }) }
      };`);
      pluginManager.setPluginDirectory(directory);
      await pluginManager.loadPlugins();
      enrollmentRepo.create({ habitatId, pluginId: "reserved-veto", contributionId: "deny",
        contributionKind: "lifecycleInterceptor", enrolledBy: "test", enabled: 1 });
      pluginManager.invalidateEnrollmentCache(habitatId);
      const { id: scheduleId } = createSchedule();
      const { id } = reserveOccurrenceForSchedule(scheduleId);
      const result = recoverReservedOccurrences({ leaseOwner: "governance-recovery" });
      expect(result.details).toEqual([{ occurrenceId: id, publication: "vetoed" }]);
      expect(readOccurrence(id)).toMatchObject({ state: "rejected", result: { reason: "vetoed" } });
      expect(getDb().select().from(missions).all()).toHaveLength(0);
      expect(getDb().select().from(tasks).all()).toHaveLength(0);
    } finally {
      pluginManager.resetPlugins();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("filters more than a full page of active and non-expiring reserved leases before limiting", () => {
    const db = getDb();
    const { id: scheduleId } = createSchedule();
    const { id } = reserveOccurrenceForSchedule(scheduleId);
    const row = readOccurrence(id);
    db.update(scheduledOccurrences).set({ createdAt: "2001-01-01T00:00:00.000Z" })
      .where(eq(scheduledOccurrences.id, id)).run();
    db.insert(scheduledOccurrences).values(Array.from({ length: 101 }, (_, index) => ({
      ...row, id: `blocked-reserved-${index}`, scheduledFor: `blocked-slot-${index}`, attemptId: null,
      createdAt: "2000-01-01T00:00:00.000Z", leaseOwner: "active-owner",
      leaseExpiresAt: index % 2 === 0 ? LEASE_FUTURE : null,
    }))).run();
    const unfilteredOldest = db.select().from(scheduledOccurrences)
      .orderBy(scheduledOccurrences.createdAt, scheduledOccurrences.id).limit(1).get()!;
    expect(unfilteredOldest.id).toMatch(/^blocked-reserved-/);
    expect(unfilteredOldest.leaseOwner).toBe("active-owner");
    expect(listClaimableReservedOccurrencesWithClient(db, NOW_ISO, { limit: 1 }).map((entry) => entry.id)).toEqual([id]);
    expect(recoverReservedOccurrences({ leaseOwner: "backlog-recovery", limit: 1 }).terminalized).toBe(1);
    expect(readOccurrence(id).state).toBe("published");
    expect(db.select().from(scheduledOccurrences).where(eq(scheduledOccurrences.state, "reserved")).all()).toHaveLength(101);
  });

  it("matches the first-claim lease predicate and orders tied candidates by ID", () => {
    const db = getDb();
    const { id: scheduleId } = createSchedule();
    const { id } = reserveOccurrenceForSchedule(scheduleId);
    const row = readOccurrence(id);
    db.update(scheduledOccurrences).set({ leaseOwner: "active-owner", leaseExpiresAt: LEASE_FUTURE })
      .where(eq(scheduledOccurrences.id, id)).run();
    db.insert(scheduledOccurrences).values([
      { ...row, id: "claimable-b", scheduledFor: "slot-b", attemptId: null, leaseOwner: null, leaseExpiresAt: LEASE_FUTURE },
      { ...row, id: "claimable-a", scheduledFor: "slot-a", attemptId: null, leaseOwner: "expired-owner", leaseExpiresAt: LEASE_PAST },
    ]).run();
    expect(listClaimableReservedOccurrencesWithClient(db, NOW_ISO, { limit: 2 }).map((entry) => entry.id))
      .toEqual(["claimable-a", "claimable-b"]);
    expect(() => listClaimableReservedOccurrencesWithClient(db, NOW_ISO, { limit: -1 })).toThrow(RangeError);
  });

  it("drains a bounded backlog over multiple passes without creating replacement reservations", () => {
    const ids = Array.from({ length: 3 }, (_, index) =>
      reserveOccurrenceForSchedule(createSchedule({ name: `Bounded backlog ${index}` }).id).id);
    const first = recoverReservedOccurrences({ leaseOwner: "bounded-worker", limit: 2 });
    expect(first).toMatchObject({ scanned: 2, terminalized: 2 });
    const second = recoverReservedOccurrences({ leaseOwner: "bounded-worker", limit: 2 });
    expect(second).toMatchObject({ scanned: 1, terminalized: 1 });
    expect(getDb().select().from(scheduledOccurrences).all()).toHaveLength(3);
    expect(ids.map((id) => readOccurrence(id).state)).toEqual(["published", "published", "published"]);
    expect(getDb().select().from(missions).all()).toHaveLength(3);
  });

  it("leaves expired-lease recovery's reserved admission unchanged and skips a claimed publication", () => {
    const { id: scheduleId } = createSchedule();
    const { id } = reserveOccurrenceForSchedule(scheduleId);
    const reserved = readOccurrence(id);
    expect(recoverExpiredOccurrenceLeases({ leaseOwner: "expired-only", now: LEASE_FUTURE }).scanned).toBe(0);
    expect(readOccurrence(id)).toEqual(reserved);
    simulateCrashedWorker(id, "original-publisher", LEASE_FUTURE);
    expect(recoverReservedOccurrences({ leaseOwner: "reserved-only" }).scanned).toBe(0);
    expect(readOccurrence(id)).toMatchObject({ state: "publishing", leaseOwner: "original-publisher" });
    expect(getDb().select().from(missions).all()).toHaveLength(0);
  });

  it.each(["before claim", "after claim"] as const)("isolates a row infrastructure failure %s and continues with later work", (phase) => {
    const db = getDb();
    const { id: failed } = reserveOccurrenceForSchedule(createSchedule({ name: "Failing row schedule" }).id);
    const { id: healthy } = reserveOccurrenceForSchedule(createSchedule({ name: "Healthy row schedule" }).id);
    db.update(scheduledOccurrences).set({ createdAt: "2000-01-01T00:00:00.000Z" }).where(eq(scheduledOccurrences.id, failed)).run();
    db.update(scheduledOccurrences).set({ createdAt: "2001-01-01T00:00:00.000Z" }).where(eq(scheduledOccurrences.id, healthy)).run();
    expect(listClaimableReservedOccurrencesWithClient(db, RECOVERY_NOW).map((row) => row.id)).toEqual([failed, healthy]);
    const targetState = phase === "before claim" ? "publishing" : "published";
    db.run(sql.raw(`CREATE TRIGGER reserved_recovery_row_failure BEFORE UPDATE OF state ON scheduled_occurrences
      WHEN OLD.id = '${failed}' AND NEW.state = '${targetState}' BEGIN SELECT RAISE(ABORT, 'reserved recovery row fault'); END`));
    try {
      const result = recoverReservedOccurrences({ leaseOwner: "row-failure-worker", now: RECOVERY_NOW });
      expect(result).toMatchObject({ scanned: 2, skipped: 1, terminalized: 1 });
      expect(result.details).toEqual([
        { occurrenceId: failed, publication: "infrastructure_error" },
        { occurrenceId: healthy, publication: "published" },
      ]);
      expect(readOccurrence(failed).state).toBe(phase === "before claim" ? "reserved" : "publishing");
      expect(readOccurrence(healthy).state).toBe("published");
      expect(db.select().from(missions).all()).toHaveLength(1);
    } finally {
      db.run(sql`DROP TRIGGER reserved_recovery_row_failure`);
    }
    if (phase === "after claim") {
      expect(recoverExpiredOccurrenceLeases({ leaseOwner: "after-failure-recovery",
        now: new Date(Date.parse(RECOVERY_NOW) + 60_000).toISOString() }).reclaimed).toBe(1);
      expect(readOccurrence(failed)).toMatchObject({ state: "published" });
      expect(db.select().from(missions).all()).toHaveLength(2);
    }
  });

  it.each(["expired", "reserved"] as const)("a failed %s scan does not prevent the other worker pass", (failedPass) => {
    const { id: expiredId } = reserveOccurrenceForSchedule(createSchedule({ name: "Expired scan schedule" }).id);
    simulateCrashedWorker(expiredId, "crashed-worker", LEASE_PAST);
    const { id: reservedId } = reserveOccurrenceForSchedule(createSchedule({ name: "Reserved scan schedule" }).id);
    // Deliberate read-boundary fault injection: a real DB cannot selectively
    // fail one of these scans without an artificial infrastructure seam.
    const scan = failedPass === "expired" ? "listOccurrencesWithExpiredLeasesWithClient" : "listClaimableReservedOccurrencesWithClient";
    const spy = vi.spyOn(occurrenceRepo, scan).mockImplementationOnce(() => { throw new Error("scan unavailable"); });
    vi.useFakeTimers();
    let handle: ReturnType<typeof startOccurrenceLeaseRecoveryWorker> | undefined;
    try {
      handle = startOccurrenceLeaseRecoveryWorker(1_000);
      vi.advanceTimersByTime(1_000);
      expect(readOccurrence(failedPass === "expired" ? reservedId : expiredId).state).toBe("published");
      expect(readOccurrence(failedPass === "expired" ? expiredId : reservedId).state)
        .toBe(failedPass === "expired" ? "publishing" : "reserved");
      vi.advanceTimersByTime(1_000);
      expect([readOccurrence(expiredId).state, readOccurrence(reservedId).state]).toEqual(["published", "published"]);
    } finally {
      if (handle !== undefined) clearInterval(handle);
      vi.useRealTimers();
      spy.mockRestore();
    }
  });

  // GROUND: T1 Step 3 (GREEN characterization, no product code) — DESIGN §2
  // (reserved takeover routes from row.scheduleRevision, the frozen revision,
  // never a live reread) and §4 routing matrix (truthy frozen templateId →
  // template adapter even after the live row gains a handlerKey); PRD R3 —
  // the frozen basis must survive the execution-module extraction. Both
  // adapters return the same guard-mismatch on live shape drift, so adapter
  // selection is proven with call-through spies plus real DB assertions.
  it("routes reserved takeover from the frozen template shape after a live handler edit", () => {
    const templateCalls = vi.spyOn(templatePublication, "publishScheduledOccurrence");
    const handlerDispatchCalls = vi.spyOn(handlerPublication, "dispatchHandlerScheduledOccurrence");
    const handlerKey = "reserved-frozen-template-shape";
    const handler = vi.fn(() => ({ success: true }));
    registerScheduledTaskHandler(handlerKey, handler);
    try {
      const { id: scheduleId } = createSchedule();
      const { id } = reserveOccurrenceForSchedule(scheduleId);
      const frozen = readOccurrence(id).scheduleRevision;
      expect(frozen?.templateId).toBeTruthy();
      expect(frozen?.handlerKey).toBeFalsy();
      // Direct drizzle update: UpdateScheduledTaskInput has no handlerKey
      // field, so updateScheduledTask would silently drop this live edit.
      getDb().update(scheduledTasks).set({ handlerKey }).where(eq(scheduledTasks.id, scheduleId)).run();
      const result = recoverReservedOccurrences({ leaseOwner: "frozen-template-worker" });
      expect(result.details).toEqual([{ occurrenceId: id, publication: "schedule_guard_mismatch" }]);
      expect(result.resumable).toBe(1);
      expect(templateCalls).toHaveBeenCalledTimes(1);
      expect(handlerDispatchCalls).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
      expect(readOccurrence(id)).toMatchObject({ state: "publishing", scheduleRevision: frozen });
      expect(getDb().select().from(missions).all()).toHaveLength(0);
    } finally {
      templateCalls.mockRestore();
      handlerDispatchCalls.mockRestore();
      registerScheduledTaskHandler(handlerKey, () => ({ success: true }));
    }
  });
});

// GROUND: T5 Steps 2+4 — the reserved pass delegates to publishReservedOccurrence
// from scheduledOccurrenceExecution.js (shapeSource: row.scheduleRevision, the
// frozen revision — never a live reread) and buckets counters from the
// module's recoveryDisposition; PRD R1 (single publication authority — the
// production recovery caller no longer duplicates handler/template/inline
// selection), R2 (reserved takeover = initial publication under the newly
// claimed takeover lease), R4/R8 (raw detail + counters unchanged). Exact
// shapeSource equality discriminates frozen-snapshot provenance: a live
// schedule row carries different keys than the reservation-time revision.
describe("recoverReservedOccurrences — unified execution-module takeover cutover", () => {
  it("takes over a reserved template occurrence through publishReservedOccurrence with the frozen revision and a takeover lease", () => {
    const executionPublish = vi.spyOn(occurrenceExecution, "publishReservedOccurrence");
    const executionClassify = vi.spyOn(occurrenceExecution, "classifyRecoveryOutcome");
    vi.mocked(sseBroadcaster.publish).mockClear();
    try {
      const { id: scheduleId } = createSchedule();
      const { id } = reserveOccurrenceForSchedule(scheduleId);
      const frozen = readOccurrence(id).scheduleRevision;

      const result = recoverReservedOccurrences({ leaseOwner: "execution-takeover-worker", now: RECOVERY_NOW });

      // T5 Step 4 input contract verbatim: scheduleId as presentation context,
      // deterministic takeover lease (claimNow + default 30s), frozen shapeSource.
      expect(executionPublish).toHaveBeenCalledTimes(1);
      expect(executionPublish).toHaveBeenCalledWith({
        scheduleId: scheduleId,
        occurrenceId: id,
        leaseOwner: "execution-takeover-worker",
        leaseExpiresAt: new Date(Date.parse(RECOVERY_NOW) + 30_000).toISOString(),
        shapeSource: frozen,
      });
      // DESIGN D5: the bucket comes from the exhaustive classifier, not a local
      // Set accepting unknown names as an ordinary skip.
      expect(executionClassify).toHaveBeenCalledTimes(1);
      expect(executionClassify).toHaveBeenCalledWith(expect.objectContaining({ outcome: "published" }));
      // R4/R8: raw details/counters unchanged by the cutover.
      expect(result).toMatchObject({ scanned: 1, terminalized: 1, resumable: 0, skipped: 0 });
      expect(result.details).toEqual([{ occurrenceId: id, publication: "published" }]);
      expect(readOccurrence(id)).toMatchObject({ state: "published", leaseOwner: null });
      expect(getDb().select().from(missions).all()).toHaveLength(1);
      // R7: recovery emits no Scheduled Task events.
      expect(sseBroadcaster.publish).not.toHaveBeenCalled();
    } finally {
      executionPublish.mockRestore();
      executionClassify.mockRestore();
    }
  });

  it("decides frozen handler precedence inside the module (one dispatch, no Mission)", () => {
    const executionPublish = vi.spyOn(occurrenceExecution, "publishReservedOccurrence");
    const handlerKey = "execution-takeover-handler";
    const handler = vi.fn(() => ({ success: true }));
    registerScheduledTaskHandler(handlerKey, handler);
    try {
      const { id: scheduleId } = createSchedule({
        handlerKey,
        tasksTemplate: [{ title: "Inline fallback", order: 0 }],
      });
      const { id } = reserveOccurrenceForSchedule(scheduleId);
      const frozen = readOccurrence(id).scheduleRevision;
      expect(frozen?.handlerKey).toBe(handlerKey);

      const result = recoverReservedOccurrences({ leaseOwner: "handler-takeover-worker", now: RECOVERY_NOW });

      // DESIGN D4: truthy handlerKey wins over template/inline — decided
      // INSIDE the module from the handed-over frozen revision, not
      // pre-selected by this production caller (R1/R10 — no adapter bypass).
      expect(executionPublish).toHaveBeenCalledTimes(1);
      expect(executionPublish).toHaveBeenCalledWith(expect.objectContaining({
        scheduleId: scheduleId,
        occurrenceId: id,
        leaseOwner: "handler-takeover-worker",
        shapeSource: frozen,
      }));
      expect(handler).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ terminalized: 1, resumable: 0, skipped: 0 });
      expect(result.details).toEqual([{ occurrenceId: id, publication: "dispatched" }]);
      expect(readOccurrence(id)).toMatchObject({ state: "published", createdMissionId: null });
      expect(getDb().select().from(missions).all()).toHaveLength(0);
    } finally {
      executionPublish.mockRestore();
      registerScheduledTaskHandler(handlerKey, () => ({ success: true }));
    }
  });

  it("keeps a schedule_guard_mismatch takeover resumable via the module bucket without stamping a reclaim count", () => {
    const executionPublish = vi.spyOn(occurrenceExecution, "publishReservedOccurrence");
    const executionClassify = vi.spyOn(occurrenceExecution, "classifyRecoveryOutcome");
    try {
      const { id: scheduleId } = createSchedule();
      const { id } = reserveOccurrenceForSchedule(scheduleId);
      const frozen = readOccurrence(id).scheduleRevision;
      scheduledTaskRepo.updateScheduledTask(scheduleId, { missionTitle: "EDITED — takeover guard mismatch" });

      const result = recoverReservedOccurrences({ leaseOwner: "guard-takeover-worker", now: RECOVERY_NOW });

      expect(executionPublish).toHaveBeenCalledTimes(1);
      expect(executionPublish).toHaveBeenCalledWith(expect.objectContaining({
        shapeSource: frozen,
      }));
      // DESIGN D5: schedule_guard_mismatch → resumable (circuit-breaker budget).
      expect(executionClassify).toHaveBeenCalledWith(expect.objectContaining({ outcome: "schedule_guard_mismatch" }));
      expect(result).toMatchObject({ terminalized: 0, resumable: 1, skipped: 0 });
      expect(result.details).toEqual([{ occurrenceId: id, publication: "schedule_guard_mismatch" }]);
      expect(readOccurrence(id)).toMatchObject({ state: "publishing", leaseOwner: "guard-takeover-worker" });
      // R8: the reserved pass owns no reclaim budget — expired-lease recovery does.
      expect(readOccurrence(id).result?.reclaimCount).toBeUndefined();
      expect(getDb().select().from(missions).all()).toHaveLength(0);
    } finally {
      executionPublish.mockRestore();
      executionClassify.mockRestore();
    }
  });

  it("hands an absent snapshot to the module (inline initial fallback → typed validation refusal)", () => {
    const executionPublish = vi.spyOn(occurrenceExecution, "publishReservedOccurrence");
    try {
      const { id: scheduleId } = createSchedule();
      const { id } = reserveOccurrenceForSchedule(scheduleId);
      getDb().update(scheduledOccurrences).set({ scheduleRevision: null })
        .where(eq(scheduledOccurrences.id, id)).run();

      const result = recoverReservedOccurrences({ leaseOwner: "legacy-takeover-worker", now: RECOVERY_NOW });

      // DESIGN D4: missing/null source → inline initial INSIDE the module; the
      // adapter's typed validation refuses instead of throwing pre-claim.
      expect(executionPublish).toHaveBeenCalledTimes(1);
      expect(executionPublish).toHaveBeenCalledWith({
        scheduleId: scheduleId,
        occurrenceId: id,
        leaseOwner: "legacy-takeover-worker",
        leaseExpiresAt: new Date(Date.parse(RECOVERY_NOW) + 30_000).toISOString(),
        shapeSource: null,
      });
      expect(result).toMatchObject({ terminalized: 1, resumable: 0, skipped: 0 });
      expect(result.details).toEqual([{ occurrenceId: id, publication: "rejected_validation" }]);
      expect(readOccurrence(id).state).toBe("rejected");
      expect(getDb().select().from(missions).all()).toHaveLength(0);
    } finally {
      executionPublish.mockRestore();
    }
  });
});

// ===========================================================================
// 7. EDGE CASES
// ===========================================================================

describe("recoverExpiredOccurrenceLeases — edge cases", () => {
  it("an empty scan returns a zero-count result", () => {
    const result = recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      now: RECOVERY_NOW,
    });
    expect(result.scanned).toBe(0);
    expect(result.reclaimed).toBe(0);
    expect(result.terminalized).toBe(0);
    expect(result.resumable).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.exhausted).toBe(0);
    expect(result.details).toEqual([]);
  });

  it("listOccurrencesWithExpiredLeasesWithClient excludes active-lease publishing occurrences (only expired leases)", () => {
    const { id: scheduleId } = createSchedule();
    const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);

    // Transition to `publishing` with an ACTIVE (far-future) lease.
    simulateCrashedWorker(occurrenceId, "active-worker", LEASE_FUTURE);

    // The scan finds ZERO occurrences (the lease is active, not expired).
    const expired = listOccurrencesWithExpiredLeasesWithClient(getDb(), NOW_ISO);
    expect(expired).toHaveLength(0);

    // The same occurrence IS in `publishing` state (just not expired-lease).
    const allPublishing = getDb()
      .select()
      .from(scheduledOccurrences)
      .where(eq(scheduledOccurrences.state, "publishing"))
      .all();
    expect(allPublishing).toHaveLength(1);
    expect(allPublishing[0].id).toBe(occurrenceId);
  });
});

// ===========================================================================
// 8. T9B-02 — FUSED RECLAIM + STAMP (crash-window atomicity)
// ===========================================================================
//
// Proves the circuit-breaker's no-hot-loop guarantee survives a crash
// between the reclaim + the stamp. Pre-fix the two were separate commits —
// a crash between them left the lease reclaimed (owner + expiry advanced)
// WITHOUT the count advancing, so repeated kills kept reacquiring at the
// same `reclaimCount` + the breaker never tripped. The fused primitive
// (`reclaimAndStampOccurrenceWithClient`) wraps both in ONE tx so a crash
// rolls back BOTH.
describe("reclaimAndStampOccurrenceWithClient — T9B-02 fused atomicity", () => {
  it("on success: BOTH the lease transfer AND the count stamp land (single atomic op)", () => {
    const { id: scheduleId } = createSchedule();
    const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
    simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);

    const db = getDb();
    const result = reclaimAndStampOccurrenceWithClient(db, occurrenceId, {
      leaseOwner: "recovery-worker-A",
      leaseExpiresAt: LEASE_FUTURE,
      reclaimCount: 1,
    });

    // The fused op succeeded — both the lease + the stamp landed.
    expect(result.outcome).toBe("reclaimed");
    if (result.outcome !== "reclaimed") throw new Error("unreachable");
    expect(result.occurrence.leaseOwner).toBe("recovery-worker-A");
    expect(result.occurrence.leaseExpiresAt).toBe(LEASE_FUTURE);
    expect(result.stampedResult.reclaimCount).toBe(1);
    expect(result.stampedResult.reclaimedAt).toBeDefined();

    // The durable row reflects BOTH mutations (lease + counter).
    const row = readOccurrence(occurrenceId);
    expect(row.leaseOwner).toBe("recovery-worker-A");
    expect((row.result as { reclaimCount?: number }).reclaimCount).toBe(1);
  });

  it("on a losing reclaim CAS: NEITHER the lease NOR the count lands (no half-commit)", () => {
    const { id: scheduleId } = createSchedule();
    const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
    simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);

    const db = getDb();
    // Worker A reclaims FIRST → succeeds (lease transferred + count stamped).
    const first = reclaimAndStampOccurrenceWithClient(db, occurrenceId, {
      leaseOwner: "recovery-worker-A",
      leaseExpiresAt: LEASE_FUTURE,
      reclaimCount: 1,
    });
    expect(first.outcome).toBe("reclaimed");

    // Worker B attempts the fused op AFTER A → the reclaim's CAS predicate
    // `leaseExpiresAt < now` no longer matches (A set a future expiry) →
    // `not_expired`. The stamp was NOT attempted — the count stays at 1
    // (A's count), NOT 2 (the count B would have written).
    const second = reclaimAndStampOccurrenceWithClient(db, occurrenceId, {
      leaseOwner: "recovery-worker-B",
      leaseExpiresAt: LEASE_FUTURE,
      reclaimCount: 2,
    });
    expect(second.outcome).toBe("not_expired");
    if (second.outcome !== "not_expired") throw new Error("unreachable");
    // The lease is UNCHANGED (A's).
    expect(second.occurrence.leaseOwner).toBe("recovery-worker-A");
    // The durable row's count is STILL 1 (A's) — no half-commit.
    const row = readOccurrence(occurrenceId);
    expect((row.result as { reclaimCount?: number }).reclaimCount).toBe(1);
  });

  it("crash-injection proof: a thrown error at the stamp phase rolls back the reclaim too (atomic — no hot-loop window)", () => {
    // Inject a crash at the stamp phase + assert the reclaim's lease
    // transfer ALSO rolls back (atomic). The pre-fix composition (reclaim
    // then stamp as separate commits) would have committed the reclaim +
    // stranded the count — exactly the defect class the fused primitive
    // closes.
    //
    // The fused primitive composes `reacquireExpiredOccurrenceLeaseWithClient`
    // + `stampOccurrenceReclaimAttemptWithClient` inside ONE
    // `db.transaction((tx) => …)`. To prove the atomicity invariant we
    // replicate that exact composition manually + inject a throw between
    // the two calls. drizzle's `db.transaction` rolling back BOTH
    // mutations on the throw proves the fused primitive (which uses the
    // same `db.transaction` wrapper) inherits the same atomicity —
    // neither the reclaim NOR the stamp can land in isolation.
    const { id: scheduleId } = createSchedule();
    const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
    simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);

    const db = getDb();

    // ----- Reproduce the OLD defect: reclaim then throw WITHOUT the stamp
    //       (as two separate commits). The lease IS advanced (separate
    //       commit) + the count is NOT — exactly the half-commit window
    //       the fused primitive closes. -----
    reacquireExpiredOccurrenceLeaseWithClient(db, occurrenceId, {
      leaseOwner: "old-path-worker",
      leaseExpiresAt: LEASE_FUTURE,
    });
    // Simulate the crash BEFORE the stamp. The lease is now advanced
    // under "old-path-worker"; the count is still 0.
    let row = readOccurrence(occurrenceId);
    expect(row.leaseOwner).toBe("old-path-worker");
    expect((row.result as { reclaimCount?: number } | null)?.reclaimCount ?? 0).toBe(0);

    // Reset the row directly (the occurrence is `publishing` under
    // "old-path-worker" — `simulateCrashedWorker` would refuse because it
    // expects `reserved` source state).
    db.update(scheduledOccurrences)
      .set({
        leaseOwner: "crashed-worker",
        leaseExpiresAt: LEASE_PAST,
      })
      .where(eq(scheduledOccurrences.id, occurrenceId))
      .run();

    // ----- Prove the NEW fused path: the same conceptual crash inside a
    //       `db.transaction` rolls back BOTH. The fused primitive uses
    //       exactly this pattern (`db.transaction((tx) => { reclaim(tx);
    //       stamp(tx); })`) so its atomicity follows from this proof. -----
    expect(() =>
      db.transaction((tx) => {
        reacquireExpiredOccurrenceLeaseWithClient(tx, occurrenceId, {
          leaseOwner: "fused-path-worker",
          leaseExpiresAt: LEASE_FUTURE,
        });
        // The reclaim matched — the stamp would run next in the fused
        // primitive. Throw HERE to inject the crash.
        throw new Error("injected crash before the stamp phase");
      }),
    ).toThrow(/injected crash before the stamp phase/);

    // **The load-bearing atomicity assertion**: the reclaim's lease
    // transfer was ROLLED BACK with the stamp — the row's leaseOwner is
    // STILL the pre-op value (the crashed worker's), NOT
    // "fused-path-worker". And the count was NEVER stamped. The fused op
    // either commits BOTH or NEITHER — there is no half-commit window for
    // a hot-loop to hide in.
    row = readOccurrence(occurrenceId);
    expect(row.leaseOwner).toBe("crashed-worker"); // UNCHANGED — the reclaim rolled back.
    expect(row.leaseExpiresAt).toBe(LEASE_PAST); // UNCHANGED — same.
    expect((row.result as { reclaimCount?: number } | null)?.reclaimCount ?? 0).toBe(0);
  });
});

// ===========================================================================
// 9. T9B-03 — RECOVERY-EXHAUSTED TERMINALIZES ALL ATTEMPTS
// ===========================================================================
//
// Proves the circuit-breaker terminalizes not just the occurrence ROW but
// ALSO the occurrence-level coordination attempt + any resumable per-Task
// attempts (recreates the T9A-05 vetoed-path contract for the recovery-
// exhaustion path). Pre-fix the breaker called `markOccurrenceRejectedWithClient`
// directly — the coordination + per-Task attempts were stranded.
describe("recoverExpiredOccurrenceLeases — T9B-03 recovery_exhausted terminalizes ALL attempts", () => {
  it("the circuit-breaker terminalizes the coordination attempt + resumable per-Task attempts as batch_rejected", () => {
    const { id: scheduleId } = createSchedule();
    const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
    simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);

    const db = getDb();

    // Reserve a real coordination attempt (the occurrence-level handle)
    // + link it to the occurrence row (mirrors what the reservation tx
    // does via `setOccurrenceAttemptIdWithClient`). The coordination
    // helper reads `occurrence.attemptId` to find this attempt.
    const coordination = reserveAttemptWithClient(db, {
      source: "schedule",
      sourceScopeKind: "scheduled_occurrence",
      sourceScopeId: occurrenceId,
      attemptKey: "coordination",
      requestFingerprint: "fp-coordination",
      publicationKind: "scheduled_occurrence",
      habitatId,
      actorType: "system",
      actorId: "test",
    });
    const coordinationAttemptId = coordination.attempt.id;
    db.update(scheduledOccurrences)
      .set({ attemptId: coordinationAttemptId })
      .where(eq(scheduledOccurrences.id, occurrenceId))
      .run();

    // Edit the schedule's missionTitle BETWEEN reservation and publication
    // → the schedule-guard fires → `schedule_guard_mismatch` on every
    // resume. The occurrence stays `publishing`; the breaker trips after
    // `maxReclaims + 1` passes. The resume's step 6 may reserve per-Task
    // attempts before the in-tx guard fires → those attempts strand
    // `pending` across passes (their reservation commits in a separate tx
    // before the publish tx rolls back) — these are the attempts T9B-03
    // terminalizes.
    db.update(scheduledTasks)
      .set({ missionTitle: "EDITED — T9B-03 guard mismatch trigger" })
      .where(eq(scheduledTasks.id, scheduleId))
      .run();

    // Sanity: the coordination attempt exists + is pending.
    expect(getOccurrenceWithClient(db, occurrenceId)?.attemptId).toBe(coordinationAttemptId);

    // Drive the occurrence to exhaustion. maxReclaims=1 → pass 1 stamps
    // count=1 (under the breaker); pass 2 stamps count=2 > max=1 → fires.
    // Use a PAST base time so the reclaim's new leases stay behind the
    // wall clock (see RECOVERY_NOW's rationale).
    const LEASE_MS = 30_000;
    let nowMs = Date.parse(RECOVERY_NOW);
    // Pass 1.
    recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      leaseDurationMs: LEASE_MS,
      maxReclaims: 1,
      now: new Date(nowMs).toISOString(),
    });
    // Capture the pending attempts AFTER pass 1 — these are the stranded
    // attempts the breaker must terminalize (the resume created them then
    // failed resumable). The coordination attempt is also pending.
    const pendingBeforeBreaker = listPendingTaskCreationAttemptsForScopeWithClient(
      db,
      occurrenceId,
    );
    expect(pendingBeforeBreaker.length).toBeGreaterThanOrEqual(1); // at least the coordination attempt.
    const pendingIdsBeforeBreaker = new Set(pendingBeforeBreaker.map((a) => a.id));

    // Pass 2 → breaker fires.
    nowMs += LEASE_MS + 1000;
    const result = recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      leaseDurationMs: LEASE_MS,
      maxReclaims: 1,
      now: new Date(nowMs).toISOString(),
    });
    expect(result.exhausted).toBe(1);
    expect(result.terminalized).toBe(1);

    // **The load-bearing T9B-03 assertion**: the circuit-breaker
    // terminalized the occurrence ROW AND the coordination attempt AND
    // every pending per-Task attempt atomically. NONE are stranded.
    const occurrence = readOccurrence(occurrenceId);
    expect(occurrence.state).toBe("rejected");
    expect(occurrence.leaseOwner).toBeNull();
    expect(occurrence.leaseExpiresAt).toBeNull();
    expect((occurrence.result as { reason?: string }).reason).toBe("recovery_exhausted");

    // The coordination attempt reached `batch_rejected` (the helper's
    // `coordinationFinalState` for recovery_exhausted).
    const coordinationAfter = db
      .select()
      .from(taskCreationAttempts)
      .where(eq(taskCreationAttempts.id, coordinationAttemptId))
      .all()[0];
    expect(coordinationAfter?.state).toBe("batch_rejected");
    expect(coordinationAfter?.terminalOutcome).toBe("recovery_exhausted");

    // EVERY pending attempt that existed before the breaker is now
    // `batch_rejected` (the helper's `perTaskAttemptTerminals` finalState
    // for recovery_exhausted). The no-stranding invariant.
    for (const id of pendingIdsBeforeBreaker) {
      const attempt = db
        .select()
        .from(taskCreationAttempts)
        .where(eq(taskCreationAttempts.id, id))
        .all()[0];
      expect(attempt?.state).toBe("batch_rejected");
      expect(attempt?.terminalOutcome).toBe("recovery_exhausted");
    }

    // NO `pending` attempts remain under this occurrence's scope.
    const pendingAfter = listPendingTaskCreationAttemptsForScopeWithClient(db, occurrenceId);
    expect(pendingAfter).toHaveLength(0);
  });

  it("the circuit-breaker terminalizes ONLY the coordination attempt when no per-Task attempts exist (the pre-step-6 failure case)", () => {
    // A recovery_exhausted occurrence whose reservation reserved the
    // coordination attempt but the resume always fails at the schedule-
    // guard PRE-CHECK (step 3, BEFORE step 6 reserves per-Task attempts).
    // The breaker terminalizes the coordination attempt only —
    // `perTaskAttemptTerminals` is empty (the helper accepts that).
    const { id: scheduleId } = createSchedule();
    const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
    simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);

    const db = getDb();
    const coordination = reserveAttemptWithClient(db, {
      source: "schedule",
      sourceScopeKind: "scheduled_occurrence",
      sourceScopeId: occurrenceId,
      attemptKey: "coordination-only",
      requestFingerprint: "fp-coordination-only",
      publicationKind: "scheduled_occurrence",
      habitatId,
      actorType: "system",
      actorId: "test",
    });
    db.update(scheduledOccurrences)
      .set({ attemptId: coordination.attempt.id })
      .where(eq(scheduledOccurrences.id, occurrenceId))
      .run();

    // NO per-Task attempts inserted — the breaker's per-Task list is empty.
    // Edit the schedule → schedule_guard_mismatch on every resume (fires
    // at step 3 BEFORE step 6 reserves anything).
    db.update(scheduledTasks)
      .set({ missionTitle: "EDITED — T9B-03 no-per-Task trigger" })
      .where(eq(scheduledTasks.id, scheduleId))
      .run();

    // Pass 1 + 2 (maxReclaims=1 → fires on pass 2).
    const LEASE_MS = 30_000;
    let nowMs = Date.parse(RECOVERY_NOW);
    recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      leaseDurationMs: LEASE_MS,
      maxReclaims: 1,
      now: new Date(nowMs).toISOString(),
    });
    nowMs += LEASE_MS + 1000;
    const result = recoverExpiredOccurrenceLeases({
      leaseOwner: "recovery-worker",
      leaseDurationMs: LEASE_MS,
      maxReclaims: 1,
      now: new Date(nowMs).toISOString(),
    });
    expect(result.exhausted).toBe(1);

    // The occurrence + coordination are terminalized. No per-Task attempts
    // existed, so there's nothing else to check — the helper's empty
    // perTaskAttemptTerminals loop is a no-op (proves the helper handles
    // the no-per-Task-attempts branch cleanly).
    expect(readOccurrence(occurrenceId).state).toBe("rejected");
    const coordinationAfter = db
      .select()
      .from(taskCreationAttempts)
      .where(eq(taskCreationAttempts.id, coordination.attempt.id))
      .all()[0];
    expect(coordinationAfter?.state).toBe("batch_rejected");
    expect(coordinationAfter?.terminalOutcome).toBe("recovery_exhausted");
    // No pending attempts remain.
    expect(listPendingTaskCreationAttemptsForScopeWithClient(db, occurrenceId)).toHaveLength(0);
  });

  it("the coordination helper is used directly: terminalRejectOccurrenceWithCoordination terminalizes occurrence + coordination + per-Task in one tx", () => {
    // Direct unit-style proof of the helper's atomicity: invoke it with
    // an explicit per-Task list + assert ALL three terminalizations land
    // (or none on a `not_owner` rollback). The recovery function's
    // circuit-breaker delegates to this helper, so the helper's atomicity
    // IS the recovery's atomicity.
    const { id: scheduleId } = createSchedule();
    const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
    simulateCrashedWorker(occurrenceId, "current-owner", LEASE_FUTURE);

    const db = getDb();
    const coordination = reserveAttemptWithClient(db, {
      source: "schedule",
      sourceScopeKind: "scheduled_occurrence",
      sourceScopeId: occurrenceId,
      attemptKey: "coord-direct",
      requestFingerprint: "fp-coord-direct",
      publicationKind: "scheduled_occurrence",
      habitatId,
      actorType: "system",
      actorId: "test",
    });
    db.update(scheduledOccurrences)
      .set({ attemptId: coordination.attempt.id })
      .where(eq(scheduledOccurrences.id, occurrenceId))
      .run();
    // Insert one per-Task attempt.
    const perTask = reserveAttemptWithClient(db, {
      source: "schedule",
      sourceScopeKind: "scheduled_occurrence",
      sourceScopeId: occurrenceId,
      attemptKey: "per-task-direct",
      requestFingerprint: "fp-per-task-direct",
      publicationKind: "scheduled_occurrence",
      habitatId,
      actorType: "system",
      actorId: "test",
    });
    const occurrence = readOccurrence(occurrenceId);

    // Invoke the helper directly (the path the recovery breaker now uses).
    const rejected = terminalRejectOccurrenceWithCoordination(db, occurrence, {
      occurrenceResult: { reason: "recovery_exhausted", reclaimCount: 2 },
      coordinationFinalState: "batch_rejected",
      coordinationTerminalOutcome: "recovery_exhausted",
      coordinationTerminalResult: { outcome: "recovery_exhausted" },
      perTaskAttemptTerminals: [
        {
          attemptId: perTask.attempt.id,
          finalState: "batch_rejected",
          terminalOutcome: "recovery_exhausted",
          terminalResult: { outcome: "recovery_exhausted" },
        },
      ],
    });
    expect(rejected.state).toBe("rejected");

    // ALL THREE terminalized atomically.
    expect(readOccurrence(occurrenceId).state).toBe("rejected");
    const coordinationAfter = db
      .select()
      .from(taskCreationAttempts)
      .where(eq(taskCreationAttempts.id, coordination.attempt.id))
      .all()[0];
    expect(coordinationAfter.state).toBe("batch_rejected");
    const perTaskAfter = db
      .select()
      .from(taskCreationAttempts)
      .where(eq(taskCreationAttempts.id, perTask.attempt.id))
      .all()[0];
    expect(perTaskAfter.state).toBe("batch_rejected");
  });
});

// ===========================================================================
// 10. T9B-01 — UNIQUE PER-PROCESS WORKER IDENTITY
// ===========================================================================
//
// Proves `createRecoveryWorkerId` mints DISTINCT ids per call (multi-
// instance deployments can distinguish their workers), and that the
// fencing CAS holds across distinct worker ids (a stale worker's
// terminalization returns `not_owner` after another worker reclaimed).
describe("createRecoveryWorkerId + startOccurrenceLeaseRecoveryWorker — T9B-01 unique worker identity", () => {
  it("createRecoveryWorkerId mints DISTINCT ids on each call (no constant-owner collapse)", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 100; i++) {
      ids.add(createRecoveryWorkerId());
    }
    // 100 distinct ids — the uuid suffix guarantees uniqueness across
    // calls even on the same host+pid.
    expect(ids.size).toBe(100);

    // Shape: hostname-pid-uuidSuffix; pid is the second field from the right.
    const sample = createRecoveryWorkerId();
    const parts = sample.split("-");
    expect(parts.length).toBeGreaterThanOrEqual(3);
    expect(parts.at(-2)).toBe(String(process.pid));
    expect(parts.at(-1)).toMatch(/^[0-9a-f]{8}$/);
  });

  it("pid field from the right distinguishes workers despite suffix digits", () => {
    const pidField = (id: string) => id.split("-").at(-2);
    expect(pidField("runnervm5g69j-6254-00f56277")).not.toBe("6277"); // recorded CI false positive
    expect(pidField("my-host-42-1234-abcd1234")).toBe("1234"); // hyphenated hostname, read from the right
    expect(pidField("host-a-1234-11111111")).toBe(pidField("host-b-1234-22222222")); // same pid: distinctness fails
    expect(pidField("host-a-1234-11111111")).not.toBe(pidField("host-b-4321-22222222"));
  });

  it("startOccurrenceLeaseRecoveryWorker reuses the explicit lease owner across ticks", () => {
    vi.useFakeTimers();
    const reclaim = vi.spyOn(occurrenceRepo, "reclaimAndStampOccurrenceWithClient");
    const handle = startOccurrenceLeaseRecoveryWorker(1_000, {
      leaseOwner: "explicit-test-worker",
    });
    try {
      for (let tick = 0; tick < 2; tick++) {
        const { id: scheduleId } = createSchedule({ name: `explicit-worker-tick-${tick}` });
        const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
        simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);

        vi.advanceTimersByTime(1_000);
        expect(reclaim).toHaveBeenNthCalledWith(
          tick + 1,
          expect.anything(),
          occurrenceId,
          expect.objectContaining({ leaseOwner: "explicit-test-worker" }),
        );
        expect(readOccurrence(occurrenceId).state).toBe("published");
      }
      expect(reclaim).toHaveBeenCalledTimes(2);
    } finally {
      clearInterval(handle);
      reclaim.mockRestore();
      vi.useRealTimers();
    }
  });

  it("default recovery workers use distinct owners and keep them across ticks", () => {
    vi.useFakeTimers();
    const reclaim = vi.spyOn(occurrenceRepo, "reclaimAndStampOccurrenceWithClient");
    const first = startOccurrenceLeaseRecoveryWorker(1_000);
    const second = startOccurrenceLeaseRecoveryWorker(1_500);
    try {
      // The three successive ticks at 1s, 1.5s, and 2s belong to workers 1, 2, 1.
      for (const [tick, elapsed] of [1_000, 500, 500].entries()) {
        const { id: scheduleId } = createSchedule({ name: `default-worker-tick-${tick}` });
        const { id: occurrenceId } = reserveOccurrenceForSchedule(scheduleId);
        simulateCrashedWorker(occurrenceId, "crashed-worker", LEASE_PAST);
        vi.advanceTimersByTime(elapsed);
        expect(reclaim.mock.lastCall?.[1]).toBe(occurrenceId);
        expect(readOccurrence(occurrenceId).state).toBe("published");
      }
      const owners = reclaim.mock.calls.map(([, , options]) => options.leaseOwner);
      expect(owners).toHaveLength(3);
      expect(owners[0]).toContain(String(process.pid));
      expect(owners[1]).toContain(String(process.pid));
      expect(owners[0]).not.toBe(owners[1]);
      expect(owners[2]).toBe(owners[0]);
    } finally {
      clearInterval(first);
      clearInterval(second);
      reclaim.mockRestore();
      vi.useRealTimers();
    }
  });
});
