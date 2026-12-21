import { eq, sql, type SQL } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { missions } from '../../db/schema/index.js';
import { storedDeadlineEpochMs } from '../../lib/storedDeadline.js';

export interface EventCountPeriod {
  period: string;
  from: string;
  to: string;
}

/**
 * Normalizes a stored event timestamp column to UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SS.sssZ`)
 * so `datetime('now')` space-separated defaults, explicit offsets, and noncanonical
 * SQLite-valid values compare identically to `strftime`. Returns NULL for SQLite's
 * non-deterministic clock keywords (`now`, `subsec`, `subsecond`, exact text up to
 * the first NUL byte in any letter case) so reads never resolve them to the read
 * moment and the emitted expression stays deterministic for expression indexes.
 */
export function normalizedTimestampSql(timestampColumn: SQLiteColumn): SQL<string | null> {
  return sql<string | null>`CASE
    WHEN length(${timestampColumn}) IN (3, 6, 9)
      AND lower(substr(${timestampColumn}, 1, length(${timestampColumn}))) IN ('now', 'subsec', 'subsecond') THEN NULL
    ELSE strftime('%Y-%m-%dT%H:%M:%fZ', CASE
      WHEN substr(${timestampColumn}, -5, 1) IN ('+', '-') AND substr(${timestampColumn}, -4) NOT GLOB '*[^0-9]*'
      THEN substr(${timestampColumn}, 1, length(${timestampColumn}) - 2) || ':' || substr(${timestampColumn}, -2)
      ELSE ${timestampColumn}
    END)
  END`;
}

export function normalizeTimestampBound(value: string): string {
  const epochMs = storedDeadlineEpochMs(value);
  return epochMs === null ? value : new Date(epochMs).toISOString();
}

/**
 * Builds sargable coarse raw-column bounds (±1 day around the UTC instant so
 * `idx_*_timestamp` remains usable for ISO, space-separated `datetime('now')`,
 * and offset rows).
 */
export function buildCoarseTimestampPredicates(
  timestampColumn: SQLiteColumn,
  bounds: { since?: string; until?: string },
): SQL[] {
  const predicates: SQL[] = [];
  if (bounds.since) {
    const sinceMs = storedDeadlineEpochMs(bounds.since);
    if (sinceMs !== null) {
      const coarseFrom = new Date(sinceMs - 86_400_000).toISOString().slice(0, 10);
      predicates.push(sql`${timestampColumn} >= ${coarseFrom}`);
    }
  }
  if (bounds.until) {
    const untilMs = storedDeadlineEpochMs(bounds.until);
    if (untilMs !== null) {
      const coarseTo = new Date(untilMs + 86_400_000).toISOString();
      predicates.push(sql`${timestampColumn} < ${coarseTo}`);
    }
  }
  return predicates;
}

/**
 * Pairs sargable coarse raw-column bounds with exact instant predicates on `normalizedTimestampExpr`.
 */
export function buildSargableTimestampPredicates(
  timestampColumn: SQLiteColumn,
  normalizedTimestampExpr: SQL<string | null>,
  bounds: { since?: string; until?: string },
): SQL[] {
  const predicates = buildCoarseTimestampPredicates(timestampColumn, bounds);
  if (bounds.since) {
    predicates.push(sql`${normalizedTimestampExpr} >= ${normalizeTimestampBound(bounds.since)}`);
  }
  if (bounds.until) {
    predicates.push(sql`${normalizedTimestampExpr} < ${normalizeTimestampBound(bounds.until)}`);
  }
  return predicates;
}

export function normalizeCountPeriods(periods: readonly EventCountPeriod[]): EventCountPeriod[] {
  return periods.map((p) => ({
    period: p.period,
    from: normalizeTimestampBound(p.from),
    to: normalizeTimestampBound(p.to),
  }));
}

export function periodRangeBounds(periods: readonly EventCountPeriod[]): { minFrom: string; maxTo: string } {
  if (periods.length === 0) {
    throw new Error("periodRangeBounds requires at least one period");
  }
  let minFrom = periods[0].from;
  let maxTo = periods[0].to;
  for (let i = 1; i < periods.length; i++) {
    if (periods[i].from < minFrom) minFrom = periods[i].from;
    if (periods[i].to > maxTo) maxTo = periods[i].to;
  }
  return { minFrom, maxTo };
}

