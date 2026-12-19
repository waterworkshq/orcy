import { describe, it, expect, vi } from "vitest";
import { getDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as pulseRepo from "../repositories/pulse.js";
import * as skillRepo from "../repositories/habitatSkill.js";
import { habitatSkillSignals, pulses } from "../db/schema/index.js";
import type { FindingFilters } from "../repositories/pulse.js";

/** Shared instant-window cases for the three timeWindow lists, registered once
 * per driver by timeWindowListsInstant.test.ts (sql.js) and
 * timeWindowListsInstantFileDb.test.ts (better-sqlite3). The clock is faked so
 * the 1-day cutoff is exactly 2026-06-09T12:00:00.000Z. */
const WINDOW_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["after-space", "2026-06-09 12:00:01"],
  ["at-space", "2026-06-09 12:00:00"],
  ["at-utc", "2026-06-09T12:00:00.000Z"],
  ["before-space", "2026-06-09 11:59:59"],
  ["east", "2026-06-09T17:30:01+05:30"],
  ["compact", "2026-06-09T17:30:01+0530"],
  ["lower-z", "2026-06-09T12:00:01z"],
  ["fraction", "2026-06-09 12:00:00.500"],
  ["at-east", "2026-06-09T17:30:00+05:30"],
  ["invalid", "not-a-timestamp"],
];
const WINDOW_LISTED = ["after-space", "compact", "east", "fraction", "lower-z"];
const ORDER_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["tie-a", "2026-06-09 12:00:07"],
  ["tie-b", "2026-06-09T12:00:07.000Z"],
  ["latest-space", "2026-06-09 12:00:09"],
  ["east-08", "2026-06-09T17:30:08+05:30"],
];
const NO_WINDOW_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["invalid", "not-a-timestamp"],
  ["old", "2020-01-01 00:00:00"],
  ["new", "2026-06-09T12:00:00.000Z"],
];

function seedPulse(habitatId: string, signalType: "finding" | "detected", [id, createdAt]: readonly [string, string]) {
  getDb().insert(pulses).values({ id, habitatId, scope: "habitat", fromType: "human", fromId: "h", signalType, subject: id, body: "", metadata: {}, createdAt }).run();
}
function seedSignal(habitatId: string, [id, lastSeenAt]: readonly [string, string], strength = 1) {
  getDb().insert(habitatSkillSignals).values({ id, habitatId, clusterKey: id, skillCategory: "pitfall", sourceSignalType: "experience", subject: id, strength, lastSeenAt, firstSeenAt: lastSeenAt }).run();
}
function listPulses(signalType: "finding" | "detected", habitatId: string, filters: FindingFilters = {}) {
  const list = signalType === "finding" ? pulseRepo.listFindings : pulseRepo.listDetected;
  return list(habitatId, filters).map((p) => p.id);
}
function withCutoff(run: () => void) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
  try { run(); } finally { vi.useRealTimers(); }
}

export function registerTimeWindowListCases() {
  describe("timeWindow lists by instant", () => {
    it.each(["finding", "detected"] as const)(
      "%s window: space just after the cutoff listed; equal/before/invalid not; offset, compact, lower-z and fraction spellings obey the same rule",
      (signalType) => {
        const { id: habitatId } = habitatRepo.createHabitat({ name: `TW ${signalType}` });
        for (const row of WINDOW_ROWS) seedPulse(habitatId, signalType, row);
        withCutoff(() => expect(listPulses(signalType, habitatId, { timeWindow: "1 days" }).toSorted()).toEqual(WINDOW_LISTED));
      },
    );

    it.each(["finding", "detected"] as const)(
      "%s capped page: instant-latest rows under a limit, id desc breaks an instant tie inserted low-id first",
      (signalType) => {
        const { id: habitatId } = habitatRepo.createHabitat({ name: `TW order ${signalType}` });
        for (const row of ORDER_ROWS) seedPulse(habitatId, signalType, row);
        withCutoff(() => {
          const page = { timeWindow: "1 days" };
          expect(listPulses(signalType, habitatId, { ...page, limit: 2 })).toEqual(["latest-space", "east-08"]);
          expect(listPulses(signalType, habitatId, { ...page, limit: 1, offset: 2 })).toEqual(["tie-b"]);
        });
      },
    );

    it.each(["finding", "detected"] as const)(
      "%s no window: nothing filtered, unreadable timestamp sorts last",
      (signalType) => {
        const { id: habitatId } = habitatRepo.createHabitat({ name: `TW no-window ${signalType}` });
        for (const row of NO_WINDOW_ROWS) seedPulse(habitatId, signalType, row);
        expect(listPulses(signalType, habitatId)).toEqual(["new", "old", "invalid"]);
      },
    );

    it("experience window: space just after the cutoff listed; equal/before/invalid not; all spellings obey the same rule", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "TW exp window" });
      for (const row of WINDOW_ROWS) seedSignal(habitatId, row);
      withCutoff(() => expect(skillRepo.listExperienceAggregates(habitatId, { timeWindow: "1 days" }).map((a) => a.id).toSorted()).toEqual(WINDOW_LISTED));
    });

    it("experience order: strength first, then normalized instant, then id desc on an instant tie", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "TW exp order" });
      seedSignal(habitatId, ["exp-a", "2026-06-09 12:00:07"], 5);
      seedSignal(habitatId, ["exp-b", "2026-06-09T12:00:07.000Z"], 5);
      seedSignal(habitatId, ["exp-latest", "2026-06-09 12:00:09"], 5);
      seedSignal(habitatId, ["exp-strong", "2026-06-09 12:00:01"], 9);
      withCutoff(() => {
        const filters = { timeWindow: "1 days" };
        expect(skillRepo.listExperienceAggregates(habitatId, filters).map((a) => a.id)).toEqual(["exp-strong", "exp-latest", "exp-b", "exp-a"]);
        expect(skillRepo.listExperienceAggregates(habitatId, { ...filters, limit: 1, offset: 2 }).map((a) => a.id)).toEqual(["exp-b"]);
      });
    });

    it("experience no window: nothing filtered, unreadable lastSeenAt sorts last within its strength", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "TW exp no-window" });
      for (const row of NO_WINDOW_ROWS) seedSignal(habitatId, row, 5);
      expect(skillRepo.listExperienceAggregates(habitatId).map((a) => a.id)).toEqual(["new", "old", "invalid"]);
    });
  });
}
