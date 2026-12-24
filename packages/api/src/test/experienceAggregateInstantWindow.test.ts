import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { closeDb, getDb, initDb, initTestDb } from "../db/index.js";
import { habitatSkillSignals, habitats, pulses } from "../db/schema/index.js";
import { experienceAggregateAdapter } from "../services/extractionSourceCatalog/adapters/experienceAggregate.js";
import {
  EXPERIENCE_PRIVACY_POLICY_VERSION,
  computeExperienceSourceId,
  deriveCoarseWindow,
} from "../services/extractionSourceCatalog/experiencePrivacy.js";

const WINDOW_FROM = "2026-01-01T00:00:00.000Z";
const WINDOW_TO = "2026-01-15T00:00:00.000Z";
const COARSE_WINDOW = deriveCoarseWindow(WINDOW_FROM);
const AGENTS = ["agent-a", "agent-b", "agent-c"];
const CLEAN_LAST_SEEN = "2026-01-02T12:00:00.000Z";
const CLEAN_PULSES = [
  "2026-01-02T12:00:00.000Z", "2026-01-02T12:01:00.000Z", "2026-01-02T12:02:00.000Z",
  "2026-01-02T12:03:00.000Z", "2026-01-02T12:04:00.000Z",
];
const times5 = (value: string) => Array.from({ length: 5 }, () => value);

type Driver = {
  name: string; beforeAll?: () => Promise<void>; afterAll?: () => void;
  beforeEach?: () => Promise<unknown>; afterEach?: () => void;
};
let dir = "";
const DRIVERS: Driver[] = [
  { name: "sql.js", beforeEach: () => initTestDb(), afterEach: () => closeDb() },
  {
    name: "better-sqlite3",
    beforeAll: async () => {
      dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "orcy-exp-agg-"));
      await initDb(path.join(dir, "orcy.db"));
    },
    afterAll: () => { closeDb(); fs.rmSync(dir, { recursive: true, force: true }); },
  },
];

function freshHabitat(): string {
  const id = `hab-${randomUUID()}`;
  getDb().insert(habitats).values({ id, name: id }).run();
  return id;
}

function seedCohort(habitatId: string, opts: {
  cat: string; key?: string; pulseTimes: string[]; agentIds: string[];
  lastSeenAt: string; extraPulses?: { createdAt: string; agentId: string }[];
}) {
  const db = getDb();
  const key = opts.key ?? opts.cat;
  const token = randomUUID();
  const pulseIds: string[] = [];
  const addPulse = (createdAt: string, fromId: string) => {
    const id = `pulse-${token}-${pulseIds.length}`;
    pulseIds.push(id);
    db.insert(pulses).values({
      id, habitatId, scope: "habitat", fromType: "agent", fromId,
      signalType: "experience", subject: "experience pulse", body: "", createdAt,
    }).run();
  };
  opts.pulseTimes.forEach((ts, i) => addPulse(ts, opts.agentIds[i % opts.agentIds.length]!));
  (opts.extraPulses ?? []).forEach((p) => addPulse(p.createdAt, p.agentId));
  const signalId = `sig-${token}`;
  db.insert(habitatSkillSignals).values({
    id: signalId, habitatId, clusterKey: key, skillCategory: opts.cat,
    sourceSignalType: "experience", sourceType: "pulse", subject: "experience cohort",
    summary: null, strength: 0.5, frequency: pulseIds.length,
    corroboratingAgents: opts.agentIds.length, crossMissionCount: 0, successfulTasks: 0,
    failedTasks: 0, firstSeenAt: "2019-01-01T00:00:00Z", lastSeenAt: opts.lastSeenAt,
    sourcePulseIds: JSON.stringify(pulseIds), sourceTaskIds: null, sourceCommentIds: null,
    corroboratingAgentIds: JSON.stringify(opts.agentIds), promotedToSkill: 0,
    createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z",
  }).run();
  return {
    pulseIds, signalId,
    sourceId: computeExperienceSourceId(habitatId, key, opts.cat, COARSE_WINDOW),
  };
}

function seedClean(habitatId: string, cat: string, key: string, lastSeenAt = CLEAN_LAST_SEEN) {
  return seedCohort(habitatId, { cat, key, pulseTimes: CLEAN_PULSES, agentIds: AGENTS, lastSeenAt });
}