export function buildPeriodCaseSql(
  normalizedTimestampExpr: SQL<string | null>,
  periods: readonly EventCountPeriod[],
): SQL<number | null> {
  if (periods.length === 0) {
    throw new Error("buildPeriodCaseSql requires at least one period");
  }
  const cases = periods.map(
    (period, index) =>
      sql`WHEN ${normalizedTimestampExpr} >= ${period.from} AND ${normalizedTimestampExpr} < ${period.to} THEN ${index}`,
  );
  return sql<number | null>`CASE ${sql.join(cases, sql` `)} END`;
}

/**
 * Materializes `(action, ts)` once per coarse-filtered candidate row so each row's
 * timestamp is normalized a single time before exact `[minFrom, maxTo)` filtering
 * and per-period `CASE` bucketing.
 */
export function buildPeriodAggregateSql(
  cteSelectSql: SQL,
  normalizedPeriods: readonly EventCountPeriod[],
): SQL {
  const { minFrom, maxTo } = periodRangeBounds(normalizedPeriods);
  const tsExpr = sql<string | null>`ts`;
  const bucketCase = buildPeriodCaseSql(tsExpr, normalizedPeriods);
  return sql`
    WITH normalized AS MATERIALIZED (
      ${cteSelectSql}
    )
    SELECT
      ${bucketCase} AS periodIndex,
      action,
      COUNT(*) AS total
    FROM normalized
    WHERE ts >= ${minFrom} AND ts < ${maxTo}
    GROUP BY periodIndex, action
  `;
}

export function habitatFilter(habitatId: string | undefined) {
  return habitatId ? eq(missions.habitatId, habitatId) : sql`1=1`;
}

export function resolveDateWindow(period: '7d' | '30d' | '90d'): { days: number; startDate: string; endDate: string } {
  const periodDays: Record<string, number> = { '7d': 7, '30d': 30, '90d': 90 };
  const days = periodDays[period];
  const now = Date.now();
  const startDate = new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
  return { days, startDate, endDate: new Date(now).toISOString() };
}

export function computeCycleTimeStats(cycleTimes: number[]): {
  averageMinutes: number;
  medianMinutes: number;
  count: number;
} {
  const sorted = [...cycleTimes].toSorted((a, b) => a - b);
  const avg = sorted.length > 0 ? sorted.reduce((a, b) => a + b, 0) / sorted.length : 0;
  const median =
    sorted.length > 0
      ? sorted.length % 2 === 0
        ? (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2
        : sorted[Math.floor(sorted.length / 2)]
      : 0;
  return {
    averageMinutes: Math.round(avg),
    medianMinutes: Math.round(median),
    count: sorted.length,
  };
}

export function computeThroughput(
  rows: { ts: string | null }[],
  todayStart: string,
  weekStart: string,
  monthStart: string,
): { today: number; last7d: number; last30d: number } {
  let today = 0,
    last7d = 0,
    last30d = 0;
  for (const row of rows) {
    if (row.ts && row.ts >= todayStart) today++;
    if (row.ts && row.ts >= weekStart) last7d++;
    if (row.ts && row.ts >= monthStart) last30d++;
  }
  return { today, last7d, last30d };
}

export function computeHabitatThroughput(
  rows: { ts: string }[],
  todayStart: string,
  weekStart: string,
  monthStart: string,
): { today: number; thisWeek: number; thisMonth: number } {
  let today = 0,
    thisWeek = 0,
    thisMonth = 0;
  for (const row of rows) {
    if (row.ts >= todayStart) today++;
    if (row.ts >= weekStart) thisWeek++;
    if (row.ts >= monthStart) thisMonth++;
  }
  return { today, thisWeek, thisMonth };
}

export function computeCurrentStreak(rows: { action: string }[]): number {
  let currentStreak = 0;
  for (const row of rows) {
    if (row.action === 'rejected') break;
    if (row.action === 'approved' || row.action === 'completed') currentStreak++;
  }
  return currentStreak;
}

export type DateWindowMode = 'rolling' | 'calendar';

export function getDateThresholds(mode: DateWindowMode = 'rolling'): {
  todayStart: string;
  weekStart: string;
  monthStart: string;
} {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
  const weekStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const monthStart =
    mode === 'calendar'
      ? new Date(now.getFullYear(), now.getMonth(), 1).toISOString()
      : new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
  return { todayStart, weekStart, monthStart };
}
