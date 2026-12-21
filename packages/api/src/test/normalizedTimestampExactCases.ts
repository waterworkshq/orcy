import { describe, it, expect } from "vitest";
import { desc, eq, sql } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { getDb } from "../db/index.js";
import {
  normalizeTimestampBound,
  normalizedTimestampSql,
} from "../repositories/events/stats-helpers.js";

/** Exact-instant cases for normalizedTimestampSql / normalizeTimestampBound, registered once
 * per driver. [id, stored, bound, sign(stored - bound)] — every accepted spelling of one
 * instant must give the identical key on both sides, and the key text must order as the
 * instants order. */
const SIGN_CASES: ReadonlyArray<readonly [string, string, string, number]> = [
  ["eq-subms", "2026-06-09T12:00:00.1239Z", "2026-06-09T12:00:00.1239Z", 0],
  ["later-04ms", "2026-06-09T12:00:00.1234Z", "2026-06-09T12:00:00.123Z", 1],
  ["earlier-detector", "2026-06-15T12:00:00.1234Z", "2026-06-15T12:00:00.12355Z", -1],
  ["trailing-zero", "2026-06-09T12:00:00.12340Z", "2026-06-09T12:00:00.1234Z", 0],
  ["short-frac", "2026-06-09T12:00:00.12Z", "2026-06-09T12:00:00.120Z", 0],
  ["space-subms", "2026-06-09 12:00:00.1234", "2026-06-09T12:00:00.123Z", 1],
  ["lowerz-subms", "2026-06-09T12:00:00.1234z", "2026-06-09T12:00:00.12340Z", 0],
  ["compact-boundary", "2026-06-09T17:30:00.1234+0530", "2026-06-09T12:00:00.123Z", 1],
  ["explicit-month", "2026-07-01T00:30:00.25+05:30", "2026-06-30T19:00:00.2500Z", 0],
  ["date-only", "2026-06-09", "2026-06-09T00:00:00.000Z", 0],
  ["no-seconds", "2026-06-09T12:00Z", "2026-06-09 12:00:00", 0],
  ["plain-before", "2026-06-09T12:00:00.1229Z", "2026-06-09T12:00:00.123Z", -1],
  ["no-frac-space", "2026-06-09 12:00:00", "2026-06-09T12:00:00.000Z", 0],
  ["neg-offset", "2026-06-09T07:00:00.1234-05:00", "2026-06-09T12:00:00.123Z", 1],
  ["ms-equal", "2026-06-09T12:00:00.123Z", "2026-06-09T12:00:00.123Z", 0],
  ["just-after-5th", "2026-06-09T12:00:00.12341Z", "2026-06-09T12:00:00.1234Z", 1],
  ["just-before-5th", "2026-06-09T12:00:00.12349Z", "2026-06-09T12:00:00.1235Z", -1],
  ["carry-999", "2026-06-09T12:00:00.9999Z", "2026-06-09T12:00:01.000Z", -1],
  ["carry-999-after", "2026-06-09T12:00:00.9999Z", "2026-06-09T12:00:00.999Z", 1],
];

const ORDER_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["ord-a", "2026-06-09T12:00:00.1231Z"],
  ["ord-b", "2026-06-09T12:00:00.1234Z"],
  ["ord-c", "2026-06-09 12:00:00.12340"],
  ["ord-d", "2026-06-09T12:00:00.124Z"],
  ["ord-e", "2026-06-09T12:00:01Z"],
  ["ord-inv", "not-a-timestamp"],
];
const ORDERED_DESC = ["ord-e", "ord-d", "ord-c", "ord-b", "ord-a", "ord-inv"];

const INVALID_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["inv-text", "not-a-timestamp"],
  ["inv-frac", "2026-06-09T12:00:00.12x4Z"],
  ["inv-month", "2026-13-09T12:00:00Z"],
];