function collectAll(habitatId: string, windowTo: string | undefined = WINDOW_TO) {
  return experienceAggregateAdapter.collect({
    habitatId, windowFrom: WINDOW_FROM, ...(windowTo === undefined ? {} : { windowTo }),
  });
}

const PULSE_WINDOW_CASES: ReadonlyArray<{ name: string; pulseTimes: string[]; admitted: boolean }> = [
  {
    name: "includes all spellings of the inclusive start instant",
    pulseTimes: [
      "2026-01-01T00:00:00.000Z", "2026-01-01 00:00:00",
      "2025-12-31T19:00:00.000-05:00", "2025-12-31T19:00:00.000-0500",
      "2026-01-01T00:00:00.000z",
    ],
    admitted: true,
  },
  { name: "includes space-spelled pulses at the inclusive start", pulseTimes: times5("2026-01-01 00:00:00"), admitted: true },
  { name: "excludes pulses just before the inclusive start", pulseTimes: times5("2025-12-31T23:59:59.999Z"), admitted: false },
  { name: "includes space-spelled pulses just before the exclusive end", pulseTimes: times5("2026-01-14 23:59:59.999"), admitted: true },
  { name: "excludes space-spelled pulses at the exclusive end", pulseTimes: times5("2026-01-15 00:00:00"), admitted: false },
  { name: "excludes ISO pulses at the exclusive end", pulseTimes: times5("2026-01-15T00:00:00.000Z"), admitted: false },
  { name: "excludes offset-spelled pulses at the exclusive end whose text day precedes it", pulseTimes: times5("2026-01-14T19:00:00.000-05:00"), admitted: false },
];

const WATERMARK_CASES: ReadonlyArray<{ name: string; lastSeenAt: string[]; expected: string }> = [
  {
    name: "picks the true latest instant across mixed spellings",
    lastSeenAt: ["2026-01-10 12:00:00", "2026-01-10T11:30:00.000Z", "2026-01-10 13:00:00+01:00"],
    expected: "2026-01-10T12:00:00.000Z",
  },
  {
    name: "canonicalizes an offset-spelled latest instant to UTC ISO",
    lastSeenAt: ["2026-01-10T11:30:00.000Z", "2026-01-10T12:00:00+00:00"],
    expected: "2026-01-10T12:00:00.000Z",
  },
];

const idList = (batch: ReturnType<typeof collectAll>) => batch.observations.map((o) => o.underlyingId);

function identityRef(obs: ReturnType<typeof collectAll>["observations"][number]) {
  const identity = experienceAggregateAdapter.canonicalIdentity(obs);
  return {
    identity,
    ref: {
      sourceType: identity.sourceType, sourceId: identity.sourceId,
      sourceVersion: identity.sourceVersion, sourceDigest: identity.digest,
    },
  };
}

