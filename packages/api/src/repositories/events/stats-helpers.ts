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
 * Encodes fraction digits beyond the milliseconds for the exact-instant key: each digit
 * `d` becomes the pair `1d`, so the encoded run never contains `0` and the trailing `0`
 * terminator in the key sorts before every encoded digit. Trailing zeros are trimmed by
 * the caller, so equal instants spelled with different fraction lengths encode alike.
 * Built as two replace passes through distinct placeholder characters, keeping every
 * pass linear in the digit run.
 */
function encodeBeyondMilliseconds(digits: SQL<string>): SQL<string> {
  // Literals are embedded as raw SQL text (loop values are the digits 0-9), never bind
  // parameters, so the emitted expression stays usable verbatim in an index. The digit
  // `1` is parked on a placeholder first because every encoding starts with `1`; the
  // remaining digits then map straight to their pair in one pass each.
  let encoded: SQL<string> = sql<string>`replace(${digits}, '1', char(31))`;
  for (const d of [0, 2, 3, 4, 5, 6, 7, 8, 9]) {
    encoded = sql<string>`replace(${encoded}, ${sql.raw(`'${d}'`)}, ${sql.raw(`'1${d}'`)})`;
  }
  return sql<string>`replace(${encoded}, char(31), '11')`;
}

/**
 * Normalizes a stored timestamp column to a UTC key (`YYYY-MM-DDTHH:MM:SS.sssZ` at
 * millisecond precision) so `datetime('now')` space-separated defaults, explicit offsets,
 * and noncanonical SQLite-valid values compare identically to `strftime`. Returns NULL
 * for SQLite's non-deterministic clock keywords (`now`, `subsec`, `subsecond`, exact
 * text up to the first NUL byte in any letter case) so reads never resolve them to the
 * read moment and the emitted expression stays deterministic for expression indexes.
 *
 * A fraction finer than a millisecond keeps its exact digits in the key instead of
 * rounding to the nearest millisecond: the key carries the next millisecond slot with
 * the beyond-millisecond digits pair-encoded (see `encodeBeyondMilliseconds`) ahead of
 * a `0` terminator, so plain text order of keys is the order of the instants they
 * denote at any fraction length. A stored `…00.9999Z` carries into the next second
 * slot the same way. Millisecond-precision spellings keep the historical `.sssZ` key:
 * a cheap test inside the clock-word guard (no dot, or the fourth character after the
 * dot is not a digit) sends every text that cannot carry a fourth fraction digit down
 * the earlier `strftime('%Y-%m-%dT%H:%M:%fZ', …)` conversion verbatim, which returns
 * the identical text for such input because there is nothing to round.
 * SQLite's own parser drops (or rejects, on very long runs) digits past the
 * milliseconds, so the fraction is cut from the text before `strftime` sees it and
 * appended back as written; offsets are whole minutes in the accepted grammar, so the
 * digits are invariant under the UTC conversion `strftime` performs on the rest.
 */
