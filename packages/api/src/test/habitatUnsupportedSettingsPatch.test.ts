/**
 * Route-level proof that the generic Habitat PATCH discards the Worktree and
 * Automation settings, and that the published docs say so.
 *
 * Exercises the FULL flow through the real Fastify PATCH route and its Zod
 * boundary against the real (sql.js test) database: the strip behavior of the
 * route schema IS the contract under test, so a service-level call (which
 * passes `UpdateHabitatInput` straight to the repository) would not
 * discriminate.
 *
 * `habitats.git_worktree_settings` and `habitats.automation_settings` are
 * readable on a Habitat and the repository can store both, but no served route
 * writes either. A caller that sends them gets a 200 whose Habitat still
 * carries the old values. The mounted UI shows both as saved and mounts no
 * control for them for that reason (`UnsupportedSettingsControls.test.tsx` in
 * @orcy/ui). A change that makes any "keeps the stored value" case persist is
 * a new writer: it needs the operator-authority decision for that setting, its
 * own validation, and the UI restored deliberately — not a schema edit.
 *
 * Coverage:
 *   1. Worktree set and clear, and both Automation execution directions,
 *      answer 200 and leave the stored value untouched, including when a
 *      supported field rides in the same request.
 *   2. That supported field in the same request does persist, and so does an
 *      ordinary PATCH.
 *   3. An anonymous PATCH is refused before any of this.
 *   4. Every guide that points at the Worktree tab states the limitation, the
 *      capability register records it, and API.md names both dropped keys.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { validatorCompiler, serializerCompiler } from "fastify-type-provider-zod";
import jwt from "jsonwebtoken";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initTestDb, closeDb } from "../db/index.js";
import { registerErrorHandler } from "../errors/plugin.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import { habitatRoutes } from "../routes/habitats.js";
import * as habitatRepo from "../repositories/habitat.js";

/** Test-only signing key — never the runtime's development fallback, and never the ambient `JWT_SECRET`. */
const TEST_JWT_SECRET = randomBytes(32).toString("hex");
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

const SAVED_WORKTREE = { repoPath: "/srv/orcy/repo", branchPrefix: "orcy/", autoCleanup: true };

const DISCARDED_WRITES: Array<{
  label: string;
  key: "gitWorktreeSettings" | "automationSettings";
  /** Value in the row before the request — and still there afterwards. */
  stored: unknown;
  /** Value the request carries for that key. */
  sent: unknown;
}> = [
  {
    label: "Worktree set",
    key: "gitWorktreeSettings",
    stored: null,
    sent: SAVED_WORKTREE,
  },
  {
    label: "Worktree clear",
    key: "gitWorktreeSettings",
    stored: SAVED_WORKTREE,
    sent: null,
  },
  {
    label: "Automation execution off",
    key: "automationSettings",
    stored: null,
    sent: { executeActions: false },
  },
  {
    label: "Automation execution on",
    key: "automationSettings",
    stored: { executeActions: false },
    sent: { executeActions: true },
  },
];

function humanToken(): string {
  return jwt.sign({ sub: "human-1", username: "human", role: "admin" }, TEST_JWT_SECRET, {
    issuer: "orcy",
  });
}

async function setupApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await registerErrorHandler(app);
  await app.register(habitatRoutes, { prefix: "/api" });
  await app.ready();
  return app;
}

const headers = { authorization: `Bearer ${humanToken()}` };

async function createHabitat(app: FastifyInstance, name: string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/habitats",
    headers,
    payload: { name, defaultColumns: true },
  });
  expect(res.statusCode).toBe(201);
  return JSON.parse(res.body).habitat.id;
}

async function patchHabitat(
  app: FastifyInstance,
  habitatId: string,
  payload: Record<string, unknown>,
) {
  const res = await app.inject({
    method: "PATCH",
    url: `/api/habitats/${habitatId}`,
    headers,
    payload,
  });
  return res;
}

async function getHabitat(app: FastifyInstance, habitatId: string): Promise<Record<string, unknown>> {
  const res = await app.inject({ method: "GET", url: `/api/habitats/${habitatId}`, headers });
  expect(res.statusCode).toBe(200);
  return JSON.parse(res.body).habitat;
}