const LONG_TAIL = "0".repeat(3000);
const LONG_STORED = `2026-06-09T12:00:00.1234${LONG_TAIL}1Z`;
const LONG_BOUND = `2026-06-09T12:00:00.1234${LONG_TAIL}Z`;
const LONG_ZEROS = `2026-06-09T12:00:00.${"0".repeat(5000)}Z`;

const probe = sqliteTable("ts_exact_probe", {
  id: text("id").primaryKey(),
  ts: text("ts").notNull(),
});
const expr = normalizedTimestampSql(probe.ts);
/** The earlier conversion (PR 1062's ELSE branch) the fast path returns verbatim. */
const oldExpr = sql<string | null>`strftime('%Y-%m-%dT%H:%M:%fZ', CASE
  WHEN substr(${probe.ts}, -5, 1) IN ('+', '-') AND substr(${probe.ts}, -4) NOT GLOB '*[^0-9]*'
  THEN substr(${probe.ts}, 1, length(${probe.ts}) - 2) || ':' || substr(${probe.ts}, -2)
  ELSE ${probe.ts} END)`;

function withProbeTable(rows: ReadonlyArray<readonly [string, string]>, run: () => void) {
  const db = getDb();
  db.run(sql`DROP TABLE IF EXISTS ts_exact_probe`);
  db.run(sql`CREATE TABLE ts_exact_probe (id TEXT PRIMARY KEY, ts TEXT NOT NULL)`);
  try {
    for (const [id, ts] of rows) db.insert(probe).values({ id, ts }).run();
    run();
  } finally {
    db.run(sql`DROP TABLE IF EXISTS ts_exact_probe`);
  }
}

function keyOf(id: string): string | null {
  return getDb().select({ norm: expr }).from(probe).where(eq(probe.id, id)).get()?.norm ?? null;
}

function oldKeyOf(id: string): string | null {
  return getDb().select({ norm: oldExpr }).from(probe).where(eq(probe.id, id)).get()?.norm ?? null;
}

function signsOf(id: string, bound: string) {
  const b = normalizeTimestampBound(bound);
  const row = getDb().get<{ gt: number; ge: number; lt: number; le: number }>(sql`
    SELECT (${expr} > ${b}) AS gt, (${expr} >= ${b}) AS ge,
           (${expr} < ${b}) AS lt, (${expr} <= ${b}) AS le
    FROM ${probe} WHERE ${probe.id} = ${id}`);
  return { gt: !!row?.gt, ge: !!row?.ge, lt: !!row?.lt, le: !!row?.le };
}

