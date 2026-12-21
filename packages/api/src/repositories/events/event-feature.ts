import { getDb } from "../../db/index.js";
import { missionEvents, missions } from "../../db/schema/index.js";
import { eq, and, count, desc, sql } from "drizzle-orm";
import {
  buildCoarseTimestampPredicates,
  buildPeriodAggregateSql,
  buildSargableTimestampPredicates,
  normalizeCountPeriods,
  normalizedTimestampSql,
  periodRangeBounds,
  type EventCountPeriod,
} from "./stats-helpers.js";
import { v4 as uuid } from "uuid";
import type {
  MissionEvent,
  ActorType,
  MissionEventAction,
  MissionStatus,
} from "../../models/index.js";
import { repositoryCreateError, repositoryNotFoundError } from "../../errors/repository.js";
import { withAuditProvenanceMetadata } from "../../services/auditProvenanceContext.js";

/** Supplied-client type for transaction participation. */
type EventDbClient = ReturnType<typeof getDb>;

export interface CreateMissionEventInput {
  missionId: string;
  actorType: ActorType;
  actorId: string;
  action: MissionEventAction;
  fromColumnId?: string | null;
  toColumnId?: string | null;
  fromStatus?: MissionStatus | null;
  toStatus?: MissionStatus | null;
  metadata?: Record<string, unknown>;
}

export function createMissionEvent(input: CreateMissionEventInput): MissionEvent {
  const db = getDb();
  const id = uuid();
  const now = new Date().toISOString();

  try {
    db.insert(missionEvents)
      .values({
        id,
        missionId: input.missionId,
        actorType: input.actorType,
        actorId: input.actorId,
        action: input.action,
        fromColumnId: input.fromColumnId ?? null,
        toColumnId: input.toColumnId ?? null,
        fromStatus: input.fromStatus ?? null,
        toStatus: input.toStatus ?? null,
        metadata: withAuditProvenanceMetadata(input.metadata),
        timestamp: now,
      })
      .run();
  } catch (err) {
    throw repositoryCreateError("missionEvent", err as Error, id);
  }

  const event = getMissionEventById(id);
  if (!event) throw repositoryNotFoundError("missionEvent", id);
  return event;
}

/**
 * Supplied-client variant of {@link createMissionEvent}. The caller owns the
 * transaction; this primitive inserts the event row on the injected client so
 * it commits atomically with the domain mutation that occasioned the event.
 */
export function createMissionEventWithClient(
  client: EventDbClient,
  input: CreateMissionEventInput,
): MissionEvent {
  const id = uuid();
  const now = new Date().toISOString();

  try {
    client
      .insert(missionEvents)
      .values({
        id,
        missionId: input.missionId,
        actorType: input.actorType,
        actorId: input.actorId,
        action: input.action,
        fromColumnId: input.fromColumnId ?? null,
        toColumnId: input.toColumnId ?? null,
        fromStatus: input.fromStatus ?? null,
        toStatus: input.toStatus ?? null,
        metadata: withAuditProvenanceMetadata(input.metadata),
        timestamp: now,
      })
      .run();
  } catch (err) {
    throw repositoryCreateError("missionEvent", err as Error, id);
  }

  const row = client.select().from(missionEvents).where(eq(missionEvents.id, id)).get();
  if (!row) throw repositoryNotFoundError("missionEvent", id);
  return row as MissionEvent;
}

export function getMissionEventById(id: string): MissionEvent | null {
  const db = getDb();
  const row = db.select().from(missionEvents).where(eq(missionEvents.id, id)).get();
  return (row as MissionEvent) ?? null;
}

export function getMissionEventsByMissionId(
  missionId: string,
  limit = 50,
  offset = 0,
): { events: MissionEvent[]; total: number } {
  const db = getDb();
  const result = db
    .select()
    .from(missionEvents)
    .where(eq(missionEvents.missionId, missionId))
    .orderBy(desc(missionEvents.timestamp))
    .limit(limit)
    .offset(offset)
    .all() as MissionEvent[];

  const totalResult = db
    .select({ count: count() })
    .from(missionEvents)
    .where(eq(missionEvents.missionId, missionId))
    .get();

  return { events: result, total: totalResult?.count ?? 0 };
}

/** Whether the integration guarded close added `external-closed` for this link (its attributed label event). */
export function hasExternalClosedLabelAddEvent(missionId: string, linkId: string): boolean {
  return hasExternalClosedLabelAddEventWithClient(getDb(), missionId, linkId);
}

