/**
 * #812 — GitHub `release` webhook and release-workflow `workflow_run` doors
 * record semver prereleases inertly on the #808 record-only seam, accept
 * non-draft `created` and `prereleased` actions, and keep drafts, clean tags
 * flagged as pre-release, other actions, and no-baseline prereleases ignored.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import {
  missions,
  pulses,
  releases as releasesTable,
  findingTriage as findingTriageTable,
  notificationEvents,
  notificationDeliveries,
  releaseActivationEpochs,
  releaseActivationEpochGroups,
  releaseProjectionDeliveries,
  automationEventInbox,
  automationRuleRuns,
  automationRuleDeliveries,
  habitats,
} from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as pulseRepo from "../repositories/pulse.js";
import * as findingTriageRepo from "../repositories/findingTriage.js";
import * as releaseRepo from "../repositories/release.js";
import * as ruleRepo from "../repositories/automationRule.js";
import { rebuildCache } from "../services/habitatSecretCache.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import { codeReviewWebhookRoutes } from "../routes/codeReviewWebhooks.js";
import { ciCdWebhookRoutes } from "../routes/ciCdWebhooks.js";
import { TEST_ONLY_SKIP_IN_TX_AUTHORITY } from "../services/findingTriageLifecycle.js";
import type { ReleaseType } from "@orcy/shared";

const ACTOR = { type: "human" as const, id: "user-1", authority: TEST_ONLY_SKIP_IN_TX_AUTHORITY };
const WEBHOOK_SECRET = "test-webhook-secret-for-812";
const APPROVED_REPO_ID = 12345;
const UNAPPROVED_REPO_ID = 99999;

let habitatId: string;
let columnId: string;
let app: FastifyInstance | null = null;

function sign(raw: string): string {
  return `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex")}`;
}

async function buildApp(): Promise<FastifyInstance> {
  const server = Fastify({ logger: false });
  await server.register(
    async (f) => {
      await f.register(codeReviewWebhookRoutes);
      await f.register(ciCdWebhookRoutes);
    },
    { prefix: "/api" },
  );
  await server.ready();
  return server;
}

function releaseRows() {
  return getDb().select().from(releasesTable).where(eq(releasesTable.habitatId, habitatId)).all();
}

/** Durable side-effect and domain-state fingerprint (excludes `releases` rows). */
function effectSnapshot() {
  const db = getDb();
  return {
    epochs: db.select().from(releaseActivationEpochs).all().length,
    groups: db.select().from(releaseActivationEpochGroups).all().length,
    projections: db.select().from(releaseProjectionDeliveries).all().length,
    notificationEvents: db.select().from(notificationEvents).all().length,
    notificationDeliveries: db.select().from(notificationDeliveries).all().length,
    pulses: db.select().from(pulses).all().length,
    retroPulses: db
      .select()
      .from(pulses)
      .all()
      .filter((p) => (p.metadata as Record<string, unknown> | null)?.releaseRetrospective === true)
      .length,
    inbox: db.select().from(automationEventInbox).all().length,
    ruleDeliveries: db.select().from(automationRuleDeliveries).all().length,
    ruleRuns: db.select().from(automationRuleRuns).all().length,
    findings: db
      .select()
      .from(findingTriageTable)
      .all()
      .map((f) => ({ id: f.id, status: f.status, activationReleaseId: f.activationReleaseId }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    missions: db
      .select()
      .from(missions)
      .all()
      .map((m) => ({ id: m.id, status: m.status, version: m.version }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

function seedBaselineWithEffectTargets(version = "1.0.0", releaseType: ReleaseType = "minor") {
  releaseRepo.create({ habitatId, version, releaseType, detectedBy: "api" });
  const m = missionRepo.createMission({
    habitatId,
    columnId,
    title: "Gated minor",
    createdBy: "triage-agent",
    releaseGateType: "minor",
  });
  const pulse = pulseRepo.createPulse({
    habitatId,
    missionId: m.id,
    scope: "mission",
    fromType: "agent",
    fromId: "agent-1",
    signalType: "finding",
    subject: "Gated finding",
    body: "",
    metadata: { findingKind: "bug", severity: "minor", blocksCurrentWork: false },
  });
  const f = findingTriageRepo.createForPulse(pulse);
  findingTriageRepo.transitionStatus(f.id, "triaged", ACTOR);
  findingTriageRepo.setTriageMissionId(f.id, m.id);
  missionRepo.createMission({
    habitatId,
    columnId,
    title: "Deadline minor",
    createdBy: "user-1",
    releaseDeadlineType: "minor",
  });
  ruleRepo.createAutomationRule({
    habitatId,
    name: "release-shipped-rule",
    priority: 0,
    trigger: { type: "event", eventType: "release.shipped" } as never,
    enabled: true,
    cooldownSeconds: 0,
    maxRunsPerHour: 100,
    actions: [{ type: "notify", recipients: [{ type: "assignee" }], template: "T" }],
    createdBy: "system:test",
  });
  return { missionId: m.id, findingId: f.id };
}

function postGitHubRelease(opts: {
  action: string;
  tagName: string;
  draft?: boolean;
  prerelease?: boolean;
  body?: string | null;
  name?: string | null;
}) {
  const payload = {
    action: opts.action,
    release: {
      tag_name: opts.tagName,
      name: opts.name === undefined ? `Release ${opts.tagName}` : opts.name,
      body: opts.body === undefined ? "notes" : opts.body,
      html_url: `https://github.com/example/repo/releases/tag/${opts.tagName}`,
      draft: opts.draft ?? false,
      prerelease: opts.prerelease ?? false,
    },
    repository: { id: APPROVED_REPO_ID, full_name: "example/repo" },
  };
  return app!.inject({
    method: "POST",
    url: "/api/webhooks/github",
    payload,
    headers: {
      "x-github-event": "release",
      "x-hub-signature-256": sign(JSON.stringify(payload)),
      "content-type": "application/json",
    },
  });
}

function postWorkflowRun(branch: string, opts: { repoId?: number; conclusion?: string; name?: string } = {}) {
  const payload = {
    action: "completed",
    workflow_run: {
      id: 99,
      name: opts.name ?? "release",
      conclusion: opts.conclusion ?? "success",
      head_branch: branch,
      head_sha: "0123456789abcdef",
    },
    repository: { id: opts.repoId ?? APPROVED_REPO_ID, full_name: "example/repo" },
  };
  return app!.inject({
    method: "POST",
    url: "/api/webhooks/github-ci",
    payload,
    headers: {
      "x-github-event": "workflow_run",
      "x-hub-signature-256": sign(JSON.stringify(payload)),
      "content-type": "application/json",
    },
  });
}

beforeEach(async () => {
  await initTestDb();
  habitatId = habitatRepo.createHabitat({ name: "812 Habitat" }).id;
  habitatRepo.updateHabitat(habitatId, {
    releaseSettings: {
      autoPromote: true,
      releaseWorkflowName: "release",
      requireVersionTag: true,
      maxPromotionsPerRelease: null,
    },
  });
  columnId = columnRepo.createColumn({ habitatId, name: "Todo", order: 0, requiresClaim: false }).id;
  getDb()
    .update(habitats)
    .set({
      codeReviewSettings: {
        autoApproveOnMerge: false,
        githubSecret: WEBHOOK_SECRET,
        gitlabSecret: null,
        taskPattern: "",
        githubRepositories: [{ id: String(APPROVED_REPO_ID), fullName: "example/repo" }],
      },
      ciCdSettings: { githubSecret: WEBHOOK_SECRET, taskPattern: "" },
    })
    .where(eq(habitats.id, habitatId))
    .run();
  rebuildCache();
  app = await buildApp();
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (app) await app.close();
  app = null;
  closeDb();
});

describe("#812 GitHub release webhook prerelease recording", () => {
  it.each([
    ["published", "v1.1.0-rc.1", "1.1.0-rc.1", true, "rc notes", null],
    ["released", "v1.2.0-beta", "1.2.0-beta", false, null, "Beta name"],
    ["prereleased", "v1.1.0-rc.1", "1.1.0-rc.1", true, "pre notes", null],
    ["prereleased", "v0.1.0-beta", "0.1.0-beta", false, "b notes", null],
    ["published", "v2.0.0-alpha.3", "2.0.0-alpha.3", false, "a notes", null],
    ["created", "v1.2.0-rc.1", "1.2.0-rc.1", false, "c notes", null],
    ["published", "v1.1.0-RC1+build.5", "1.1.0-RC1", true, "build notes", null],
  ] as const)(
    "records action=%s tag=%s as %s (flag=%s) inertly with zero durable effects",
    async (action, tagName, expectedVersion, flag, body, name) => {
      seedBaselineWithEffectTargets();
      const sseSpy = vi.spyOn(sseBroadcaster, "publish");
      const before = effectSnapshot();

      const res = await postGitHubRelease({ action, tagName, prerelease: flag, body, name });
      expect(res.statusCode).toBe(200);
      const json = res.json<{
        status: string;
        release: { version: string; prerelease: boolean; detectedBy: string; releaseNotes: string | null };
      }>();
      expect(json.status).toBe("recorded");
      expect(json.release.version).toBe(expectedVersion);
      expect(json.release.prerelease).toBe(true);
      expect(json.release.detectedBy).toBe("github_release_webhook");
      expect(json.release.releaseNotes).toBe(body ?? name);

      expect(releaseRows().map((r) => r.version).sort()).toEqual(["1.0.0", expectedVersion].sort());
      expect(releaseRepo.findByHabitatAndVersion(habitatId, expectedVersion.replace(/-.*$/, ""))).toBeNull();
      expect(effectSnapshot()).toEqual(before);
      expect(sseSpy.mock.calls.filter(([, ev]) => ev.type === "triage.finding_updated")).toHaveLength(0);
    },
  );

  it("non-draft created for final 1.1.0 records and runs effects once; repeated published returns same row", async () => {
    const { findingId } = seedBaselineWithEffectTargets();
    const firstRes = await postGitHubRelease({ action: "created", tagName: "v1.1.0", body: "final notes" });
    expect(firstRes.statusCode).toBe(200);
    const first = firstRes.json<{ status: string; release: { id: string; prerelease: boolean; releaseType: string } }>();
    expect(first.status).toBe("recorded");
    expect(first.release.prerelease).toBe(false);
    expect(first.release.releaseType).toBe("minor");
    expect(findingTriageRepo.getById(findingId)!.status).toBe("in_progress");
    const afterFirst = effectSnapshot();
    expect(afterFirst.epochs).toBe(1);
    expect(afterFirst.projections).toBe(5);
    expect(afterFirst.retroPulses).toBe(1);
    expect(afterFirst.inbox).toBe(1);
    expect(afterFirst.notificationEvents).toBeGreaterThanOrEqual(2);

    const secondRes = await postGitHubRelease({ action: "published", tagName: "v1.1.0", body: "changed" });
    expect(secondRes.statusCode).toBe(200);
    const second = secondRes.json<{ status: string; release: { id: string; prerelease: boolean; releaseNotes: string } }>();
    expect(second.status).toBe("recorded");
    expect(second.release.id).toBe(first.release.id);
    expect(second.release.prerelease).toBe(false);
    expect(second.release.releaseNotes).toBe("final notes");
    expect(releaseRows().map((r) => r.version).sort()).toEqual(["1.0.0", "1.1.0"]);
    expect(effectSnapshot()).toEqual(afterFirst);
  });

  it("repeated created then published for prerelease keeps one row and zero effects", async () => {
    seedBaselineWithEffectTargets();
    const before = effectSnapshot();
    const first = (await postGitHubRelease({ action: "created", tagName: "v1.2.0-rc.1", prerelease: true })).json<{
      status: string;
      release: { id: string; version: string; prerelease: boolean };
    }>();
    const second = (await postGitHubRelease({ action: "published", tagName: "v1.2.0-rc.1", prerelease: true })).json<{
      status: string;
      release: { id: string; version: string; prerelease: boolean };
    }>();
    expect(first.status).toBe("recorded");
    expect(second.status).toBe("recorded");
    expect(second.release.id).toBe(first.release.id);
    expect(second.release.prerelease).toBe(true);
    expect(releaseRows().map((r) => r.version).sort()).toEqual(["1.0.0", "1.2.0-rc.1"]);
    expect(effectSnapshot()).toEqual(before);
  });

  it.each([
    ["created", "v1.2.0", true, false],
    ["published", "v1.2.0", true, false],
    ["prereleased", "v1.2.0-rc.1", true, true],
    ["created", "v1.2.0-rc.1", true, true],
    ["edited", "v1.1.0-rc.1", false, true],
    ["deleted", "v1.1.0-rc.1", false, true],
    ["unpublished", "v1.1.0-rc.1", false, true],
    ["published", "v2.0.0", false, true],
  ] as const)(
    "ignores action=%s tag=%s draft=%s flag=%s and leaves existing rows untouched",
    async (action, tagName, draft, prerelease) => {
      seedBaselineWithEffectTargets();
      await postGitHubRelease({ action: "created", tagName: "v1.1.0-rc.1", prerelease: true });
      const rowsBefore = releaseRows().map((r) => ({ id: r.id, version: r.version, notes: r.releaseNotes }));
      const before = effectSnapshot();

      const res = await postGitHubRelease({ action, tagName, draft, prerelease, body: "should-not-write" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: "ignored" });
      expect(releaseRows().map((r) => ({ id: r.id, version: r.version, notes: r.releaseNotes }))).toEqual(rowsBefore);
      expect(effectSnapshot()).toEqual(before);
    },
  );

  it("clean tag v2.0.0 control with prerelease=false records final and runs effects", async () => {
    seedBaselineWithEffectTargets();
    const res = await postGitHubRelease({ action: "published", tagName: "v2.0.0", prerelease: false });
    expect(res.statusCode).toBe(200);
    const json = res.json<{ status: string; release: { version: string; prerelease: boolean; releaseType: string } }>();
    expect(json.status).toBe("recorded");
    expect(json.release.version).toBe("2.0.0");
    expect(json.release.prerelease).toBe(false);
    expect(json.release.releaseType).toBe("major");
    expect(effectSnapshot().epochs).toBe(1);
    expect(effectSnapshot().retroPulses).toBe(1);
  });

  it("no final baseline: prereleased and CI suffixed branch ignore with 200; final webhook still returns 400", async () => {
    const preGh = await postGitHubRelease({ action: "prereleased", tagName: "v1.0.0-rc.1", prerelease: true });
    expect(preGh.statusCode).toBe(200);
    expect(preGh.json()).toEqual({ status: "ignored" });

    const preCi = await postWorkflowRun("v1.0.0-rc.1");
    expect(preCi.statusCode).toBe(200);
    expect(preCi.json()).toEqual({ status: "ignored" });
    expect(releaseRows()).toHaveLength(0);

    const finalGh = await postGitHubRelease({ action: "published", tagName: "v1.0.0", prerelease: false });
    expect(finalGh.statusCode).toBe(400);
    expect(finalGh.json<{ error: string }>().error).toMatch(/explicit type/i);
    expect(releaseRows()).toHaveLength(0);
  });
});

describe("#812 real release-workflow route prerelease recording", () => {
  it("records suffixed branch inertly with prerelease:true; final control reconciles; unapproved repo writes nothing", async () => {
    const { findingId } = seedBaselineWithEffectTargets();
    const before = effectSnapshot();

    const refused = await postWorkflowRun("v1.1.0-rc.1", { repoId: UNAPPROVED_REPO_ID });
    expect(refused.statusCode).toBe(200);
    expect(refused.json()).toEqual({ status: "repo_not_allowed" });
    expect(releaseRows().map((r) => r.version)).toEqual(["1.0.0"]);
    expect(effectSnapshot()).toEqual(before);

    const pre = await postWorkflowRun("v1.1.0-rc.1");
    expect(pre.statusCode).toBe(200);
    expect(pre.json()).toEqual({ status: "recorded", prerelease: true });
    expect(releaseRepo.findByHabitatAndVersion(habitatId, "1.1.0-rc.1")?.detectedBy).toBe("cicd_pipeline");
    expect(releaseRepo.findByHabitatAndVersion(habitatId, "1.1.0")).toBeNull();
    expect(effectSnapshot()).toEqual(before);

    const fin = await postWorkflowRun("v1.1.0");
    expect(fin.statusCode).toBe(200);
    expect(fin.json()).toEqual({ status: "recorded", prerelease: false });
    expect(releaseRepo.findByHabitatAndVersion(habitatId, "1.1.0")?.detectedBy).toBe("cicd_pipeline");
    expect(findingTriageRepo.getById(findingId)!.status).toBe("in_progress");
    const afterFinal = effectSnapshot();
    expect(afterFinal.epochs).toBe(1);
    expect(afterFinal.projections).toBe(5);
    expect(afterFinal.retroPulses).toBe(1);
    expect(afterFinal.inbox).toBe(1);
  });
});
