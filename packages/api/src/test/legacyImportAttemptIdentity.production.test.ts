import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, initDb } from "../db/index.js";
import {
  habitats,
  importAttempts,
  missions,
  taskCreationAttempts,
  taskCreationEnvelopes,
  tasks,
} from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import {
  markImportAttemptPublishedWithClient,
  markImportAttemptPublishingWithClient,
  markImportAttemptRejectedWithClient,
} from "../repositories/importAttempts.js";
import { createHabitat } from "../services/habitatService.js";
import {
  adaptV2,
  legacyTimestampManifestId,
  type LegacyAttemptAuthority,
} from "../services/importManifest/legacyAdapter.js";
import {
  computeManifestDigest,
  computeManifestSummary,
  reserveImportAttempt,
} from "../services/importManifest/preflightImport.js";

const EXPORTED_AT = "2026-07-21T12:00:00.000Z";
const ACTOR = "legacy-import-admin";
const OTHER_ACTOR = "other-import-admin";
const authority = (id = ACTOR): LegacyAttemptAuthority => ({ type: "human", id });

let app: HttpRuntimeHandle;
let directory: string;

beforeEach(async () => {
  const root = process.env.ORCY_TEST_DISPOSABLE_ROOT ?? tmpdir();
  directory = mkdtempSync(join(root, "orcy-legacy-import-identity-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(EXPORTED_AT));
  await initDb(join(directory, "import.sqlite"));
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});

afterEach(async () => {
  await app.close();
  closeDb();
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

function token(actor = ACTOR): string {
  return jwt.sign({ sub: actor, username: actor, role: "admin" }, getJwtSecret(), {
    issuer: "orcy",
    noTimestamp: true,
  });
}

function sourceHabitat(name: string): string {
  return createHabitat({ name, defaultColumns: true }).habitat.id;
}

async function exportV2(habitatId: string, include?: string): Promise<Record<string, unknown>> {
  const response = await app.inject({
    method: "GET",
    url: `/api/habitats/${habitatId}/export${include === undefined ? "" : `?include=${include}`}`,
    headers: { authorization: `Bearer ${token()}` },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

async function importLegacy(
  payload: Record<string, unknown>,
  options: { target?: string; actor?: string } = {},
) {
  return app.inject({
    method: "POST",
    url: options.target ? `/api/habitats/${options.target}/import` : "/api/habitats/import",
    headers: { authorization: `Bearer ${token(options.actor)}` },
    payload,
  });
}

function durableCounts(): number[] {
  const db = getDb();
  return [
    db.select().from(habitats).all().length,
    db.select().from(importAttempts).all().length,
    db.select().from(taskCreationAttempts).all().length,
    db.select().from(taskCreationEnvelopes).all().length,
    db.select().from(missions).all().length,
    db.select().from(tasks).all().length,
  ];
}

function expectPublished(response: Awaited<ReturnType<typeof importLegacy>>): any {
  expect(response.statusCode, response.body).toBe(201);
  expect(response.json().outcome).toBe("published");
  return response.json();
}

function expectReplay(
  response: Awaited<ReturnType<typeof importLegacy>>,
  attemptId: string,
): any {
  expect(response.statusCode, response.body).toBe(200);
  const body = response.json();
  expect(body.outcome).toBe("already_exists");
  expect(body.attempt.id).toBe(attemptId);
  return body;
}

function expectConflict(
  response: Awaited<ReturnType<typeof importLegacy>>,
  before: number[],
): void {
  expect(response.statusCode, response.body).toBe(409);
  const body = response.json();
  expect(body.code).toBe("LEGACY_IMPORT_ATTEMPT_CONFLICT");
  expect(body).not.toHaveProperty("details.habitatId");
  expect(body).not.toHaveProperty("details.createdHabitatId");
  expect(durableCounts()).toEqual(before);
}

/** Writes the base row shape through the real reservation and CAS transitions. */
function seedBaseAttempt(
  raw: Record<string, unknown>,
  options: {
    mode: "new" | "replacement";
    targetHabitatId: string;
    createdHabitatId: string;
    state: "published" | "rejected";
    actor?: string;
  },
): string {
  const id = legacyTimestampManifestId(raw);
  expect(id).not.toBeNull();
  const actor = { type: "human" as const, id: options.actor ?? ACTOR };
  const manifest = {
    ...adaptV2(raw, { mode: options.mode }).manifest,
    manifestId: id!,
    mode: options.mode,
  };
  const reservation = reserveImportAttempt({
    id: id!,
    habitatId: options.targetHabitatId,
    mode: options.mode,
    identityPolicy: "remap",
    sourceLineage: manifest.lineage,
    manifestDigest: computeManifestDigest(manifest),
    manifestSummary: computeManifestSummary(manifest, actor, options.mode),
    actor,
  });
  expect(reservation.outcome).toBe("created");

  if (options.state === "rejected") {
    const rejected = markImportAttemptRejectedWithClient(getDb(), id!, {
      leaseOwner: null,
      rejectionReason: "preflight_failed",
      result: { reason: "preflight_failed", errors: [] },
    });
    expect(rejected.outcome).toBe("transitioned");
    return id!;
  }

  const publishing = markImportAttemptPublishingWithClient(getDb(), id!, {
    leaseOwner: "base-publisher",
    leaseExpiresAt: "2026-07-21T13:00:00.000Z",
  });
  expect(publishing.outcome).toBe("transitioned");
  const published = markImportAttemptPublishedWithClient(getDb(), id!, {
    leaseOwner: "base-publisher",
    createdHabitatId: options.createdHabitatId,
    result: {
      kind: "import_published",
      habitatId: options.createdHabitatId,
      publishedAt: EXPORTED_AT,
    },
  });
  expect(published.outcome).toBe("transitioned");
  return id!;
}

describe("legacy import attempt identity through the finalized native-SQLite application", () => {
  it("separates same-time content and replays the exact canonical retry", async () => {
    const alpha = await exportV2(sourceHabitat("Alpha"));
    const beta = await exportV2(sourceHabitat("Beta"));
    expect(alpha.exportedAt).toBe(EXPORTED_AT);
    expect(beta.exportedAt).toBe(EXPORTED_AT);

    const alphaFirst = expectPublished(await importLegacy(alpha));
    const beforeRetry = durableCounts();
    const reorderedAlpha = {
      habitat: alpha.habitat,
      exportedAt: alpha.exportedAt,
      version: alpha.version,
    };
    expectReplay(await importLegacy(reorderedAlpha), alphaFirst.importAttempt.id);
    expect(durableCounts()).toEqual(beforeRetry);

    const betaFirst = expectPublished(await importLegacy(beta));
    expect(betaFirst.importAttempt.id).not.toBe(alphaFirst.importAttempt.id);
    expect(betaFirst.habitatId).not.toBe(alphaFirst.habitatId);
    expect(getDb().select().from(habitats).all().some((row) => row.id === betaFirst.habitatId && row.name === "Beta")).toBe(true);

    const beforeBetaRetry = durableCounts();
    expectReplay(await importLegacy(beta), betaFirst.importAttempt.id);
    expect(durableCounts()).toEqual(beforeBetaRetry);
  });

  it("separates new, replacement target one, and replacement target two", async () => {
    const settingsOnly = await exportV2(sourceHabitat("Mode source"), "");
    const targetOne = sourceHabitat("Target one");
    const targetTwo = sourceHabitat("Target two");

    const fresh = expectPublished(await importLegacy(settingsOnly));
    const replacementOne = expectPublished(await importLegacy(settingsOnly, { target: targetOne }));
    const replacementTwo = expectPublished(await importLegacy(settingsOnly, { target: targetTwo }));
    expect(new Set([
      fresh.importAttempt.id,
      replacementOne.importAttempt.id,
      replacementTwo.importAttempt.id,
    ]).size).toBe(3);
    expect(replacementOne.habitatId).toBe(targetOne);
    expect(replacementTwo.habitatId).toBe(targetTwo);

    const beforeRetry = durableCounts();
    expectReplay(
      await importLegacy(settingsOnly, { target: targetOne }),
      replacementOne.importAttempt.id,
    );
    expect(durableCounts()).toEqual(beforeRetry);
  });

  it("replays an exact accepted base new import and proceeds for different content or actor", async () => {
    const alpha = await exportV2(sourceHabitat("Historical Alpha"), "columns");
    const beta = await exportV2(sourceHabitat("Historical Beta"), "columns");
    const historicalHabitat = sourceHabitat("Historical imported Alpha");
    const oldId = seedBaseAttempt(alpha, {
      mode: "new",
      targetHabitatId: historicalHabitat,
      createdHabitatId: historicalHabitat,
      state: "published",
    });

    let before = durableCounts();
    expectReplay(await importLegacy(alpha), oldId);
    expect(durableCounts()).toEqual(before);

    const betaResult = expectPublished(await importLegacy(beta));
    expect(betaResult.importAttempt.id).not.toBe(oldId);

    before = durableCounts();
    const otherActor = expectPublished(await importLegacy(alpha, { actor: OTHER_ACTOR }));
    expect(otherActor.importAttempt.id).not.toBe(oldId);
    expect(durableCounts()[0]).toBe(before[0] + 1);
  });

  it("replays an accepted base replacement and proceeds for a different target", async () => {
    const settingsOnly = await exportV2(sourceHabitat("Historical replacement source"), "");
    const targetOne = sourceHabitat("Historical target one");
    const targetTwo = sourceHabitat("Historical target two");
    const oldId = seedBaseAttempt(settingsOnly, {
      mode: "replacement",
      targetHabitatId: targetOne,
      createdHabitatId: targetOne,
      state: "published",
    });

    const beforeReplay = durableCounts();
    expectReplay(await importLegacy(settingsOnly, { target: targetOne }), oldId);
    expect(durableCounts()).toEqual(beforeReplay);

    const otherTarget = expectPublished(await importLegacy(settingsOnly, { target: targetTwo }));
    expect(otherTarget.importAttempt.id).not.toBe(oldId);
    expect(otherTarget.habitatId).toBe(targetTwo);
  });

  it("treats new after a rejected base replacement as a different attempt", async () => {
    const columnsOnly = await exportV2(sourceHabitat("Rejected replacement source"), "columns");
    const target = sourceHabitat("Rejected replacement target");
    const oldId = seedBaseAttempt(columnsOnly, {
      mode: "replacement",
      targetHabitatId: target,
      createdHabitatId: target,
      state: "rejected",
    });

    const beforeReplay = durableCounts();
    expectReplay(await importLegacy(columnsOnly, { target }), oldId);
    expect(durableCounts()).toEqual(beforeReplay);

    const fresh = expectPublished(await importLegacy(columnsOnly));
    expect(fresh.importAttempt.id).not.toBe(oldId);
    expect(fresh.habitatId).not.toBe(target);
  });

  it("refuses insufficient historical evidence before reservation without exposing its Habitat", async () => {
    const raw = await exportV2(sourceHabitat("Incomplete historical source"), "columns");
    const historicalHabitat = sourceHabitat("Secret historical result");
    const oldId = seedBaseAttempt(raw, {
      mode: "new",
      targetHabitatId: historicalHabitat,
      createdHabitatId: historicalHabitat,
      state: "published",
    });
    getDb().update(importAttempts).set({ result: null }).where(eq(importAttempts.id, oldId)).run();

    const before = durableCounts();
    const response = await importLegacy(raw);
    expectConflict(response, before);
    expect(response.body).not.toContain(historicalHabitat);
  });

  it("refuses a mismatching current-format row without replay or writes", async () => {
    const raw = await exportV2(sourceHabitat("Current mismatch source"), "columns");
    const currentId = adaptV2(raw, {
      mode: "new",
      targetHabitatId: null,
      authority: authority(),
    }).manifest.manifestId;
    const reservation = reserveImportAttempt({
      id: currentId,
      habitatId: randomUUID(),
      mode: "new",
      identityPolicy: "remap",
      sourceLineage: adaptV2(raw).manifest.lineage,
      manifestDigest: "0".repeat(64),
      manifestSummary: computeManifestSummary(adaptV2(raw).manifest, { type: "human", id: ACTOR }, "new"),
      actor: { type: "human", id: ACTOR },
    });
    expect(reservation.outcome).toBe("created");

    const before = durableCounts();
    expectConflict(await importLegacy(raw), before);
  });
});
