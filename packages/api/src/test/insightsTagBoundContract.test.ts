import { INSIGHTS_TAG_MAX } from "@orcy/shared";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { habitats, projectInsights, users } from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";

const tagList = (count: number) => Array.from({ length: count }, (_, i) => `t${i}`).join(",");

// Boundary-preservation contract: the served bound IS the shared `INSIGHTS_TAG_MAX` that MCP batches
// under. Both counts below are derived from the constant, so the route re-hardcoding its own number —
// or the constant moving without the route — fails here.
describe("GET /habitats/:habitatId/insights shares its tag bound with MCP batching", () => {
  let app: HttpRuntimeHandle;
  let headers: Record<string, string>;
  const get = (tags: string) =>
    app.inject({ method: "GET", url: `/api/habitats/h-bound/insights?tags=${tags}`, headers });

  beforeAll(async () => {
    await initTestDb();
    getDb()
      .insert(users)
      .values({ id: "u-bound", username: "u-bound", passwordHash: "h", role: "editor" })
      .run();
    headers = {
      authorization: `Bearer ${jwt.sign(
        { sub: "u-bound", username: "u-bound", role: "editor" },
        getJwtSecret(),
        { issuer: "orcy" },
      )}`,
    };
    getDb().insert(habitats).values({ id: "h-bound", name: "Bound" }).run();
    // One insight per tag up to one past the bound: the bound-th tag must still match, the next must not exist.
    getDb()
      .insert(projectInsights)
      .values(
        Array.from({ length: INSIGHTS_TAG_MAX + 1 }, (_, i) => ({
          id: `b-${String(i).padStart(3, "0")}`,
          habitatId: "h-bound",
          signalType: "finding",
          subject: `S${i}`,
          body: "",
          relevanceTags: [`t${i}`],
          promotedBy: "u-bound",
          promotedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
          isActive: true,
        })),
      )
      .run();
    app = await createHttpApplication({ logger: false });
    await app.installPluginRoutes([]);
    await app.finalize();
  });

  afterAll(async () => {
    await app.close();
    await closeDb();
  });

  it("accepts exactly INSIGHTS_TAG_MAX parsed tags and matches across every one of them", async () => {
    const res = await get(tagList(INSIGHTS_TAG_MAX));

    expect([res.statusCode, res.json().total]).toEqual([200, INSIGHTS_TAG_MAX]);
  });

  it("counts parsed tags: blank entries are free and one tag past the bound is a 400 naming tags", async () => {
    const padded = await get(`, ${tagList(INSIGHTS_TAG_MAX)},,`);
    expect([padded.statusCode, padded.json().total]).toEqual([200, INSIGHTS_TAG_MAX]);

    const over = await get(tagList(INSIGHTS_TAG_MAX + 1));
    expect([over.statusCode, over.json().code, over.json().details?.fieldErrors?.tags]).toEqual([
      400,
      "VALIDATION_ERROR",
      [`At most ${INSIGHTS_TAG_MAX} tags allowed`],
    ]);
  });
});
