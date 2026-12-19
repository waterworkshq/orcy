import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as pulseRepo from "../repositories/pulse.js";
import * as skillRepo from "../repositories/habitatSkill.js";
import { habitats, habitatSkillSignals, pulses } from "../db/schema/index.js";

/**
 * Instant semantics for the timeWindow lists on the default sql.js driver:
 * stored timestamps in space / offset / fractional spellings compare and order
 * by instant against the canonical duration cutoff, not by raw text.
 * The clock is faked so the 1-day cutoff is exactly 2026-06-09T12:00:00.000Z.
 */
const NOW = "2026-06-10T12:00:00.000Z";

beforeEach(async () => {
  await initTestDb();
  const db = getDb();
  db.delete(habitatSkillSignals).run();
  db.delete(pulses).run();
  db.delete(habitats).run();
});

afterEach(() => {
  vi.useRealTimers();
  closeDb();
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
  vi.setSystemTime(new Date(NOW));
  try {
    run();
  } finally {
    vi.useRealTimers();
  }
}

describe("listFindings / listDetected instant window (sql.js)", () => {
  it.each(["finding", "detected"] as const)(
    "%s: a space-spelled row just after the cutoff is listed; equal and before rows are not",
    (signalType) => {
      const habitat = habitatRepo.createHabitat({ name: `TW ${signalType}` });
      seedPulse(habitat.id, "after-space", signalType, "2026-06-09 12:00:01");
      seedPulse(habitat.id, "at-space", signalType, "2026-06-09 12:00:00");
      seedPulse(habitat.id, "at-utc", signalType, "2026-06-09T12:00:00.000Z");
      seedPulse(habitat.id, "before-space", signalType, "2026-06-09 11:59:59");
      seedPulse(habitat.id, "invalid", signalType, "not-a-timestamp");

      withCutoff(() => {
        const listed =
          signalType === "finding"
            ? pulseRepo.listFindings(habitat.id, { timeWindow: "1 days" }).map((p) => p.id)
            : pulseRepo.listDetected(habitat.id, { timeWindow: "1 days" }).map((p) => p.id);
        expect(listed).toEqual(["after-space"]);
      });
    },
  );

  it.each(["finding", "detected"] as const)(
    "%s: explicit/compact offsets, lowercase z and a fractional spelling obey the same instant rule",
    (signalType) => {
      const habitat = habitatRepo.createHabitat({ name: `TW forms ${signalType}` });
      // Instant 2026-06-09T12:00:01Z in each spelling.
      seedPulse(habitat.id, "east", signalType, "2026-06-09T17:30:01+05:30");
      seedPulse(habitat.id, "compact", signalType, "2026-06-09T17:30:01+0530");
      seedPulse(habitat.id, "lower-z", signalType, "2026-06-09T12:00:01z");
      seedPulse(habitat.id, "fraction", signalType, "2026-06-09 12:00:00.500");
      // Instant exactly at the cutoff in offset spelling: excluded (strict >).
      seedPulse(habitat.id, "at-east", signalType, "2026-06-09T17:30:00+05:30");

      withCutoff(() => {
        const listed =
          signalType === "finding"
            ? pulseRepo.listFindings(habitat.id, { timeWindow: "1 days" }).map((p) => p.id)
            : pulseRepo.listDetected(habitat.id, { timeWindow: "1 days" }).map((p) => p.id);
        expect(listed.toSorted()).toEqual(["compact", "east", "fraction", "lower-z"]);
      });
    },
  );

  it.each(["finding", "detected"] as const)(
    "%s: mixed spellings under a cap return the instant-latest rows, id desc breaking an instant tie",
    (signalType) => {
      const habitat = habitatRepo.createHabitat({ name: `TW order ${signalType}` });
      // Inserted first so scan order alone would surface the lower ids first.
      seedPulse(habitat.id, "tie-a", signalType, "2026-06-09 12:00:07");
      seedPulse(habitat.id, "tie-b", signalType, "2026-06-09T12:00:07.000Z");
      // Latest instant (12:00:09Z) in space spelling: raw text sorts it below every 'T' row.
      seedPulse(habitat.id, "latest-space", signalType, "2026-06-09 12:00:09");
      // Instant 12:00:08Z spelled east: raw text (17:30) sorts it above all 12:00 rows.
      seedPulse(habitat.id, "east-08", signalType, "2026-06-09T17:30:08+05:30");

      withCutoff(() => {
        const page =
          signalType === "finding"
            ? pulseRepo.listFindings(habitat.id, { timeWindow: "1 days", limit: 2 }).map((p) => p.id)
            : pulseRepo.listDetected(habitat.id, { timeWindow: "1 days", limit: 2 }).map((p) => p.id);
        expect(page).toEqual(["latest-space", "east-08"]);

        const tied =
          signalType === "finding"
            ? pulseRepo.listFindings(habitat.id, { timeWindow: "1 days", limit: 1, offset: 2 }).map((p) => p.id)
            : pulseRepo.listDetected(habitat.id, { timeWindow: "1 days", limit: 1, offset: 2 }).map((p) => p.id);
        expect(tied).toEqual(["tie-b"]);
      });
    },
  );

  it.each(["finding", "detected"] as const)(
    "%s: without a window no row is filtered and an unreadable timestamp sorts last",
    (signalType) => {
      const habitat = habitatRepo.createHabitat({ name: `TW no-window ${signalType}` });
      seedPulse(habitat.id, "invalid", signalType, "not-a-timestamp");
      seedPulse(habitat.id, "old", signalType, "2020-01-01 00:00:00");
      seedPulse(habitat.id, "new", signalType, "2026-06-09T12:00:00.000Z");

      const listed =
        signalType === "finding"
          ? pulseRepo.listFindings(habitat.id).map((p) => p.id)
          : pulseRepo.listDetected(habitat.id).map((p) => p.id);
      expect(listed).toEqual(["new", "old", "invalid"]);
    },
  );
});

describe("listExperienceAggregates instant window (sql.js)", () => {
  it("a space-spelled row just after the cutoff is listed; equal, before and unreadable rows are not", () => {
    const habitat = habitatRepo.createHabitat({ name: "TW exp window" });
    seedSignal(habitat.id, "after-space", 1, "2026-06-09 12:00:01");
    seedSignal(habitat.id, "at-utc", 1, "2026-06-09T12:00:00.000Z");
    seedSignal(habitat.id, "before-space", 1, "2026-06-09 11:59:59");
    seedSignal(habitat.id, "east", 1, "2026-06-09T17:30:01+0530");
    seedSignal(habitat.id, "lower-z", 1, "2026-06-09T12:00:01z");
    seedSignal(habitat.id, "fraction", 1, "2026-06-09 12:00:00.500");
    seedSignal(habitat.id, "invalid", 1, "not-a-timestamp");

    withCutoff(() => {
      const listed = skillRepo
        .listExperienceAggregates(habitat.id, { timeWindow: "1 days" })
        .map((a) => a.id);
      expect(listed.toSorted()).toEqual(["after-space", "east", "fraction", "lower-z"]);
    });
  });

  it("strength stays first, then the normalized instant, then id desc on an instant tie", () => {
    const habitat = habitatRepo.createHabitat({ name: "TW exp order" });
    // Same strength, same instant (12:00:07Z), inserted low-id first so scan
    // order alone would give "exp-a"; id desc must give "exp-b".
    seedSignal(habitat.id, "exp-a", 5, "2026-06-09 12:00:07");
    seedSignal(habitat.id, "exp-b", 5, "2026-06-09T12:00:07.000Z");
    // Latest instant among strength 5, in space spelling.
    seedSignal(habitat.id, "exp-latest", 5, "2026-06-09 12:00:09");
    // Strongest row first even though its instant is the oldest of the set.
    seedSignal(habitat.id, "exp-strong", 9, "2026-06-09 12:00:01");

    withCutoff(() => {
      const listed = skillRepo
        .listExperienceAggregates(habitat.id, { timeWindow: "1 days" })
        .map((a) => a.id);
      expect(listed).toEqual(["exp-strong", "exp-latest", "exp-b", "exp-a"]);

      const capped = skillRepo
        .listExperienceAggregates(habitat.id, { timeWindow: "1 days", limit: 1, offset: 2 })
        .map((a) => a.id);
      expect(capped).toEqual(["exp-b"]);
    });
  });

  it("without a window no row is filtered and an unreadable lastSeenAt sorts last within its strength", () => {
    const habitat = habitatRepo.createHabitat({ name: "TW exp no-window" });
    seedSignal(habitat.id, "invalid", 5, "not-a-timestamp");
    seedSignal(habitat.id, "old", 5, "2020-01-01 00:00:00");
    seedSignal(habitat.id, "new", 5, "2026-06-09T12:00:00.000Z");

    const listed = skillRepo.listExperienceAggregates(habitat.id).map((a) => a.id);
    expect(listed).toEqual(["new", "old", "invalid"]);
  });
});
