/**
 * The same instant-window cases as timeWindowListsInstant.test.ts on the
 * production driver (better-sqlite3, file-backed): space / offset / fractional
 * spellings compare and order by instant against the canonical duration
 * cutoff. The clock is faked so the 1-day cutoff is 2026-06-09T12:00:00.000Z.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initDb, closeDb, getDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as pulseRepo from "../repositories/pulse.js";
import * as skillRepo from "../repositories/habitatSkill.js";
import { habitatSkillSignals, pulses } from "../db/schema/index.js";

let dir: string;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "orcy-tw-lists-"));
  await initDb(path.join(dir, "orcy.db"));
}, 60_000);

beforeEach(() => {
  const db = getDb();
  db.delete(habitatSkillSignals).run();
  db.delete(pulses).run();
});

afterAll(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

function seedPulse(habitatId: string, id: string, signalType: "finding" | "detected", createdAt: string) {
  getDb()
    .insert(pulses)
    .values({
      id,
      habitatId,
      scope: "habitat",
      fromType: "human",
      fromId: "h",
      signalType,
      subject: id,
      body: "",
      metadata: {},
      createdAt,
    })
    .run();
}

function seedSignal(habitatId: string, id: string, strength: number, lastSeenAt: string) {
  getDb()
    .insert(habitatSkillSignals)
    .values({
      id,
      habitatId,
      clusterKey: id,
      skillCategory: "pitfall",
      sourceSignalType: "experience",
      subject: id,
      strength,
      lastSeenAt,
      firstSeenAt: lastSeenAt,
    })
    .run();
}

function withCutoff(run: () => void) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
  try {
    run();
  } finally {
    vi.useRealTimers();
  }
}

describe("timeWindow lists by instant (better-sqlite3, file DB)", () => {
  it.each(["finding", "detected"] as const)(
    "%s: space row just after the cutoff is listed, equal/before/invalid are not; forms obey the same rule",
    (signalType) => {
      const habitat = habitatRepo.createHabitat({ name: `TW file ${signalType}` });
      seedPulse(habitat.id, "after-space", signalType, "2026-06-09 12:00:01");
      seedPulse(habitat.id, "at-space", signalType, "2026-06-09 12:00:00");
      seedPulse(habitat.id, "at-utc", signalType, "2026-06-09T12:00:00.000Z");
      seedPulse(habitat.id, "before-space", signalType, "2026-06-09 11:59:59");
      seedPulse(habitat.id, "east", signalType, "2026-06-09T17:30:01+05:30");
      seedPulse(habitat.id, "compact", signalType, "2026-06-09T17:30:01+0530");
      seedPulse(habitat.id, "lower-z", signalType, "2026-06-09T12:00:01z");
      seedPulse(habitat.id, "fraction", signalType, "2026-06-09 12:00:00.500");
      seedPulse(habitat.id, "at-east", signalType, "2026-06-09T17:30:00+05:30");
      seedPulse(habitat.id, "invalid", signalType, "not-a-timestamp");

      withCutoff(() => {
        const listed =
          signalType === "finding"
            ? pulseRepo.listFindings(habitat.id, { timeWindow: "1 days" }).map((p) => p.id)
            : pulseRepo.listDetected(habitat.id, { timeWindow: "1 days" }).map((p) => p.id);
        expect(listed.toSorted()).toEqual(["after-space", "compact", "east", "fraction", "lower-z"]);
      });
    },
  );

  it.each(["finding", "detected"] as const)(
    "%s: capped page holds instant-latest rows, id desc breaks an instant tie inserted low-id first",
    (signalType) => {
      const habitat = habitatRepo.createHabitat({ name: `TW file order ${signalType}` });
      seedPulse(habitat.id, "tie-a", signalType, "2026-06-09 12:00:07");
      seedPulse(habitat.id, "tie-b", signalType, "2026-06-09T12:00:07.000Z");
      seedPulse(habitat.id, "latest-space", signalType, "2026-06-09 12:00:09");
      seedPulse(habitat.id, "east-08", signalType, "2026-06-09T17:30:08+05:30");
      seedPulse(habitat.id, "invalid", signalType, "not-a-timestamp");

      withCutoff(() => {
        const list = (limit: number, offset: number) =>
          (signalType === "finding"
            ? pulseRepo.listFindings(habitat.id, { timeWindow: "1 days", limit, offset })
            : pulseRepo.listDetected(habitat.id, { timeWindow: "1 days", limit, offset })
          ).map((p) => p.id);
        expect(list(2, 0)).toEqual(["latest-space", "east-08"]);
        expect(list(1, 2)).toEqual(["tie-b"]);
      });

      const all =
        signalType === "finding"
          ? pulseRepo.listFindings(habitat.id).map((p) => p.id)
          : pulseRepo.listDetected(habitat.id).map((p) => p.id);
      expect(all.at(-1)).toBe("invalid");
      expect(all).toHaveLength(5);
    },
  );

  it("experience: space after listed, equal/before/invalid not; strength first, normalized instant, id tie", () => {
    const habitat = habitatRepo.createHabitat({ name: "TW file exp" });
    seedSignal(habitat.id, "exp-a", 5, "2026-06-09 12:00:07");
    seedSignal(habitat.id, "exp-b", 5, "2026-06-09T12:00:07.000Z");
    seedSignal(habitat.id, "exp-latest", 5, "2026-06-09 12:00:09");
    seedSignal(habitat.id, "exp-strong", 9, "2026-06-09 12:00:01");
    seedSignal(habitat.id, "at-utc", 9, "2026-06-09T12:00:00.000Z");
    seedSignal(habitat.id, "before-space", 9, "2026-06-09 11:59:59");
    seedSignal(habitat.id, "invalid", 9, "not-a-timestamp");

    withCutoff(() => {
      const listed = skillRepo
        .listExperienceAggregates(habitat.id, { timeWindow: "1 days" })
        .map((a) => a.id);
      expect(listed).toEqual(["exp-strong", "exp-latest", "exp-b", "exp-a"]);
    });

    const all = skillRepo.listExperienceAggregates(habitat.id).map((a) => a.id);
    expect(all).toHaveLength(7);
    // Strength 9 first; the unreadable lastSeenAt sorts last within that group.
    expect(all.slice(0, 4)).toEqual(["exp-strong", "at-utc", "before-space", "invalid"]);
  });
});
