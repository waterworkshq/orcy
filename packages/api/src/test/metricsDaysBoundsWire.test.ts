import { afterAll, beforeAll, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { closeDb, initTestDb } from "../db/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { createHabitat } from "../repositories/habitat.js";
import { MS_PER_DAY } from "../services/analyticsDate.js";

const PREFIXES = ["/api", "/api/v1"] as const;
const ROUTES = ["experience-metrics", "workflow-metrics"] as const;
const MAX_DATE_MS = 8_640_000_000_000_000;
const NON_NEGATIVE_INT_MSG = "days must be a non-negative integer";

const maxRepresentableDays = () => Math.floor((Date.now() + MAX_DATE_MS) / MS_PER_DAY);

let app: HttpRuntimeHandle;
let habitatId: string;
let headers: { authorization: string };

async function getMetrics(prefix: string, route: string, days?: string) {
  const query = days !== undefined ? `?days=${encodeURIComponent(days)}` : "";
  return app.inject({
    method: "GET",
    url: `${prefix}/habitats/${habitatId}/${route}${query}`,
    headers,
  });
}

beforeAll(async () => {
  await initTestDb();
  habitatId = createHabitat({ name: "Metrics Days Bounds" }).id;
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  const token = jwt.sign(
    { sub: "metrics-days-admin", username: "metrics-days-admin", role: "admin" },
    getJwtSecret(),
    { issuer: "orcy" },
  );
  headers = { authorization: `Bearer ${token}` };
});

afterAll(async () => {
  await app?.close();
  closeDb();
});

describe.each(PREFIXES)("metrics days bounds on %s", (prefix) => {
  describe.each(ROUTES)("%s", (route) => {
    const expectedOk =
      route === "experience-metrics"
        ? { agents: [], medianSignalsTaskRatio: 0 }
        : { activeWorkflowsCount: 0, failureRate: 0, recoverySuccessRate: 0, recoveryAttemptsByDepth: [] };

    it.each([
      ["1e9", "1e9"],
      ["multiplication overflow", "1e305"],
      ["two days above representable max", () => String(maxRepresentableDays() + 2)],
    ])("rejects %s with 400 VALIDATION_ERROR naming days", async (_label, value) => {
      const days = typeof value === "function" ? value() : value;
      const res = await getMetrics(prefix, route, days);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json()).toMatchObject({
        code: "VALIDATION_ERROR",
        error: expect.stringMatching(/\bdays\b/i),
      });
    });

    it.each([
      ["default (omitted)", undefined],
      ["0 (no time filter)", "0"],
      ["two days below representable max", () => String(maxRepresentableDays() - 2)],
    ])("accepts %s with 200", async (_label, value) => {
      const days = typeof value === "function" ? value() : value;
      const res = await getMetrics(prefix, route, days);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject(expectedOk);
    });

    it.each(["-1", "1.5", "abc"])("keeps 400 refusal for invalid days=%s", async (days) => {
      const res = await getMetrics(prefix, route, days);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json()).toMatchObject({
        code: "VALIDATION_ERROR",
        error: NON_NEGATIVE_INT_MSG,
      });
    });
  });
});
