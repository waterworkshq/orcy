/**
 * Skill canonical identity vs compact `cluster_key` (issue #865 contract).
 *
 * `cluster_key` remains the compact 80-char-prefix + 32-bit-hash lookup/display key and
 * MUST equal `normalize(...)` for wire compatibility, but repeat/merge decisions are
 * governed by exact canonical normalized identity. Legacy rows (NULL canonical_identity)
 * match only when retained source text proves exact canonical identity.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Fastify from "fastify";
import jwt from "jsonwebtoken";
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { closeDb, getDb, initDb, initTestDb } from "../db/index.js";
import { ENUM_CHECK_SUCCESSOR_COMPATIBILITY } from "../db/stagedMigrations.js";
import { registerErrorHandler } from "../errors/plugin.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import { habitatSkillRoutes } from "../routes/habitatSkill.js";
import * as agentRepo from "../repositories/agent.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as skillRepo from "../repositories/habitatSkill.js";
import {
  contributeSignal,
  ingestExperienceSignal,
  ingestFromComment,
  ingestFromPulse,
  ingestFromTaskEvent,
  ingestFromTaskSuccess,
  normalize,
} from "../services/habitatSkillService.js";

const TEXT_A =
  "shared opening for the collision demonstration where every character in this prehgqzryjg";
const TEXT_B =
  "shared opening for the collision demonstration where every character in this pretckmpyoa";
const LONG_TEXT = `${"long manual insight retained in summary ".repeat(6)} tail`;
const TEXT_C = `${"deployment pipeline rollback note that must not merge ".repeat(4)} end`;
const TRUNC = (s: string) => (s.length > 120 ? s.slice(0, 120).trimEnd() + "..." : s);

const DRIZZLE_DIR = join(import.meta.dirname, "..", "..", "drizzle");
const API_PKG = join(import.meta.dirname, "..", "..");
const JWT_SECRET = randomBytes(32).toString("hex");

let migrationFolderOverride: string | undefined;
vi.mock("../db/stagedMigrations.js", async (load) => {
  const actual = await load<typeof import("../db/stagedMigrations.js")>();
  return {
    ...actual,
    runStagedProductionMigrations: (
      sqlite: Parameters<typeof actual.runStagedProductionMigrations>[0],
      folder: string,
    ) => actual.runStagedProductionMigrations(sqlite, migrationFolderOverride ?? folder),
  };
});

function allRows(habitatId: string) {
  return skillRepo.getSignalsByHabitat(habitatId, { limit: 200 }).signals;
}

function seedLegacy(
  habitatId: string,
  row: {
    clusterKey: string;
    subject: string;
    summary?: string;
    sourceType: string;
    sourceSignalType?: string;
  },
) {
  return skillRepo.createSignal({
    habitatId,
    clusterKey: row.clusterKey,
    subject: row.subject,
    summary: row.summary,
    sourceType: row.sourceType,
    sourceSignalType: row.sourceSignalType ?? "manual_contribution",
    skillCategory: "agent_insight",
  });
}

function read0100Tag(): string {
  const journal = JSON.parse(readFileSync(join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as {
    entries: { tag: string; when: number }[];
  };
  const entry = journal.entries.find((e) => e.tag.startsWith("0100_"));
  expect(entry, "0100 migration must be registered in meta/_journal.json").toBeDefined();
  return entry!.tag;
}

function insertRawSignal(id: string, habitatId: string, v: Record<string, unknown>) {
  getDb().run(sql`INSERT INTO habitat_skill_signals
    (id, habitat_id, cluster_key, skill_category, source_signal_type, source_type, subject, summary,
     strength, frequency, corroborating_agents, successful_tasks, failed_tasks, last_seen_at, first_seen_at,
     promoted_to_skill, created_at, updated_at)
    VALUES (${id}, ${habitatId}, ${v.cluster_key as string}, 'agent_insight',
      ${(v.source_signal_type as string) ?? "manual_contribution"}, ${v.source_type as string},
      ${v.subject as string}, ${(v.summary as string | null) ?? null}, 0.3, ${v.frequency as number},
      1, ${(v.successful_tasks as number) ?? 0}, ${(v.failed_tasks as number) ?? 0},
      '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ${(v.promoted_to_skill as number) ?? 0},
      '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`);
}

function legacyFixtures(habitatId: string) {
  return [
    {
      id: "legacy-verifiable-pulse",
      cluster_key: normalize(TEXT_A),
      subject: TEXT_A,
      summary: null,
      source_type: "pulse",
      source_signal_type: "finding",
      frequency: 5,
      successful_tasks: 7,
    },
    {
      id: "legacy-verifiable-manual-old-key",
      cluster_key: normalize(TRUNC(LONG_TEXT)),
      subject: TRUNC(LONG_TEXT),
      summary: LONG_TEXT,
      source_type: "manual",
      source_signal_type: "manual_contribution",
      frequency: 4,
      successful_tasks: 0,
    },
    {
      id: "legacy-unverifiable-manual",
      cluster_key: normalize(TEXT_C),
      subject: TRUNC(TEXT_C),
      summary: null,
      source_type: "manual",
      source_signal_type: "manual_contribution",
      frequency: 2,
      successful_tasks: 1,
    },
  ].map((r) => ({ ...r, habitat_id: habitatId }));
}

function expectLegacyRowsPreserved(before: Record<string, unknown>[], after: Record<string, unknown>[]) {
  expect(after).toHaveLength(before.length);
  for (const b of before) {
    const a = after.find((r) => r.id === b.id);
    expect(a, `row ${String(b.id)} survives`).toBeDefined();
    expect(a).toMatchObject(b);
    expect(a!.canonical_identity).toBeNull();
  }
}

const FAMILIES: {
  name: string;
  subject: (t: string) => string;
  send: (h: string, t: string, seq: string) => void;
  summary: (t: string, seq: string) => string;
}[] = [
  {
    name: "direct contribution",
    subject: (t) => t,
    send: (h, t) => {
      contributeSignal(h, { insight: t });
    },
    summary: (t) => t,
  },
  {
    name: "pulse ingestion",
    subject: (t) => t,
    send: (h, t, seq) => {
      ingestFromPulse({
        habitatId: h,
        signalType: "finding",
        subject: t,
        body: `body ${seq}`,
        pulseId: `p-${seq}`,
        fromType: "agent",
        fromId: "agent-1",
      });
    },
    summary: (_t, seq) => `body ${seq}`,
  },
  {
    name: "experience pulse ingestion",
    subject: (t) => t,
    send: (h, t, seq) => {
      ingestExperienceSignal({
        habitatId: h,
        subject: t,
        body: `exp ${seq}`,
        pulseId: `e-${seq}`,
        fromType: "agent",
        fromId: "agent-1",
        experience: "stuck",
      });
    },
    summary: (_t, seq) => `exp ${seq}`,
  },
  {
    name: "task event ingestion",
    subject: (t) => `Rejection: ${t}`,
    send: (h, t, seq) => {
      ingestFromTaskEvent({
        habitatId: h,
        eventType: "rejected",
        taskTitle: t,
        reason: `reason ${seq}`,
        taskId: `t-${seq}`,
        associatedAgentId: "agent-1",
      });
    },
    summary: (_t, seq) => `reason ${seq}`,
  },
  {
    name: "comment ingestion",
    subject: (t) => t,
    send: (h, t, seq) => {
      ingestFromComment({
        habitatId: h,
        taskId: "task-1",
        content: t,
        authorType: "agent",
        authorId: "agent-1",
        commentId: `c-${seq}`,
      });
    },
    summary: (t) => t,
  },
];

describe.each(["sql.js", "better-sqlite3"] as const)("Skill canonical identity on %s", (driver) => {
  let habitatId = "";
  let dir: string | undefined;

  beforeEach(async () => {
    closeDb();
    if (driver === "sql.js") {
      await initTestDb();
    } else {
      dir = mkdtempSync(join(tmpdir(), "orcy-skill-865-"));
      await initDb(join(dir, "orcy.db"));
    }
    habitatId = habitatRepo.createHabitat({ name: "Skill identity" }).id;
  });

  afterEach(() => {
    closeDb();
    migrationFolderOverride = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("pins the 32-bit compact-key collision witness itself", () => {
    expect(normalize(TEXT_A)).toBe(normalize(TEXT_B));
    expect(normalize(TEXT_A).endsWith("#1k2i1pn")).toBe(true);
  });

  it.each(FAMILIES)(
    "AC1/AC2 $name: colliding texts stay separate with own content; exact canonical repeats reinforce only their own row",
    (f) => {
      f.send(habitatId, TEXT_A, "a1");
      f.send(habitatId, TEXT_B, "b1");

      const pair = allRows(habitatId);
      expect(pair, "two colliding canonical identities create two rows").toHaveLength(2);
      const aId = pair.find((r) => r.subject === f.subject(TEXT_A))?.id;
      const bId = pair.find((r) => r.subject === f.subject(TEXT_B))?.id;
      expect(aId).toBeDefined();
      expect(bId).toBeDefined();
      expect(aId).not.toBe(bId);

      f.send(habitatId, TEXT_A, "a2");
      f.send(habitatId, TEXT_A.toUpperCase(), "a3");
      f.send(habitatId, TEXT_B, "b2");

      const after = allRows(habitatId);
      expect(after).toHaveLength(2);
      expect(after.find((r) => r.id === aId)).toMatchObject({
        frequency: 3,
        summary: f.summary(TEXT_A, "a1"),
      });
      expect(after.find((r) => r.id === bId)).toMatchObject({
        frequency: 2,
        summary: f.summary(TEXT_B, "b1"),
      });
      expect(after.find((r) => r.id === aId)!.clusterKey).toBe(normalize(f.subject(TEXT_A)));
    },
  );

  it("dedups punctuation-only and whitespace-only contributions under canonical identity without duplicates", () => {
    const first = contributeSignal(habitatId, { insight: "!!!" });
    const second = contributeSignal(habitatId, { insight: "!!!" });
    const spaced = contributeSignal(habitatId, { insight: "   " });
    expect(first).not.toBeNull();
    expect(second!.id).toBe(first!.id);
    expect(spaced!.id).toBe(first!.id);
    const rows = allRows(habitatId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first!.id, clusterKey: "", frequency: 3 });
  });

  it("binds verified legacy canonical identity on sourceId redelivery without incrementing counters", () => {
    const legacy = seedLegacy(habitatId, {
      clusterKey: normalize(TEXT_A),
      subject: TEXT_A,
      summary: undefined,
      sourceType: "pulse",
      sourceSignalType: "finding",
    });
    skillRepo.updateSignal(legacy.id, {
      frequency: 4,
      sourcePulseIds: JSON.stringify(["pulse-redeliver"]),
    });

    ingestFromPulse({
      habitatId,
      signalType: "finding",
      subject: TEXT_A,
      body: "redelivered body must not increment",
      pulseId: "pulse-redeliver",
      fromType: "agent",
      fromId: "agent-1",
    });

    const stored = getDb().all(
      sql`SELECT canonical_identity FROM habitat_skill_signals WHERE id = ${legacy.id}`,
    ) as { canonical_identity: string | null }[];
    expect(stored[0]?.canonical_identity).toBe("shared opening for the collision demonstration where every character in this prehgqzryjg");
    expect(skillRepo.getSignalById(legacy.id)).toMatchObject({
      frequency: 4,
      lastSeenAt: legacy.lastSeenAt,
      sourcePulseIds: JSON.stringify(["pulse-redeliver"]),
    });

    ingestFromPulse({
      habitatId,
      signalType: "finding",
      subject: TEXT_A,
      body: "new pulse body",
      pulseId: "pulse-new-after-bind",
      fromType: "agent",
      fromId: "agent-2",
    });
    expect(skillRepo.getSignalById(legacy.id)!.frequency).toBe(5);
    expect(allRows(habitatId)).toHaveLength(1);
  });

  it("AC4 matches a legacy old-key manual row from cross-source ingestion over 120 chars via retained summary only", () => {
    const fullLegacy =
      "shared opening for a long legacy contribution whose retained summary proves the exact full canonical identity beyond the display subject cutoff length";
    expect(fullLegacy.length).toBeGreaterThan(120);
    const legacy = seedLegacy(habitatId, {
      clusterKey: normalize(TRUNC(fullLegacy)),
      subject: TRUNC(fullLegacy),
      summary: fullLegacy,
      sourceType: "manual",
    });
    skillRepo.updateSignal(legacy.id, { frequency: 2 });

    // Same 120-char display subject (same legacy compact key) but DIFFERENT full canonical text must NOT merge.
    const variantFull = `${fullLegacy} variant ending`;
    ingestFromPulse({
      habitatId,
      signalType: "finding",
      subject: variantFull,
      body: "variant body",
      pulseId: "pulse-variant-long",
      fromType: "agent",
      fromId: "agent-9",
    });
    expect(allRows(habitatId)).toHaveLength(2);
    expect(skillRepo.getSignalById(legacy.id)!.frequency).toBe(2);

    // Exact canonical repeat via pulse cross-source ingestion reinforces the legacy row itself.
    ingestFromPulse({
      habitatId,
      signalType: "finding",
      subject: fullLegacy,
      body: "repeat body",
      pulseId: "pulse-repeat-long",
      fromType: "agent",
      fromId: "agent-2",
    });
    expect(skillRepo.getSignalById(legacy.id)).toMatchObject({ frequency: 3, summary: fullLegacy });
    expect(skillRepo.getSignalById(legacy.id)!.sourcePulseIds).toContain("pulse-repeat-long");
    expect(allRows(habitatId)).toHaveLength(2);
  });

  it("never credits a punctuation-only canonical row on task success", () => {
    const manual = contributeSignal(habitatId, { insight: "!!!" })!;
    const pitfall = contributeSignal(habitatId, { insight: "Rejection", skillCategory: "pitfall" })!;
    ingestFromTaskSuccess({ habitatId, taskTitle: "!!!", taskId: "task-punct-1" });
    expect(skillRepo.getSignalById(manual.id)!.successfulTasks).toBe(0);
    expect(skillRepo.getSignalById(pitfall.id)!.successfulTasks).toBe(1);
    expect(allRows(habitatId)).toHaveLength(2);
  });

  it("reinforces a legacy punctuation-only row whose retained summary proves canonical identity", () => {
    const legacy = seedLegacy(habitatId, {
      clusterKey: "",
      subject: "!!!",
      summary: "!!!",
      sourceType: "manual",
    });
    const unprovable = seedLegacy(habitatId, {
      clusterKey: "",
      subject: `${"z".repeat(120)}...`,
      summary: undefined,
      sourceType: "manual",
    });
    const repeated = contributeSignal(habitatId, { insight: "!!!" })!;
    expect(repeated.id).toBe(legacy.id);
    const stored = getDb().all(
      sql`SELECT id, canonical_identity FROM habitat_skill_signals WHERE id IN (${legacy.id}, ${unprovable.id})`,
    ) as { id: string; canonical_identity: string | null }[];
    expect(stored.find((r) => r.id === legacy.id)?.canonical_identity).toBe("");
    expect(stored.find((r) => r.id === unprovable.id)?.canonical_identity).toBeNull();
    expect(skillRepo.getSignalById(legacy.id)!.frequency).toBe(2);
    expect(skillRepo.getSignalById(unprovable.id)!.frequency).toBe(1);
    expect(allRows(habitatId)).toHaveLength(2);
  });

  it("AC2 merges cross-source submissions with identical canonical identity into one row", () => {
    contributeSignal(habitatId, { insight: TEXT_A, skillCategory: "convention" });
    ingestFromPulse({
      habitatId,
      signalType: "finding",
      subject: TEXT_A.toUpperCase(),
      body: "pulse body",
      pulseId: "pulse-cross-1",
      fromType: "agent",
      fromId: "agent-9",
    });

    const rows = allRows(habitatId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      frequency: 2,
      skillCategory: "convention",
      summary: TEXT_A,
    });
    expect(rows[0]!.sourcePulseIds).toContain("pulse-cross-1");
  });

  it("AC3 never increments the row of a colliding title on task success", () => {
    ingestFromPulse({
      habitatId,
      signalType: "finding",
      subject: TEXT_A,
      body: "body A",
      pulseId: "pulse-a-success",
      fromType: "agent",
      fromId: "agent-1",
    });
    ingestFromTaskEvent({
      habitatId,
      eventType: "rejected",
      taskTitle: TEXT_A,
      reason: "fail A",
      taskId: "task-rej-a",
    });
    ingestFromTaskEvent({
      habitatId,
      eventType: "rejected",
      taskTitle: TEXT_B,
      reason: "fail B",
      taskId: "task-rej-b",
    });

    // Bare title B has no row of its own; compact key matches A's pulse row and Rejection: A's row.
    ingestFromTaskSuccess({ habitatId, taskTitle: TEXT_B, taskId: "ok-b-1" });
    // Rejection B only: must match Rejection: B, never Rejection: A even though keys collide.
    const rejA = allRows(habitatId).find((r) => r.subject === `Rejection: ${TEXT_A}`)!;
    const rejB = allRows(habitatId).find((r) => r.subject === `Rejection: ${TEXT_B}`)!;
    const pulseA = allRows(habitatId).find((r) => r.subject === TEXT_A)!;
    expect(pulseA).toBeDefined();
    expect(rejA).toBeDefined();
    expect(rejB).toBeDefined();
    if (!pulseA || !rejA || !rejB) return;
    expect(pulseA.successfulTasks, "colliding title B must not increment A's row").toBe(0);
    expect(rejA.successfulTasks, "colliding Rejection: A must not be incremented").toBe(0);
    expect(rejB.successfulTasks).toBe(1);

    // Bare title row exists → still preferred over Rejection variant.
    const bManual = contributeSignal(habitatId, { insight: TEXT_B })!;
    ingestFromTaskSuccess({ habitatId, taskTitle: TEXT_B, taskId: "ok-b-2" });
    expect(skillRepo.getSignalById(bManual.id)!.successfulTasks).toBe(1);
    expect(skillRepo.getSignalById(rejB.id)!.successfulTasks).toBe(1);
  });

  it("AC4 reinforces verifiable legacy rows on verified repeats and never on colliding text", () => {
    const legacyPulse = seedLegacy(habitatId, {
      clusterKey: normalize(TEXT_A),
      subject: TEXT_A,
      summary: undefined,
      sourceType: "pulse",
      sourceSignalType: "finding",
    });
    skillRepo.updateSignal(legacyPulse.id, { frequency: 5 });
    const legacyManual = seedLegacy(habitatId, {
      clusterKey: normalize(TRUNC(LONG_TEXT)),
      subject: TRUNC(LONG_TEXT),
      summary: LONG_TEXT,
      sourceType: "manual",
    });

    // Colliding B must not absorb into legacy A (nor increment its frequency).
    const bRow = contributeSignal(habitatId, { insight: TEXT_B })!;
    expect(bRow.id).not.toBe(legacyPulse.id);
    expect(skillRepo.getSignalById(legacyPulse.id)).toMatchObject({ frequency: 5, summary: null });

    // Verified repeats reinforce the legacy rows themselves.
    ingestFromPulse({
      habitatId,
      signalType: "finding",
      subject: TEXT_A.toUpperCase(),
      body: "new body must not overwrite summary",
      pulseId: "pulse-legacy-repeat",
      fromType: "agent",
      fromId: "agent-2",
    });
    const afterA = skillRepo.getSignalById(legacyPulse.id)!;
    expect(afterA).toMatchObject({ frequency: 6, summary: null });
    expect(afterA.sourcePulseIds).toContain("pulse-legacy-repeat");

    const manualRepeat = contributeSignal(habitatId, { insight: `${LONG_TEXT.toUpperCase()}!` })!;
    expect(manualRepeat.id).toBe(legacyManual.id);
    expect(manualRepeat.frequency).toBe(2);

    const rows = allRows(habitatId);
    expect(rows).toHaveLength(3); // legacy A, legacy LONG_TEXT, and new B only
    expect(skillRepo.getSignalById(bRow.id)).toMatchObject({ frequency: 1, summary: TEXT_B });
  });

  it("AC5 keeps unverifiable legacy rows readable and never absorbs or merges into them", () => {
    const unverifiable = seedLegacy(habitatId, {
      clusterKey: normalize(TEXT_A),
      subject: `${"u".repeat(120)}...`,
      summary: undefined,
      sourceType: "manual",
    });
    skillRepo.updateSignal(unverifiable.id, { frequency: 2 });

    const contributed = contributeSignal(habitatId, { insight: TEXT_A })!;
    ingestFromPulse({
      habitatId,
      signalType: "finding",
      subject: TEXT_A,
      body: "p body",
      pulseId: "p-unver-1",
      fromType: "agent",
      fromId: "a1",
    });
    ingestFromPulse({
      habitatId,
      signalType: "finding",
      subject: TEXT_B,
      body: "b body",
      pulseId: "p-unver-2",
      fromType: "agent",
      fromId: "a1",
    });

    expect(skillRepo.getSignalById(unverifiable.id)).toMatchObject({
      id: unverifiable.id,
      frequency: 2,
      subject: `${"u".repeat(120)}...`,
      summary: null,
      clusterKey: normalize(TEXT_A),
    });
    expect(contributed.id).not.toBe(unverifiable.id);

    const listed = allRows(habitatId);
    expect(listed.some((r) => r.id === unverifiable.id)).toBe(true);
    expect(listed).toHaveLength(3);
    const rowA = listed.find((r) => r.summary === TEXT_A)!;
    expect(rowA).toMatchObject({ frequency: 2, id: contributed.id });
    expect(rowA.sourcePulseIds).toContain("p-unver-1");
    expect(listed.find((r) => r.summary === "b body")).toMatchObject({ frequency: 1 });
  });

  it("AC6 schema uniqueness is on (habitat_id, canonical_identity) for non-NULL identities, not cluster_key", () => {
    const cols = getDb().all(sql`SELECT name FROM pragma_table_info('habitat_skill_signals')`) as {
      name: string;
    }[];
    expect(cols.map((c) => c.name)).toContain("canonical_identity");
    if (!cols.some((c) => c.name === "canonical_identity")) return;

    const indexes = getDb().all(
      sql`SELECT name, "unique" AS is_unique FROM pragma_index_list('habitat_skill_signals')`,
    ) as { name: string; is_unique: number }[];
    expect(indexes.map((i) => i.name)).not.toContain("idx_hskill_signals_habitat_cluster_unique");
    expect(
      indexes.some(
        (i) => i.is_unique === 1 && i.name === "idx_hskill_signals_habitat_canonical_unique",
      ),
    ).toBe(true);

    const base = {
      cluster_key: normalize(TEXT_A),
      subject: "subject",
      frequency: 1,
      source_type: "manual",
    };
    for (const [id, canon] of [
      ["raw-a", "canon-a"],
      ["raw-b", "canon-b"],
      ["raw-null-1", null],
      ["raw-null-2", null],
    ] as const) {
      getDb().run(sql`INSERT INTO habitat_skill_signals
        (id, habitat_id, cluster_key, canonical_identity, skill_category, source_signal_type,
         source_type, subject, last_seen_at, first_seen_at)
        VALUES (${id}, ${habitatId}, ${base.cluster_key}, ${canon}, 'agent_insight',
          'manual_contribution', 'manual', 's', '2026-01-01', '2026-01-01')`);
    }
    let dupError = "";
    try {
      getDb().run(sql`INSERT INTO habitat_skill_signals
        (id, habitat_id, cluster_key, canonical_identity, skill_category, source_signal_type,
         source_type, subject, last_seen_at, first_seen_at)
        VALUES ('raw-a-dup', ${habitatId}, 'different-cluster-key', 'canon-a', 'agent_insight',
          'manual_contribution', 'manual', 's', '2026-01-01', '2026-01-01')`);
    } catch (e) {
      const err = e as { message?: string; cause?: { message?: string } };
      dupError = `${err?.message ?? ""} ${err?.cause?.message ?? ""}`;
    }
    expect(dupError).toMatch(/UNIQUE constraint failed/i);
  });
});

describe("Skill canonical identity wire, migrations, and concurrency", () => {
  let tempDirs: string[] = [];
  const mkTemp = () => {
    const d = mkdtempSync(join(tmpdir(), "orcy-skill-mig-865-"));
    tempDirs.push(d);
    return d;
  };

  beforeEach(async () => {
    closeDb();
    migrationFolderOverride = undefined;
  });

  afterEach(() => {
    closeDb();
    migrationFolderOverride = undefined;
    for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
    tempDirs = [];
  });

  it("HTTP contribute returns separate ids sharing compact clusterKey and keeps wire keys compatible", async () => {
    await initTestDb();
    setJwtSecret(JWT_SECRET);
    const app = Fastify({ logger: false });
    await registerErrorHandler(app);
    await app.register(habitatSkillRoutes, { prefix: "/api" });
    await app.ready();
    try {
      const habitat = habitatRepo.createHabitat({ name: "Skill wire" });
      const agentKey = agentRepo.createAgent({
        name: "Skill agent",
        type: "claude-code",
        domain: "backend",
      }).plainApiKey;

      const rA = await app.inject({
        method: "POST",
        url: `/api/habitats/${habitat.id}/skill/contribute`,
        headers: { "x-agent-api-key": agentKey },
        payload: { insight: TEXT_A },
      });
      const rB = await app.inject({
        method: "POST",
        url: `/api/habitats/${habitat.id}/skill/contribute`,
        headers: { "x-agent-api-key": agentKey },
        payload: { insight: TEXT_B },
      });
      expect(rA.statusCode).toBe(201);
      expect(rB.statusCode).toBe(201);
      expect(rA.json().signal.id).not.toBe(rB.json().signal.id);
      expect(rA.json().signal.clusterKey).toBe(normalize(TEXT_A));
      expect(rB.json().signal.clusterKey).toBe(rA.json().signal.clusterKey);
      expect(Object.keys(rA.json().signal).sort()).toEqual(["clusterKey", "id", "strength"]);

      const list = await app.inject({
        method: "GET",
        url: `/api/habitats/${habitat.id}/skill/signals`,
        headers: {
          authorization: `Bearer ${jwt.sign({ sub: "human-1", username: "human", role: "admin" }, JWT_SECRET, { issuer: "orcy" })}`,
        },
      });
      expect(list.statusCode).toBe(200);
      const signals = list.json().signals as Record<string, unknown>[];
      expect(signals).toHaveLength(2);
      for (const s of signals) expect("canonicalIdentity" in s).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("0100 SQL migration on sql.js preserves pre-existing legacy rows byte-for-byte", async () => {
    const tag = read0100Tag();
    expect(ENUM_CHECK_SUCCESSOR_COMPATIBILITY[tag]).toBe("requires-schema");
    const dir = mkTemp();
    const prevDir = join(dir, "drizzle");
    cpSync(DRIZZLE_DIR, prevDir, { recursive: true });
    const journalPath = join(prevDir, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: { tag: string }[];
    };
    const cut = journal.entries.findIndex((e) => e.tag === tag);
    expect(cut).toBeGreaterThan(0);
    journal.entries = journal.entries.slice(0, cut);
    writeFileSync(journalPath, JSON.stringify(journal));

    const { default: initSqlJs } = await import("sql.js");
    const SQL = await initSqlJs();
    const { createSqlJsTestSchema } = await import("../db/sqlJsTestSchema.js");
    const db = createSqlJsTestSchema(SQL, prevDir);
    try {
      const run = (q: string, p: (string | number | null)[] = []) => db.run(q, p);
      const hid = "hab-sqljs-865";
      run("INSERT INTO habitats (id, name) VALUES (?, 'SQLJS Skill')", [hid]);
      for (const r of legacyFixtures(hid)) {
        run(
          `INSERT INTO habitat_skill_signals
           (id, habitat_id, cluster_key, skill_category, source_signal_type, source_type, subject, summary,
            frequency, successful_tasks, last_seen_at, first_seen_at, promoted_to_skill, created_at, updated_at)
           VALUES (?, ?, ?, 'agent_insight', ?, ?, ?, ?, ?, ?, '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
          [r.id, hid, r.cluster_key, r.source_signal_type, r.source_type, r.subject, r.summary, r.frequency, r.successful_tasks],
        );
      }
      const snapshot = (sqlText: string) => {
        const res = db.exec(sqlText) as { columns: string[]; values: unknown[][] }[];
        return (res[0]?.values ?? []).map((vals) =>
          Object.fromEntries(res[0]!.columns.map((c, i) => [c, vals[i]])),
        );
      };
      const before = snapshot("SELECT * FROM habitat_skill_signals ORDER BY id");
      for (const stmt of readFileSync(join(DRIZZLE_DIR, `${tag}.sql`), "utf8")
        .split("--> statement-breakpoint")
        .map((s) => s.trim())
        .filter(Boolean)) {
        run(stmt);
      }
      const after = snapshot("SELECT * FROM habitat_skill_signals ORDER BY id");
      expectLegacyRowsPreserved(before, after);
      // New uniqueness basis admits colliding compact keys on sql.js after migration.
      run("INSERT INTO habitat_skill_signals (id, habitat_id, cluster_key, canonical_identity, skill_category, source_signal_type, source_type, subject, last_seen_at, first_seen_at) VALUES ('post-1', ?, ?, 'canon-1', 'agent_insight', 'manual_contribution', 'manual', 's', '2026-01-01', '2026-01-01')", [hid, normalize(TEXT_B)]);
      run("INSERT INTO habitat_skill_signals (id, habitat_id, cluster_key, canonical_identity, skill_category, source_signal_type, source_type, subject, last_seen_at, first_seen_at) VALUES ('post-2', ?, ?, 'canon-2', 'agent_insight', 'manual_contribution', 'manual', 's', '2026-01-01', '2026-01-01')", [hid, normalize(TEXT_A)]);
    } finally {
      db.close();
    }
  });

  it("0100 production upgrade on better-sqlite3 preserves rows and applies verified legacy rules after reboot", async () => {
    const tag = read0100Tag();
    const dir = mkTemp();
    const prevDir = join(dir, "drizzle");
    cpSync(DRIZZLE_DIR, prevDir, { recursive: true });
    const journalPath = join(prevDir, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: { tag: string; when: number }[];
    };
    const fullCount = journal.entries.length;
    const cut = journal.entries.findIndex((e) => e.tag === tag);
    expect(cut).toBeGreaterThan(0);
    journal.entries = journal.entries.slice(0, cut);
    writeFileSync(journalPath, JSON.stringify(journal));

    const dbPath = join(dir, "upgrade.db");
    try {
      migrationFolderOverride = prevDir;
      await initDb(dbPath);
      migrationFolderOverride = undefined;

      const hid = habitatRepo.createHabitat({ name: "Legacy Upgrade Habitat" }).id;
      for (const r of legacyFixtures(hid)) insertRawSignal(r.id, hid, r);
      const rawBefore = getDb().all(sql`SELECT * FROM habitat_skill_signals ORDER BY id`) as Record<
        string,
        unknown
      >[];

      // Upgrade through real initDb() staged production runner.
      closeDb();
      await initDb(dbPath);
      const rawAfter = getDb().all(sql`SELECT * FROM habitat_skill_signals ORDER BY id`) as Record<
        string,
        unknown
      >[];
      expectLegacyRowsPreserved(rawBefore, rawAfter);
      const ledgerCount = getDb().all(sql`SELECT id FROM __drizzle_migrations`) as unknown[];
      expect(ledgerCount).toHaveLength(fullCount);

      // Reboot idempotency.
      closeDb();
      await initDb(dbPath);
      expect(getDb().all(sql`SELECT id FROM habitat_skill_signals`)).toHaveLength(rawBefore.length);
      expect(getDb().all(sql`SELECT id FROM __drizzle_migrations`)).toHaveLength(fullCount);

      // AC4 + AC5 on the upgraded production database.
      const vPulse = skillRepo.getSignalById("legacy-verifiable-pulse")!;
      const repeatA = contributeSignal(hid, { insight: TEXT_A.toUpperCase() })!;
      expect(repeatA.id).toBe(vPulse.id);
      expect(repeatA.frequency).toBe(6);

      const repeatLong = contributeSignal(hid, { insight: LONG_TEXT })!;
      expect(repeatLong.id).toBe("legacy-verifiable-manual-old-key");
      expect(repeatLong.frequency).toBe(5);

      const cNew = contributeSignal(hid, { insight: TEXT_C })!;
      expect(cNew.id).not.toBe("legacy-unverifiable-manual");
      expect(skillRepo.getSignalById("legacy-unverifiable-manual")).toMatchObject({ frequency: 2 });
      const listed = allRows(hid);
      expect(listed.some((r) => r.id === "legacy-unverifiable-manual")).toBe(true);
      expect(listed).toHaveLength(4);
    } finally {
      closeDb();
      migrationFolderOverride = undefined;
    }
  }, 120_000);

  it("AC6 concurrent repeat vs new-identity and concurrent first-time inserts lose zero writes across processes", async () => {
    const dir = mkTemp();
    const dbPath = join(dir, "race.db");
    const dbUrl = pathToFileURL(join(API_PKG, "src", "db", "index.js")).href;
    const svcUrl = pathToFileURL(
      join(API_PKG, "src", "services", "habitatSkillService.ts"),
    ).href;
    const workerSrc = `
      const { initDb, closeDb } = await import(${JSON.stringify(dbUrl)});
      const { contributeSignal } = await import(${JSON.stringify(svcUrl)});
      await initDb(process.env.WORKER_DB);
      process.send({ type: "READY" });
      process.on("message", (m) => {
        if (m?.type !== "GO") return;
        let out;
        try {
          const row = contributeSignal(process.env.WORKER_H, { insight: process.env.WORKER_TEXT });
          out = { type: "RESULT", id: row ? row.id : null };
        } catch (e) {
          out = { type: "RESULT", id: null, error: String(e && e.message || e) };
        } finally {
          try { closeDb(); } catch {}
        }
        process.send(out, () => process.exit(0));
      });
    `;

    const runRound = async (habitatId: string, texts: string[]) => {
      const workers: { child: ChildProcess; msg: Promise<Record<string, unknown>> }[] = [];
      let readyCount = 0;
      let notifyReady: () => void = () => {};
      const allReady = new Promise<void>((r) => {
        notifyReady = r;
      });
      for (const text of texts) {
        const child = spawn(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", workerSrc],
          {
            cwd: API_PKG,
            stdio: ["ignore", "pipe", "pipe", "ipc"],
            env: {
              ...process.env,
              NODE_ENV: "production",
              WORKER_DB: dbPath,
              WORKER_H: habitatId,
              WORKER_TEXT: text,
            },
          },
        );
        const msg = new Promise<Record<string, unknown>>((resolve) => {
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolve({ type: "TIMEOUT" });
          }, 45_000);
          child.on("message", (m: { type: string }) => {
            if (m?.type === "READY") {
              readyCount++;
              if (readyCount === texts.length) notifyReady();
              return;
            }
            clearTimeout(timer);
            resolve(m as Record<string, unknown>);
          });
          child.on("exit", (code) => {
            clearTimeout(timer);
            resolve({ type: "EXIT", code });
          });
        });
        workers.push({ child, msg });
      }
      try {
        await allReady;
        for (const w of workers) w.child.send({ type: "GO" });
        return await Promise.all(workers.map((w) => w.msg));
      } finally {
        for (const w of workers) if (w.child.exitCode === null) w.child.kill("SIGKILL");
      }
    };

    await initDb(dbPath);
    const h1 = habitatRepo.createHabitat({ name: "Race seeded" }).id;
    const h2 = habitatRepo.createHabitat({ name: "Race fresh" }).id;
    const seeded = contributeSignal(h1, { insight: TEXT_A })!;
    closeDb();

    const readRows = async (hid: string) => {
      await initDb(dbPath);
      try {
        return allRows(hid);
      } finally {
        closeDb();
      }
    };

    // Round 1: repeat A (×2) racing first-time B on a pre-existing A row.
    const r1 = await runRound(h1, [TEXT_A, TEXT_A, TEXT_B]);
    expect(r1.every((m) => m.type === "RESULT" && typeof m.id === "string")).toBe(true);
    const rows1 = await readRows(h1);
    expect(rows1).toHaveLength(2);
    expect(rows1.find((r) => r.id === seeded.id)).toMatchObject({ frequency: 3, summary: TEXT_A });
    expect(rows1.find((r) => r.summary === TEXT_B)).toMatchObject({ frequency: 1 });

    // Round 2: two concurrent FIRST-TIME inserts of A racing first-time B (no rows pre-seeded in h2).
    const r2 = await runRound(h2, [TEXT_A, TEXT_A, TEXT_B]);
    expect(r2.every((m) => m.type === "RESULT" && typeof m.id === "string")).toBe(true);
    const rows2 = await readRows(h2);
    expect(rows2).toHaveLength(2);
    const aRow2 = rows2.find((r) => r.summary === TEXT_A)!;
    expect(aRow2).toMatchObject({ frequency: 2 });
    expect(new Set([r2[0]!.id, r2[1]!.id])).toEqual(new Set([aRow2.id]));
    expect(rows2.find((r) => r.summary === TEXT_B)).toMatchObject({ frequency: 1 });
    expect(existsSync(dbPath)).toBe(true);
  }, 120_000);
});