describe("PATCH /habitats/:id — settings no served write accepts", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await initTestDb();
    if (app) await app.close();
    app = await setupApp();
    setJwtSecret(TEST_JWT_SECRET);
  });

  afterEach(async () => {
    if (app) await app.close();
    closeDb();
  });

  it.each(DISCARDED_WRITES)(
    "$label: answers 200 and keeps the stored value",
    async ({ key, stored, sent }) => {
      const habitatId = await createHabitat(app, "Discarded Write Habitat");
      habitatRepo.updateHabitat(habitatId, { [key]: stored });

      const res = await patchHabitat(app, habitatId, { [key]: sent, description: "sent alongside" });
      expect(res.statusCode).toBe(200);

      // The response, a fresh GET and the stored row all still carry the old value.
      expect(JSON.parse(res.body).habitat[key]).toEqual(stored);
      expect((await getHabitat(app, habitatId))[key]).toEqual(stored);
      expect(habitatRepo.getHabitatById(habitatId)?.[key]).toEqual(stored);

      // The supported field in the same request did persist.
      expect(JSON.parse(res.body).habitat.description).toBe("sent alongside");
    },
  );

  it("still persists an ordinary PATCH", async () => {
    const habitatId = await createHabitat(app, "Ordinary Patch Habitat");

    const res = await patchHabitat(app, habitatId, {
      name: "Renamed Habitat",
      description: "Renamed description",
    });
    expect(res.statusCode).toBe(200);
    expect(habitatRepo.getHabitatById(habitatId)).toMatchObject({
      name: "Renamed Habitat",
      description: "Renamed description",
    });
  });

  it("refuses an anonymous PATCH before any of this", async () => {
    const habitatId = await createHabitat(app, "Anonymous Patch Habitat");

    const res = await app.inject({
      method: "PATCH",
      url: `/api/habitats/${habitatId}`,
      payload: { description: "anonymous", gitWorktreeSettings: SAVED_WORKTREE },
    });
    expect(res.statusCode).toBe(401);
    expect(habitatRepo.getHabitatById(habitatId)).toMatchObject({
      description: "",
      gitWorktreeSettings: null,
    });
  });
});

describe("published docs keep saying these settings cannot be changed from the app", () => {
  it.each(["README.md", "docs/HUMAN-GUIDE.md", "docs/INSTALL.md", "docs/SKILL.md"])(
    "%s states the limitation wherever it points at the Worktree tab",
    (file) => {
      const pointers = readFileSync(path.join(REPO_ROOT, file), "utf8")
        .split("\n")
        .filter((line) => line.includes("Habitat Settings → Worktree"));
      expect(pointers.length, `${file} must point at the Worktree tab`).toBeGreaterThan(0);
      for (const pointer of pointers) expect(pointer).toContain("can’t be changed from that screen");
    },
  );

  it("docs/CAPABILITIES.md records the limitation for both settings", () => {
    const row = readFileSync(path.join(REPO_ROOT, "docs/CAPABILITIES.md"), "utf8")
      .split("\n")
      .find((line) => line.startsWith("| **Worktree and action-execution settings** |"));
    expect(row).toContain("**Known limitation.**");
    expect(row).toContain("`gitWorktreeSettings`");
    expect(row).toContain("`automationSettings.executeActions`");
    // No reader honors `autoCleanup` until daemon sessions clean up their own
    // worktrees; the register must keep saying so.
    expect(row).toContain("`gitWorktreeSettings.autoCleanup`");
    expect(row).toContain("informational only");
    expect(row).toContain("issues/324");
  });

  it("docs/API.md names both keys as dropped by PATCH /habitats/:id", () => {
    const markdown = readFileSync(path.join(REPO_ROOT, "docs/API.md"), "utf8");
    const section = markdown.slice(
      markdown.indexOf("### PATCH /habitats/:id\n"),
      markdown.indexOf("### DELETE /habitats/:id\n"),
    );
    expect(section).toContain("`gitWorktreeSettings` and `automationSettings` are dropped");
  });
});
