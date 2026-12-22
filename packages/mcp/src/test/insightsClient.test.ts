import { resetConfig } from "@orcy/shared";
import { afterEach, expect, it, vi } from "vitest";
import { closeDb, getDb, initTestDb } from "../../../api/src/db/index.js";
import { projectInsights } from "../../../api/src/db/schema/index.js";
import { createHttpApplication } from "../../../api/src/httpApp.js";
import { createAgent } from "../../../api/src/repositories/agent.js";
import { createColumn } from "../../../api/src/repositories/column.js";
import { createHabitat } from "../../../api/src/repositories/habitat.js";
import { createInsight } from "../../../api/src/repositories/insight.js";
import { createMission } from "../../../api/src/repositories/mission.js";
import { KanbanApiClient } from "../api.js";
import type { InsightClient } from "../api/interfaces.js";
import { composeMissionContext } from "../services/mission-context.js";

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetConfig();
  await closeDb();
});

it("gets the Insights items and total from Fastify through the MCP client", async () => {
  await initTestDb();
  const { agent, plainApiKey } = createAgent({ name: "Insight reader", type: "codex", domain: "backend" });
  const habitat = createHabitat({ name: "Insight fixtures" });
  const seed = { habitatId: habitat.id, promotedBy: agent.id };
  const first = createInsight({ ...seed, signalType: "finding", subject: "First fixture" });
  const second = createInsight({ ...seed, signalType: "finding", subject: "Second fixture" });
  createInsight({ ...seed, signalType: "question", subject: "Other signal" });
  vi.stubEnv("ORCY_AGENT_ID", agent.id);
  vi.stubEnv("ORCY_API_KEY", plainApiKey);
  vi.stubEnv("ORCY_REMOTE_KEY", "");
  resetConfig();

  const app = await createHttpApplication({ logger: false });
  try {
    await app.installPluginRoutes([]);
    await app.finalize();
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      expect(url.origin).toBe("http://insights.test");
      expect(request.method).toBe("GET");
      const response = await app.inject({
        method: "GET",
        url: url.pathname + url.search,
        headers: Object.fromEntries(request.headers),
      });
      return new Response(response.body, {
        status: response.statusCode,
        headers: { "content-type": "application/json" },
      });
    });

    const client: InsightClient = new KanbanApiClient("http://insights.test");
    const page = await client.getInsights(habitat.id, { signalType: "finding", isActive: true, limit: 1 });
    expect(page.items).toHaveLength(1);
    expect([first.id, second.id]).toContain(page.items[0].id);
    expect(page.items[0]).toMatchObject({ signalType: "finding", isActive: true });
    expect(page.total).toBe(2);

    const column = createColumn({ habitatId: habitat.id, name: "Context" });
    const mission = createMission({
      habitatId: habitat.id, columnId: column.id, title: "Insight context", createdBy: agent.id, labels: ["alpha"],
    });
    getDb().insert(projectInsights).values([
      ["m-4", 5], ["m-1", 5], ["m-0", 0], ["m-5", 5], ["m-3", 5], ["m-2", 5],
    ].map(([id, minute]) => ({
      id: String(id), habitatId: habitat.id, signalType: "finding" as const, subject: String(id), body: "",
      relevanceTags: ["label:alpha"], promotedBy: agent.id, isActive: true,
      promotedAt: new Date(Date.UTC(2026, 1, 1, 0, Number(minute))).toISOString(),
      createdAt: new Date(Date.UTC(2026, 1, 1, 0, Number(minute))).toISOString(),
    }))).run();
    const context = await composeMissionContext(
      { mission: client, pulse: client, insight: client, skill: client },
      mission.id,
    );
    expect(context.projectInsights.map((insight) => insight.id)).toEqual(["m-5", "m-4", "m-3", "m-2", "m-1"]);
  } finally {
    await app.close();
  }
});
