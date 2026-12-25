import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { validatorCompiler, serializerCompiler } from "fastify-type-provider-zod";
import jwt from "jsonwebtoken";
import { closeDb, initTestDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as connectionRepo from "../repositories/integrationConnection.js";
import * as candidateRepo from "../repositories/externalIntakeCandidate.js";
import { syncExternalIssue } from "../services/integrations/syncService.js";
import { normalizeGitHubIssue } from "../services/integrations/githubAdapter.js";
import { normalizeJiraIssue } from "../services/integrations/jiraAdapter.js";
import { registerErrorHandler } from "../errors/plugin.js";
import { integrationRoutes } from "../routes/integrations.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import type { IntegrationConnection } from "@orcy/shared";

const MARKER = "_orcyReviewDispositionOrigin";
const AUTO = "source_closed_auto";

let habitatId: string;
let ghConn: IntegrationConnection;
let jiraConn: IntegrationConnection;
let app: FastifyInstance;
let token: string;

function githubIssue(state: "open" | "closed", updatedAt: string, title = "GH issue") {
  return normalizeGitHubIssue("acme", "repo", {
    id: 42,
    node_id: "gh-42",
    number: 42,
    title,
    body: "body",
    state,
    html_url: "https://github.com/acme/repo/issues/42",
    labels: [{ name: "bug" }],
    user: { login: "octocat" },
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: updatedAt,
  });
}

function jiraIssue(state: "open" | "closed", updated: string, summary = "Jira issue") {
  const statusName = state === "closed" ? "Done" : "In Progress";
  return normalizeJiraIssue(
    {
      id: "10001",
      key: "PROJ-1",
      self: "https://mysite.atlassian.net/rest/api/3/issue/10001",
      fields: {
        summary,
        description: null,
        status: { name: statusName, statusCategory: { name: statusName } },
        priority: { name: "High", id: "2" },
        issuetype: { name: "Bug", id: "1" },
        labels: ["backend"],
        components: [{ name: "Auth" }],
        assignee: null,
        reporter: null,
        project: { key: "PROJ", name: "Proj", id: "1" },
        created: "2026-03-19T14:30:00.000+0000",
        updated,
      },
    },
    jiraConn,
  );
}

function makeConnection(provider: "github" | "jira"): IntegrationConnection {
  return connectionRepo.create({
    habitatId,
    provider,
    name: provider,
    authMethod: provider === "github" ? "pat" : "api_key",
    accessToken: "token",
    ...(provider === "github"
      ? { repositoryOwner: "acme", repositoryName: "repo" }
      : { projectKey: "PROJ", externalTenantId: "cloud-1", externalBaseUrl: "https://mysite.atlassian.net" }),
    autoImport: false,
    pullEnabled: true,
    createdBy: "user-1",
  });
}

function post(path: string) {
  return app.inject({
    method: "POST",
    url: `/api/v1/intake-candidates/${path}`,
    headers: { authorization: `Bearer ${token}` },
  });
}

beforeAll(async () => {
  token = jwt.sign({ sub: "reviewer-1", username: "reviewer", role: "editor" }, getJwtSecret(), {
    issuer: "orcy",
    expiresIn: "1h",
  });
  app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await registerErrorHandler(app);
  await app.register(async (f) => { await f.register(integrationRoutes); }, { prefix: "/api/v1" });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await initTestDb();
  habitatId = habitatRepo.createHabitat({ name: "Reopen habitat" }).id;
  columnRepo.createColumn({ habitatId, name: "Todo", order: 0, requiresClaim: false });
  ghConn = makeConnection("github");
  jiraConn = makeConnection("jira");
});

afterEach(() => closeDb());

describe("intake source reopen disposition", () => {
  it("restores a GitHub candidate suppressed by source close when it reopens", () => {
    syncExternalIssue(ghConn, githubIssue("open", "2026-01-01T00:00:00.000Z"));
    const created = candidateRepo.findByConnectionAndExternalId(ghConn.id, "gh-42")!;
    syncExternalIssue(ghConn, githubIssue("closed", "2026-01-02T00:00:00.000Z"));
    const closed = candidateRepo.getById(created.id)!;
    expect(closed.reviewStatus).toBe("ignored");
    expect(closed.rawProviderPayload).toEqual({ [MARKER]: AUTO });

    syncExternalIssue(ghConn, githubIssue("open", "2026-01-03T00:00:00.000Z"));
    const reopened = candidateRepo.getById(created.id)!;
    expect(reopened.reviewStatus).toBe("new");
    expect(reopened.sourceStatus).toBe("open");
    expect(reopened.rawProviderPayload).toBeNull();
  });

  it("records source-closed provenance on a Jira close while preserving provider fields", () => {
    syncExternalIssue(jiraConn, jiraIssue("open", "2026-03-20T14:30:00.000+0000"));
    const created = candidateRepo.findByConnectionAndExternalId(jiraConn.id, "10001")!;
    syncExternalIssue(jiraConn, jiraIssue("closed", "2026-03-21T14:30:00.000+0000"));
    const closed = candidateRepo.getById(created.id)!;
    expect(closed.reviewStatus).toBe("ignored");
    expect(closed.rawProviderPayload).toMatchObject({ summary: "Jira issue", [MARKER]: AUTO });
  });

  it("restores a Jira candidate on reopen and clears the provenance marker", () => {
    syncExternalIssue(jiraConn, jiraIssue("open", "2026-03-20T14:30:00.000+0000"));
    const created = candidateRepo.findByConnectionAndExternalId(jiraConn.id, "10001")!;
    syncExternalIssue(jiraConn, jiraIssue("closed", "2026-03-21T14:30:00.000+0000"));
    syncExternalIssue(
      jiraConn,
      jiraIssue("open", "2026-03-22T14:30:00.000+0000", "Reopened Jira issue"),
    );
    const reopened = candidateRepo.getById(created.id)!;
    expect(reopened.reviewStatus).toBe("new");
    expect(reopened.rawProviderPayload).toMatchObject({ summary: "Reopened Jira issue" });
    expect(reopened.rawProviderPayload).not.toHaveProperty(MARKER);
  });

  it("keeps the provenance marker while the source remains closed", () => {
    syncExternalIssue(jiraConn, jiraIssue("open", "2026-03-20T14:30:00.000+0000"));
    const created = candidateRepo.findByConnectionAndExternalId(jiraConn.id, "10001")!;
    syncExternalIssue(jiraConn, jiraIssue("closed", "2026-03-21T14:30:00.000+0000"));
    syncExternalIssue(jiraConn, jiraIssue("closed", "2026-03-22T14:30:00.000+0000", "Closing note"));
    const stillClosed = candidateRepo.getById(created.id)!;
    expect(stillClosed.reviewStatus).toBe("ignored");
    expect(stillClosed.rawProviderPayload).toMatchObject({ summary: "Closing note", [MARKER]: AUTO });
    syncExternalIssue(jiraConn, jiraIssue("open", "2026-03-23T14:30:00.000+0000"));
    expect(candidateRepo.getById(created.id)!.reviewStatus).toBe("new");
  });

  it("strips the provenance marker on human ignore so reopen stays ignored", async () => {
    syncExternalIssue(ghConn, githubIssue("open", "2026-01-01T00:00:00.000Z"));
    const created = candidateRepo.findByConnectionAndExternalId(ghConn.id, "gh-42")!;
    candidateRepo.update(created.id, {
      reviewStatus: "ignored",
      sourceStatus: "closed",
      rawProviderPayload: { providerField: "kept", [MARKER]: AUTO },
    });
    const res = await post(`${created.id}/ignore`);
    expect(res.statusCode).toBe(200);
    const ignored = candidateRepo.getById(created.id)!;
    expect(ignored.reviewStatus).toBe("ignored");
    expect(ignored.rawProviderPayload).toEqual({ providerField: "kept" });
    syncExternalIssue(ghConn, githubIssue("open", "2026-01-03T00:00:00.000Z"));
    expect(candidateRepo.getById(created.id)!.reviewStatus).toBe("ignored");
  });

  it("strips the provenance marker on needs-clarification", async () => {
    syncExternalIssue(ghConn, githubIssue("open", "2026-01-01T00:00:00.000Z"));
    const created = candidateRepo.findByConnectionAndExternalId(ghConn.id, "gh-42")!;
    candidateRepo.update(created.id, {
      reviewStatus: "ignored",
      rawProviderPayload: { [MARKER]: AUTO },
    });
    const res = await post(`${created.id}/needs-clarification`);
    expect(res.statusCode).toBe(200);
    const updated = candidateRepo.getById(created.id)!;
    expect(updated.reviewStatus).toBe("needs_clarification");
    expect(updated.rawProviderPayload).not.toHaveProperty(MARKER);
  });

  it("does not restore a candidate that was ignored by a human", () => {
    syncExternalIssue(jiraConn, jiraIssue("open", "2026-03-20T14:30:00.000+0000"));
    const created = candidateRepo.findByConnectionAndExternalId(jiraConn.id, "10001")!;
    candidateRepo.update(created.id, { reviewStatus: "ignored" });
    syncExternalIssue(jiraConn, jiraIssue("closed", "2026-03-21T14:30:00.000+0000"));
    syncExternalIssue(jiraConn, jiraIssue("open", "2026-03-22T14:30:00.000+0000"));
    expect(candidateRepo.getById(created.id)!.reviewStatus).toBe("ignored");
  });

  it("ignores a source_closed_auto marker injected in provider payload", () => {
    syncExternalIssue(jiraConn, {
      ...jiraIssue("open", "2026-03-20T14:30:00.000+0000"),
      rawProviderPayload: { summary: "Injected", [MARKER]: AUTO },
    });
    const created = candidateRepo.findByConnectionAndExternalId(jiraConn.id, "10001")!;
    expect(created.rawProviderPayload).not.toHaveProperty(MARKER);
    candidateRepo.update(created.id, { reviewStatus: "ignored", rawProviderPayload: {} });
    for (const updated of ["2026-03-21T14:30:00.000+0000", "2026-03-22T14:30:00.000+0000"]) {
      syncExternalIssue(jiraConn, {
        ...jiraIssue("open", updated),
        rawProviderPayload: { summary: "Injected", [MARKER]: AUTO },
      });
      const row = candidateRepo.getById(created.id)!;
      expect(row.reviewStatus).toBe("ignored");
      expect(row.rawProviderPayload).not.toHaveProperty(MARKER);
    }
  });

  it("preserves a legacy ambiguous ignored candidate on reopen", () => {
    syncExternalIssue(ghConn, githubIssue("open", "2026-01-01T00:00:00.000Z"));
    const created = candidateRepo.findByConnectionAndExternalId(ghConn.id, "gh-42")!;
    candidateRepo.update(created.id, {
      reviewStatus: "ignored",
      sourceStatus: "closed",
      rawProviderPayload: null,
    });
    syncExternalIssue(ghConn, githubIssue("open", "2026-01-03T00:00:00.000Z"));
    const row = candidateRepo.getById(created.id)!;
    expect(row.reviewStatus).toBe("ignored");
    expect(row.sourceStatus).toBe("open");
  });

  it.each(["promoted", "needs_clarification"] as const)(
    "leaves %s candidates unchanged across close and reopen",
    (reviewStatus) => {
      syncExternalIssue(ghConn, githubIssue("open", "2026-01-01T00:00:00.000Z"));
      const created = candidateRepo.findByConnectionAndExternalId(ghConn.id, "gh-42")!;
      candidateRepo.update(created.id, { reviewStatus });
      syncExternalIssue(ghConn, githubIssue("closed", "2026-01-02T00:00:00.000Z"));
      syncExternalIssue(ghConn, githubIssue("open", "2026-01-03T00:00:00.000Z"));
      expect(candidateRepo.getById(created.id)!.reviewStatus).toBe(reviewStatus);
    },
  );

  it("skips a stale reopen snapshot without restoring the candidate", () => {
    syncExternalIssue(ghConn, githubIssue("open", "2026-01-01T00:00:00.000Z"));
    const created = candidateRepo.findByConnectionAndExternalId(ghConn.id, "gh-42")!;
    syncExternalIssue(ghConn, githubIssue("closed", "2026-01-03T00:00:00.000Z"));
    const stale = syncExternalIssue(ghConn, githubIssue("open", "2026-01-02T00:00:00.000Z"));
    expect(stale.action).toBe("skipped");
    const row = candidateRepo.getById(created.id)!;
    expect(row.reviewStatus).toBe("ignored");
    expect(row.sourceStatus).toBe("closed");
    syncExternalIssue(ghConn, githubIssue("open", "2026-01-04T00:00:00.000Z"));
    expect(candidateRepo.getById(created.id)!.reviewStatus).toBe("new");
  });

  it("keeps explicit API recovery available for an ignored candidate", async () => {
    syncExternalIssue(ghConn, githubIssue("open", "2026-01-01T00:00:00.000Z"));
    const created = candidateRepo.findByConnectionAndExternalId(ghConn.id, "gh-42")!;
    candidateRepo.update(created.id, { reviewStatus: "ignored", sourceStatus: "closed" });
    const res = await post(`${created.id}/promote`);
    expect(res.statusCode).toBe(201);
    const promoted = candidateRepo.getById(created.id)!;
    expect(promoted.reviewStatus).toBe("promoted");
    expect(promoted.promotedMissionId).toBe(res.json().mission.id);
  });
});
