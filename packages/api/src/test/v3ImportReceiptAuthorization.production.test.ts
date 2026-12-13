import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, initDb } from "../db/index.js";
import { columns, habitats, importAttempts, taskCreationAttempts } from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { createHabitat } from "../repositories/habitat.js";
import {
  getImportAttemptWithClient,
  markImportAttemptPublishingWithClient,
} from "../repositories/importAttempts.js";
import { createOrganization } from "../repositories/organization.js";
import { createTeam } from "../repositories/team.js";
import { addMember, removeMember } from "../repositories/teamMember.js";
import { createUser } from "../repositories/user.js";
import { prepareImport } from "../services/importManifest/preflightImport.js";
import type { HabitatImportManifest } from "../services/importManifest/types.js";

const NOW = "2026-07-21T12:00:00.000Z";
const ORIGINAL = "original-admin";
const OTHER = "other-admin";
let app: HttpRuntimeHandle;
let directory: string;

beforeEach(async () => {
  directory = mkdtempSync(join(process.env.ORCY_TEST_DISPOSABLE_ROOT ?? tmpdir(), "orcy-v3-receipt-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
  await initDb(join(directory, "import.sqlite"));
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});

afterEach(async () => {
  await app?.close();
  closeDb();
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

function auth(actor: string) {
  const token = jwt.sign({ sub: actor, username: actor, role: "admin" }, getJwtSecret(), {
    issuer: "orcy",
    noTimestamp: true,
  });
  return { authorization: `Bearer ${token}` };
}

async function replacementManifest(): Promise<HabitatImportManifest> {
  const source = createHabitat({ name: "Synthetic export source" });
  const response = await app.inject({
    method: "GET",
    url: `/api/habitats/${source.id}/export?format=v3&mode=replacement&include=`,
    headers: auth(ORIGINAL),
  });
  expect(response.statusCode).toBe(200);
  return response.json();
}

function submit(manifest: HabitatImportManifest, target?: string, actor = ORIGINAL) {
  return app.inject({
    method: "POST",
    url: target === undefined ? "/api/habitats/import" : `/api/habitats/${target}/import`,
    headers: auth(actor),
    payload: manifest,
  });
}

type ImportResponse = Awaited<ReturnType<typeof submit>>;

function storedAttempt(manifest: HabitatImportManifest) {
  return getImportAttemptWithClient(getDb(), manifest.manifestId);
}

function storedState() {
  const db = getDb();
  return {
    habitats: db.select().from(habitats).orderBy(habitats.id).all(),
    columns: db.select().from(columns).orderBy(columns.id).all(),
    attempts: db.select().from(importAttempts).orderBy(importAttempts.id).all(),
    coordination: db.select().from(taskCreationAttempts).orderBy(taskCreationAttempts.id).all(),
  };
}

const errorMessages = {
  V3_IMPORT_ATTEMPT_CONFLICT: "The v3 manifest ID is already reserved for a different import request.",
  BOARD_ACCESS_DENIED: "You do not have access to this habitat",
};

function expectError(response: ImportResponse, status: number, code: keyof typeof errorMessages) {
  expect(response.statusCode).toBe(status);
  expect(response.json()).toEqual({ code, error: errorMessages[code] });
}

function expectReplay(response: ImportResponse, manifest: HabitatImportManifest) {
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ outcome: "already_exists", attempt: storedAttempt(manifest) });
}

describe("v3 import receipt authorization on the registered native SQLite routes", () => {
  it.each(["target", "principal", "payload", "mode"] as const)(
    "admits an exact retry and refuses a different %s",
    async (difference) => {
      const manifest = await replacementManifest();
      const target = createHabitat({ name: "Original target" });
      const other = createHabitat({ name: "Other target" });
      const first = await submit(manifest, target.id);
      expect(first.statusCode).toBe(201);
      const published = storedAttempt(manifest);
      expect(published).toMatchObject({
        state: "published", habitatId: target.id, createdHabitatId: target.id,
        actorType: "human", actorId: ORIGINAL, mode: "replacement",
      });
      expect(first.json()).toMatchObject({ outcome: "published", importAttempt: published });
      const before = storedState();

      const { domains, ...header } = manifest;
      expectReplay(await submit({ domains, ...header }, target.id), manifest);
      expect(storedState()).toEqual(before);

      const retry = { ...manifest };
      if (difference === "payload") retry.generatedAt = "2026-07-21T12:01:00.000Z";
      if (difference === "mode") retry.mode = "new";
      const retryTarget = difference === "target" ? other.id : target.id;
      const response = await submit(
        retry,
        difference === "mode" ? undefined : retryTarget,
        difference === "principal" ? OTHER : ORIGINAL,
      );
      expect(storedState()).toEqual(before);
      expectError(response, 409, "V3_IMPORT_ATTEMPT_CONFLICT");
    },
  );

  it("keeps a preflight rejection replayable only for its original request", async () => {
    const manifest: HabitatImportManifest = { ...await replacementManifest(), identityPolicy: "restore" };
    const target = createHabitat({ name: "Original rejected target" });
    const other = createHabitat({ name: "Other rejected target" });
    const first = await submit(manifest, target.id);
    expect(first.statusCode).toBe(422);
    expect(first.json()).toMatchObject({
      outcome: "rejected_preflight",
      importAttemptId: manifest.manifestId,
    });
    expect(storedAttempt(manifest)).toMatchObject({
      state: "rejected", rejectionReason: "preflight_failed", habitatId: target.id,
    });
    const before = storedState();
    expectReplay(await submit(manifest, target.id), manifest);
    const response = await submit(manifest, other.id);
    expect(storedState()).toEqual(before);
    expectError(response, 409, "V3_IMPORT_ATTEMPT_CONFLICT");
  });

  it("replays in-flight attempts and lets only the matching request resume an expired lease", async () => {
    const manifest = await replacementManifest();
    const target = createHabitat({ name: "Leased target" });
    expect(prepareImport({
      rawManifest: manifest,
      habitatId: target.id,
      actor: { type: "human", id: ORIGINAL },
      auditSource: "rest_api",
    }).outcome).toBe("prepared");

    const reserved = storedState();
    expect(storedAttempt(manifest)).toMatchObject({ state: "reserved" });
    expectReplay(await submit(manifest, target.id), manifest);
    expect(storedState()).toEqual(reserved);

    const leaseExpiresAt = "2026-07-21T12:01:00.000Z";
    expect(markImportAttemptPublishingWithClient(getDb(), manifest.manifestId, {
      leaseOwner: "original-publisher",
      leaseExpiresAt,
    }).outcome).toBe("transitioned");
    const publishing = storedState();
    expectReplay(await submit(manifest, target.id), manifest);
    expect(storedState()).toEqual(publishing);

    vi.setSystemTime(new Date("2026-07-21T12:01:01.000Z"));
    const refused = await submit(manifest, target.id, OTHER);
    expect(storedState()).toEqual(publishing);
    expectError(refused, 409, "V3_IMPORT_ATTEMPT_CONFLICT");

    const resumed = await submit(manifest, target.id);
    expect(resumed.statusCode).toBe(201);
    expect(storedAttempt(manifest)).toMatchObject({
      state: "published", actorId: ORIGINAL, leaseOwner: null, leaseExpiresAt: null,
      createdHabitatId: target.id,
    });
    expect(resumed.json()).toMatchObject({ outcome: "published", importAttempt: storedAttempt(manifest) });
    expect(storedState().coordination).toHaveLength(1);
  });

  it.each(["replacement", "new"] as const)("checks current Habitat access on a %s receipt", async (mode) => {
    const manifest = { ...await replacementManifest(), mode };
    const replacement = mode === "replacement" ? createHabitat({ name: "Governed target" }) : undefined;
    const organization = createOrganization({ name: "Synthetic organization", slug: "test-org" });
    const team = createTeam({ organizationId: organization.id, name: "Synthetic team", slug: "test-team" });
    createUser({ id: ORIGINAL, username: ORIGINAL, passwordHash: "unused", createdAt: NOW, updatedAt: NOW });
    addMember({ teamId: team.id, userId: ORIGINAL });
    if (replacement) {
      getDb().update(habitats).set({ teamId: team.id }).where(eq(habitats.id, replacement.id)).run();
    }
    const first = await submit(manifest, replacement?.id);
    expect(first.statusCode).toBe(201);
    const createdHabitatId = first.json().habitatId;
    expect(storedAttempt(manifest)?.createdHabitatId).toBe(createdHabitatId);
    if (mode === "new") {
      getDb().update(habitats).set({ teamId: team.id }).where(eq(habitats.id, createdHabitatId)).run();
    }
    expectReplay(await submit(manifest, replacement?.id), manifest);

    removeMember(team.id, ORIGINAL);
    const before = storedState();
    const denied = await submit(manifest, replacement?.id);
    expect(storedState()).toEqual(before);
    expectError(denied, 403, "BOARD_ACCESS_DENIED");
  });

  it("checks access again before returning a freshly committed receipt", async () => {
    const manifest = await replacementManifest();
    const target = createHabitat({ name: "Initially accessible" });
    const org = createOrganization({ name: "Synthetic organization", slug: "test-org" });
    const team = createTeam({ organizationId: org.id, name: "Private", slug: "private-team" });
    // Make the target private at publication, after admission but before the response.
    getDb().run(sql`CREATE TRIGGER change_access AFTER UPDATE OF state ON import_attempts
      WHEN NEW.state = 'published'
      BEGIN
        UPDATE habitats SET team_id = (SELECT id FROM teams WHERE slug = 'private-team')
        WHERE id = NEW.created_habitat_id;
      END`);

    const response = await submit(manifest, target.id);
    expect(storedAttempt(manifest)).toMatchObject({ state: "published", createdHabitatId: target.id });
    expect(storedState().habitats.find(({ id }) => id === target.id)?.teamId).toBe(team.id);
    expectError(response, 403, "BOARD_ACCESS_DENIED");
  });

  it("refuses a published new receipt with no committed Habitat link", async () => {
    const manifest = { ...await replacementManifest(), mode: "new" as const };
    expect((await submit(manifest)).statusCode).toBe(201);
    getDb().update(importAttempts).set({ createdHabitatId: null })
      .where(eq(importAttempts.id, manifest.manifestId)).run();
    const before = storedState();
    const response = await submit(manifest);
    expect(storedState()).toEqual(before);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ code: "NOT_FOUND", error: "Habitat not found" });
  });

  it("only replays a new reservation without a Habitat for the original importer", async () => {
    const manifest = { ...await replacementManifest(), mode: "new" as const };
    expect(prepareImport({
      rawManifest: manifest, habitatId: null, actor: { type: "human", id: ORIGINAL }, auditSource: "rest_api",
    }).outcome).toBe("prepared");
    expect(storedAttempt(manifest)).toMatchObject({ state: "reserved", createdHabitatId: null });
    const before = storedState();
    expectReplay(await submit(manifest), manifest);
    expectError(await submit(manifest, undefined, OTHER), 409, "V3_IMPORT_ATTEMPT_CONFLICT");
    expect(storedState()).toEqual(before);
  });

  it("uses the winning reservation for two concurrent replacement arrivals", async () => {
    const manifest = await replacementManifest();
    const targets = [createHabitat({ name: "Target A" }), createHabitat({ name: "Target B" })];
    const callers = [ORIGINAL, OTHER];
    const results = await Promise.all(targets.map(({ id }, i) => submit(manifest, id, callers[i])));

    const winner = results.findIndex((response) => response.statusCode === 201);
    expect(winner).toBeGreaterThanOrEqual(0);
    const loser = 1 - winner;
    expect(storedAttempt(manifest)).toMatchObject({
      state: "published", habitatId: targets[winner].id, actorId: callers[winner],
    });
    const before = storedState();
    expect(before.attempts).toHaveLength(1);
    expect(before.coordination).toHaveLength(1);
    expect(before.habitats.find(({ id }) => id === targets[loser].id)).toEqual(targets[loser]);
    expectReplay(await submit(manifest, targets[winner].id, callers[winner]), manifest);
    expect(storedState()).toEqual(before);
    expectError(results[loser], 409, "V3_IMPORT_ATTEMPT_CONFLICT");
  });
});