describe.each(DRIVERS)("experience aggregate instant windows on $name", (driver) => {
  beforeAll(async () => { await driver.beforeAll?.(); }, 60_000);
  afterAll(() => { driver.afterAll?.(); });
  beforeEach(async () => { await driver.beforeEach?.(); });
  afterEach(() => { driver.afterEach?.(); });

  it.each(PULSE_WINDOW_CASES)("window pulses $name", ({ pulseTimes, admitted }) => {
    const h = freshHabitat();
    const target = seedCohort(h, {
      cat: "pitfall", key: "target", pulseTimes, agentIds: AGENTS, lastSeenAt: CLEAN_LAST_SEEN,
    });
    const control = seedClean(h, "pattern", "control");
    const batch = collectAll(h);
    const ids = idList(batch);
    if (admitted) {
      expect(ids).toEqual(expect.arrayContaining([target.sourceId, control.sourceId]));
      expect(batch.observations).toHaveLength(2);
      expect(batch.completeness).toBe("complete");
      expect(batch.warnings).toEqual([]);
    } else {
      expect(ids).not.toContain(target.sourceId);
      expect(batch.observations).toHaveLength(0);
    }
  });

  it("does not admit an out-of-window space-spelled pulse past the privacy floor", () => {
    const h = freshHabitat();
    const target = seedCohort(h, {
      cat: "pitfall", key: "floor-target", agentIds: ["agent-a", "agent-b"],
      pulseTimes: times5("2026-01-02T12:00:00.000Z").slice(0, 4),
      extraPulses: [{ createdAt: "2026-01-15 00:00:00", agentId: "agent-c" }],
      lastSeenAt: CLEAN_LAST_SEEN,
    });
    seedClean(h, "pattern", "floor-control");
    const batch = collectAll(h);
    expect(idList(batch)).not.toContain(target.sourceId);
    expect(batch.observations).toHaveLength(0);
    expect(batch.completeness).toBe("partial");
    expect(batch.warnings).toContain("experience_no_eligible_cohorts");
  });

  it.each(WATERMARK_CASES)("captureBoundary $name", ({ lastSeenAt, expected }) => {
    const h = freshHabitat();
    lastSeenAt.forEach((ts, i) => seedClean(h, "pitfall", `wm-${i}`, ts));
    const token = experienceAggregateAdapter.captureBoundary({
      habitatId: h, windowFrom: WINDOW_FROM, windowTo: WINDOW_TO,
    });
    expect(token.sourceType).toBe("experience_aggregate");
    expect(token.highWaterMark).toBe(expected);
  });

  it("captureBoundary ignores malformed lastSeenAt values that out-sort valid instants", () => {
    const h = freshHabitat();
    seedClean(h, "pitfall", "wm-valid", "2026-01-10T12:00:00.000Z");
    seedClean(h, "pattern", "wm-bad-a", "not-a-timestamp");
    seedClean(h, "domain_knowledge", "wm-bad-b", "9999-99-99");
    const token = experienceAggregateAdapter.captureBoundary({
      habitatId: h, windowFrom: WINDOW_FROM, windowTo: WINDOW_TO,
    });
    expect(token.highWaterMark).toBe("2026-01-10T12:00:00.000Z");
  });

  it("skips malformed lastSeenAt with a code-only warning and preserves valid cohorts", () => {
    const h = freshHabitat();
    const validA = seedClean(h, "pitfall", "valid-a");
    const validB = seedClean(h, "pattern", "valid-b");
    const malformed = seedClean(h, "domain_knowledge", "malformed", "not-a-timestamp");
    const batch = collectAll(h);
    expect(batch.collectionOutcome).toBe("collected");
    expect(batch.completeness).toBe("partial");
    expect(batch.warnings).toEqual(["experience_malformed_timestamps"]);
    expect(batch.warnings).not.toContain("experience_no_eligible_cohorts");
    const ids = idList(batch);
    expect(ids).toEqual(expect.arrayContaining([validA.sourceId, validB.sourceId]));
    expect(ids).toHaveLength(2);
    expect(ids).not.toContain(malformed.sourceId);
    for (const warning of batch.warnings) expect(warning).toMatch(/^experience_[a-z_]+$/);
    const serialized = JSON.stringify({ observations: batch.observations, warnings: batch.warnings });
    for (const raw of [
      "not-a-timestamp", ...validA.pulseIds, ...malformed.pulseIds, malformed.signalId, ...AGENTS,
    ]) {
      expect(serialized).not.toContain(raw);
    }
  });

  it("reports only the malformed-timestamp warning when only malformed signals exist", () => {
    const h = freshHabitat();
    seedClean(h, "pitfall", "only-malformed", "not-a-timestamp");
    const batch = collectAll(h);
    expect(batch.collectionOutcome).toBe("collected");
    expect(batch.observations).toEqual([]);
    expect(batch.completeness).toBe("partial");
    expect(batch.warnings).toEqual(["experience_malformed_timestamps"]);
  });

  it("excludes pulses with invalid createdAt that sort inside the window", () => {
    const h = freshHabitat();
    const target = seedCohort(h, {
      cat: "pitfall", key: "bad-pulse-target", agentIds: AGENTS, lastSeenAt: CLEAN_LAST_SEEN,
      pulseTimes: ["2026-01-02T12:00:00.000Z", "2026-01-02T12:01:00.000Z"],
      extraPulses: [
        { createdAt: "2026-01-10T99:99:99Z", agentId: "agent-b" },
        { createdAt: "2026-01-10T99:99:99Z", agentId: "agent-c" },
        { createdAt: "2026-01-10T99:99:99Z", agentId: "agent-a" },
      ],
    });
    seedClean(h, "pattern", "bad-pulse-control");
    const batch = collectAll(h);
    expect(idList(batch)).not.toContain(target.sourceId);
    expect(batch.observations).toHaveLength(0);
  });

  it("admits a space-offset lastSeenAt inside the window under an open upper bound", () => {
    const h = freshHabitat();
    const target = seedClean(h, "pitfall", "open-offset", "2026-01-10 12:00:00+05:30");
    const control = seedClean(h, "pattern", "open-control");
    const batch = collectAll(h, undefined);
    expect(idList(batch)).toEqual(expect.arrayContaining([target.sourceId, control.sourceId]));
    expect(batch.observations).toHaveLength(2);
  });

  it("excludes a space-spelled lastSeenAt before an open window start", () => {
    const h = freshHabitat();
    const target = seedClean(h, "pitfall", "open-before", "2025-12-31 23:59:59");
    seedClean(h, "pattern", "open-before-control");
    const batch = collectAll(h, undefined);
    expect(idList(batch)).not.toContain(target.sourceId);
    expect(batch.observations).toHaveLength(0);
    expect(batch.completeness).toBe("partial");
    expect(batch.warnings).toContain("experience_no_eligible_cohorts");
  });

  it("preserves aggregate-only invariants on clean canonical cohorts", () => {
    const h = freshHabitat();
    const a = seedClean(h, "pitfall", "cohort-a", "2026-01-02T12:00:00.000Z");
    const b = seedClean(h, "pattern", "cohort-b", "2026-01-02T12:05:00.000Z");
    const stored = getDb()
      .select({ id: pulses.id, createdAt: pulses.createdAt })
      .from(pulses).where(eq(pulses.habitatId, h)).all();
    expect(stored.find((r) => r.id === a.pulseIds[0])?.createdAt).toBe(CLEAN_PULSES[0]);
    const batch = collectAll(h);
    expect(batch.collectionOutcome).toBe("collected");
    expect(batch.completeness).toBe("complete");
    expect(batch.warnings).toEqual([]);
    expect(batch.boundaryToken.highWaterMark).toBe("2026-01-02T12:05:00.000Z");
    expect(batch.observations).toHaveLength(2);
    const expectedKeys = [
      "collectorFamily", "contractVersion", "digest", "domains", "entityRefs", "habitatId",
      "observationId", "occurredAt", "sourceType", "underlyingId", "visibilityClass",
    ];
    for (const obs of batch.observations) {
      expect(Object.keys(obs).toSorted()).toEqual(expectedKeys);
      expect(obs.sourceType).toBe("experience_aggregate");
      expect(obs.occurredAt).toBe(COARSE_WINDOW);
      expect(obs.entityRefs).toEqual([]);
      expect(obs.domains).toEqual([]);
      expect(obs.visibilityClass).toBe("aggregate_only");
      expect(experienceAggregateAdapter.classify(obs)).toBe("aggregate_only");
      expect(obs.contractVersion).toBe(EXPERIENCE_PRIVACY_POLICY_VERSION);
      expect(obs.contractVersion).toBe("experience-privacy-v1");
      expect(obs.collectorFamily).toBe("experience");
      expect(obs.habitatId).toBe(h);
      expect(obs.underlyingId).toMatch(/^exp_agg:[0-9a-f]{64}$/);
      expect(obs.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(obs.observationId).toContain(obs.underlyingId);
    }
    const serialized = JSON.stringify(batch.observations);
    for (const raw of [
      ...CLEAN_PULSES, "2026-01-02T12:05:00.000Z", ...AGENTS,
      ...a.pulseIds, ...b.pulseIds, a.signalId, b.signalId,
    ]) {
      expect(serialized).not.toContain(raw);
    }
  });

  it("reports honest partial with no eligible cohorts when no signals exist", () => {
    const h = freshHabitat();
    const batch = collectAll(h);
    expect(batch.collectionOutcome).toBe("collected");
    expect(batch.observations).toEqual([]);
    expect(batch.completeness).toBe("partial");
    expect(batch.warnings).toEqual(["experience_no_eligible_cohorts"]);
    expect(batch.boundaryToken.highWaterMark).toBe("1970-01-01T00:00:00.000Z");
  });

  it("collect to canonicalIdentity to resolveByRefs round-trips available", () => {
    const h = freshHabitat();
    const a = seedClean(h, "pitfall", "rt-a");
    seedClean(h, "pattern", "rt-b");
    const obs = collectAll(h).observations.find((o) => o.underlyingId === a.sourceId);
    expect(obs).toBeDefined();
    const { identity, ref } = identityRef(obs!);
    const [resolved] = experienceAggregateAdapter.resolveByRefs([ref], { habitatId: h });
    expect(resolved!.state).toBe("available");
    expect(resolved!.digest).toBe(identity.digest);
    expect(resolved!.occurredAt).toBe(obs!.occurredAt);
    expect(resolved!.entityRefs).toEqual([]);
  });

  it("resolveByRefs counts mixed-spelling pulses by instant on unchanged state", () => {
    const h = freshHabitat();
    const target = seedCohort(h, {
      cat: "pitfall", key: "mr-target", agentIds: AGENTS, lastSeenAt: CLEAN_LAST_SEEN,
      pulseTimes: [
        "2026-01-01T00:00:00.000Z", "2026-01-01 00:00:00",
        "2025-12-31T19:00:00.000-05:00", "2025-12-31T19:00:00.000-0500",
        "2026-01-01T00:00:00.000z",
      ],
    });
    seedClean(h, "pattern", "mr-control");
    const obs = collectAll(h).observations.find((o) => o.underlyingId === target.sourceId);
    expect(obs).toBeDefined();
    const { identity, ref } = identityRef(obs!);
    const [resolved] = experienceAggregateAdapter.resolveByRefs([ref], { habitatId: h });
    expect(resolved!.state).toBe("available");
    expect(resolved!.digest).toBe(identity.digest);
  });

  it("resolveByRefs excludes appended out-of-window space-spelled pulses at the bucket end", () => {
    const h = freshHabitat();
    const target = seedClean(h, "pitfall", "be-target");
    seedClean(h, "pattern", "be-control");
    const obs = collectAll(h).observations.find((o) => o.underlyingId === target.sourceId);
    expect(obs).toBeDefined();
    const { identity, ref } = identityRef(obs!);
    const extraIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = `pulse-extra-${randomUUID()}`;
      extraIds.push(id);
      getDb().insert(pulses).values({
        id, habitatId: h, scope: "habitat", fromType: "agent",
        fromId: AGENTS[i % AGENTS.length]!, signalType: "experience",
        subject: "experience pulse", body: "", createdAt: "2026-01-08 00:00:00",
      }).run();
    }
    getDb().update(habitatSkillSignals)
      .set({ sourcePulseIds: JSON.stringify([...target.pulseIds, ...extraIds]) })
      .where(eq(habitatSkillSignals.id, target.signalId)).run();
    const [resolved] = experienceAggregateAdapter.resolveByRefs([ref], { habitatId: h });
    expect(resolved!.state).toBe("available");
    expect(resolved!.digest).toBe(identity.digest);
  });

  it("keeps a signal at its own high-water mark admitted", () => {
    const h = freshHabitat();
    const target = seedClean(h, "pitfall", "hwm-target", "2026-01-02T12:00:00.000Z");
    const control = seedClean(h, "pattern", "hwm-control", "2026-01-02T11:00:00.000Z");
    const batch = collectAll(h);
    expect(batch.boundaryToken.highWaterMark).toBe("2026-01-02T12:00:00.000Z");
    expect(idList(batch)).toEqual(expect.arrayContaining([target.sourceId, control.sourceId]));
    expect(batch.observations).toHaveLength(2);
    expect(batch.completeness).toBe("complete");
    expect(batch.warnings).toEqual([]);
  });

  it("admits a signal whose lastSeenAt equals the inclusive window start", () => {
    const h = freshHabitat();
    const target = seedClean(h, "pitfall", "start-edge", "2026-01-01 00:00:00");
    const control = seedClean(h, "pattern", "start-edge-control");
    const batch = collectAll(h);
    expect(idList(batch)).toEqual(expect.arrayContaining([target.sourceId, control.sourceId]));
    expect(batch.observations).toHaveLength(2);
  });
});
