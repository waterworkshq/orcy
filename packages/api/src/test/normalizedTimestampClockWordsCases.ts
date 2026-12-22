import { describe, it, expect } from "vitest";
import { and, desc, eq, sql } from "drizzle-orm";
import { SQLiteSyncDialect, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { getDb } from "../db/index.js";
import { pulses } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as pulseRepo from "../repositories/pulse.js";
import { getExperienceSignalRows } from "../repositories/experienceMetrics.js";
import {
  buildCoarseTimestampPredicates,
  normalizedTimestampSql,
} from "../repositories/events/stats-helpers.js";

const probe = sqliteTable("ts_clock_probe", {
  id: text("id").primaryKey(),
  ts: text("ts").notNull(),
});

const NUL = String.fromCharCode(0);
const CLOCK_WORDS: ReadonlyArray<readonly [id: string, stored: string]> = [
  ["w-now", "now"], ["w-NOW", "NOW"], ["w-NoW", "NoW"],
  ["w-subsec", "subsec"], ["w-SUBSEC", "SUBSEC"], ["w-SubSec", "SubSec"],
  ["w-subsecond", "subsecond"], ["w-SUBSECOND", "SUBSECOND"], ["w-SubSecond", "SubSecond"],
  ["w-now-nul", `now${NUL}`], ["w-NOW-nul", `NOW${NUL}`],
  ["w-subsec-nul", `subsec${NUL}`], ["w-SubSecond-nul-tail", `SubSecond${NUL}tail`],
];

const LITERAL_CASES: ReadonlyArray<readonly [label: string, stored: string, expected: string | null]> = [
  ["space", "2026-06-09 12:00:01", "2026-06-09T12:00:01.000Z"],
  ["canonical ISO", "2026-06-09T12:00:01.250Z", "2026-06-09T12:00:01.250Z"],
  ["explicit offset", "2026-06-09T17:30:01+05:30", "2026-06-09T12:00:01.000Z"],
  ["compact offset", "2026-06-09T17:30:01+0530", "2026-06-09T12:00:01.000Z"],
  ["lowercase z", "2026-06-09T12:00:01z", "2026-06-09T12:00:01.000Z"],
  ["date only", "2026-06-09", "2026-06-09T00:00:00.000Z"],
  ["non-timestamp", "not-a-timestamp", null],
  ["leading space now", " now", null],
  ["trailing space subsecond", "subsecond ", null],
  ["numeric Julian text", "2460000.5", "2023-02-25T00:00:00.000Z"],
  ["sub-ms fraction", "2026-06-09T12:00:00.0009Z", "2026-06-09T12:00:00.001190Z"],
  ["sub-ms carry into next second", "2026-06-09T12:00:00.9999Z", "2026-06-09T12:00:01.000190Z"],
];

const expr = normalizedTimestampSql(probe.ts);
const dialect = new SQLiteSyncDialect();

function withProbeTable(rows: ReadonlyArray<readonly [string, string]>, run: () => void) {
  const db = getDb();
  db.run(sql`DROP TABLE IF EXISTS ts_clock_probe`);
  db.run(sql`CREATE TABLE ts_clock_probe (id TEXT PRIMARY KEY, ts TEXT NOT NULL)`);
  try {
    for (const [id, ts] of rows) db.insert(probe).values({ id, ts }).run();
    run();
  } finally {
    db.run(sql`DROP INDEX IF EXISTS idx_ts_clock_bad`);
    db.run(sql`DROP INDEX IF EXISTS idx_ts_clock_norm`);
    db.run(sql`DROP TABLE IF EXISTS ts_clock_probe`);
  }
}

function runErrorMessage(fn: () => void): string {
  try { fn(); } catch (err) {
    const e = err as { message?: string; cause?: { message?: string } };
    return e.cause?.message ?? e.message ?? String(err);
  }
  return "";
}

function seedPulse(habitatId: string, signalType: "experience" | "finding", id: string, fromId: string, createdAt: string) {
  getDb().insert(pulses).values({
    id, habitatId, scope: "habitat", fromType: "human", fromId,
    signalType, subject: id, body: "", metadata: {}, createdAt,
  }).run();
}

export function registerNormalizedTimestampClockWordsCases() {
  describe("normalizedTimestampSql clock words", () => {
    it("excludes all clock words in strict, inclusive, and ordering reads", () => {
      const rows: Array<readonly [string, string]> = [
        ...CLOCK_WORDS,
        ["before", "2020-01-01T00:00:00.000Z"],
        ["at-lo", "2026-06-09T12:00:00.000Z"],
        ["after", "2026-06-10T12:00:00.000Z"],
      ];
      withProbeTable(rows, () => {
        const db = getDb();
        const strict = db.select({ id: probe.id }).from(probe)
          .where(sql`${expr} > ${"2026-06-09T12:00:00.000Z"}`).all().map((r) => r.id);
        const inclusive = db.select({ id: probe.id }).from(probe)
          .where(and(sql`${expr} >= ${"2026-06-09T12:00:00.000Z"}`, sql`${expr} <= ${"2099-01-01T00:00:00.000Z"}`))
          .orderBy(desc(expr)).all().map((r) => r.id);
        const ordered = db.select({ id: probe.id, norm: expr }).from(probe)
          .orderBy(desc(expr), desc(probe.id)).all();
        expect({
          strict,
          inclusive,
          head: ordered.slice(0, 3).map((r) => r.id),
          clock: ordered.filter((r) => r.id.startsWith("w-")).map((r) => [r.id, r.norm]),
        }).toEqual({
          strict: ["after"],
          inclusive: ["after", "at-lo"],
          head: ["after", "at-lo", "before"],
          clock: CLOCK_WORDS.map(([id]) => [id, null]).toSorted((a, b) => (a[0]! < b[0]! ? 1 : -1)),
        });
      });
    });

    it("preserves exact literal normalization for non-keyword spellings", () => {
      withProbeTable(LITERAL_CASES.map(([label, stored]) => [label, stored] as const), () => {
        const actual = new Map(
          getDb().select({ id: probe.id, norm: expr }).from(probe).all().map((r) => [r.id, r.norm]),
        );
        expect(LITERAL_CASES.map(([label]) => [label, actual.get(label) ?? null]))
          .toEqual(LITERAL_CASES.map(([label, , expected]) => [label, expected]));
      });
    });

    it("excludes a clock-word pulse in getExperienceSignalRows even though the raw coarse bound passes it", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "Clock exp" });
      seedPulse(habitatId, "experience", "p-normal", "agent-normal", "2026-06-10T12:00:00.000Z");
      seedPulse(habitatId, "experience", "p-now", "agent-now", "now");
      const since = "2026-06-09T12:00:00.000Z";
      const coarseOnly = getDb().select({ id: pulses.id }).from(pulses)
        .where(and(eq(pulses.habitatId, habitatId), ...buildCoarseTimestampPredicates(pulses.createdAt, { since })))
        .all().map((r) => r.id).toSorted();
      expect(coarseOnly).toEqual(["p-normal", "p-now"]);
      expect(getExperienceSignalRows(habitatId, since).map((r) => r.fromId)).toEqual(["agent-normal"]);
    });

    it("does not place a clock-word finding at the read moment in no-window listFindings", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "Clock find" });
      seedPulse(habitatId, "finding", "a-normal", "h", "2026-06-09T12:00:00.000Z");
      seedPulse(habitatId, "finding", "z-now", "h", "now");
      expect(pulseRepo.listFindings(habitatId).map((p) => p.id)).toEqual(["a-normal", "z-now"]);
    });

    it("builds and maintains a temporary index on the exact helper expression", () => {
      const initial: Array<readonly [string, string]> = [
        ["normal", "2026-06-09T12:00:00.000Z"],
        ["w-now", "NoW"], ["w-subsec", "SubSec"], ["w-subsecond", "SubSecond"],
        ["w-now-nul", `now${NUL}`], ["w-NOW-nul", `NOW${NUL}`], ["w-subsec-nul", `subsec${NUL}`], ["w-SubSecond-nul-tail", `SubSecond${NUL}tail`],
      ];
      withProbeTable(initial, () => {
        const db = getDb();
        expect(runErrorMessage(() =>
          db.run(sql.raw(`CREATE INDEX idx_ts_clock_bad ON ts_clock_probe (strftime('%Y-%m-%dT%H:%M:%fZ', ts))`)),
        )).toMatch(/non-deterministic use of strftime/i);

        const compiled = dialect.sqlToQuery(expr);
        expect(compiled.params).toEqual([]);
        const indexExpr = compiled.sql.replaceAll('"ts_clock_probe".', "");
        db.run(sql.raw(`CREATE INDEX idx_ts_clock_norm ON ts_clock_probe (${indexExpr})`));

        for (const [i, word] of ["now", "NOW", "subsec", "subsecond", "SubSecond", `now${NUL}`, `NOW${NUL}`, `subsec${NUL}`, `SubSecond${NUL}tail`].entries()) {
          db.insert(probe).values({ id: `ins-${i}`, ts: word }).run();
        }
        const normal = db.select({ id: probe.id }).from(probe)
          .where(sql`${expr} > ${"2026-06-09T00:00:00.000Z"}`).all().map((r) => r.id);
        expect(normal).toEqual(["normal"]);
      });
    });
  });
}
