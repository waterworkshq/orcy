/**
 * #808 — typed doors record a prerelease as itself (`prerelease: true`, exact
 * suffix preserved, zero release effects) while every reader of what has
 * shipped ignores record-only prereleases, and the two automatic doors keep
 * skipping prereleases until #812.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { validatorCompiler, serializerCompiler } from "fastify-type-provider-zod";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { closeDb, getDb, initDb, initTestDb } from "../db/index.js";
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
import * as taskRepo from "../repositories/task.js";
import * as findingTriageRepo from "../repositories/findingTriage.js";
import * as releaseRepo from "../repositories/release.js";
import * as ruleRepo from "../repositories/automationRule.js";
import * as releaseTriggerService from "../services/releaseTriggerService.js";
import { bootstrapReleaseWithEpoch } from "../services/releaseReconciliationService.js";
import { rebuildCache } from "../services/habitatSecretCache.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import { triageRoutes } from "../routes/triage.js";
import { roadmapRoutes } from "../routes/roadmap.js";
import { codeReviewWebhookRoutes } from "../routes/codeReviewWebhooks.js";
import { ciCdWebhookRoutes } from "../routes/ciCdWebhooks.js";
import { registerErrorHandler } from "../errors/plugin.js";
import {
  getAvailableTasksForAgent,
  isReleaseGateSatisfiedForTask,
} from "../repositories/taskQueries.js";
import { TEST_ONLY_SKIP_IN_TX_AUTHORITY } from "../services/findingTriageLifecycle.js";
import type { ReleaseType } from "@orcy/shared";

const ACTOR = { type: "human" as const, id: "user-1", authority: TEST_ONLY_SKIP_IN_TX_AUTHORITY };
const WEBHOOK_SECRET = "test-webhook-secret-for-808";

let habitatId: string;
let columnId: string;
let app: FastifyInstance | null = null;

function makeJwt(): string {
  return jwt.sign(
    { sub: "user-1", username: "test", role: "admin" },
    "dev-secret-change-in-production",
    { issuer: "orcy" },
  );
}

async function buildApp(): Promise<FastifyInstance> {
  const server = Fastify({ logger: false });
  server.setValidatorCompiler(validatorCompiler);
  server.setSerializerCompiler(serializerCompiler);
  await registerErrorHandler(server);
  await server.register(
    async (f) => {
      await f.register(codeReviewWebhookRoutes);
      await f.register(ciCdWebhookRoutes);
      await f.register(triageRoutes);
      await f.register(roadmapRoutes);
    },
    { prefix: "/api" },
  );
  await server.ready();
  return server;
}

function rowsFor(hid = habitatId) {
  return getDb().select().from(releasesTable).where(eq(releasesTable.habitatId, hid)).all();
}

function epochFor(releaseId: string) {
  return getDb()
    .select()
    .from(releaseActivationEpochs)
    .where(eq(releaseActivationEpochs.releaseId, releaseId))
    .get();
}

function projectionsFor(releaseId: string) {
  return getDb()
    .select()
    .from(releaseProjectionDeliveries)
    .where(eq(releaseProjectionDeliveries.releaseId, releaseId))
    .all();
}

/** Effect and domain-state fingerprint (excludes the Release row itself) — record-only must leave it unchanged. */
function stateSnapshot() {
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

function expectZeroNumericCounts(res: releaseTriggerService.DetectAndActivateResult) {
  expect(res.promotedCount).toBe(0);
  expect(res.createdMissionCount).toBe(0);
  expect(res.skippedCount).toBe(0);
  expect(res.erroredCount).toBe(0);
  expect(res.missedDeadlineCount).toBe(0);
  expect(res.cappedCount).toBe(0);
  expect(res.incompleteProjections).toEqual([]);
}

function mkMission(
  title: string,
  gate: {
    releaseGateType?: ReleaseType;
    releaseGateVersion?: string;
    releaseDeadlineType?: ReleaseType;
  } = {},
): ReturnType<typeof missionRepo.createMission> {
  return missionRepo.createMission({
    habitatId,
    columnId,
    title,
    createdBy: "user-1",
    releaseGateType: gate.releaseGateType ?? null,
    releaseGateVersion: gate.releaseGateVersion ?? null,
    ...(gate.releaseDeadlineType ? { releaseDeadlineType: gate.releaseDeadlineType } : {}),
  });
}

function postTrigger(payload: Record<string, unknown>) {
  return app!.inject({
    method: "POST",
    url: "/api/triage/release-trigger",
    headers: { authorization: `Bearer ${makeJwt()}` },
    payload,
  });
}

function seedGatedMissionWithFinding(
  title: string,
  gate: { releaseGateType?: ReleaseType | null; releaseGateVersion?: string | null } = {
    releaseGateType: "minor",
  },
): { missionId: string; findingId: string } {
  const mission = missionRepo.createMission({
    habitatId,
    columnId,
    title,
    createdBy: "triage-agent",
    releaseGateType: gate.releaseGateType ?? null,
    releaseGateVersion: gate.releaseGateVersion ?? null,
  });
  const pulse = pulseRepo.createPulse({
    habitatId,
    missionId: mission.id,
    scope: "mission",
    fromType: "agent",
    fromId: "agent-1",
    signalType: "finding",
    subject: `${title} #1`,
    body: "",
    metadata: { findingKind: "bug", severity: "minor", blocksCurrentWork: false },
  });
  const t = findingTriageRepo.createForPulse(pulse);
  findingTriageRepo.transitionStatus(t.id, "triaged", ACTOR);
  findingTriageRepo.setTriageMissionId(t.id, mission.id);
  return { missionId: mission.id, findingId: t.id };
}

function seedReleaseRow(hid: string, version: string, releaseType: ReleaseType, detectedAt?: string) {
  const r = releaseRepo.create({ habitatId: hid, version, releaseType, detectedBy: "api" });
  if (detectedAt) setDetectedAt(r.id, detectedAt);
  return releaseRepo.getById(r.id)!;
}

function seedShippedRule() {
  return ruleRepo.createAutomationRule({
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
}

function setDetectedAt(releaseId: string, iso: string) {
  getDb().update(releasesTable).set({ detectedAt: iso }).where(eq(releasesTable.id, releaseId)).run();
}

function signPayload(raw: string): string {
  return `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("hex")}`;
}

async function fetchRoadmap(hid = habitatId, summary = false) {
  const res = await app!.inject({
    method: "GET",
    url: `/api/habitats/${hid}/roadmap${summary ? "?summary=true" : ""}`,
    headers: { authorization: `Bearer ${makeJwt()}` },
  });
  expect(res.statusCode).toBe(200);
  return res.json<{
    nextInLine: string[];
    recentReleases: Array<Record<string, unknown>>;
  }>();
}

beforeEach(async () => {
  await initTestDb();
  const h = habitatRepo.createHabitat({ name: "808 Habitat" });
  habitatId = h.id;
  habitatRepo.updateHabitat(habitatId, {
    releaseSettings: {
      autoPromote: true,
      releaseWorkflowName: "release",
      requireVersionTag: true,
      maxPromotionsPerRelease: null,
    },
  });
  columnId = columnRepo.createColumn({
    habitatId,
    name: "Todo",
    order: 0,
    requiresClaim: false,
  }).id;
  getDb()
    .update(habitats)
    .set({
      codeReviewSettings: {
        autoApproveOnMerge: false,
        githubSecret: WEBHOOK_SECRET,
        gitlabSecret: null,
        taskPattern: "",
        githubRepositories: [{ id: "12345", fullName: "example/repo" }],
      },
      ciCdSettings: { githubSecret: WEBHOOK_SECRET, taskPattern: "" },
    })
    .where(eq(habitats.id, habitatId))
    .run();
  rebuildCache();
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (app) await app.close();
  app = null;
  closeDb();
});

describe("#808 typed-door prerelease recording and classification (AC1–AC14, AC20, AC21)", () => {
  const taxonomy: Array<[string, string]> = [
    ["v1.0.0-alpha.1", "1.0.0-alpha.1"],
    ["1.0.0-beta", "1.0.0-beta"],
    ["1.0.0-rc.1", "1.0.0-rc.1"],
    ["1.0.0-RC1", "1.0.0-RC1"],
    ["1.0.0-preview", "1.0.0-preview"],
    ["1.0.0-snapshot", "1.0.0-snapshot"],
    ["1.0.0-nightly.20261214", "1.0.0-nightly.20261214"],
    ["1.0.0-hotfix.1", "1.0.0-hotfix.1"],
  ];

  it.each(taxonomy)(
    "AC1 suffix taxonomy: %s records as %s with prerelease:true and zero effects",
    async (input, expected) => {
      const before = stateSnapshot();
      const res = await releaseTriggerService.detectAndActivate(habitatId, input, {
        releaseType: "patch",
        detectedBy: "cli",
      });
      expect(res.release.version).toBe(expected);
      expect(res.release.prerelease).toBe(true);
      expect(res.release.metadata.classificationMethod).toBe("caller");
      expectZeroNumericCounts(res);
      const rows = rowsFor();
      expect(rows).toHaveLength(1);
      expect(rows[0].version).toBe(expected);
      expect(releaseRepo.findByHabitatAndVersion(habitatId, "1.0.0")).toBeNull();
      expect(stateSnapshot()).toEqual(before);
    },
  );

  it("AC2 build metadata and invalid input via HTTP: build dropped, suffix kept, invalid 400 writes nothing", async () => {
    seedReleaseRow(habitatId, "0.9.0", "patch");
    app = await buildApp();
    const auth = { authorization: `Bearer ${makeJwt()}` };

    const finalRes = await postTrigger({ habitatId, version: "1.0.0+build.5" });
    expect(finalRes.statusCode).toBe(200);
    const finalBody = finalRes.json<releaseTriggerService.DetectAndActivateResult>();
    expect(finalBody.release.version).toBe("1.0.0");
    expect(finalBody.release.releaseType).toBe("major");
    expect(epochFor(finalBody.release.id)).toBeDefined();
    expect(projectionsFor(finalBody.release.id)).toHaveLength(5);

    const beforeRc = stateSnapshot();
    const rcRes = await postTrigger({ habitatId, version: "1.0.0-rc.1+build.5" });
    expect(rcRes.statusCode).toBe(200);
    const rcBody = rcRes.json<releaseTriggerService.DetectAndActivateResult>();
    expect(rcBody.release.version).toBe("1.0.0-rc.1");
    expect(rcBody.release.prerelease).toBe(true);
    expect(finalBody.release.prerelease).toBe(false);
    expectZeroNumericCounts(rcBody);
    expect(stateSnapshot()).toEqual(beforeRc);
    expect(epochFor(rcBody.release.id)).toBeUndefined();
    expect(projectionsFor(rcBody.release.id)).toHaveLength(0);

    for (const bad of ["1.0.0-alpha_1", "01.0.0-rc.1"]) {
      const badRes = await postTrigger({ habitatId, version: bad, releaseType: "patch" });
      expect(badRes.statusCode).toBe(400);
      expect(badRes.payload).toContain("Invalid version");
    }
    expect(stateSnapshot()).toEqual(beforeRc);
    expect(rowsFor().map((r) => r.version).sort()).toEqual(["0.9.0", "1.0.0", "1.0.0-rc.1"]);
  });

  it("AC3–AC5 & AC21: prerelease writes one row with zero effects, replays first-writer inertly, final then acts once", async () => {
    seedReleaseRow(habitatId, "1.0.0", "minor");
    const seeds = [
      seedGatedMissionWithFinding("M1"),
      seedGatedMissionWithFinding("M2"),
      seedGatedMissionWithFinding("M3"),
    ];
    mkMission("Deadline mission", { releaseDeadlineType: "minor" });
    seedShippedRule();

    const sseSpy = vi.spyOn(sseBroadcaster, "publish");
    const before = stateSnapshot();

    const first = await releaseTriggerService.detectAndActivate(habitatId, "1.1.0-rc.1", {
      releaseNotes: "first notes",
      detectedBy: "cli",
    });
    expect(first.release.version).toBe("1.1.0-rc.1");
    expect(first.release.prerelease).toBe(true);
    expect(first.release.releaseType).toBe("minor");
    expect(first.release.metadata.classificationMethod).toBe("self");
    expectZeroNumericCounts(first);
    expect(stateSnapshot()).toEqual(before);
    expect(rowsFor()).toHaveLength(2); // 1.0.0 baseline + 1.1.0-rc.1 only
    expect(releaseRepo.findByHabitatAndVersion(habitatId, "1.1.0")).toBeNull();

    const replay = await releaseTriggerService.detectAndActivate(habitatId, "1.1.0-rc.1", {
      releaseType: "major",
      releaseNotes: "overwrite attempt",
      detectedBy: "api",
    });
    expect(replay.release.id).toBe(first.release.id);
    expect(replay.release.releaseType).toBe("minor");
    expect(replay.release.detectedBy).toBe("cli");
    expect(replay.release.releaseNotes).toBe("first notes");
    expect(replay.release.prerelease).toBe(true);
    expectZeroNumericCounts(replay);
    expect(stateSnapshot()).toEqual(before);
    expect(sseSpy.mock.calls.filter(([, ev]) => ev.type === "triage.finding_updated")).toHaveLength(0);

    // Healthy final control: the real 1.1.0 (same triple as rc.1) classifies against 1.0.0
    // and runs the complete activation + notification + retro + inbox pipeline once.
    const fin = await releaseTriggerService.detectAndActivate(habitatId, "1.1.0", {
      detectedBy: "api",
    });
    expect(fin.release.version).toBe("1.1.0");
    expect(fin.release.prerelease).toBe(false);
    expect(fin.release.releaseType).toBe("minor");
    expect(fin.incompleteProjections).toEqual([]);
    expect(epochFor(fin.release.id)).toBeDefined();
    expect(projectionsFor(fin.release.id)).toHaveLength(5);
    expect(projectionsFor(fin.release.id).every((p) => p.state === "completed")).toBe(true);
    const groups = getDb()
      .select()
      .from(releaseActivationEpochGroups)
      .where(eq(releaseActivationEpochGroups.releaseId, fin.release.id))
      .all();
    expect(groups.map((g) => g.missionId).sort()).toEqual(seeds.map((s) => s.missionId).sort());
    expect(fin.missedDeadlineCount).toBe(1);
    expect(
      sseSpy.mock.calls.filter(([, ev]) => ev.type === "triage.finding_updated").length,
    ).toBeGreaterThan(0);
    const afterFinal = stateSnapshot();
    expect(afterFinal.retroPulses).toBe(1);
    expect(afterFinal.inbox).toBe(1);
    expect(afterFinal.ruleRuns).toBeGreaterThanOrEqual(1);
    expect(afterFinal.notificationEvents).toBeGreaterThanOrEqual(2);

    // Replays of final and prerelease duplicate nothing.
    const finReplay = await releaseTriggerService.detectAndActivate(habitatId, "1.1.0", {
      detectedBy: "api",
    });
    expect(finReplay.release.id).toBe(fin.release.id);
    await releaseTriggerService.detectAndActivate(habitatId, "1.1.0-rc.1", { detectedBy: "cli" });
    expect(stateSnapshot()).toEqual(afterFinal);
    expect(rowsFor()).toHaveLength(3); // 1.0.0, 1.1.0-rc.1, 1.1.0
  });

  it("AC6 HTTP door returns 200, forces detectedBy 'api' over spoofed 'external', and keeps auth", async () => {
    seedReleaseRow(habitatId, "1.0.0", "minor");
    const before = stateSnapshot();
    app = await buildApp();

    const anon = await app.inject({
      method: "POST",
      url: "/api/triage/release-trigger",
      payload: { habitatId, version: "1.1.0-rc.1" },
    });
    expect(anon.statusCode).toBe(401);

    const res = await app.inject({
      method: "POST",
      url: "/api/triage/release-trigger",
      headers: { authorization: `Bearer ${makeJwt()}` },
      payload: { habitatId, version: "1.1.0-rc.1", detectedBy: "external" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<releaseTriggerService.DetectAndActivateResult>();
    expect(body.release.version).toBe("1.1.0-rc.1");
    expect(body.release.prerelease).toBe(true);
    expect(body.release.detectedBy).toBe("api");
    expectZeroNumericCounts(body);
    expect(releaseRepo.findByHabitatAndVersion(habitatId, "1.1.0-rc.1")!.detectedBy).toBe("api");
    expect(releaseRepo.findByHabitatAndVersion(habitatId, "1.1.0")).toBeNull();
    expect(stateSnapshot()).toEqual(before);
    expect(rowsFor()).toHaveLength(2);
  });

  it("AC8 rc.1/rc.2/final sequence after final 0.9.0 yields three distinct rows with inert rcs and one acting final", async () => {
    await releaseTriggerService.detectAndActivate(habitatId, "0.9.0", {
      releaseType: "minor",
      detectedBy: "cli",
    });
    const seeded = seedGatedMissionWithFinding("gated-on-minor", { releaseGateType: "minor" });
    const pulsesBefore = stateSnapshot().pulses;
    const inboxBefore = stateSnapshot().inbox;

    const rc1 = await releaseTriggerService.detectAndActivate(habitatId, "1.0.0-rc.1", {
      detectedBy: "cli",
    });
    const rc2 = await releaseTriggerService.detectAndActivate(habitatId, "1.0.0-rc.2", {
      detectedBy: "cli",
    });
    for (const r of [rc1, rc2]) {
      expect(r.release.releaseType).toBe("major");
      expect(r.release.metadata.classificationMethod).toBe("self");
      expect(r.release.prerelease).toBe(true);
      expectZeroNumericCounts(r);
    }
    expect(rc1.release.id).not.toBe(rc2.release.id);
    expect(stateSnapshot().pulses).toBe(pulsesBefore);
    expect(stateSnapshot().inbox).toBe(inboxBefore);

    const fin = await releaseTriggerService.detectAndActivate(habitatId, "1.0.0", {
      detectedBy: "cli",
    });
    expect(fin.release.releaseType).toBe("major");
    expect(fin.release.prerelease).toBe(false);
    expect(fin.release.id).not.toBe(rc1.release.id);
    expect(fin.release.id).not.toBe(rc2.release.id);
    expect(epochFor(fin.release.id)).toBeDefined();
    expect(projectionsFor(fin.release.id)).toHaveLength(5);
    expect(stateSnapshot().retroPulses).toBe(2); // 0.9.0 + 1.0.0
    expect(stateSnapshot().inbox).toBe(2);
    expect(findingTriageRepo.getById(seeded.findingId)!.status).toBe("in_progress");

    const versions = rowsFor()
      .map((r) => r.version)
      .sort();
    expect(versions).toEqual(["0.9.0", "1.0.0", "1.0.0-rc.1", "1.0.0-rc.2"]);
    await releaseTriggerService.detectAndActivate(habitatId, "1.0.0-rc.1", { detectedBy: "cli" });
    await releaseTriggerService.detectAndActivate(habitatId, "1.0.0", { detectedBy: "cli" });
    expect(rowsFor()).toHaveLength(4);
    expect(stateSnapshot().retroPulses).toBe(2);
    expect(stateSnapshot().inbox).toBe(2);
  });

  it("AC9 caller releaseType wins for prerelease over major triple diff and stays record-only", async () => {
    seedReleaseRow(habitatId, "0.9.0", "minor");
    const res = await releaseTriggerService.detectAndActivate(habitatId, "1.0.0-rc.1", {
      releaseType: "minor",
      detectedBy: "api",
    });
    expect(res.release.releaseType).toBe("minor");
    expect(res.release.metadata.classificationMethod).toBe("caller");
    expect(res.release.prerelease).toBe(true);
    expect(epochFor(res.release.id)).toBeUndefined();
    expect(projectionsFor(res.release.id)).toHaveLength(0);
  });

  it("AC10 differing-final baseline: rc.2 and patch-prerelease ignore rc.1 and diff from final 0.9.0", async () => {
    seedReleaseRow(habitatId, "0.9.0", "patch", "2026-12-01T00:00:00.000Z");
    const rc1 = await releaseTriggerService.detectAndActivate(habitatId, "1.0.0-rc.1", {
      detectedBy: "api",
    });
    expect(rc1.release.releaseType).toBe("major");

    const rc2 = await releaseTriggerService.detectAndActivate(habitatId, "1.0.0-rc.2", {
      detectedBy: "api",
    });
    expect(rc2.release.releaseType).toBe("major");
    expect(rc2.release.metadata.classificationMethod).toBe("self");
    expect(rc2.release.prerelease).toBe(true);

    // Non-throwing baseline discriminator: vs final 0.9.0 major differs (major);
    // vs prerelease 1.0.0-rc.1's triple 1.0.0 only patch differs (patch).
    const patchRc = await releaseTriggerService.detectAndActivate(habitatId, "1.0.1-rc.1", {
      detectedBy: "api",
    });
    expect(patchRc.release.releaseType).toBe("major");
    expect(epochFor(patchRc.release.id)).toBeUndefined();
  });

  it("AC11 same-triple final fallback: untyped 1.0.0-rc.1 inherits stored patch from only final 1.0.0", async () => {
    const seededFinal = seedReleaseRow(habitatId, "1.0.0", "patch");
    const res = await releaseTriggerService.detectAndActivate(habitatId, "1.0.0-rc.1", {
      detectedBy: "cli",
    });
    expect(res.release.version).toBe("1.0.0-rc.1");
    expect(res.release.id).not.toBe(seededFinal.id);
    expect(res.release.prerelease).toBe(true);
    expect(res.release.releaseType).toBe("patch");
    expect(res.release.metadata.classificationMethod).toBe("self");
    expect(res.release.prerelease).toBe(true);
    expect(res.release.version).toBe("1.0.0-rc.1");
    expectZeroNumericCounts(res);
    expect(epochFor(res.release.id)).toBeUndefined();
  });

  it("AC12 one baseline for both kinds: inherits final 1.0.0 stored type for same triple, diffs 1.0.0 for minor", async () => {
    seedReleaseRow(habitatId, "0.9.0", "major", "2026-12-01T00:00:00.000Z");
    seedReleaseRow(habitatId, "1.0.0", "patch", "2026-12-02T00:00:00.000Z");
    const sameTriple = await releaseTriggerService.detectAndActivate(habitatId, "1.0.0-rc.1", {
      detectedBy: "api",
    });
    expect(sameTriple.release.version).toBe("1.0.0-rc.1");
    expect(sameTriple.release.prerelease).toBe(true);
    expect(sameTriple.release.releaseType).toBe("patch");
    const minorRc = await releaseTriggerService.detectAndActivate(habitatId, "1.1.0-rc.1", {
      detectedBy: "api",
    });
    expect(minorRc.release.version).toBe("1.1.0-rc.1");
    expect(minorRc.release.prerelease).toBe(true);
    expect(minorRc.release.releaseType).toBe("minor");
    expect(minorRc.release.metadata.classificationMethod).toBe("self");
    // A later 1.1.1-rc.1 still diffs from final 1.0.0 (minor), never from 1.1.0-rc.1 (which would give patch).
    const afterRc = await releaseTriggerService.detectAndActivate(habitatId, "1.1.1-rc.1", {
      detectedBy: "api",
    });
    expect(afterRc.release.releaseType).toBe("minor");
  });

  it("AC13 prerelease-first HTTP door: 400 explicit type without baseline, then inert record, final still 400", async () => {
    app = await buildApp();
    const auth = { authorization: `Bearer ${makeJwt()}` };

    const first = await postTrigger({ habitatId, version: "1.0.0-rc.1" });
    expect(first.statusCode).toBe(400);
    expect(first.payload).toContain("explicit type");
    expect(rowsFor()).toHaveLength(0);

    const typed = await postTrigger({ habitatId, version: "1.0.0-rc.1", releaseType: "patch" });
    expect(typed.statusCode).toBe(200);
    const typedBody = typed.json<releaseTriggerService.DetectAndActivateResult>();
    expect(typedBody.release.version).toBe("1.0.0-rc.1");
    expect(typedBody.release.prerelease).toBe(true);
    expect(typedBody.release.releaseType).toBe("patch");
    expectZeroNumericCounts(typedBody);
    expect(epochFor(typedBody.release.id)).toBeUndefined();

    const finalNoType = await postTrigger({ habitatId, version: "1.0.0" });
    expect(finalNoType.statusCode).toBe(400);
    expect(finalNoType.payload).toContain("explicit type");
    expect(rowsFor()).toHaveLength(1);

    await expect(
      releaseTriggerService.detectAndActivate(habitatId, "2.0.0-rc.1", { detectedBy: "cli" }),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining("explicit type") });
    expect(rowsFor()).toHaveLength(1);
  });

  it("AC14 untyped final 1.0.0 classifies major from 0.9.0 beside 1.0.0-rc.1, separate row, runs normally", async () => {
    seedReleaseRow(habitatId, "0.9.0", "patch", "2026-12-01T00:00:00.000Z");
    const rc = await releaseTriggerService.detectAndActivate(habitatId, "1.0.0-rc.1", {
      detectedBy: "api",
    });
    expect(rc.release.version).toBe("1.0.0-rc.1");
    expect(rc.release.releaseType).toBe("major");
    expect(rc.release.prerelease).toBe(true);

    const fin = await releaseTriggerService.detectAndActivate(habitatId, "1.0.0", {
      detectedBy: "api",
    });
    expect(fin.release.releaseType).toBe("major");
    expect(fin.release.prerelease).toBe(false);
    expect(fin.release.version).toBe("1.0.0");
    expect(fin.release.id).not.toBe(rc.release.id);
    expect(epochFor(fin.release.id)).toBeDefined();
    expect(epochFor(rc.release.id)).toBeUndefined();
    expect(projectionsFor(fin.release.id)).toHaveLength(5);
  });

  it("AC20 pre-cutover epoch-less final 0.5.0 replays legacy inertly and stays baseline and shipped input", async () => {
    const legacy = seedReleaseRow(habitatId, "0.5.0", "patch");
    const m = mkMission("pin 0.5", { releaseGateVersion: "0.5" });
    const task = taskRepo.createTask({ missionId: m.id, title: "t", createdBy: "user-1" });
    expect(isReleaseGateSatisfiedForTask(task.id)).toBe(true);
    expect(
      getAvailableTasksForAgent(habitatId, "backend", { status: "pending" }).map((t) => t.id),
    ).toContain(task.id);

    const before = stateSnapshot();
    const replay = await releaseTriggerService.detectAndActivate(habitatId, "v0.5.0", {
      releaseType: "major",
      detectedBy: "api",
    });
    expect(replay.release.id).toBe(legacy.id);
    expect(replay.release.releaseType).toBe("patch");
    expectZeroNumericCounts(replay);
    expect(epochFor(legacy.id)).toBeUndefined();
    expect(stateSnapshot()).toEqual(before);
    expect(rowsFor()).toHaveLength(1);

    // Legacy final remains a classification baseline for a prerelease (which stays its own row).
    const rc = await releaseTriggerService.detectAndActivate(habitatId, "0.5.0-rc.1", {
      detectedBy: "api",
    });
    expect(rc.release.version).toBe("0.5.0-rc.1");
    expect(rc.release.prerelease).toBe(true);
    expect(replay.release.prerelease).toBe(false);
    expect(legacy.prerelease).toBe(false);
    expect(rc.release.releaseType).toBe("patch");
    expect(rc.release.prerelease).toBe(true);

    // And appears in recorded history marked as final via the real route.
    app = await buildApp();
    const body = await fetchRoadmap();
    expect(body.recentReleases.find((r) => r.version === "0.5.0")?.prerelease).toBe(false);
  });

  it("Shipped rule epoch arm: only an epoch-bearing prerelease counts as shipped, epoch-less ones never do", async () => {
    const rc1 = seedReleaseRow(habitatId, "1.2.0-rc.1", "minor");
    seedReleaseRow(habitatId, "1.2.0-rc.2", "minor");
    getDb()
      .insert(releaseActivationEpochs)
      .values({
        id: "epoch-rc1",
        releaseId: rc1.id,
        habitatId,
        frozenCap: null,
        autoPromoteEnabled: 1,
        eligibilityDigest: "digest-rc1",
        createdAt: new Date().toISOString(),
      })
      .run();

    const mkTask = (title: string, pin: string) => {
      const m = missionRepo.createMission({
        habitatId,
        columnId,
        title,
        createdBy: "user-1",
        releaseGateVersion: pin,
      });
      return {
        missionId: m.id,
        taskId: taskRepo.createTask({ missionId: m.id, title: `${title}-t`, createdBy: "user-1" }).id,
      };
    };
    const tEpoch = mkTask("epoch-rc", "1.2.0-rc.1");
    const tInert = mkTask("inert-rc", "1.2.0-rc.2");

    expect(isReleaseGateSatisfiedForTask(tEpoch.taskId)).toBe(true);
    expect(isReleaseGateSatisfiedForTask(tInert.taskId)).toBe(false);
    const avail = getAvailableTasksForAgent(habitatId, "backend", { status: "pending" }).map(
      (t) => t.id,
    );
    expect(avail).toContain(tEpoch.taskId);
    expect(avail).not.toContain(tInert.taskId);

    app = await buildApp();
    const body = await fetchRoadmap();
    expect(body.nextInLine).toContain(tEpoch.missionId);
    expect(body.nextInLine).not.toContain(tInert.missionId);
  });
});

describe("#808 roadmap readers over record-only prereleases (AC17, AC18)", () => {
  it("AC17 GET /roadmap nextInLine excludes prerelease-satisfied type/prefix/exact-rc gates; finals admit controls", async () => {
    seedReleaseRow(habitatId, "1.1.0-rc.1", "minor");
    const mType = mkMission("type minor", { releaseGateType: "minor" });
    const mPrefix = mkMission("prefix 1.1", { releaseGateVersion: "1.1" });
    const mExactRc = mkMission("exact rc", { releaseGateVersion: "1.1.0-rc.1" });
    const mFinalPin = mkMission("final pin", { releaseGateVersion: "1.1.0" });
    const mPlain = missionRepo.createMission({
      habitatId,
      columnId,
      title: "ungated",
      createdBy: "user-1",
    });

    app = await buildApp();
    const beforeFull = await fetchRoadmap();
    const beforeSummary = await fetchRoadmap(habitatId, true);
    expect(beforeSummary.nextInLine).toEqual(beforeFull.nextInLine);
    expect(beforeFull.nextInLine).toContain(mPlain.id);
    for (const id of [mType.id, mPrefix.id, mExactRc.id, mFinalPin.id]) {
      expect(beforeFull.nextInLine).not.toContain(id);
    }

    // Final 1.1.0 ships through the typed HTTP door -> final-pin controls enter; exact-rc stays out.
    const fin = await app.inject({
      method: "POST",
      url: "/api/triage/release-trigger",
      headers: { authorization: `Bearer ${makeJwt()}` },
      payload: { habitatId, version: "1.1.0", releaseType: "minor" },
    });
    expect(fin.statusCode).toBe(200);
    expect(fin.json<{ release: { prerelease: boolean } }>().release.prerelease).toBe(false);

    const afterFull = await fetchRoadmap();
    for (const id of [mType.id, mPrefix.id, mFinalPin.id, mPlain.id]) {
      expect(afterFull.nextInLine).toContain(id);
    }
    expect(afterFull.nextInLine).not.toContain(mExactRc.id);
  });

  it("AC18 GET /roadmap recentReleases keeps 10 finals + marked newest-first prereleases bounded at 20 in full and summary", async () => {
    const t0 = Date.UTC(2026, 11, 1, 0, 0, 0);
    const at = (sec: number) => new Date(t0 + sec * 1000).toISOString();
    const finalVersions: string[] = [];
    for (let i = 0; i < 10; i++) {
      const v = `2.0.${i}`;
      finalVersions.push(v);
      seedReleaseRow(habitatId, v, "patch", at(i));
    }
    seedReleaseRow(habitatId, "2.1.0-rc.1", "minor", at(10));
    seedReleaseRow(habitatId, "2.1.0-rc.2", "minor", at(11));

    app = await buildApp();
    const full1 = await fetchRoadmap();
    const sum1 = await fetchRoadmap(habitatId, true);
    const expectedVersions1 = ["2.1.0-rc.2", "2.1.0-rc.1", ...finalVersions.toReversed()];
    expect(full1.recentReleases.map((r) => r.version)).toEqual(expectedVersions1);
    expect(sum1.recentReleases).toEqual(full1.recentReleases);
    expect(full1.recentReleases.map((r) => r.prerelease)).toEqual([
      true,
      true,
      ...Array(10).fill(false),
    ]);
    for (const entry of full1.recentReleases) {
      expect(Object.keys(entry).sort()).toEqual(["detectedAt", "prerelease", "releaseType", "version"]);
    }

    // 12 prereleases newer than all 10 finals: keep all 10 finals + 10 NEWEST prereleases = 20.
    for (let i = 1; i <= 10; i++) {
      seedReleaseRow(habitatId, `2.2.0-rc.${i}`, "minor", at(11 + i));
    }
    // Total prereleases now 12: 2.1.0-rc.1, 2.1.0-rc.2 (older) + 2.2.0-rc.1..10 (10 newest).
    const full2 = await fetchRoadmap();
    const sum2 = await fetchRoadmap(habitatId, true);
    const newest10Prereleases = Array.from({ length: 10 }, (_, k) => `2.2.0-rc.${10 - k}`);
    expect(full2.recentReleases).toHaveLength(20);
    expect(full2.recentReleases.map((r) => r.version)).toEqual([
      ...newest10Prereleases,
      ...finalVersions.toReversed(),
    ]);
    expect(sum2.recentReleases).toEqual(full2.recentReleases);
    expect(full2.recentReleases.filter((r) => r.prerelease === true)).toHaveLength(10);
    expect(full2.recentReleases.filter((r) => r.prerelease === false)).toHaveLength(10);
  });
});

describe("AC22: the two automatic doors record prereleases inertly (#812)", () => {
  it.each([
    ["published", false, "recorded"],
    ["released", false, "recorded"],
    ["unpublished", false, "ignored"],
    ["edited", false, "ignored"],
    ["created", false, "recorded"],
    ["prereleased", false, "recorded"],
    ["published", true, "recorded"],
  ] as Array<[string, boolean, "recorded" | "ignored"]>)(
    "GitHub release action=%s prereleaseFlag=%s on suffixed tag answers %s",
    async (action, prereleaseFlag, expectedStatus) => {
      seedReleaseRow(habitatId, "1.0.0", "minor");
      const before = stateSnapshot();
      app = await buildApp();
      const payload = {
        action,
        release: {
          tag_name: "v1.3.0-rc.1",
          name: "RC",
          body: "rc",
          html_url: "https://github.com/example/repo/releases/tag/v1.3.0-rc.1",
          draft: false,
          prerelease: prereleaseFlag,
        },
        repository: { full_name: "example/repo", id: 12345 },
      };
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        payload,
        headers: {
          "x-github-event": "release",
          "x-hub-signature-256": signPayload(JSON.stringify(payload)),
          "content-type": "application/json",
        },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ status: string; release?: { version: string; prerelease: boolean; detectedBy: string } }>();
      expect(body.status).toBe(expectedStatus);
      if (expectedStatus === "recorded") {
        expect(body.release?.prerelease).toBe(true);
        expect(body.release?.version).toBe("1.3.0-rc.1");
        expect(body.release?.detectedBy).toBe("github_release_webhook");
        expect(rowsFor().map((r) => r.version).sort()).toEqual(["1.0.0", "1.3.0-rc.1"]);
        expect(releaseRepo.findByHabitatAndVersion(habitatId, "1.3.0-rc.1")?.detectedBy).toBe(
          "github_release_webhook",
        );
      } else {
        expect(rowsFor().map((r) => r.version)).toEqual(["1.0.0"]);
      }
      expect(stateSnapshot()).toEqual(before);
    },
  );

  it("release-workflow run on a suffixed branch records inertly with prerelease:true; final control records", async () => {
    seedReleaseRow(habitatId, "1.0.0", "minor");
    const before = stateSnapshot();
    app = await buildApp();
    const makeRun = (branch: string) => ({
      action: "completed",
      workflow_run: {
        id: 99,
        name: "release",
        conclusion: "success",
        head_branch: branch,
        head_sha: "0123456789abcdef",
      },
      repository: { id: 12345, full_name: "example/repo" },
    });

    const prePayload = makeRun("v1.3.0-rc.1");
    const preRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github-ci",
      payload: prePayload,
      headers: {
        "x-github-event": "workflow_run",
        "x-hub-signature-256": signPayload(JSON.stringify(prePayload)),
        "content-type": "application/json",
      },
    });
    expect(preRes.statusCode).toBe(200);
    expect(preRes.json()).toEqual({ status: "recorded", prerelease: true });
    expect(rowsFor().map((r) => r.version).sort()).toEqual(["1.0.0", "1.3.0-rc.1"]);
    expect(releaseRepo.findByHabitatAndVersion(habitatId, "1.3.0-rc.1")?.detectedBy).toBe(
      "cicd_pipeline",
    );
    expect(stateSnapshot()).toEqual(before);

    // Positive harness control: a clean final tag on the exact same route IS recorded.
    const finPayload = makeRun("v1.3.0");
    const finRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github-ci",
      payload: finPayload,
      headers: {
        "x-github-event": "workflow_run",
        "x-hub-signature-256": signPayload(JSON.stringify(finPayload)),
        "content-type": "application/json",
      },
    });
    expect(finRes.statusCode).toBe(200);
    expect(finRes.json()).toMatchObject({ status: "recorded", prerelease: false });
    expect(rowsFor().map((r) => r.version).sort()).toEqual(["1.0.0", "1.3.0", "1.3.0-rc.1"]);
  });
});

