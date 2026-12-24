/**
 * SQL primitives for the durable Mission transition broadcast outbox
 * (`mission_transition_outbox`). Only `mission.status_changed`, `mission.moved`,
 * and `mission.progress` rows live here; `id` is the stable `data.eventId` and
 * SQLite insertion (`rowid`) order is the per-Mission FIFO order — never
 * `created_at` text or UUID lexical order. Callers that compose these writes
 * inside a Mission write unit use `enqueueMissionOutboxWithClient` with the
 * unit's connection so rollback drops Mission state and outbox rows together.
 */
import { randomUUID } from "node:crypto";
import { and, eq, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { missionTransitionOutbox } from "../db/schema/index.js";
import type { MissionStatus } from "../models/index.js";

type MissionOutboxDbClient = ReturnType<typeof getDb>;
export type MissionOutboxRow = typeof missionTransitionOutbox.$inferSelect;

/** Base `data` fields for the three covered broadcasts (without `eventId`). */
export type MissionOutboxEventInput =
  | {
      type: "mission.status_changed";
      data: { missionId: string; fromStatus: MissionStatus; toStatus: MissionStatus };
    }
  | { type: "mission.moved"; data: { missionId: string; fromColumnId: string; toColumnId: string } }
  | { type: "mission.progress"; data: { missionId: string; completed: number; total: number } };

export interface EnqueueMissionOutboxItem {
  habitatId: string;
  event: MissionOutboxEventInput;
  id?: string;
  createdAt?: string;
}

export interface EnqueuedMissionOutbox {
  id: string;
  event: MissionOutboxEventInput;
}

/**
 * Inserts outbox rows in array order (one SQL batch → ascending `rowid`s) on
 * the supplied transaction client. Stores `data` without `eventId` in
 * `payload`; readers always re-attach `eventId: row.id`.
 */
export function enqueueMissionOutboxWithClient(
  client: MissionOutboxDbClient,
  items: readonly EnqueueMissionOutboxItem[],
): EnqueuedMissionOutbox[] {
  if (items.length === 0) return [];
  const enqueued: EnqueuedMissionOutbox[] = [];
  const values = items.map((item) => {
    const id = item.id ?? randomUUID();
    enqueued.push({ id, event: item.event });
    return {
      id,
      habitatId: item.habitatId,
      missionId: item.event.data.missionId,
      eventType: item.event.type,
      payload: JSON.stringify(item.event.data),
      attempts: 0,
      lastError: null,
      acknowledgedAt: null,
      createdAt: item.createdAt ?? new Date().toISOString(),
    };
  });
  client.insert(missionTransitionOutbox).values(values).run();
  return enqueued;
}

/** Distinct Mission ids with at least one unacknowledged row, oldest head first. */
export function listPendingOutboxMissionIds(): string[] {
  return getDb()
    .all<{ missionId: string }>(
      sql`SELECT mission_id AS "missionId" FROM mission_transition_outbox WHERE acknowledged_at IS NULL GROUP BY mission_id ORDER BY MIN(rowid) ASC`,
    )
    .map((row) => row.missionId);
}

/** Oldest unacknowledged row for one Mission by insertion order (`rowid`). */
export function getNextUnackedMissionOutbox(missionId: string): MissionOutboxRow | null {
  return (
    getDb()
      .select()
      .from(missionTransitionOutbox)
      .where(and(eq(missionTransitionOutbox.missionId, missionId), isNull(missionTransitionOutbox.acknowledgedAt)))
      .orderBy(sql`rowid ASC`)
      .limit(1)
      .all()[0] ?? null
  );
}

/** Crash-safe guarded acknowledgment: sets `acknowledged_at` only while NULL. */
export function acknowledgeMissionOutbox(id: string, acknowledgedAt: string): void {
  getDb()
    .update(missionTransitionOutbox)
    .set({ acknowledgedAt })
    .where(and(eq(missionTransitionOutbox.id, id), isNull(missionTransitionOutbox.acknowledgedAt)))
    .run();
}

/** Increments `attempts` and stores a bounded failure message; leaves row unacknowledged. */
export function recordMissionOutboxFailure(id: string, errorMessage: string): void {
  getDb()
    .update(missionTransitionOutbox)
    .set({
      attempts: sql`${missionTransitionOutbox.attempts} + 1`,
      lastError: errorMessage.slice(0, 500),
    })
    .where(eq(missionTransitionOutbox.id, id))
    .run();
}

/** Distinct Habitat ids that currently hold delivered (acknowledged) rows. */
export function listDeliveredOutboxHabitatIds(): string[] {
  return getDb()
    .all<{ habitatId: string }>(
      sql`SELECT DISTINCT habitat_id AS "habitatId" FROM mission_transition_outbox WHERE acknowledged_at IS NOT NULL`,
    )
    .map((row) => row.habitatId);
}

/**
 * Prunes ONLY delivered rows whose `acknowledged_at` is strictly before
 * `cutoffIso` for one Habitat. Undelivered (`acknowledged_at IS NULL`) and
 * failed/attention rows are never deleted, however old or retried. `coalesce`
 * orders NULL ack timestamps before every ISO cutoff so the explicit
 * `IS NOT NULL` gate — not SQL NULL-comparison fall-through — is what excludes
 * undelivered rows.
 */
export function pruneDeliveredMissionOutboxBefore(habitatId: string, cutoffIso: string): number {
  const db = getDb();
  db.delete(missionTransitionOutbox)
    .where(
      and(
        eq(missionTransitionOutbox.habitatId, habitatId),
        isNotNull(missionTransitionOutbox.acknowledgedAt),
        lt(sql`coalesce(${missionTransitionOutbox.acknowledgedAt}, '')`, cutoffIso),
      ),
    )
    .run();
  return db.get<{ n: number }>(sql`SELECT changes() AS n`)?.n ?? 0;
}
