/**
 * SQLite's date parser reads stored Mission deadlines as clock keywords:
 * `now`, `subsec`, and `subsecond` evaluate at read time on both supported
 * drivers. The shared deadline helper must return SQL NULL for those words
 * (including the prefix before the first NUL byte), while preserving every
 * fixed timestamp form. Covers both sql.js and better-sqlite3, plus the real
 * Habitat metric, scheduler scan, and wiki watermark consumers.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, initDb, initTestDb } from "../db/index.js";
import { missions } from "../db/schema/index.js";
import { storedDeadlineEpochMs, storedDeadlineJulianday } from "../lib/storedDeadline.js";
import * as columnRepo from "../repositories/column.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as wikiCoverage from "../repositories/wikiCoverage.js";
import { getHabitatMetrics } from "../repositories/timeTracking.js";
import { checkOverdueTasks } from "../services/scheduler.js";
import { sseBroadcaster } from "../sse/broadcaster.js";

const KEYWORDS = ["now", "subsec", "subsecond"] as const;
const NUL_TAILS = ["\0", "\0x", "\0garbage", "\0\0tail"];
const NUL_KEYWORDS = [
  "now",
  "NOW",
  "NoW",
  "subsec",
  "SUBSEC",
  "sUbSeC",
  "subsecond",
  "SUBSECOND",
  "sUbSeCoNd",
].flatMap((word) => NUL_TAILS.map((tail) => `${word}${tail}`));

function caseVariants(word: string): string[] {
  return [...word].reduce<string[]>(
    (variants, letter) =>
      variants.flatMap((prefix) => [prefix + letter.toLowerCase(), prefix + letter.toUpperCase()]),
    [""],
  );
}

let tempDir = "";
type Driver = { name: string; open: () => Promise<unknown>; close: () => void };
const DRIVERS: Driver[] = [
  { name: "sql.js", open: () => initTestDb(), close: () => closeDb() },
  {
    name: "better-sqlite3",
    open: async () => {
      tempDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "orcy-deadline-keywords-"));
      await initDb(path.join(tempDir, "orcy.db"));
    },
    close: () => {
      closeDb();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  },
];

function makeHabitat(name: string) {
  const habitat = habitatRepo.createHabitat({ name });
  const column = columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
  return { habitatId: habitat.id, columnId: column.id };
}

function openMission(
  habitatId: string,
  columnId: string,
  dueAt: string | null,
  slaDeadlineAt?: string | null,
) {
  const mission = missionRepo.createMission({
    habitatId,
    columnId,
    title: "Deadline",
    createdBy: "test-user",
    dueAt,
  });
  if (slaDeadlineAt !== undefined) {
    expect(missionRepo.updateMission(mission.id, { slaDeadlineAt }).success).toBe(true);
  }
  const task = taskRepo.createTask({
    missionId: mission.id,
    title: "Open task",
    createdBy: "test-user",
  });
  return { mission, task };
}

function deadlineReader() {
  const { habitatId, columnId } = makeHabitat("Deadline helper");
  const mission = missionRepo.createMission({
    habitatId,
    columnId,
    title: "Deadline helper",
    createdBy: "test-user",
    dueAt: null,
  });
  // The pre-change julianday expression, used as the fixed-form parity oracle.
  const baseline = sql`julianday(
    CASE
      WHEN substr(${missions.dueAt}, -5, 1) IN ('+', '-') AND substr(${missions.dueAt}, -4) NOT GLOB '*[^0-9]*'
      THEN substr(${missions.dueAt}, 1, length(${missions.dueAt}) - 2) || ':' || substr(${missions.dueAt}, -2)
      ELSE ${missions.dueAt}
    END
  )`;
  return (value: string | null) => {
    getDb().update(missions).set({ dueAt: value }).where(eq(missions.id, mission.id)).run();
    const rows = getDb()
      .select({ jd: storedDeadlineJulianday(missions.dueAt), baseline })
      .from(missions)
      .where(eq(missions.id, mission.id))
      .all();
    expect(rows).toHaveLength(1);
    return rows[0] as { jd: number | null; baseline: number | null };
  };
}

const FIXED_CASES: Array<[string, string | null, number | null | "nonzero"]> = [
  ["ISO UTC Z", "2026-01-01T12:00:00Z", 2461042],
  ["lowercase z suffix", "2026-01-01T12:00:00z", 2461042],
  ["space-separated", "2026-01-01 12:00:00", 2461042],
  ["explicit positive offset", "2026-01-01T17:30:00+05:30", 2461042],
  ["explicit negative offset", "2026-01-01T07:00:00-05:00", 2461042],
  ["compact positive offset", "2026-01-01T17:30:00+0530", 2461042],
  ["compact negative offset", "2026-01-01T07:00:00-0500", 2461042],
  ["date only", "2026-01-01", 2461041.5],
  ["sub-millisecond fraction", "2026-01-01T12:00:00.123456Z", "nonzero"],
  ["numeric Julian", "2461000.5", 2461000.5],
  ["time only", "12:00:00", 2451545],
  ["hour and minute", "2026-01-01T12:00", 2461042],
  ["midnight rollover", "2026-12-31T24:00:00", "nonzero"],
  ["valid calendar rollover", "2025-02-30", 2460736.5],
  ["fixed date with NUL suffix", "2026-01-01\0garbage", 2461041.5],
  ["invalid calendar", "2026-13-45", null],
  ["invalid calendar hour", "2026-01-01T25:00:00Z", null],
  ["lowercase t separator", "2026-01-01t12:00:00Z", null],
  ["invalid compact offset", "2026-13-45T17:29:59.999+0530", null],
  ["out-of-range compact offset", "2026-10-17T17:29:59.999+2530", null],
  ["hour-only offset", "2026-01-01T12:00:00+05", null],
  ["offset with seconds", "2026-01-01T12:00:00+05:30:00", null],
  ["malformed with digit suffix", "not a date+1234", null],
  ["padded leading", " now", null],
  ["padded trailing", "now ", null],
  ["padded subsec tab", "subsec\t", null],
  ["padded subsecond space", " subsecond ", null],
  ["keyword suffix", "nowx", null],
  ["keyword suffix word", "subseconds", null],
  ["malformed", "not-a-date", null],
  ["empty", "", null],
  ["null", null, null],
];

describe.each(DRIVERS)("stored deadline clock keywords on $name", (driver) => {
  beforeEach(async () => {
    await driver.open();
  });
  afterEach(() => {
    driver.close();
  });

  it.each(KEYWORDS)("returns SQL NULL for every ASCII casing of %s", (word) => {
    const read = deadlineReader();
    const nonNull = caseVariants(word).filter((value) => read(value).jd !== null);
    expect(nonNull).toEqual([]);
  });

  it("returns SQL NULL for keyword prefixes before the first NUL byte", () => {
    const read = deadlineReader();
    const nonNull = NUL_KEYWORDS.filter((value) => read(value).jd !== null);
    expect(nonNull).toEqual([]);
  });

  it("preserves fixed-form, rollover, invalid, empty, and null results", () => {
    const read = deadlineReader();
    const mismatches: unknown[] = [];
    const wrongExpectations: unknown[] = [];
    for (const [name, value, expected] of FIXED_CASES) {
      const { jd, baseline } = read(value);
      if (!Object.is(jd, baseline)) mismatches.push([name, value, jd, baseline]);
      if (expected === "nonzero") {
        if (typeof jd !== "number" || !Number.isFinite(jd)) wrongExpectations.push([name, value, jd]);
      } else if (!Object.is(jd, expected)) {
        wrongExpectations.push([name, value, jd, expected]);
      }
    }
    expect(mismatches).toEqual([]);
    expect(wrongExpectations).toEqual([]);
  });

  it("keeps storedDeadlineEpochMs clock words null and fixed forms unchanged", () => {
    for (const text of ["now", "NOW", "subsec", "subsecond", "now\0x", " now"]) {
      expect(storedDeadlineEpochMs(text)).toBeNull();
    }
    expect(storedDeadlineEpochMs("2026-01-01")).toBe(Date.UTC(2026, 0, 1));
    expect(storedDeadlineEpochMs("2026-01-01T12:00:00Z")).toBe(Date.UTC(2026, 0, 1, 12));
    expect(storedDeadlineEpochMs("2026-01-01T17:30:00+05:30")).toBe(Date.UTC(2026, 0, 1, 12));
    expect(storedDeadlineEpochMs("2026-01-01T17:30:00+0530")).toBe(Date.UTC(2026, 0, 1, 12));
  });

  it("excludes keyword dueAt deadlines from the Habitat overdue metric across spaced reads", async () => {
    const { habitatId, columnId } = makeHabitat("Keyword metric");
    openMission(habitatId, columnId, "2000-01-01T00:00:00.000Z");
    openMission(habitatId, columnId, "2099-01-01T00:00:00.000Z");
    for (const dueAt of ["now", "NOW", "subsec", "sUbSeC", "SubSecond", "now\0x", "subsec\0garbage"]) {
      openMission(habitatId, columnId, dueAt);
    }
    expect(getHabitatMetrics(habitatId).overdueTasks).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(getHabitatMetrics(habitatId).overdueTasks).toBe(1);
  });

  it("publishes no keyword dueAt or slaDeadlineAt across spaced scans while past controls publish", async () => {
    const { habitatId, columnId } = makeHabitat("Keyword scheduler");
    const pastDue = openMission(habitatId, columnId, "2000-01-01T00:00:00.000Z");
    const pastSla = openMission(habitatId, columnId, null, "2000-01-01T00:00:00.000Z");
    openMission(habitatId, columnId, "2099-01-01T00:00:00.000Z");
    for (const dueAt of ["now", "NOW", "subsec\0x", "SubSecond"]) {
      openMission(habitatId, columnId, dueAt);
    }
    for (const slaDeadlineAt of ["now", "SUBSecond", "subsec", "NOW\0garbage"]) {
      openMission(habitatId, columnId, null, slaDeadlineAt);
    }
    const scan = () => {
      const publish = vi.spyOn(sseBroadcaster, "publish");
      const onError = vi.fn();
      const count = checkOverdueTasks(new Set<string>(), onError);
      const ids = publish.mock.calls
        .map(([, event]) => event as { type: string; data: { taskId?: string } })
        .filter((event) => event.type === "task.overdue")
        .map((event) => event.data.taskId!)
        .sort();
      publish.mockRestore();
      expect(onError).not.toHaveBeenCalled();
      return { count, ids };
    };
    const expected = { count: 2, ids: [pastDue.task.id, pastSla.task.id].sort() };
    expect(scan()).toEqual(expected);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(scan()).toEqual(expected);
  });

  it("excludes keyword coverage_to markers from the shared wiki watermark while fixed markers remain", () => {
    const { habitatId } = makeHabitat("Keyword wiki watermark");
    const fixed = "2000-01-01T00:00:00.000Z";
    for (const coverageTo of ["now", "SUBSecond", "subsec\0garbage"]) {
      wikiCoverage.create({
        habitatId,
        coverageFrom: "1999-01-01T00:00:00.000Z",
        coverageTo,
        markerType: "no_update_needed",
        createdBy: "test-user",
      });
    }
    expect(wikiCoverage.getWatermark(habitatId)).toBeNull();
    wikiCoverage.create({
      habitatId,
      coverageFrom: "1999-01-01T00:00:00.000Z",
      coverageTo: fixed,
      markerType: "no_update_needed",
      createdBy: "test-user",
    });
    expect(wikiCoverage.getWatermark(habitatId)).toBe(fixed);
  });
});
