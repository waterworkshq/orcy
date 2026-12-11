/**
 * GET /triage/clusters/top — per-finding evidence count.
 *
 * Each eligible finding contributes its source Pulse once plus each
 * DISTINCT additional corroborating Pulse once. Legacy projections may
 * repeat the source Pulse inside `corroboratingPulseIds` (the pre-0064
 * shape, preserved verbatim by the migration with no normalized
 * `finding_triage_evidence` rows); that repetition must not double-count
 * or distort ranking. Canonical projections exclude the source, so
 * ordinary current data counts exactly as before. The sum across findings
 * in a cluster is unchanged (the same Pulse corroborating two findings
 * counts once per finding).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { triageRoutes } from "../routes/triage.js";
import { perAgentRateLimit } from "../middleware/rateLimit.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as pulseRepo from "../repositories/pulse.js";
import * as agentRepo from "../repositories/agent.js";
import { findingTriage, findingTriageEvidence } from "../db/schema/index.js";
import { eq } from "drizzle-orm";

let habitatId: string;
let agentId: string;
let agentApiKey: string;
let app: FastifyInstance | null = null;

async function buildApp(): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  await instance.register(
    async (f) => {
      f.addHook("preHandler", perAgentRateLimit);
      await f.register(triageRoutes);
    },
    { prefix: "/api" },
  );
  await instance.ready();
  return instance;
}

beforeEach(async () => {
  await initTestDb();
  const habitat = habitatRepo.createHabitat({ name: "Top Clusters Count Habitat" });
  habitatId = habitat.id;
  const result = agentRepo.createAgent({
    name: "Top Clusters Agent",
    type: "claude-code",
    domain: "general",
  });
  agentId = result.agent.id;
  agentApiKey = result.plainApiKey;
  app = await buildApp();
});

afterEach(async () => {
  if (app) await app.close();
  app = null;
  closeDb();
});

let findingSeq = 0;

/** Create a Pulse and return its id. */
function seedPulse(subject: string): string {
  const pulse = pulseRepo.createPulse({
    habitatId,
    scope: "habitat",
    fromType: "agent",
    fromId: agentId,
    signalType: "finding",
    subject,
    metadata: { findingKind: "bug" },
  });
  return pulse.id;
}

interface SeedFindingOpts {
  clusterKey: string;
  status?: "open" | "triaged" | "resolved" | "wontfix";
  /** Corroborating entries (may repeat the source / duplicates / non-strings). */
  corroborating?: unknown[];
  createdAt?: string;
  /** Reuse this Pulse as the finding's source instead of creating one. */
  sourcePulseId?: string;
}

/**
 * Seed one finding row directly (no normalized evidence rows are written —
 * the historical shape). Returns the finding id and source Pulse id.
 */
function seedFinding(opts: SeedFindingOpts): { id: string; pulseId: string } {
  const pulseId = opts.sourcePulseId ?? seedPulse(opts.clusterKey);
  const id = `top-count-finding-${++findingSeq}`;
  getDb()
    .insert(findingTriage)
    .values({
      id,
      habitatId,
      pulseId,
      clusterKey: opts.clusterKey,
      findingKind: "bug",
      status: opts.status ?? "open",
      corroboratingPulseIds: JSON.stringify(opts.corroborating ?? []),
      createdAt: opts.createdAt ?? "2026-01-01T00:00:00.000Z",
      updatedAt: opts.createdAt ?? "2026-01-01T00:00:00.000Z",
    })
    .run();
  return { id, pulseId };
}

async function topClusters(limit = 10): Promise<
  { clusterKey: string; signalCount: number; statuses: string[] }[]
> {
  const res = await app!.inject({
    method: "GET",
    url: `/api/triage/clusters/top?habitatId=${habitatId}&limit=${limit}`,
    headers: { "x-agent-api-key": agentApiKey },
  });
  expect(res.statusCode).toBe(200);
  return JSON.parse(res.body).clusters;
}

