import { afterEach, expect, it, vi } from "vitest";
import { resetConfig } from "@orcy/shared";
import { KanbanApiClient } from "../api.js";
import { AGENT_DISPATCH_HANDLER } from "../tools/index.js";
import { initTestDb, closeDb } from "../../../api/src/db/index.js";
import { createHttpApplication } from "../../../api/src/httpApp.js";
import { createAgent } from "../../../api/src/repositories/agent.js";
import { createColumn } from "../../../api/src/repositories/column.js";
import { createHabitat } from "../../../api/src/repositories/habitat.js";
import { createMission } from "../../../api/src/repositories/mission.js";
import { createTask } from "../../../api/src/repositories/taskCrud.js";
import { claimTask, startTask } from "../../../api/src/repositories/taskStateMachine.js";
import { approveTask, submitTask } from "../../../api/src/services/tasks/task-lifecycle.js";

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetConfig();
  await closeDb();
});

it("returns the authenticated Agent's actual nested stats from Fastify, including unavailable rates", async () => {
  await initTestDb();
  const worker = createAgent({ name: "Worker", type: "codex", domain: "backend" });
  const idle = createAgent({ name: "Idle", type: "codex", domain: "backend" });
  const habitat = createHabitat({ name: "Review stats" });
  const column = createColumn({ habitatId: habitat.id, name: "Todo" });
  const mission = createMission({
    habitatId: habitat.id, columnId: column.id, title: "Review stats", createdBy: "operator",
  });
  const task = createTask({ missionId: mission.id, title: "Review stats", createdBy: "operator" });
  expect(claimTask(task.id, worker.agent.id).success).toBe(true);
  expect(startTask(task.id, worker.agent.id)?.status).toBe("in_progress");
  expect(submitTask(task.id, worker.agent.id, "Result", []).task?.status).toBe("submitted");
  expect(approveTask(task.id, "operator", "human")?.status).toBe("approved");

  const app = await createHttpApplication({ logger: false });
  try {
    await app.installPluginRoutes([]);
    await app.finalize();
    // Keep credentials and requests intact while replacing the socket with
    // Fastify's injector. The production client and dispatch are unmocked.
    const fetchFromFastify = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const response = await app.inject({
        url: new URL(request.url).pathname,
        headers: Object.fromEntries(request.headers),
      });
      return new Response(response.body, {
        status: response.statusCode,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchFromFastify);
    const client = new KanbanApiClient("http://agent-stats.test", undefined, { maxRetries: 0 });
    const callStats = (id: string, key: string) => {
      vi.stubEnv("ORCY_AGENT_ID", id);
      vi.stubEnv("ORCY_API_KEY", key);
      resetConfig();
      return AGENT_DISPATCH_HANDLER(client, { action: "get-stats" });
    };
    for (const [registered, expected] of [[worker, 1], [idle, null]] as const) {
      const { agent, plainApiKey } = registered;
      const result = await callStats(agent.id, plainApiKey);
      expect(result.isError).toBeUndefined();
      const direct = await app.inject({
        url: `/api/agents/${agent.id}/stats`,
        headers: { "x-agent-api-key": plainApiKey },
      });
      expect(direct.statusCode, direct.body).toBe(200);
      expect(direct.json().quality.approvalRate).toBe(expected);
      expect(JSON.parse(result.content[0].text)).toEqual({ agentId: agent.id, stats: direct.json() });
    }

    fetchFromFastify.mockClear();
    const refused = await callStats(worker.agent.id, "invalid-test-credential");
    expect(refused.isError).toBe(true);
    expect(fetchFromFastify).toHaveBeenCalledTimes(1);
    expect(fetchFromFastify.mock.calls[0][0]).toBe(`http://agent-stats.test/api/agents/${worker.agent.id}`);
  } finally {
    await app.close();
  }
});
