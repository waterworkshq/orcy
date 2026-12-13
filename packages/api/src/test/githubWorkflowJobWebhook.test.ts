import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { createHmac } from "crypto";
import { eq } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { habitats, pipelineEvents, taskEvents } from "../db/schema/index.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as pipelineRepo from "../repositories/pipelineEvent.js";
import {
  rebuildCache,
  resolveCiCdHabitatIdsByGithubSignature,
  resolveCiCdHabitatIdsByGitlabToken,
} from "../services/habitatSecretCache.js";
import { ciCdWebhookRoutes } from "../routes/ciCdWebhooks.js";

const WEBHOOK_SECRET = "test-cicd-webhook-secret";
const GITLAB_TOKEN = "test-gitlab-cicd-token";

function signPayload(payload: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
}

describe("CI webhooks (served authenticated Fastify + SQL.js)", () => {
  let app: FastifyInstance | null = null;
  let habitatId: string;
  let taskId: string;

  beforeEach(async () => {
    await initTestDb();
    const db = getDb();

    const habitat = habitatRepo.createHabitat({ name: "CI/CD Webhook Habitat" });
    habitatId = habitat.id;

    db.update(habitats)
      .set({
        codeReviewSettings: {
          autoApproveOnMerge: false,
          taskPattern: "",
          githubRepositories: [{ id: "101" }],
          gitlabProjects: [{ id: "202" }],
        },
        ciCdSettings: {
          githubSecret: WEBHOOK_SECRET,
          gitlabSecret: GITLAB_TOKEN,
          taskPattern: "mission/([0-9a-f-]{36})",
        },
      })
      .where(eq(habitats.id, habitatId))
      .run();

    rebuildCache();

    const column = columnRepo.createColumn({
      habitatId,
      name: "Todo",
      order: 0,
      requiresClaim: false,
    });
    const mission = missionRepo.createMission({
      habitatId,
      columnId: column.id,
      title: "CI/CD Mission",
      createdBy: "user-1",
    });
    const task = taskRepo.createTask({
      missionId: mission.id,
      title: "Fix workflow_job",
      createdBy: "user-1",
    });
    taskId = task.id;
  });

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
    closeDb();
  });

  async function buildApp(): Promise<FastifyInstance> {
    const server = Fastify({ logger: false });
    await server.register(
      async (f) => {
        await f.register(ciCdWebhookRoutes);
      },
      { prefix: "/api" },
    );
    await server.ready();
    return server;
  }

  async function postGitHubCi(
    server: FastifyInstance,
    payload: unknown,
    event = "workflow_job",
    signatureOverride?: string,
  ) {
    const rawBody = JSON.stringify(payload);
    const signature = signatureOverride ?? signPayload(rawBody, WEBHOOK_SECRET);
    return server.inject({
      method: "POST",
      url: "/api/webhooks/github-ci",
      payload: rawBody,
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-hub-signature-256": signature,
      },
    });
  }

  async function deliverCi(
    server: FastifyInstance,
    provider: "github" | "gitlab",
    kind: "parent" | "job",
    outcome: "success" | "failure",
    runId = 6100,
  ) {
    const repo = "waterworkshq/orcy";
    const branch = `mission/${taskId}`;
    const sha = "deadbeef1234";
    let res;
    if (provider === "github") {
      const status = { status: "completed", conclusion: outcome, head_branch: branch };
      const repository = { id: 101, full_name: repo };
      const payload = kind === "parent"
        ? { workflow_run: {
            ...status, id: runId, name: "CI", repository, head_sha: sha,
            html_url: `https://github.com/${repo}/actions/runs/${runId}`,
          } }
        : { repository, workflow_job: { ...status, id: 99, run_id: runId, name: "unit-tests" } };
      res = await postGitHubCi(server, { action: "completed", ...payload },
        kind === "parent" ? "workflow_run" : "workflow_job");
    } else {
      const status = outcome === "failure" ? "failed" : outcome;
      const project = { id: 202, path_with_namespace: repo, web_url: `https://gitlab.com/${repo}` };
      const payload = kind === "parent"
        ? { object_kind: "pipeline", object_attributes: { id: runId, status, ref: branch, sha } }
        : {
            object_kind: "build", pipeline_id: runId, build_status: status,
            build_id: 99, build_name: "unit-tests", ref: branch, sha,
          };
      res = await server.inject({
        method: "POST",
        url: "/api/webhooks/gitlab-ci",
        headers: { "x-gitlab-token": GITLAB_TOKEN },
        payload: { ...payload, project },
      });
    }
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "processed", taskId });
  }

  async function readPipelineEvents(server: FastifyInstance) {
    const token = jwt.sign(
      { sub: "user-1", username: "ci-test", role: "user" },
      getJwtSecret(),
      { issuer: "orcy", expiresIn: "5m" },
    );
    const res = await server.inject({
      method: "GET",
      url: `/api/tasks/${taskId}/pipeline-events`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    const rows = pipelineRepo.getByTaskId(taskId);
    expect(res.json()).toEqual({ pipelineEvents: rows });
    return rows;
  }

  describe.each(["github", "gitlab"] as const)("%s parent status authority", (provider) => {
    it.each([
      { first: "parent", second: "job", parentStatus: "failure", jobStatus: "success", firstStatus: "failure" },
      { first: "job", second: "parent", parentStatus: "failure", jobStatus: "success", firstStatus: "queued" },
      { first: "parent", second: "job", parentStatus: "success", jobStatus: "failure", firstStatus: "success" },
    ] as const)("$first then $second with $parentStatus parent and $jobStatus job", async ({
      first, second, parentStatus, jobStatus, firstStatus,
    }) => {
      app = await buildApp();
      await deliverCi(app, provider, first, first === "parent" ? parentStatus : jobStatus);
      const firstRows = await readPipelineEvents(app);
      expect(firstRows).toEqual([expect.objectContaining({
        taskId, provider, repo: "waterworkshq/orcy", runId: "6100", status: firstStatus,
      })]);

      await deliverCi(app, provider, second, second === "parent" ? parentStatus : jobStatus);
      expect(await readPipelineEvents(app)).toEqual([expect.objectContaining({
        id: firstRows[0].id, status: parentStatus, commitSha: "deadbeef1234",
      })]);
      const history = getDb().select().from(taskEvents).where(eq(taskEvents.taskId, taskId)).all();
      expect(history.map((event) => event.metadata?.pipelineStatus).sort()).toEqual(
        [parentStatus, jobStatus].sort(),
      );
    });
  });

  it("isolates matching repository and run IDs across providers", async () => {
    app = await buildApp();
    await deliverCi(app, "gitlab", "parent", "failure");
    await deliverCi(app, "github", "job", "success");

    const rows = await readPipelineEvents(app);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: "gitlab", status: "failure", runId: "6100", taskId }),
      expect.objectContaining({ provider: "github", status: "queued", runId: "6100", taskId }),
    ]));
  });

  it("accepts official GitHub workflow_job payload with top-level repository and records normalized identity", async () => {
    app = await buildApp();
    const payload = {
      action: "completed",
      workflow_job: {
        id: 9901,
        run_id: 4242,
        name: "unit-tests",
        status: "completed",
        conclusion: "success",
        head_branch: `mission/${taskId}`,
        head_sha: "deadbeef1234",
        html_url: "https://github.com/waterworkshq/orcy/actions/runs/4242/job/9901",
      },
      repository: {
        id: 101,
        full_name: "waterworkshq/orcy",
      },
    };

    const res = await postGitHubCi(app, payload);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toEqual({ status: "processed", taskId });

    const rows = pipelineRepo.getByTaskId(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      taskId,
      provider: "github",
      repo: "waterworkshq/orcy",
      runId: "4242",
      status: "queued",
      branch: `mission/${taskId}`,
      commitSha: "deadbeef1234",
    });

    const db = getDb();
    const eventRows = db.select().from(taskEvents).where(eq(taskEvents.taskId, taskId)).all();
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0].metadata).toMatchObject({
      provider: "github",
      repo: "waterworkshq/orcy",
      runId: "4242",
      pipelineStatus: "success",
      branch: `mission/${taskId}`,
    });
  });

  it("prefers top-level delivery repository over nested workflow_job.repository when both are present", async () => {
    app = await buildApp();
    const payload = {
      action: "in_progress",
      workflow_job: {
        id: 9902,
        run_id: 4243,
        name: "lint",
        status: "in_progress",
        conclusion: null,
        head_branch: `mission/${taskId}`,
        head_sha: "cafebabe",
        repository: { full_name: "nested/ignored" },
        html_url: "https://github.com/waterworkshq/orcy/actions/runs/4243/job/9902",
      },
      repository: {
        id: 101,
        full_name: "waterworkshq/orcy",
      },
    };

    const res = await postGitHubCi(app, payload);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toEqual({ status: "processed", taskId });

    const rows = pipelineRepo.getByTaskId(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0].repo).toBe("waterworkshq/orcy");
  });

  it("preserves legacy synthetic payload when only workflow_job.repository is present", async () => {
    app = await buildApp();
    const payload = {
      action: "completed",
      workflow_job: {
        id: 9903,
        run_id: 4244,
        name: "legacy",
        status: "completed",
        conclusion: "failure",
        head_branch: `mission/${taskId}`,
        head_sha: "112233",
        repository: { id: 101, full_name: "legacy/repo" },
        html_url: "https://github.com/legacy/repo/actions/runs/4244/job/9903",
      },
    };

    const res = await postGitHubCi(app, payload);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toEqual({ status: "processed", taskId });

    const rows = pipelineRepo.getByTaskId(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0].repo).toBe("legacy/repo");
    expect(rows[0].status).toBe("queued");
  });

  it.each([
    [
      "missing repository everywhere",
      (tid: string) => ({
        action: "completed",
        workflow_job: {
          id: 1,
          run_id: 100,
          status: "completed",
          conclusion: "success",
          head_branch: `mission/${tid}`,
          head_sha: "abc",
        },
      }),
    ],
    [
      "malformed top-level repository (missing full_name) even with nested repository",
      (tid: string) => ({
        action: "completed",
        repository: { full_name: "   " },
        workflow_job: {
          id: 1,
          run_id: 100,
          status: "completed",
          conclusion: "success",
          head_branch: `mission/${tid}`,
          head_sha: "abc",
          repository: { id: 101, full_name: "legacy/repo" },
        },
      }),
    ],
    [
      "null top-level repository",
      (tid: string) => ({
        action: "completed",
        repository: null,
        workflow_job: {
          id: 1,
          run_id: 100,
          status: "completed",
          conclusion: "success",
          head_branch: `mission/${tid}`,
          head_sha: "abc",
        },
      }),
    ],
    [
      "missing workflow_job",
      () => ({
        action: "completed",
        repository: { id: 101, full_name: "waterworkshq/orcy" },
      }),
    ],
    [
      "missing workflow_job.run_id",
      (tid: string) => ({
        action: "completed",
        repository: { id: 101, full_name: "waterworkshq/orcy" },
        workflow_job: {
          id: 1,
          status: "completed",
          conclusion: "success",
          head_branch: `mission/${tid}`,
          head_sha: "abc",
        },
      }),
    ],
    [
      "invalid workflow_job.run_id (non-positive)",
      (tid: string) => ({
        action: "completed",
        repository: { id: 101, full_name: "waterworkshq/orcy" },
        workflow_job: {
          id: 1,
          run_id: 0,
          status: "completed",
          conclusion: "success",
          head_branch: `mission/${tid}`,
          head_sha: "abc",
        },
      }),
    ],
    [
      "missing workflow_job.head_branch",
      () => ({
        action: "completed",
        repository: { id: 101, full_name: "waterworkshq/orcy" },
        workflow_job: {
          id: 1,
          run_id: 100,
          status: "completed",
          conclusion: "success",
          head_sha: "abc",
        },
      }),
    ],
    [
      "missing workflow_job.status",
      (tid: string) => ({
        action: "completed",
        repository: { id: 101, full_name: "waterworkshq/orcy" },
        workflow_job: {
          id: 1,
          run_id: 100,
          status: "",
          conclusion: null,
          head_branch: `mission/${tid}`,
          head_sha: "abc",
        },
      }),
    ],
    [
      "unrecognized workflow_job.status",
      (tid: string) => ({
        action: "completed",
        repository: { id: 101, full_name: "waterworkshq/orcy" },
        workflow_job: {
          id: 1,
          run_id: 100,
          status: "compeleted",
          conclusion: "success",
          head_branch: `mission/${tid}`,
          head_sha: "abc",
        },
      }),
    ],
    [
      "missing workflow_job.conclusion on completed job",
      (tid: string) => ({
        action: "completed",
        repository: { id: 101, full_name: "waterworkshq/orcy" },
        workflow_job: {
          id: 1,
          run_id: 100,
          status: "completed",
          conclusion: null,
          head_branch: `mission/${tid}`,
          head_sha: "abc",
        },
      }),
    ],
    [
      "empty workflow_job.conclusion on completed job",
      (tid: string) => ({
        action: "completed",
        repository: { id: 101, full_name: "waterworkshq/orcy" },
        workflow_job: {
          id: 1,
          run_id: 100,
          status: "completed",
          conclusion: "   ",
          head_branch: `mission/${tid}`,
          head_sha: "abc",
        },
      }),
    ],
  ])(
    "returns typed 400 validation rejection before DB effects for %s",
    async (_label, buildPayload) => {
      app = await buildApp();
      const db = getDb();
      const beforePipelines = db.select().from(pipelineEvents).all().length;
      const beforeEvents = db.select().from(taskEvents).all().length;

      const res = await postGitHubCi(app, buildPayload(taskId));
      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.payload);
      expect(body).toMatchObject({
        status: "error",
        statusCode: 400,
      });
      expect(typeof body.error).toBe("string");

      expect(db.select().from(pipelineEvents).all().length).toBe(beforePipelines);
      expect(db.select().from(taskEvents).all().length).toBe(beforeEvents);
    },
  );

  it("preserves webhook admission (rejects invalid HMAC signature with 401)", async () => {
    app = await buildApp();
    const payload = {
      action: "completed",
      repository: { id: 101, full_name: "waterworkshq/orcy" },
      workflow_job: {
        id: 1,
        run_id: 100,
        status: "completed",
        conclusion: "success",
        head_branch: `mission/${taskId}`,
        head_sha: "abc",
      },
    };

    const res = await postGitHubCi(app, payload, "workflow_job", "sha256=deadbeef");
    expect(res.statusCode).toBe(401);
  });

  it("preserves parent workflow_run handling and artifacts", async () => {
    app = await buildApp();
    const workflowRunPayload = {
      action: "completed",
      workflow_run: {
        id: 7777,
        name: "CI",
        status: "completed",
        conclusion: "failure",
        head_branch: `mission/${taskId}`,
        head_sha: "aaa111",
        repository: { id: 101, full_name: "waterworkshq/orcy" },
        html_url: "https://github.com/waterworkshq/orcy/actions/runs/7777",
      },
    };

    const runRes = await postGitHubCi(app, workflowRunPayload, "workflow_run");
    expect(runRes.statusCode).toBe(200);
    expect(JSON.parse(runRes.payload)).toEqual({ status: "processed", taskId });

    const taskAfterRun = taskRepo.getTaskById(taskId);
    expect(taskAfterRun?.artifacts).toEqual([
      expect.objectContaining({
        type: "log",
        url: "https://github.com/waterworkshq/orcy/actions/runs/7777",
        description: "CI failed",
      }),
    ]);
  });

  it("enforces authenticated habitat scope and refuses tasks outside the signing habitat", async () => {
    app = await buildApp();
    const db = getDb();

    const otherHabitat = habitatRepo.createHabitat({ name: "Other Habitat" });
    db.update(habitats)
      .set({
        ciCdSettings: {
          githubSecret: "other-habitat-secret",
          gitlabSecret: null,
          taskPattern: "mission/([0-9a-f-]{36})",
        },
      })
      .where(eq(habitats.id, otherHabitat.id))
      .run();
    rebuildCache();

    const otherColumn = columnRepo.createColumn({
      habitatId: otherHabitat.id,
      name: "Todo",
      order: 0,
      requiresClaim: false,
    });
    const otherMission = missionRepo.createMission({
      habitatId: otherHabitat.id,
      columnId: otherColumn.id,
      title: "Other Mission",
      createdBy: "user-1",
    });
    const otherTask = taskRepo.createTask({
      missionId: otherMission.id,
      title: "Other Task",
      createdBy: "user-1",
    });

    const payload = {
      action: "completed",
      repository: { id: 101, full_name: "waterworkshq/orcy" },
      workflow_job: {
        id: 8801,
        run_id: 8800,
        status: "completed",
        conclusion: "success",
        head_branch: `mission/${otherTask.id}`,
        head_sha: "abc999",
      },
    };

    const res = await postGitHubCi(app, payload);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toEqual({ status: "no_matching_task" });
    expect(pipelineRepo.getByTaskId(otherTask.id)).toHaveLength(0);
    expect(db.select().from(taskEvents).where(eq(taskEvents.taskId, otherTask.id)).all()).toHaveLength(0);
  });

  it("refuses ambiguous webhook signatures shared across multiple habitats", async () => {
    app = await buildApp();
    const db = getDb();

    const duplicateHabitat = habitatRepo.createHabitat({ name: "Duplicate Secret Habitat" });
    db.update(habitats)
      .set({
        ciCdSettings: {
          githubSecret: WEBHOOK_SECRET,
          gitlabSecret: "shared-gitlab-token",
          taskPattern: "mission/([0-9a-f-]{36})",
        },
      })
      .where(eq(habitats.id, duplicateHabitat.id))
      .run();

    db.update(habitats)
      .set({
        ciCdSettings: {
          githubSecret: WEBHOOK_SECRET,
          gitlabSecret: "shared-gitlab-token",
          taskPattern: "mission/([0-9a-f-]{36})",
        },
      })
      .where(eq(habitats.id, habitatId))
      .run();

    rebuildCache();

    const payload = {
      action: "completed",
      repository: { id: 101, full_name: "waterworkshq/orcy" },
      workflow_job: {
        id: 8802,
        run_id: 8801,
        status: "completed",
        conclusion: "success",
        head_branch: `mission/${taskId}`,
        head_sha: "abc999",
      },
    };
    const rawBody = JSON.stringify(payload);
    const sig = signPayload(rawBody, WEBHOOK_SECRET);

    expect(resolveCiCdHabitatIdsByGithubSignature(rawBody, sig)).toHaveLength(2);
    expect(resolveCiCdHabitatIdsByGitlabToken("shared-gitlab-token")).toHaveLength(2);

    const res = await postGitHubCi(app, payload);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toEqual({ status: "ambiguous_signature_habitat" });
    expect(pipelineRepo.getByTaskId(taskId)).toHaveLength(0);
  });

  it("scopes pipeline lookup by Task->Mission->Habitat ancestry across mixed-habitat rows and repeated updates", async () => {
    app = await buildApp();
    const db = getDb();

    const otherHabitat = habitatRepo.createHabitat({ name: "Other Scoped Habitat" });
    db.update(habitats)
      .set({
        ciCdSettings: {
          githubSecret: "other-scoped-secret",
          gitlabSecret: null,
          taskPattern: "mission/([0-9a-f-]{36})",
        },
      })
      .where(eq(habitats.id, otherHabitat.id))
      .run();
    rebuildCache();

    const otherColumn = columnRepo.createColumn({
      habitatId: otherHabitat.id,
      name: "Todo",
      order: 0,
      requiresClaim: false,
    });
    const otherMission = missionRepo.createMission({
      habitatId: otherHabitat.id,
      columnId: otherColumn.id,
      title: "Other Scoped Mission",
      createdBy: "user-1",
    });
    const otherTask = taskRepo.createTask({
      missionId: otherMission.id,
      title: "Other Scoped Task",
      createdBy: "user-1",
    });

    // Seed a colliding (provider, repo, runId) row in the OTHER habitat first.
    const otherRow = pipelineRepo.createPipelineEvent({
      taskId: otherTask.id,
      provider: "github",
      repo: "waterworkshq/orcy",
      runId: "9001",
      status: "queued",
      branch: `mission/${otherTask.id}`,
      commitSha: "other-sha",
    });

    // Repository lookup scoped to our habitat must not return the other habitat's row.
    expect(
      pipelineRepo.findByProviderAndRunIdForHabitat(
        "github",
        "waterworkshq/orcy",
        "9001",
        habitatId,
      ),
    ).toBeNull();
    expect(
      pipelineRepo.findByProviderAndRunIdForHabitat(
        "github",
        "waterworkshq/orcy",
        "9001",
        otherHabitat.id,
      )?.id,
    ).toBe(otherRow.id);

    // First delivery for our habitat creates its own scoped row.
    const firstRes = await postGitHubCi(app, {
      action: "in_progress",
      repository: { id: 101, full_name: "waterworkshq/orcy" },
      workflow_job: {
        id: 1,
        run_id: 9001,
        status: "in_progress",
        conclusion: null,
        head_branch: `mission/${taskId}`,
        head_sha: "sha-1",
      },
    });
    expect(firstRes.statusCode).toBe(200);
    expect(pipelineRepo.getByTaskId(taskId)).toHaveLength(1);

    // Repeated valid update for our habitat updates the same scoped row (no duplicate insert)
    // and leaves the other habitat's row untouched.
    const secondRes = await postGitHubCi(app, {
      action: "completed",
      repository: { id: 101, full_name: "waterworkshq/orcy" },
      workflow_job: {
        id: 1,
        run_id: 9001,
        status: "completed",
        conclusion: "success",
        head_branch: `mission/${taskId}`,
        head_sha: "sha-2",
      },
    });
    expect(secondRes.statusCode).toBe(200);

    const ourRows = pipelineRepo.getByTaskId(taskId);
    expect(ourRows).toHaveLength(1);
    expect(ourRows[0].status).toBe("queued");
    expect(ourRows[0].commitSha).toBe("sha-2");

    const otherRows = pipelineRepo.getByTaskId(otherTask.id);
    expect(otherRows).toHaveLength(1);
    expect(otherRows[0].status).toBe("queued");
    expect(otherRows[0].commitSha).toBe("other-sha");
  });

  it("returns no_matching_task without 400 when workflow_job.head_branch is null (tag-triggered job)", async () => {
    app = await buildApp();
    const db = getDb();
    const beforePipelines = db.select().from(pipelineEvents).all().length;

    const res = await postGitHubCi(app, {
      action: "completed",
      repository: { id: 101, full_name: "waterworkshq/orcy" },
      workflow_job: {
        id: 1,
        run_id: 9002,
        status: "completed",
        conclusion: "success",
        head_branch: null,
        head_sha: "tagsha",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload)).toEqual({ status: "no_matching_task" });
    expect(db.select().from(pipelineEvents).all().length).toBe(beforePipelines);
  });

  it("enforces authenticated habitat scope and refuses ambiguous tokens on /webhooks/gitlab-ci", async () => {
    app = await buildApp();
    const db = getDb();

    db.update(habitats)
      .set({
        ciCdSettings: {
          githubSecret: WEBHOOK_SECRET,
          gitlabSecret: "hab1-gitlab-token",
          taskPattern: "mission/([0-9a-f-]{36})",
        },
      })
      .where(eq(habitats.id, habitatId))
      .run();

    const otherHabitat = habitatRepo.createHabitat({ name: "Other GitLab Habitat" });
    db.update(habitats)
      .set({
        ciCdSettings: {
          githubSecret: null,
          gitlabSecret: "hab2-gitlab-token",
          taskPattern: "mission/([0-9a-f-]{36})",
        },
      })
      .where(eq(habitats.id, otherHabitat.id))
      .run();
    rebuildCache();

    const otherColumn = columnRepo.createColumn({
      habitatId: otherHabitat.id,
      name: "Todo",
      order: 0,
      requiresClaim: false,
    });
    const otherMission = missionRepo.createMission({
      habitatId: otherHabitat.id,
      columnId: otherColumn.id,
      title: "Other GitLab Mission",
      createdBy: "user-1",
    });
    const otherTask = taskRepo.createTask({
      missionId: otherMission.id,
      title: "Other GitLab Task",
      createdBy: "user-1",
    });

    // Delivery authenticated for habitat 1 referencing a task in habitat 2 is refused.
    const crossRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/gitlab-ci",
      headers: {
        "content-type": "application/json",
        "x-gitlab-token": "hab1-gitlab-token",
      },
      payload: {
        object_kind: "pipeline",
        object_attributes: {
          id: 501,
          status: "success",
          ref: `mission/${otherTask.id}`,
          sha: "gl1",
        },
        project: {
          id: 202,
          path_with_namespace: "waterworkshq/orcy",
          web_url: "https://gitlab.com/waterworkshq/orcy",
        },
      },
    });
    expect(crossRes.statusCode).toBe(200);
    expect(JSON.parse(crossRes.payload)).toEqual({ status: "no_matching_task" });
    expect(pipelineRepo.getByTaskId(otherTask.id)).toHaveLength(0);

    // Duplicate GitLab token across two habitats is refused as ambiguous.
    db.update(habitats)
      .set({
        ciCdSettings: {
          githubSecret: null,
          gitlabSecret: "hab1-gitlab-token",
          taskPattern: "mission/([0-9a-f-]{36})",
        },
      })
      .where(eq(habitats.id, otherHabitat.id))
      .run();
    rebuildCache();

    const ambigRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/gitlab-ci",
      headers: {
        "content-type": "application/json",
        "x-gitlab-token": "hab1-gitlab-token",
      },
      payload: {
        object_kind: "build",
        build_id: 77,
        build_name: "test",
        build_status: "success",
        ref: `mission/${taskId}`,
        sha: "gl2",
        pipeline_id: 502,
        project: {
          id: 202,
          path_with_namespace: "waterworkshq/orcy",
          web_url: "https://gitlab.com/waterworkshq/orcy",
        },
      },
    });
    expect(ambigRes.statusCode).toBe(200);
    expect(JSON.parse(ambigRes.payload)).toEqual({ status: "ambiguous_signature_habitat" });
    expect(pipelineRepo.getByTaskId(taskId)).toHaveLength(0);
  });
});