export function registerNormalizedTimestampExactCases() {
  describe("normalized timestamps compare by exact instant", () => {
    it("SQL key and JS bound key are the same text, with the sign of every operator", () => {
      withProbeTable(SIGN_CASES.map(([id, stored]) => [id, stored] as const), () => {
        for (const [id, stored, bound, sign] of SIGN_CASES) {
          expect(keyOf(id), id).toBe(normalizeTimestampBound(stored));
          expect(signsOf(id, bound), id).toEqual({
            gt: sign > 0,
            ge: sign >= 0,
            lt: sign < 0,
            le: sign <= 0,
          });
        }
      });
    });

    it("converted text orders as the instants order, in SQL and in JS, invalid last", () => {
      withProbeTable(ORDER_ROWS, () => {
        const db = getDb();
        const sqlOrder = db.select({ id: probe.id }).from(probe).orderBy(desc(expr), desc(probe.id)).all().map((r) => r.id);
        expect(sqlOrder).toEqual(ORDERED_DESC);
        const jsOrder = ORDER_ROWS.filter(([id]) => id !== "ord-inv")
          .map(([id, stored]) => ({ id, key: normalizeTimestampBound(stored) }))
          .toSorted((a, b) => (a.key !== b.key ? (a.key < b.key ? 1 : -1) : a.id < b.id ? 1 : -1))
          .map((r) => r.id);
        expect(jsOrder).toEqual(ORDERED_DESC.filter((id) => id !== "ord-inv"));
      });
    });

    it("invalid stored text converts to NULL and stays out of strict and inclusive reads", () => {
      withProbeTable(
        [...INVALID_ROWS, ["valid", "2026-06-09T12:00:00.1234Z"] as const],
        () => {
          for (const [id] of INVALID_ROWS) expect(keyOf(id), id).toBeNull();
          const db = getDb();
          const bound = normalizeTimestampBound("2026-06-09T12:00:00.123Z");
          const strict = db
            .select({ id: probe.id })
            .from(probe)
            .where(sql`${expr} > ${bound}`)
            .all()
            .map((r) => r.id);
          const inclusive = db
            .select({ id: probe.id })
            .from(probe)
            .where(sql`${expr} >= ${bound}`)
            .all()
            .map((r) => r.id);
          expect(strict).toEqual(["valid"]);
          expect(inclusive).toEqual(["valid"]);
          const ordered = db
            .select({ id: probe.id })
            .from(probe)
            .orderBy(desc(expr), desc(probe.id))
            .all()
            .map((r) => r.id);
          expect(ordered[0]).toBe("valid");
          expect(ordered.slice(1).toSorted()).toEqual(INVALID_ROWS.map(([id]) => id).toSorted());
          // An invalid bound keeps today's raw-text fallback on the JS side.
          expect(normalizeTimestampBound("not-a-timestamp")).toBe("not-a-timestamp");
          expect(normalizeTimestampBound("2026-13-01T00:00:00Z")).toBe("2026-13-01T00:00:00Z");
          expect(db.select({ id: probe.id }).from(probe).where(sql`${expr} > ${"not-a-timestamp"}`).all()).toEqual([]);
          expect(db.select({ id: probe.id }).from(probe).where(sql`${expr} < ${"not-a-timestamp"}`).all().map((r) => r.id)).toEqual(["valid"]);
        },
      );
    });

    it("texts with at most three fraction digits convert exactly as the earlier conversion; a fourth digit takes the exact path", () => {
      const fastRows: ReadonlyArray<readonly [string, string]> = [
        ["fast-3", "2026-06-09T12:00:00.123Z"],
        ["fast-2", "2026-06-09T12:00:00.12Z"],
        ["fast-0", "2026-06-09 12:00:00"],
        ["fast-date", "2026-06-09"],
        ["fast-compact-3", "2026-06-09T17:30:00.123+0530"],
        ["fast-compact-0", "2026-06-09T17:30:00+0530"],
        ["fast-julian", "2460000.5"],
        ["fast-offset", "2026-06-09T17:30:00.123+05:30"],
      ];
      withProbeTable([...fastRows, ["exact-4", "2026-06-09T12:00:00.1234Z"] as const], () => {
        for (const [id] of fastRows) expect(keyOf(id), id).toBe(oldKeyOf(id));
        expect(keyOf("exact-4")).toBe("2026-06-09T12:00:00.124140Z");
        expect(oldKeyOf("exact-4")).not.toBe(keyOf("exact-4"));
      });
    });

    it("a fraction run of several thousand digits stays exact on both sides", () => {
      withProbeTable(
        [
          ["long", LONG_STORED],
          ["long-zeros", LONG_ZEROS],
        ] as const,
        () => {
          const longKey = keyOf("long");
          expect(longKey).toBe(normalizeTimestampBound(LONG_STORED));
          expect(longKey!.length).toBeGreaterThan(3000);
          expect(signsOf("long", LONG_BOUND)).toEqual({ gt: true, ge: true, lt: false, le: false });
          expect(signsOf("long", LONG_STORED)).toEqual({ gt: false, ge: true, lt: false, le: true });
          expect(keyOf("long-zeros")).toBe(normalizeTimestampBound("2026-06-09T12:00:00Z"));
          expect(signsOf("long-zeros", "2026-06-09T12:00:00Z")).toEqual({
            gt: false,
            ge: true,
            lt: false,
            le: true,
          });
        },
      );
    });
  });
}
