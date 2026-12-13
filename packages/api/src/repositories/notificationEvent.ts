import { getDb } from "../db/index.js";
import { notificationEvents } from "../db/schema/index.js";
import { eq, and, desc, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import {
  repositoryCreateError,
  repositoryNotFoundError,
  repositoryUpdateError,
} from "../errors/repository.js";
import type {
  NotificationEvent,
  NotificationEventType,
  NotificationSourceType,
  NotificationTargetType,
  NotificationSeverity,
  NotificationActorType,
} from "@orcy/shared";

export interface CreateNotificationEventInput {
  habitatId: string;
  eventType: NotificationEventType;
  sourceType: NotificationSourceType;
  sourceId?: string;
  targetType?: NotificationTargetType;
  targetId?: string;
  severity: NotificationSeverity;
  title: string;
  body: string;
  payload?: Record<string, unknown>;
  createdByType: NotificationActorType;
  createdById?: string;
}

export function createNotificationEvent(input: CreateNotificationEventInput): NotificationEvent {
  const db = getDb();
  const id = uuid();
  const now = new Date().toISOString();

  try {
    db.insert(notificationEvents)
      .values({
        id,
        habitatId: input.habitatId,
        eventType: input.eventType,
        sourceType: input.sourceType,
        sourceId: input.sourceId ?? null,
        targetType: input.targetType ?? null,
        targetId: input.targetId ?? null,
        severity: input.severity,
        title: input.title,
        body: input.body,
        payload: input.payload ?? {},
        createdByType: input.createdByType,
        createdById: input.createdById ?? null,
        createdAt: now,
        historySummary: null,
      })
      .run();
  } catch (err) {
    throw repositoryCreateError("notificationEvent", err as Error, id);
  }

  const created = getNotificationEventById(id);
  if (!created) throw repositoryNotFoundError("notificationEvent", id);
  return created;
}

export function getNotificationEventById(id: string): NotificationEvent | null {
  const db = getDb();
  const row = db.select().from(notificationEvents).where(eq(notificationEvents.id, id)).get();
  return row ? (row as unknown as NotificationEvent) : null;
}

export interface ListNotificationEventsFilters {
  eventType?: NotificationEventType;
  sourceType?: NotificationSourceType;
  sourceId?: string;
  targetType?: NotificationTargetType;
  targetId?: string;
  severity?: NotificationSeverity;
  limit?: number;
  offset?: number;
}

export function listNotificationEventsByHabitat(
  habitatId: string,
  filters?: ListNotificationEventsFilters,
): { events: NotificationEvent[]; total: number } {
  const db = getDb();
  const conditions = [eq(notificationEvents.habitatId, habitatId)];

  if (filters?.eventType) conditions.push(eq(notificationEvents.eventType, filters.eventType));
  if (filters?.sourceType) conditions.push(eq(notificationEvents.sourceType, filters.sourceType));
  if (filters?.sourceId) conditions.push(eq(notificationEvents.sourceId, filters.sourceId));
  if (filters?.targetType) conditions.push(eq(notificationEvents.targetType, filters.targetType));
  if (filters?.targetId) conditions.push(eq(notificationEvents.targetId, filters.targetId));
  if (filters?.severity) conditions.push(eq(notificationEvents.severity, filters.severity));

  const where = and(...conditions);

  const totalResult = db
    .select({ count: sql<number>`count(*)` })
    .from(notificationEvents)
    .where(where)
    .get();
  const total = totalResult?.count ?? 0;

  const limit = filters?.limit ?? 50;
  const offset = filters?.offset ?? 0;

  const rows = db
    .select()
    .from(notificationEvents)
    .where(where)
    .orderBy(desc(notificationEvents.createdAt))
    .limit(limit)
    .offset(offset)
    .all();

  return { events: rows as unknown as NotificationEvent[], total };
}

export function getNotificationEventsBySource(
  sourceType: NotificationSourceType,
  sourceId: string,
): NotificationEvent[] {
  const db = getDb();
  return db
    .select()
    .from(notificationEvents)
    .where(
      and(eq(notificationEvents.sourceType, sourceType), eq(notificationEvents.sourceId, sourceId)),
    )
    .orderBy(desc(notificationEvents.createdAt))
    .all() as unknown as NotificationEvent[];
}

export function updateEventHistorySummary(
  eventId: string,
  historySummary: Record<string, unknown>,
  habitatId?: string,
): void {
  const db = getDb();
  try {
    db.update(notificationEvents)
      .set({ historySummary })
      .where(and(
        eq(notificationEvents.id, eventId),
        habitatId === undefined ? undefined : eq(notificationEvents.habitatId, habitatId),
      ))
      .run();
  } catch (err) {
    throw repositoryUpdateError("notificationEvent", err as Error, eventId);
  }
}

/** Expire only the exact summary observed by the sweep. A concurrent clearance
 * may replace it after the read, including with a different summary at the
 * same timestamp; comparing the complete stored JSON protects both cases. */
export function expireEventHistorySummary(eventId: string, observedSummary: string): void {
  const db = getDb();
  try {
    db.update(notificationEvents)
      .set({ historySummary: null })
      .where(and(eq(notificationEvents.id, eventId), sql`${notificationEvents.historySummary} = ${observedSummary}`))
      .run();
  } catch (err) {
    throw repositoryUpdateError("notificationEvent", err as Error, eventId);
  }
}

/** Inspect cached summaries without changing event, delivery, or attempt history. */
export function expireHabitatHistorySummaries(habitatId: string, cutoff: number): void {
  const db = getDb();
  const pageSize = 100;
  let failedCount = 0;
  let firstFailure: string | undefined;
  // Keep rowids as decimal text: SQLite rowids can exceed JS's safe integers.
  let cursor: { createdAt: string; rowid: string } | undefined;
  // A VACUUM can rewrite rowids. Detect schema-cookie changes before using a
  // cursor and restart from the beginning; prior guarded writes remain safe.
  const readSchemaVersion = () => db.get<{ schema_version: number }>(sql`PRAGMA schema_version`)!.schema_version;
  let schemaVersion = readSchemaVersion();
  const selection = {
    id: notificationEvents.id,
    createdAt: notificationEvents.createdAt,
    rowid: sql<string>`CAST(rowid AS TEXT)`,
    summary: sql<string>`${notificationEvents.historySummary}`,
  };
  while (true) {
    // A tuple range still rescans a large createdAt tie with the existing
    // index. Seek within that tie first, then fill from later timestamps.
    const candidates = cursor
      ? db.select(selection).from(notificationEvents).where(and(
          eq(notificationEvents.habitatId, habitatId),
          eq(notificationEvents.createdAt, cursor.createdAt),
          sql`${notificationEvents.historySummary} IS NOT NULL`,
          sql`rowid > CAST(${cursor.rowid} AS INTEGER)`,
        )).orderBy(sql`rowid`).limit(pageSize).all()
      : [];
    if (candidates.length < pageSize) {
      candidates.push(...db.select(selection).from(notificationEvents).where(and(
        eq(notificationEvents.habitatId, habitatId),
        sql`${notificationEvents.historySummary} IS NOT NULL`,
        cursor && sql`${notificationEvents.createdAt} > ${cursor.createdAt}`,
      )).orderBy(notificationEvents.createdAt, sql`rowid`).limit(pageSize - candidates.length).all());
    }
    const currentVersion = readSchemaVersion();
    if (currentVersion !== schemaVersion) {
      cursor = undefined;
      schemaVersion = currentVersion;
      continue;
    }
    if (candidates.length === 0) break;

    const expired: typeof candidates = [];
    for (const candidate of candidates) {
      let clearedAt: unknown;
      try {
        clearedAt = JSON.parse(candidate.summary)?.clearedAt;
      } catch {
        continue;
      }
      // Accept ISO timestamps with an explicit timezone; an invalid calendar
      // date or an ambiguous legacy value has unknown age.
      if (typeof clearedAt !== "string") continue;
      const match = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.(\d+))?(?:Z|[+-]\d{2}:\d{2})$/.exec(clearedAt);
      if (!match) continue;
      const date = Date.parse(`${match[1]}T00:00:00.000Z`);
      const timestamp = Date.parse(clearedAt);
      if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== match[1]) continue;
      const subMillisecond = /[1-9]/.test((match[2] ?? "").slice(3));
      if (Number.isFinite(timestamp) && (timestamp < cutoff || (timestamp === cutoff && !subMillisecond))) {
        expired.push(candidate);
      }
    }

    // Each page bounds both materialization and the write transaction. The
    // cursor is ordering only; clearance time remains the age authority.
    if (expired.length > 0) {
      try {
        db.transaction(() => {
          for (const candidate of expired) {
            expireEventHistorySummary(candidate.id, candidate.summary);
          }
        });
      } catch (err) {
        failedCount++;
        firstFailure ??= err instanceof Error ? err.message : String(err);
      }
    }
    const last = candidates[candidates.length - 1]!;
    cursor = { createdAt: last.createdAt, rowid: last.rowid };
    if (candidates.length < pageSize) break;
  }
  if (failedCount > 0) {
    throw new Error(`${failedCount} summary expiry batch(es) failed; first: ${firstFailure}`);
  }
}