describe("cross-driver prerelease record-only matrix (sql.js and better-sqlite3)", () => {
  let tmpDir: string | undefined;

  afterEach(() => {
    closeDb();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  });

  it.each(["sqljs", "better-sqlite3"] as const)(
    "driver %s: atomic rollback without type, record-only bootstrap, inheritance, shipped-only gates",
    async (driver) => {
      if (driver === "better-sqlite3") {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orcy-808-drv-"));
        await initDb(path.join(tmpDir, "orcy.db"));
        expect((getDb() as unknown as { session: object }).session.constructor.name).toBe("BetterSQLiteSession");
      } else {
        await initTestDb();
        expect((getDb() as unknown as { session: object }).session.constructor.name).toBe("SQLJsSession");
      }

      const h = habitatRepo.createHabitat({ name: `Drv ${driver}` });
      // 1. No explicit type and no final baseline -> throws inside tx and rolls back completely.
      await expect(
        releaseTriggerService.detectAndActivate(h.id, "1.0.0-rc.1", { detectedBy: "cli" }),
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(rowsFor(h.id)).toHaveLength(0);

      // 2. Same-triple inheritance from a final baseline: seed final 2.0.0 AFTER a 2.0.0-rc check?
      // Seed final 0.9.0 baseline row (epoch-less final row = final baseline per shipped/baseline rule).
      const base = releaseRepo.create({
        habitatId: h.id,
        version: "0.9.0",
        releaseType: "patch",
        detectedBy: "api",
      });
      getDb()
        .update(releasesTable)
        .set({ detectedAt: "2026-12-01T00:00:00.000Z" })
        .where(eq(releasesTable.id, base.id))
        .run();

      const rec = await releaseTriggerService.detectAndActivate(h.id, "v1.0.0-RC1", {
        releaseType: "minor",
        detectedBy: "api",
      });
      expect(rec.release.version).toBe("1.0.0-RC1");
      expect(rec.release.prerelease).toBe(true);
      expectZeroNumericCounts(rec);

      const inh = await releaseTriggerService.detectAndActivate(h.id, "0.9.0-rc.1", {
        detectedBy: "cli",
      });
      expect(inh.release.version).toBe("0.9.0-rc.1");
      expect(inh.release.releaseType).toBe("patch"); // inherited from 0.9.0 final's stored type
      expect(inh.release.prerelease).toBe(true);

      // Zero epochs / zero projections anywhere for these prereleases.
      expect(getDb().select().from(releaseActivationEpochs).all()).toHaveLength(0);
      expect(getDb().select().from(releaseProjectionDeliveries).all()).toHaveLength(0);

      // 3. Shipped-only gate sets on both drivers: prefix 0.9 gate is blocked by 0.9.0-rc.1 alone,
      // then satisfied by an epoch-less FINAL 0.9.1? (0.9.1 matches prefix 0.9 too — use exact final pin 1.0.0 vs 1.0.0-RC1?)
      const col = columnRepo.createColumn({
        habitatId: h.id,
        name: "Todo",
        order: 0,
        requiresClaim: false,
      }).id;
      const m = missionRepo.createMission({
        habitatId: h.id,
        columnId: col,
        title: "Prefix 1.0 gate",
        createdBy: "user-1",
        releaseGateVersion: "1.0",
      });
      const t = taskRepo.createTask({ missionId: m.id, title: "T", createdBy: "user-1" });
      // Only prerelease 1.0.0-RC1 matches 1.0 prefix if unfiltered -> must be blocked.
      expect(isReleaseGateSatisfiedForTask(t.id)).toBe(false);
      expect(
        getAvailableTasksForAgent(h.id, "backend", { status: "pending" }).map((x) => x.id),
      ).not.toContain(t.id);

      // An epoch-less FINAL 1.0.1 ships (seeded directly as a pre-cutover final row) -> prefix satisfied.
      releaseRepo.create({
        habitatId: h.id,
        version: "1.0.1",
        releaseType: "patch",
        detectedBy: "api",
      });
      expect(isReleaseGateSatisfiedForTask(t.id)).toBe(true);
      expect(
        getAvailableTasksForAgent(h.id, "backend", { status: "pending" }).map((x) => x.id),
      ).toContain(t.id);
    },
  );
});

describe("Stored version robustness and epoch-bearing prerelease replay (review findings)", () => {
  it("Non-semver stored versions never crash rowToRelease, roadmap route, or bootstrap replay", async () => {
    const a = releaseRepo.create({ habitatId, version: "0.24", releaseType: "minor", detectedBy: "api" });
    const b = releaseRepo.create({ habitatId, version: "custom-rc-tag", releaseType: "minor", detectedBy: "api" });
    const c = releaseRepo.create({ habitatId, version: "01.2.3", releaseType: "patch", detectedBy: "api" });

    expect(releaseRepo.getById(a.id)!.prerelease).toBe(false);
    expect(releaseRepo.getById(b.id)!.prerelease).toBe(true);
    expect(releaseRepo.getById(c.id)!.prerelease).toBe(false);
    expect(releaseRepo.isPrereleaseVersion("not semver")).toBe(false);
    expect(releaseRepo.isPrereleaseVersion("weird-tag!")).toBe(true);

    app = await buildApp();
    const body = await fetchRoadmap();
    const versions = body.recentReleases.map((r) => r.version);
    expect(versions).toEqual(expect.arrayContaining(["0.24", "custom-rc-tag", "01.2.3"]));
    expect(body.recentReleases.find((r) => r.version === "custom-rc-tag")!.prerelease).toBe(true);

    // Bootstrap replay on malformed stored rows inside the immediate tx must not throw.
    const leg = bootstrapReleaseWithEpoch(habitatId, "0.24", { releaseType: "patch", detectedBy: "api" });
    expect(leg.status).toBe("legacy");
    const rec = bootstrapReleaseWithEpoch(habitatId, "custom-rc-tag", { releaseType: "patch", detectedBy: "api" });
    expect(rec.status).toBe("recorded");
    expect(rec.release.prerelease).toBe(true);
    expect(epochFor(rec.release.id)).toBeUndefined();
    expect(projectionsFor(rec.release.id)).toHaveLength(0);
  });

  it("Epoch-less prerelease replays recorded; epoch-bearing prerelease replays loaded and gets projections", () => {
    const pre = releaseRepo.create({
      habitatId, version: "4.0.0-rc.1", releaseType: "minor", detectedBy: "api",
    });
    const b1 = bootstrapReleaseWithEpoch(habitatId, "4.0.0-rc.1", { detectedBy: "api" });
    expect(b1.status).toBe("recorded");
    expect(projectionsFor(pre.id)).toHaveLength(0);

    getDb()
      .insert(releaseActivationEpochs)
      .values({
        id: "epoch-4-rc1",
        releaseId: pre.id,
        habitatId,
        frozenCap: null,
        autoPromoteEnabled: 1,
        eligibilityDigest: "digest-4-rc1",
        createdAt: new Date().toISOString(),
      })
      .run();

    const b2 = bootstrapReleaseWithEpoch(habitatId, "4.0.0-rc.1", { detectedBy: "api" });
    expect(b2.status).toBe("loaded");
    expect("epoch" in b2 && b2.epoch.id).toBe("epoch-4-rc1");
    expect(projectionsFor(pre.id)).toHaveLength(5);
    expect(projectionsFor(pre.id).every((p) => p.state === "pending")).toBe(true);
  });
});
