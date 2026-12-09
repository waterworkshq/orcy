import { asc, eq, sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import { columns, missionEvents, missions } from "../db/schema/index.js";
import type { AnalyticsWarning } from "../repositories/cumulativeFlowSnapshot.js";
import {
  MS_PER_DAY,
  utcNowISO,
  confidenceForSample,
  type AnalyticsConfidence,
} from "./analyticsDate.js";

export type { AnalyticsConfidence };

/** Completed Mission stays by exit time for a Habitat's columns, with dwell percentiles and data-quality warnings. */
export interface TimeInColumnSummary {
  habitatId: string;
  days: number;
  generatedAt: string;
  columns: TimeInColumnColumnSummary[];
  warnings: AnalyticsWarning[];
}

/** Dwell-time statistics for a single board column, including average, median, p90, and a confidence rating derived from sample size. */
export interface TimeInColumnColumnSummary {
  columnId: string;
  columnName: string;
  sampleSize: number;
  averageMinutes: number | null;
  medianMinutes: number | null;
  p90Minutes: number | null;
  confidence: AnalyticsConfidence;
}

function percentile(sorted: number[], percentileValue: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.ceil((percentileValue / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, index))];
}

function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function roundMinutes(value: number | null): number | null {
  return value === null ? null : Math.round(value);
}

function computeSamples(habitatId: string, windowStart: number, windowEnd: number): Map<string, number[]> {
  // Read only this Habitat's history. Find each Mission's last instant
  // before the window before sorting the moves that can bound a stay.
  // Same-column moves change no stay. Incomplete moves break continuity,
  // and tied instants carry no reliable ordering within a Mission. An undated
  // move could interrupt any stay for its Mission.
  const rows = getDb().all<{ columnId: string; minutes: number }>(sql`
    WITH moves AS MATERIALIZED (
      SELECT
        ${missionEvents.missionId} AS mission_id,
        ${missionEvents.fromColumnId} AS from_column_id,
        ${missionEvents.toColumnId} AS to_column_id,
        CASE WHEN ${missionEvents.timestamp} GLOB '????-??-??[ T]??:??*'
          THEN round(unixepoch(${missionEvents.timestamp}, 'subsec') * 1000)
        END AS moved_at
      FROM ${missions}
      JOIN ${missionEvents} ON ${missionEvents.missionId} = ${missions.id}
      WHERE ${missions.habitatId} = ${habitatId}
        AND ${missionEvents.action} = 'moved'
        AND (${missionEvents.fromColumnId} IS NULL
          OR ${missionEvents.fromColumnId} IS NOT ${missionEvents.toColumnId})
    ),
    report_missions AS (
      SELECT mission_id, max(moved_at) FILTER (WHERE moved_at < ${windowStart}) AS pre_window_move_at
      FROM moves
      GROUP BY mission_id
      HAVING count(*) FILTER (WHERE moved_at IS NULL) = 0
        AND count(*) FILTER (
          WHERE moved_at BETWEEN ${windowStart} AND ${windowEnd}
            AND from_column_id IS NOT NULL AND to_column_id IS NOT NULL
        ) > 0
    ),
    instants AS (
      SELECT moves.mission_id, moved_at, count(*) AS move_count,
        min(from_column_id) AS from_column_id, min(to_column_id) AS to_column_id
      FROM moves
      JOIN report_missions ON report_missions.mission_id = moves.mission_id
      WHERE moved_at BETWEEN ${windowStart} AND ${windowEnd} OR moved_at = pre_window_move_at
      GROUP BY moves.mission_id, moved_at
    ),
    stays AS (
      SELECT from_column_id, to_column_id, moved_at, move_count,
        lag(moved_at) OVER move_order AS entered_at,
        lag(CASE WHEN move_count = 1 AND from_column_id IS NOT NULL
          THEN to_column_id END) OVER move_order AS entered_column_id
      FROM instants
      WINDOW move_order AS (PARTITION BY mission_id ORDER BY moved_at)
    )
    SELECT from_column_id AS columnId, (moved_at - entered_at) / 60000.0 AS minutes
    FROM stays
    WHERE moved_at >= ${windowStart}
      AND move_count = 1 AND to_column_id IS NOT NULL
      AND from_column_id = entered_column_id
  `);

  const samples = new Map<string, number[]>();
  for (const { columnId, minutes } of rows) {
    const columnSamples = samples.get(columnId) ?? [];
    columnSamples.push(minutes);
    samples.set(columnId, columnSamples);
  }
  return samples;
}

/** Computes dwell statistics from recorded Mission stays with exits in the requested 7–90 day window. */
export function getTimeInColumnSummary(habitatId: string, requestedDays = 30): TimeInColumnSummary {
  const db = getDb();
  const days = Math.max(7, Math.min(90, Math.round(requestedDays)));
  const generatedAt = utcNowISO();
  const windowEnd = Date.parse(generatedAt);
  const columnRows = db
    .select({ columnId: columns.id, columnName: columns.name, order: columns.order })
    .from(columns)
    .where(eq(columns.habitatId, habitatId))
    .orderBy(asc(columns.order))
    .all();

  const samples = computeSamples(habitatId, windowEnd - days * MS_PER_DAY, windowEnd);
  const warnings: AnalyticsWarning[] = [];
  const summaries = columnRows.map((column) => {
    const sorted = (samples.get(column.columnId) ?? []).toSorted((a, b) => a - b);
    const sampleSize = sorted.length;
    const confidence = confidenceForSample(sampleSize);
    if (confidence === "insufficient_data") {
      warnings.push({
        code: "insufficient_data",
        message: `Column ${column.columnName} has fewer than 3 completed dwell samples.`,
        severity: "info",
      });
    }
    const average =
      sampleSize > 0 ? sorted.reduce((sum, value) => sum + value, 0) / sampleSize : null;
    return {
      columnId: column.columnId,
      columnName: column.columnName,
      sampleSize,
      averageMinutes: roundMinutes(average),
      medianMinutes: roundMinutes(median(sorted)),
      p90Minutes: roundMinutes(percentile(sorted, 90)),
      confidence,
    };
  });

  return { habitatId, days, generatedAt, columns: summaries, warnings };
}
