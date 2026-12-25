import { sql } from "drizzle-orm";
import type { Column } from "drizzle-orm";

/**
 * Shape of a deadline text SQLite's date functions parse: `YYYY-MM-DD`, an
 * optional `T`- or space-separated `HH:MM[:SS[.fraction]]`, and an optional
 * `Z` or `±HH:MM` offset. A compact `±HHMM` offset is accepted here and by
 * the overdue scan, which inserts the colon before calling `julianday()`.
 */
const STORED_DEADLINE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ]+(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?[ ]*(Z|z|[+-]\d{2}:?\d{2})?)?[T \t\n\r\f\v]*$/;

const within = (text: string, min: number, max: number) => {
  const number = Number(text);
  return number >= min && number <= max;
};

/**
 * Epoch milliseconds of a stored deadline, read the way the overdue scan reads
 * it: a timestamp without an offset is UTC, a legacy space-separated
 * `datetime('now')` value included. Returns null for text SQLite would not
 * parse, so an invalid deadline never becomes a due time.
 */
export function storedDeadlineEpochMs(value: string): number | null {
  const match = STORED_DEADLINE.exec(value);
  if (!match) return null;
  const [, year, month, day, hour = "0", minute = "0", second = "0", fraction = "", zone = ""] =
    match;
  if (!within(month, 1, 12) || !within(day, 1, 31)) return null;
  if (!within(hour, 0, 24) || !within(minute, 0, 59) || !within(second, 0, 59)) return null;
  let offsetMs = 0;
  if (zone !== "" && zone !== "Z" && zone !== "z") {
    if (!within(zone.slice(1, 3), 0, 23) || !within(zone.slice(-2), 0, 59)) return null;
    const minutes = Number(zone.slice(1, 3)) * 60 + Number(zone.slice(-2));
    offsetMs = zone.startsWith("-") ? -minutes * 60_000 : minutes * 60_000;
  }
  // Date.UTC maps years 0-99 onto 1900-1999, and correcting the year afterwards
  // would undo a rollover such as December 31 at 24:00. The Gregorian calendar
  // repeats every 400 years, so the instant is built 400 years later and that
  // span taken back: leap years and rollover then follow the written year.
  const ms = Date.UTC(
    Number(year) + 400,
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
    Number(fraction.padEnd(3, "0")),
  );
  return ms - 146_097 * 86_400_000 - offsetMs;
}

/** `julianday` of a stored deadline, NULL when it is not a timestamp. SQLite's date parser reads only `±HH:MM` offsets, so a compact `±HHMM` suffix, which the import routes persist verbatim, gets its colon back before parsing. */
export function storedDeadlineJulianday(column: Column) {
  return sql`CASE
    WHEN lower(CASE WHEN instr(${column}, char(0)) = 0 THEN ${column} ELSE substr(${column}, 1, instr(${column}, char(0)) - 1) END) IN ('now', 'subsec', 'subsecond')
    THEN NULL
    ELSE julianday(
    CASE
      WHEN substr(${column}, -5, 1) IN ('+', '-') AND substr(${column}, -4) NOT GLOB '*[^0-9]*'
      THEN substr(${column}, 1, length(${column}) - 2) || ':' || substr(${column}, -2)
      ELSE ${column}
    END
  )
  END`;
}