export function hasExternalClosedLabelAddEventWithClient(
  client: EventDbClient,
  missionId: string,
  linkId: string,
): boolean {
  const rows = client
    .select({ metadata: missionEvents.metadata })
    .from(missionEvents)
    .where(and(
      eq(missionEvents.missionId, missionId),
      eq(missionEvents.actorType, "system"),
      eq(missionEvents.actorId, "system:integration-sync"),
      eq(missionEvents.action, "updated"),
      sql`json_extract(${missionEvents.metadata}, '$.externalIssueLinkId') = ${linkId}`,
      sql`json_array_length(${missionEvents.metadata}, '$.changedFields') = 1`,
      sql`json_extract(${missionEvents.metadata}, '$.changedFields[0]') = 'labels'`,
    ))
    .orderBy(desc(missionEvents.timestamp), desc(sql`rowid`))
    .limit(1)
    .all();
  // The newest dedicated labels event decides ownership: an add carries
  // externalStatus "closed"; a later removal makes a hand-placed label manual again.
  const row = rows[0];
  if (!row) return false;
  const metadata = typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
  return metadata?.externalStatus === "closed";
}

export interface MissionEventsFilters {
  since?: string;
  until?: string;
  /** Include the separate full-window count(*) query in `total` (default: true); pass `false` to skip it when only the bounded page is needed. */
  includeTotal?: boolean;
}

export interface MissionEventPeriodCounts {
  missionsCompleted: number;
  missionsCreated: number;
}

export function getMissionEventsByHabitatId(
  habitatId: string,
  limit = 50,
  offset = 0,
  filters?: MissionEventsFilters,
): { events: MissionEvent[]; total: number } {
  const db = getDb();

  const normalizedTimestamp = normalizedTimestampSql(missionEvents.timestamp);
  const conditions = [
    eq(missions.habitatId, habitatId),
    ...buildSargableTimestampPredicates(missionEvents.timestamp, normalizedTimestamp, {
      since: filters?.since,
      until: filters?.until,
    }),
  ];
  const whereClause = and(...conditions);

  const rows = db
    .select()
    .from(missionEvents)
    .innerJoin(missions, eq(missionEvents.missionId, missions.id))
    .where(whereClause)
    .orderBy(desc(normalizedTimestamp), desc(missionEvents.id))
    .limit(limit)
    .offset(offset)
    .all();

  const result = rows.map((row) => row.mission_events) as MissionEvent[];

  if (filters?.includeTotal === false) {
    return { events: result, total: 0 };
  }

  const totalResult = db
    .select({ count: count() })
    .from(missionEvents)
    .innerJoin(missions, eq(missionEvents.missionId, missions.id))
    .where(whereClause)
    .get();

  return { events: result, total: totalResult?.count ?? 0 };
}

/** Counts qualifying mission events per disjoint [from, to) period for a habitat via SQL aggregation. */
export function getMissionEventCountsByPeriods(
  habitatId: string,
  periods: readonly EventCountPeriod[],
): Map<string, MissionEventPeriodCounts> {
  const countsByPeriod = new Map<string, MissionEventPeriodCounts>();
  for (const period of periods) {
    countsByPeriod.set(period.period, { missionsCompleted: 0, missionsCreated: 0 });
  }
  if (periods.length === 0) return countsByPeriod;

  const db = getDb();
  const hasMission = db
    .select({ id: missions.id })
    .from(missions)
    .where(eq(missions.habitatId, habitatId))
    .limit(1)
    .get();
  if (!hasMission) return countsByPeriod;

  const normalizedPeriods = normalizeCountPeriods(periods);
  const { minFrom, maxTo } = periodRangeBounds(normalizedPeriods);
  const normalizedTimestamp = normalizedTimestampSql(missionEvents.timestamp);
  const coarsePredicates = buildCoarseTimestampPredicates(missionEvents.timestamp, {
    since: minFrom,
    until: maxTo,
  });

  const rows = db.all(
    buildPeriodAggregateSql(
      sql`
        SELECT
          CASE WHEN ${missionEvents.action} = 'created' THEN 'created' ELSE 'completed' END AS action,
          ${normalizedTimestamp} AS ts
        FROM ${missionEvents}
        INNER JOIN ${missions} ON ${missionEvents.missionId} = ${missions.id}
        WHERE ${missions.habitatId} = ${habitatId}
          AND (${missionEvents.action} IN ('completed', 'created')
            OR (${missionEvents.action} = 'status_changed' AND ${missionEvents.toStatus} = 'done'
              AND (${missionEvents.fromStatus} IS NULL OR ${missionEvents.fromStatus} <> 'done')))
          ${coarsePredicates.length > 0 ? sql`AND ${sql.join(coarsePredicates, sql` AND `)}` : sql``}
      `,
      normalizedPeriods,
    ),
  ) as Array<{ periodIndex: number | null; action: string; total: number }>;

  for (const row of rows) {
    if (row.periodIndex === null || row.periodIndex === undefined) continue;
    const period = periods[row.periodIndex];
    if (!period) continue;
    const entry = countsByPeriod.get(period.period);
    if (!entry) continue;
    const n = Number(row.total ?? 0);
    if (row.action === "completed") {
      entry.missionsCompleted += n;
    } else if (row.action === "created") {
      entry.missionsCreated += n;
    }
  }

  return countsByPeriod;
}
