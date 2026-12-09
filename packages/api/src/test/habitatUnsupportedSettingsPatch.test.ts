/**
 * Route-level proof that the generic Habitat PATCH discards the Worktree and
 * Automation settings, and that the published docs say so.
 *
 * Runs through the real Fastify route and its Zod boundary against the real
 * (sql.js test) database: the strip behavior of the route schema IS the
 * contract, so a service-level call would not discriminate. The repository can
 * store both settings, but no served route writes either. The mounted UI shows
 * them read-only for that reason (`UnsupportedSettingsControls.test.tsx` in
 * @orcy/ui); a change that makes a case below persist is a new writer, and
 * needs the operator-authority decision for that setting — not a schema edit.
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
const headers = {
  authorization: `Bearer ${jwt.sign({ sub: "human-1", username: "human", role: "admin" }, TEST_JWT_SECRET, { issuer: "orcy" })}`,
};
const SAVED_WORKTREE = { repoPath: "/srv/orcy/repo", branchPrefix: "orcy/", autoCleanup: true };

const DISCARDED_WRITES: Array<{
  name: string;
  key: "gitWorktreeSettings" | "automationSettings";
  /** Value in the row before the request — and still there afterwards. */
  stored: unknown;
  /** Value the request carries for that key. */
  sent: unknown;
}> = [
  { name: "Worktree set", key: "gitWorktreeSettings", stored: null, sent: SAVED_WORKTREE },
  { name: "Worktree clear", key: "gitWorktreeSettings", stored: SAVED_WORKTREE, sent: null },
  { name: "Automation execution off", key: "automationSettings", stored: null, sent: { executeActions: false } },
  { name: "Automation execution on", key: "automationSettings", stored: { executeActions: false }, sent: { executeActions: true } },
];

describe("PATCH /habitats/:id drops the Worktree and Automation settings", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await initTestDb();
    app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await registerErrorHandler(app);
    await app.register(habitatRoutes, { prefix: "/api" });
    await app.ready();
    setJwtSecret(TEST_JWT_SECRET);
  });

  afterEach(async () => {
    await app.close();
    closeDb();
  });

  it.each(DISCARDED_WRITES)("$name: answers 200 and keeps the stored value", async ({ key, stored, sent }) => {
    const created = await app.inject({
      method: "POST",
      url: "/api/habitats",
      headers,
      payload: { name: "Discarded Write Habitat", defaultColumns: true },
    });
    const habitatId = JSON.parse(created.body).habitat.id;
    habitatRepo.updateHabitat(habitatId, { [key]: stored });

    const patched = await app.inject({
      method: "PATCH",
      url: `/api/habitats/${habitatId}`,
      headers,
      payload: { [key]: sent, description: "sent alongside" },
    });
    expect(patched.statusCode).toBe(200);

    // The response, a fresh GET and the stored row all still carry the old value.
    expect(JSON.parse(patched.body).habitat[key]).toEqual(stored);
    const refetched = await app.inject({ method: "GET", url: `/api/habitats/${habitatId}`, headers });
    expect(JSON.parse(refetched.body).habitat[key]).toEqual(stored);
    expect(habitatRepo.getHabitatById(habitatId)?.[key]).toEqual(stored);

    // The supported field in the same request did persist.
    expect(JSON.parse(patched.body).habitat.description).toBe("sent alongside");
  });
});

describe("published docs keep saying these settings cannot be changed from the app", () => {
  it("states the limitation at every pointer, in the capability register and in the API reference", () => {
    const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), "utf8");

    // No guide may send users to the Worktree tab to configure the settings.
    for (const file of ["README.md", "docs/HUMAN-GUIDE.md", "docs/INSTALL.md", "docs/SKILL.md"]) {
      const pointers = read(file).split("\n").filter((line) => line.includes("Habitat Settings → Worktree"));
      expect(pointers.length, file).toBeGreaterThan(0);
      for (const pointer of pointers) expect(pointer, file).toContain("can’t be changed from that screen");
    }

    const row = read("docs/CAPABILITIES.md")
      .split("\n")
      .find((line) => line.startsWith("| **Worktree and action-execution settings** |"));
    expect(row).toContain("**Known limitation.**");
    expect(row).toContain("`gitWorktreeSettings`");
    expect(row).toContain("`automationSettings.executeActions`");
    // No reader honors `autoCleanup` until daemon sessions clean up their own worktrees.
    expect(row).toContain("informational only until daemon sessions honor it");

    const api = read("docs/API.md");
    const start = api.indexOf("### PATCH /habitats/:id\n");
    const end = api.indexOf("### DELETE /habitats/:id\n", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(api.slice(start, end)).toContain("`gitWorktreeSettings` and `automationSettings` are dropped");
  });
});
