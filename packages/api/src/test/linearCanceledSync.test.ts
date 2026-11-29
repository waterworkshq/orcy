import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The plugin entry point lives outside the API TypeScript rootDir.
// @ts-ignore TS6059: exercise the registered plugin adapter in this integration test
import plugin from "../../../../plugins/integration-linear/index.js";
import { closeDb, initTestDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as connectionRepo from "../repositories/integrationConnection.js";
import * as candidateRepo from "../repositories/externalIntakeCandidate.js";
import { syncConnection } from "../services/integrations/syncService.js";
import type { LinearIssueNode } from "../services/integrations/linearAdapter.js";
import type { IssueProviderAdapter } from "../services/integrations/types.js";

let connectionId: string;
const adapter = plugin.providers!.linear as unknown as IssueProviderAdapter;

function issue(id: string, state: { name: string; type: string }): LinearIssueNode {
  return {
    id, identifier: `ORC-${id}`, title: id, description: null, state,
    priority: null, estimate: null, assignee: null, creator: null, labels: null,
    project: null, cycle: null, url: `https://linear.app/test/${id}`,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z",
  };
}

async function sync(nodes: LinearIssueNode[]) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ data: { team: { name: "Test", issues: {
      nodes, pageInfo: { hasNextPage: false, endCursor: null },
    } } } }),
  }));
  const result = await syncConnection(connectionId, "manual", adapter);
  expect(result.status).toBe("success");
  expect(result.failedCount).toBe(0);
  return result;
}

beforeEach(async () => {
  await initTestDb();
  const habitat = habitatRepo.createHabitat({ name: "Linear test" });
  connectionId = connectionRepo.create({
    habitatId: habitat.id, provider: "linear", name: "Linear", authMethod: "api_key",
    accessToken: "synthetic", teamId: "team", createdBy: "test",
  }).id;
});

afterEach(() => { vi.unstubAllGlobals(); closeDb(); });

describe("Linear intake sync", () => {
  it("skips newly canceled and completed issues while importing active issues", async () => {
    const result = await sync([
      issue("canceled", { name: "Won't do", type: "canceled" }),
      issue("completed", { name: "Shipped", type: "completed" }),
      issue("active", { name: "Working", type: "started" }),
    ]);
    expect(result).toMatchObject({ createdCount: 1, skippedCount: 2 });
    expect(candidateRepo.findByConnectionAndExternalId(connectionId, "canceled")).toBeNull();
    expect(candidateRepo.findByConnectionAndExternalId(connectionId, "completed")).toBeNull();
    expect(candidateRepo.findByConnectionAndExternalId(connectionId, "active")).toMatchObject({
      sourceStatus: "open", reviewStatus: "new", rawProviderPayload: { state: { name: "Working", type: "started" } },
    });
  });

  it("ignores a new candidate on cancellation and preserves a human disposition and raw state", async () => {
    await sync([issue("new", { name: "Open", type: "unstarted" }), issue("human", { name: "Open", type: "unstarted" })]);
    const human = candidateRepo.findByConnectionAndExternalId(connectionId, "human")!;
    candidateRepo.update(human.id, { reviewStatus: "needs_clarification" });
    await sync([issue("new", { name: "Won't fix", type: "canceled" }), issue("human", { name: "Declined", type: "canceled" })]);
    expect(candidateRepo.findByConnectionAndExternalId(connectionId, "new")).toMatchObject({
      sourceStatus: "closed", reviewStatus: "ignored", rawProviderPayload: { state: { name: "Won't fix", type: "canceled" } },
    });
    expect(candidateRepo.findByConnectionAndExternalId(connectionId, "human")).toMatchObject({
      sourceStatus: "closed", reviewStatus: "needs_clarification", rawProviderPayload: { state: { name: "Declined", type: "canceled" } },
    });
  });
});
