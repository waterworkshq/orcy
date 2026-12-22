import { getDb } from "../db/index.js";
import { projectInsights } from "../db/schema/index.js";
import { eq, and, count, desc, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import type { SignalType } from "./pulse.js";
import {
  repositoryCreateError,
  repositoryNotFoundError,
  repositoryUpdateError,
} from "../errors/repository.js";
import {
  buildCoarseTimestampPredicates,
  normalizedTimestampSql,
  normalizeTimestampBound,
} from "./events/stats-helpers.js";

export interface ProjectInsight {
  id: string;
  habitatId: string;
  sourcePulseId: string | null;
  sourceMission: string | null;
  signalType: SignalType;
  subject: string;
  body: string;
  relevanceTags: string[];
  promotedBy: string;
  promotedAt: string;
  isActive: boolean;
  createdAt: string;
}

export interface CreateInsightInput {
  habitatId: string;
  sourcePulseId?: string;
  sourceMission?: string;
  signalType: SignalType;
  subject: string;
  body?: string;
  relevanceTags?: string[];
  promotedBy: string;
}

export interface InsightFilters {
  signalType?: SignalType;
  isActive?: boolean;
  limit?: number;
  offset?: number;
}

function rowToInsight(row: typeof projectInsights.$inferSelect): ProjectInsight {
  return {
    id: row.id,
    habitatId: row.habitatId,
    sourcePulseId: row.sourcePulseId,
    sourceMission: row.sourceMission,
    signalType: row.signalType as SignalType,
    subject: row.subject,
    body: row.body,
    relevanceTags: row.relevanceTags,
    promotedBy: row.promotedBy,
    promotedAt: row.promotedAt,
    isActive: row.isActive,
    createdAt: row.createdAt,
  };
}

export function createInsight(input: CreateInsightInput): ProjectInsight {
  const db = getDb();
  const id = uuid();
  const now = new Date().toISOString();

  try {
    db.insert(projectInsights)
      .values({
        id,
        habitatId: input.habitatId,
        sourcePulseId: input.sourcePulseId ?? null,
        sourceMission: input.sourceMission ?? null,
        signalType: input.signalType,
        subject: input.subject,
        body: input.body ?? "",
        relevanceTags: input.relevanceTags ?? [],
        promotedBy: input.promotedBy,
        promotedAt: now,
        isActive: true,
        createdAt: now,
      })
      .run();
  } catch (err) {
    throw repositoryCreateError("insight", err as Error, id);
  }

  const insight = getInsightById(id);
  if (!insight) throw repositoryNotFoundError("insight", id);
  return insight;
}

export function getInsightById(id: string): ProjectInsight | null {
  const db = getDb();
  const rows = db.select().from(projectInsights).where(eq(projectInsights.id, id)).all();
  return rows.length > 0 ? rowToInsight(rows[0]) : null;
}

export function getInsightsByHabitat(
  habitatId: string,
  filters?: InsightFilters,
): { insights: ProjectInsight[]; total: number } {
  const db = getDb();
  const conditions = [eq(projectInsights.habitatId, habitatId)];

  if (filters?.signalType) {
    conditions.push(eq(projectInsights.signalType, filters.signalType));
  }
  if (filters?.isActive !== undefined) {
    conditions.push(eq(projectInsights.isActive, filters.isActive));
  }

  const where = and(...conditions);

  const totalRows = db.select({ total: count() }).from(projectInsights).where(where).all();
  const total = totalRows[0]?.total ?? 0;

  const limit = filters?.limit ?? 50;
  const offset = filters?.offset ?? 0;

  const rows = db
    .select()
    .from(projectInsights)
    .where(where)
    .orderBy(desc(normalizedTimestampSql(projectInsights.promotedAt)), desc(projectInsights.id))
    .limit(limit)
    .offset(offset)
    .all();

  return { insights: rows.map(rowToInsight), total };
}

export function deactivateInsight(id: string): boolean {
  const db = getDb();
  const insight = getInsightById(id);
  if (!insight) return false;

  try {
    db.update(projectInsights).set({ isActive: false }).where(eq(projectInsights.id, id)).run();
  } catch (err) {
    throw repositoryUpdateError("insight", err as Error, id);
  }
  return true;
}

/**
 * Returns active project insights in a habitat with `created_at` strictly after `since` as an
 * instant, ordered newest-first by the normalized `promoted_at` instant, then `created_at`, then
 * `id`. Backs the `wikiAugmentationService` delta + chunk modes. Only `is_active = 1`
 * rows are returned (deactivated insights are authoring noise). `limit` defaults to 100. No side
 * effects.
 */
export function listActiveByHabitatSince(
  habitatId: string,
  since: string,
  limit = 100,
): ProjectInsight[] {
  const db = getDb();
  const rows = db
    .select()
    .from(projectInsights)
    .where(
      and(
        eq(projectInsights.habitatId, habitatId),
        eq(projectInsights.isActive, true),
        ...buildCoarseTimestampPredicates(projectInsights.createdAt, { since }),
        sql`${normalizedTimestampSql(projectInsights.createdAt)} > ${normalizeTimestampBound(since)}`,
      ),
    )
    .orderBy(
      desc(normalizedTimestampSql(projectInsights.promotedAt)),
      desc(normalizedTimestampSql(projectInsights.createdAt)),
      desc(projectInsights.id),
    )
    .limit(limit)
    .all();
  return rows.map(rowToInsight);
}

/**
 * Returns active project insights in a habitat with `created_at` in the inclusive window
 * `[from, to]` compared as normalized UTC instants (excluding non-timestamp values), ordered
 * newest-first by normalized `promoted_at`, then normalized `created_at`, then `id` — the
 * same ordering as {@link listActiveByHabitatSince}. Backs the `wikiAugmentationService` chunk
 * mode (SQL-bounded window instead of newest-`limit*4`-since-1970 filtered in memory). Only
 * `is_active = 1` rows are returned. `limit` defaults to 100. No side effects.
 */
export function listActiveByHabitatBetween(
  habitatId: string,
  from: string,
  to: string,
  limit = 100,
): ProjectInsight[] {
  const db = getDb();
  const rows = db
    .select()
    .from(projectInsights)
    .where(
      and(
        eq(projectInsights.habitatId, habitatId),
        eq(projectInsights.isActive, true),
        ...buildCoarseTimestampPredicates(projectInsights.createdAt, { since: from, until: to }),
        sql`${normalizedTimestampSql(projectInsights.createdAt)} >= ${normalizeTimestampBound(from)}`,
        sql`${normalizedTimestampSql(projectInsights.createdAt)} <= ${normalizeTimestampBound(to)}`,
      ),
    )
    .orderBy(
      desc(normalizedTimestampSql(projectInsights.promotedAt)),
      desc(normalizedTimestampSql(projectInsights.createdAt)),
      desc(projectInsights.id),
    )
    .limit(limit)
    .all();
  return rows.map(rowToInsight);
}

export function getRelevantInsights(
  habitatId: string,
  tags: string[],
  limit = 5,
  offset = 0,
): { insights: ProjectInsight[]; total: number } {
  if (tags.length === 0) return { insights: [], total: 0 };
  const db = getDb();

  const tagConditions = sql.join(
    tags.map(
      (t) =>
        sql`EXISTS (SELECT 1 FROM json_each(${projectInsights.relevanceTags}) WHERE value = ${t})`,
    ),
    sql` OR `,
  );

  const where = and(
    eq(projectInsights.habitatId, habitatId),
    eq(projectInsights.isActive, true),
    tagConditions,
  );

  const totalRows = db.select({ total: count() }).from(projectInsights).where(where).all();
  const total = totalRows[0]?.total ?? 0;

  const rows = db
    .select()
    .from(projectInsights)
    .where(where)
    .orderBy(desc(normalizedTimestampSql(projectInsights.promotedAt)), desc(projectInsights.id))
    .limit(limit)
    .offset(offset)
    .all();

  return { insights: rows.map(rowToInsight), total };
}