describe("GET /triage/clusters/top — evidence count", () => {
  it("legacy finding repeating its source Pulse counts once, matching a canonical single-source finding", async () => {
    const legacy = seedFinding({ clusterKey: "legacy-cluster", corroborating: [] });
    // Rewrite the projection to the legacy shape: source repeated inside it.
    getDb()
      .update(findingTriage)
      .set({ corroboratingPulseIds: JSON.stringify([legacy.pulseId]) })
      .where(eq(findingTriage.id, legacy.id))
      .run();
    seedFinding({ clusterKey: "canonical-cluster", corroborating: [] });

    // Historical shape: no normalized evidence rows backfilled for either.
    const evidenceRows = getDb()
      .select()
      .from(findingTriageEvidence)
      .where(eq(findingTriageEvidence.findingTriageId, legacy.id))
      .all();
    expect(evidenceRows).toHaveLength(0);

    const clusters = await topClusters();
    const byKey = new Map(clusters.map((c) => [c.clusterKey, c]));
    expect(byKey.get("legacy-cluster")?.signalCount).toBe(1);
    expect(byKey.get("canonical-cluster")?.signalCount).toBe(1);
  });

  it("ranks by the corrected count: a legacy-inflated cluster no longer outranks a genuinely larger one", async () => {
    // Legacy cluster is NEWER (createdAt desc order feeds the grouping);
    // under the old 1+length count both clusters tied at 2 and the newer
    // legacy cluster won a limit=1 request.
    const legacy = seedFinding({
      clusterKey: "legacy-newest",
      corroborating: [],
      createdAt: "2026-06-01T00:00:00.000Z",
    });
    getDb()
      .update(findingTriage)
      .set({ corroboratingPulseIds: JSON.stringify([legacy.pulseId]) })
      .where(eq(findingTriage.id, legacy.id))
      .run();
    seedFinding({
      clusterKey: "canonical-with-corroboration",
      corroborating: [seedPulse("corroborating subject")],
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const top1 = await topClusters(1);
    expect(top1).toHaveLength(1);
    expect(top1[0].clusterKey).toBe("canonical-with-corroboration");
    expect(top1[0].signalCount).toBe(2);
  });

  it("distinct corroborations count once each; source repeats, duplicates and non-strings never add", async () => {
    const a = seedPulse("corroborator-a");
    const b = seedPulse("corroborator-b");
    const finding = seedFinding({ clusterKey: "distinct-cluster", corroborating: [] });
    getDb()
      .update(findingTriage)
      .set({
        corroboratingPulseIds: JSON.stringify([
          finding.pulseId,
          a,
          a,
          b,
          42,
          null,
        ]),
      })
      .where(eq(findingTriage.id, finding.id))
      .run();

    const clusters = await topClusters();
    expect(clusters.find((c) => c.clusterKey === "distinct-cluster")?.signalCount).toBe(3);
  });

  it("keeps the per-finding sum across findings in a cluster (no cross-finding dedupe)", async () => {
    const shared = seedPulse("shared corroborator");
    seedFinding({ clusterKey: "shared-cluster", corroborating: [shared] });
    seedFinding({ clusterKey: "shared-cluster", corroborating: [shared] });

    const clusters = await topClusters();
    // Each finding: source + shared corroboration = 2; summed across the
    // two findings = 4, exactly as before.
    expect(clusters.find((c) => c.clusterKey === "shared-cluster")?.signalCount).toBe(4);
  });

  it("preserves eligibility and limit: only open/triaged findings count", async () => {
    const legacy = seedFinding({
      clusterKey: "eligible-cluster",
      status: "triaged",
      corroborating: [],
    });
    getDb()
      .update(findingTriage)
      .set({ corroboratingPulseIds: JSON.stringify([legacy.pulseId]) })
      .where(eq(findingTriage.id, legacy.id))
      .run();
    const many = Array.from({ length: 5 }, (_, i) => seedPulse(`extra-${i}`));
    seedFinding({
      clusterKey: "eligible-cluster",
      status: "resolved",
      corroborating: many,
      createdAt: "2026-07-01T00:00:00.000Z",
    });
    seedFinding({
      clusterKey: "eligible-cluster",
      status: "wontfix",
      corroborating: many,
      createdAt: "2026-08-01T00:00:00.000Z",
    });

    const clusters = await topClusters();
    expect(clusters.find((c) => c.clusterKey === "eligible-cluster")?.signalCount).toBe(1);
  });

  it("ordinary canonical data is unchanged: source plus each corroborating Pulse", async () => {
    seedFinding({
      clusterKey: "ordinary-cluster",
      corroborating: [seedPulse("ordinary-a"), seedPulse("ordinary-b")],
    });

    const clusters = await topClusters();
    expect(clusters.find((c) => c.clusterKey === "ordinary-cluster")?.signalCount).toBe(3);
  });
});