export function normalizedTimestampSql(timestampColumn: SQLiteColumn): SQL<string | null> {
  const c = timestampColumn;
  // The compact-offset rewrite inserts its colon after the fraction dot, so the dot
  // position and fraction digits read directly off the raw column already match the
  // fixed text; the fixed text itself is only cut at that same dot for the base.
  const fixed = sql<string>`CASE
    WHEN substr(${c}, -5, 1) IN ('+', '-') AND substr(${c}, -4) NOT GLOB '*[^0-9]*'
    THEN substr(${c}, 1, length(${c}) - 2) || ':' || substr(${c}, -2)
    ELSE ${c}
  END`;
  const dot = sql<number>`instr(${c}, '.')`;
  const rest = sql<string>`substr(${c}, ${dot} + 1)`;
  const digitRun = sql<string>`substr(${rest}, 1, length(${rest}) - length(ltrim(${rest}, '0123456789')))`;
  const hasFraction = sql<number>`${dot} > 0 AND instr(substr(${c}, 1, ${dot} - 1), '-') > 0 AND length(${digitRun}) > 0`;
  const baseText = sql<string>`CASE WHEN ${hasFraction}
    THEN substr(${fixed}, 1, ${dot} - 1) || substr(${fixed}, ${dot} + length(${digitRun}) + 1)
    ELSE ${fixed} END`;
  const baseSeconds = sql<string | null>`strftime('%Y-%m-%dT%H:%M:%S', ${baseText})`;
  const milliseconds = sql<string | null>`CASE WHEN ${hasFraction}
    THEN substr(${digitRun} || '000', 1, 3)
    ELSE substr(strftime('%f', ${fixed}), 4, 3) END`;
  const beyond = sql<string>`CASE WHEN ${hasFraction} THEN rtrim(substr(${digitRun}, 4), '0') ELSE '' END`;
  const encodedBeyond = encodeBeyondMilliseconds(beyond);
  const noFourthFractionDigit = sql<number>`${timestampColumn} NOT GLOB '*.[0-9][0-9][0-9][0-9]*'`;
  return sql<string | null>`CASE
    WHEN length(${timestampColumn}) IN (3, 6, 9)
      AND lower(substr(${timestampColumn}, 1, length(${timestampColumn}))) IN ('now', 'subsec', 'subsecond') THEN NULL
    WHEN ${noFourthFractionDigit}
      THEN strftime('%Y-%m-%dT%H:%M:%fZ', ${fixed})
    WHEN ${beyond} = '' THEN ${baseSeconds} || '.' || ${milliseconds} || 'Z'
    ELSE (CASE WHEN ${milliseconds} = '999'
      THEN strftime('%Y-%m-%dT%H:%M:%S', ${baseText}, '+1 second') || '.000'
      ELSE ${baseSeconds} || '.' || printf('%03d', CAST(${milliseconds} AS INTEGER) + 1) END)
      || ${encodedBeyond} || '0Z'
  END`;
}

/**
 * The JavaScript side of `normalizedTimestampSql`: the same key text for the same
 * written instant. A millisecond-precision spelling gives the historical ISO text; a
 * finer fraction shifts into the next millisecond slot with its beyond-millisecond
 * digits pair-encoded, and a `.999…` fraction into the next second. Text SQLite would
 * not parse as a timestamp (a null epoch from `storedDeadlineEpochMs`) keeps the raw
 * fallback, unchanged.
 */
export function normalizeTimestampBound(value: string): string {
  const epochMs = storedDeadlineEpochMs(value);
  if (epochMs === null) return value;
  const iso = new Date(epochMs).toISOString();
  const dot = value.indexOf('.');
  if (dot < 0) return iso;
  let end = dot + 1;
  while (end < value.length && value.charCodeAt(end) >= 48 && value.charCodeAt(end) <= 57) end++;
  let extraEnd = end;
  while (extraEnd > dot + 4 && value.charCodeAt(extraEnd - 1) === 48) extraEnd--;
  const extra = value.slice(dot + 4, extraEnd);
  if (extra === "") return iso;
  const milliseconds = iso.slice(-4, -1);
  const encoded = [...extra].map((d) => `1${d}`).join("");
  const seconds = iso.slice(0, -5);
  if (milliseconds === "999") {
    const nextSecond = new Date(epochMs - 999 + 1000).toISOString().slice(0, -5);
    return `${nextSecond}.000${encoded}0Z`;
  }
  return `${seconds}.${String(Number(milliseconds) + 1).padStart(3, "0")}${encoded}0Z`;
}

/** Compare already-normalized instants descending as text (absent `null` last), then `id` descending with plain string `<`/`>` tie-break (no collation change). */
export function compareInstantAndIdDesc(
  a: { instant: string | null; id: string },
  b: { instant: string | null; id: string },
): number {
  if (a.instant !== b.instant) {
    if (a.instant === null) return 1;
    if (b.instant === null) return -1;
    return a.instant < b.instant ? 1 : -1;
  }
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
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
