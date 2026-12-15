import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { createHmac } from "crypto";
import { eq } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { habitats, pipelineEvents, tasks } from "../db/schema/index.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as pipelineRepo from "../repositories/pipelineEvent.js";
import { rebuildCache } from "../services/habitatSecretCache.js";
import { ciCdWebhookRoutes } from "../routes/ciCdWebhooks.js";

const WEBHOOK_SECRET = "test-cicd-artifact-secret";
const GITLAB_TOKEN = "test-gitlab-artifact-token";

function signPayload(payload: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
}

describe("CI log artifact truth and run ordering (served Fastify + SQL.js)", () => {
  let app: FastifyInstance | null = null;
  let habitatId: string;
  let taskId: string;

  beforeEach(async () => {
    await initTestDb();
    const db = getDb();

    const habitat = habitatRepo.createHabitat({ name: "CI/CD Artifact Habitat" });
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
      title: "CI/CD Artifact Mission",
      createdBy: "user-1",
    });
    const task = taskRepo.createTask({
      missionId: mission.id,
      title: "Verify CI log artifacts and ordering",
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

  async function postGitHubRun(
    server: FastifyInstance,
    overrides: {
      id?: number;
      name?: string;
      omitName?: boolean;
      status: string;
      conclusion: string | null;
      head_sha?: string;
      html_url?: string;
      run_attempt?: number;
      updated_at?: string;
    },
  ) {
    const runId = overrides.id ?? 1001;
    const payload = {
      action: overrides.status === "completed" ? "completed" : overrides.status,
      workflow_run: {
        id: runId,
        ...(overrides.omitName ? {} : { name: overrides.name ?? "CI" }),
        status: overrides.status,
        conclusion: overrides.conclusion,
        head_branch: `mission/${taskId}`,
        head_sha: overrides.head_sha ?? "sha-1",
        repository: { id: 101, full_name: "waterworkshq/orcy" },
        html_url:
          overrides.html_url ?? `https://github.com/waterworkshq/orcy/actions/runs/${runId}`,
        ...(overrides.run_attempt !== undefined ? { run_attempt: overrides.run_attempt } : {}),
        ...(overrides.updated_at !== undefined ? { updated_at: overrides.updated_at } : {}),
      },
    };
    const rawBody = JSON.stringify(payload);
    const res = await server.inject({
      method: "POST",
      url: "/api/webhooks/github-ci",
      payload: rawBody,
      headers: {
        "content-type": "application/json",
        "x-github-event": "workflow_run",
        "x-hub-signature-256": signPayload(rawBody, WEBHOOK_SECRET),
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "processed", taskId });
  }

  async function postGitHubJob(
    server: FastifyInstance,
    overrides: {
      runId: number;
      status: string;
      conclusion: string | null;
      run_attempt?: number;
    },
  ) {
    const payload = {
      action: overrides.status === "completed" ? "completed" : overrides.status,
      repository: { id: 101, full_name: "waterworkshq/orcy" },
      workflow_job: {
        id: 555,
        run_id: overrides.runId,
        name: "unit-tests",
        status: overrides.status,
        conclusion: overrides.conclusion,
        head_branch: `mission/${taskId}`,
        head_sha: "sha-job",
        ...(overrides.run_attempt !== undefined ? { run_attempt: overrides.run_attempt } : {}),
      },
    };
    const rawBody = JSON.stringify(payload);
    const res = await server.inject({
      method: "POST",
      url: "/api/webhooks/github-ci",
      payload: rawBody,
      headers: {
        "content-type": "application/json",
        "x-github-event": "workflow_job",
        "x-hub-signature-256": signPayload(rawBody, WEBHOOK_SECRET),
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "processed", taskId });
  }

  async function postGitLabPipeline(
    server: FastifyInstance,
    overrides: {
      id?: number;
      status: string;
      sha?: string;
      finished_at?: string | null;
      created_at?: string;
    },
  ) {
    const runId = overrides.id ?? 2001;
    const finishedAt = overrides.finished_at ?? null;
    const res = await server.inject({
      method: "POST",
      url: "/api/webhooks/gitlab-ci",
      headers: { "x-gitlab-token": GITLAB_TOKEN },
      payload: {
        object_kind: "pipeline",
        object_attributes: {
          id: runId,
          ref: `mission/${taskId}`,
          sha: overrides.sha ?? "gl-sha-1",
          status: overrides.status,
          detailed_status: overrides.status,
          created_at: overrides.created_at ?? "2026-01-01T09:00:00.000Z",
          finished_at: finishedAt,
          duration: finishedAt ? 60 : null,
          queued_duration: 10,
        },
        project: {
          id: 202,
          path_with_namespace: "waterworkshq/orcy",
          web_url: "https://gitlab.com/waterworkshq/orcy",
        },
      },
    });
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
    return res.json().pipelineEvents as Array<Record<string, unknown>>;
  }

  it("GitHub non-failure states (queued, in_progress, cancelled) produce no failed label, and progression + replay converge to one artifact", async () => {
    app = await buildApp();

    await postGitHubRun(app, { id: 1001, status: "queued", conclusion: null, run_attempt: 1 });
    let artifacts = taskRepo.getTaskById(taskId)!.artifacts;
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0].description).toBe("CI queued");
    expect(artifacts[0].description.toLowerCase()).not.toContain("fail");

    await postGitHubRun(app, { id: 1001, status: "in_progress", conclusion: null, run_attempt: 1 });
    artifacts = taskRepo.getTaskById(taskId)!.artifacts;
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0].description).toBe("CI running");
    expect(artifacts[0].description.toLowerCase()).not.toContain("fail");

    await postGitHubRun(app, {
      id: 1001,
      status: "completed",
      conclusion: "cancelled",
      run_attempt: 1,
    });
    artifacts = taskRepo.getTaskById(taskId)!.artifacts;
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0].description).toBe("CI cancelled");
    expect(artifacts[0].description.toLowerCase()).not.toContain("fail");

    // Second run progresses queued -> in_progress -> success -> replayed success
    await postGitHubRun(app, { id: 1002, status: "queued", conclusion: null, run_attempt: 1 });
    await postGitHubRun(app, { id: 1002, status: "in_progress", conclusion: null, run_attempt: 1 });
    await postGitHubRun(app, {
      id: 1002,
      status: "completed",
      conclusion: "success",
      run_attempt: 1,
    });
    await postGitHubRun(app, {
      id: 1002,
      status: "completed",
      conclusion: "success",
      run_attempt: 1,
    });

    artifacts = taskRepo.getTaskById(taskId)!.artifacts;
    expect(artifacts).toHaveLength(2);
    expect(artifacts.map((a) => ({ url: a.url, description: a.description }))).toEqual([
      { url: "https://github.com/waterworkshq/orcy/actions/runs/1001", description: "CI cancelled" },
      { url: "https://github.com/waterworkshq/orcy/actions/runs/1002", description: "CI passed" },
    ]);

    // Real failure on a third run still displays failed
    await postGitHubRun(app, {
      id: 1003,
      status: "completed",
      conclusion: "failure",
      run_attempt: 1,
    });
    artifacts = taskRepo.getTaskById(taskId)!.artifacts;
    expect(artifacts).toHaveLength(3);
    expect(artifacts[2].description).toBe("CI failed");
  });

  it("GitLab non-failure states (pending, running, canceled) produce no failed label, and progression + replay converge to one artifact", async () => {
    app = await buildApp();

    await postGitLabPipeline(app, { id: 2001, status: "pending" });
    let artifacts = taskRepo.getTaskById(taskId)!.artifacts;
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0].description).toBe("Pipeline queued");
    expect(artifacts[0].description.toLowerCase()).not.toContain("fail");

    await postGitLabPipeline(app, { id: 2001, status: "running" });
    artifacts = taskRepo.getTaskById(taskId)!.artifacts;
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0].description).toBe("Pipeline running");
    expect(artifacts[0].description.toLowerCase()).not.toContain("fail");

    await postGitLabPipeline(app, { id: 2001, status: "canceled" });
    artifacts = taskRepo.getTaskById(taskId)!.artifacts;
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0].description).toBe("Pipeline cancelled");
    expect(artifacts[0].description.toLowerCase()).not.toContain("fail");

    // Replayed canceled keeps one artifact
    await postGitLabPipeline(app, { id: 2001, status: "canceled" });
    expect(taskRepo.getTaskById(taskId)!.artifacts).toHaveLength(1);

    // Distinct run progresses to success and replays
    await postGitLabPipeline(app, { id: 2002, status: "pending" });
    await postGitLabPipeline(app, { id: 2002, status: "running" });
    await postGitLabPipeline(app, { id: 2002, status: "success" });
    await postGitLabPipeline(app, { id: 2002, status: "success" });

    artifacts = taskRepo.getTaskById(taskId)!.artifacts;
    expect(artifacts).toHaveLength(2);
    expect(artifacts.map((a) => ({ url: a.url, description: a.description }))).toEqual([
      { url: "https://gitlab.com/waterworkshq/orcy/-/pipelines/2001", description: "Pipeline cancelled" },
      { url: "https://gitlab.com/waterworkshq/orcy/-/pipelines/2002", description: "Pipeline passed" },
    ]);

    // Real failure still displays failed
    await postGitLabPipeline(app, { id: 2003, status: "failed" });
    artifacts = taskRepo.getTaskById(taskId)!.artifacts;
    expect(artifacts).toHaveLength(3);
    expect(artifacts[2].description).toBe("Pipeline failed");
  });

  it("preserves user-provided and unrelated artifacts while converging CI log artifacts per run and role", async () => {
    app = await buildApp();
    const runUrl = "https://github.com/waterworkshq/orcy/actions/runs/3001";
    const db = getDb();

    // Seed pre-existing artifacts: PR, unrelated log, user-provided log at same URL, and legacy duplicate CI logs
    db.update(tasks)
      .set({
        artifacts: [
          { type: "pr", url: "https://github.com/waterworkshq/orcy/pull/99", description: "PR #99" },
          { type: "log", url: "https://logs.example.com/manual", description: "Manual stderr" },
          { type: "log", url: runUrl, description: "Operator note on run 3001" },
          { type: "log", url: runUrl, description: "CI failed", createdAt: "2026-12-01T00:00:00.000Z" },
          { type: "log", url: runUrl, description: "CI queued", createdAt: "2026-12-01T00:00:01.000Z" },
        ],
      })
      .where(eq(tasks.id, taskId))
      .run();

    await postGitHubRun(app, {
      id: 3001,
      name: "CI",
      status: "completed",
      conclusion: "success",
      run_attempt: 2,
    });
    // Different workflow role on another run stays independent
    await postGitHubRun(app, {
      id: 3002,
      name: "Deploy",
      status: "completed",
      conclusion: "failure",
      run_attempt: 1,
    });

    const artifacts = taskRepo.getTaskById(taskId)!.artifacts;
    expect(artifacts.map((a) => ({ type: a.type, url: a.url, description: a.description }))).toEqual([
      { type: "pr", url: "https://github.com/waterworkshq/orcy/pull/99", description: "PR #99" },
      { type: "log", url: "https://logs.example.com/manual", description: "Manual stderr" },
      { type: "log", url: runUrl, description: "Operator note on run 3001" },
      { type: "log", url: runUrl, description: "CI passed" },
      {
        type: "log",
        url: "https://github.com/waterworkshq/orcy/actions/runs/3002",
        description: "Deploy failed",
      },
    ]);
  });

  it("retains terminal failure when delayed in_progress arrives (with same attempt or absent attempt identity) and keeps exact replay stable", async () => {
    app = await buildApp();

    // Case A: GitHub with explicit run_attempt: 1
    await postGitHubRun(app, {
      id: 4001,
      status: "completed",
      conclusion: "failure",
      head_sha: "sha-final",
      run_attempt: 1,
    });
    await postGitHubRun(app, {
      id: 4001,
      status: "in_progress",
      conclusion: null,
      head_sha: "sha-stale",
      run_attempt: 1,
    });

    // Case B: GitHub with absent attempt identity
    await postGitHubRun(app, {
      id: 4002,
      status: "completed",
      conclusion: "failure",
      head_sha: "sha-no-attempt",
    });
    await postGitHubRun(app, {
      id: 4002,
      status: "in_progress",
      conclusion: null,
      head_sha: "sha-no-attempt-late",
    });
    // Exact replay on 4002
    await postGitHubRun(app, {
      id: 4002,
      status: "completed",
      conclusion: "failure",
      head_sha: "sha-no-attempt",
    });

    // Case C: GitLab terminal failure followed by delayed running
    await postGitLabPipeline(app, { id: 4003, status: "failed", sha: "gl-final" });
    await postGitLabPipeline(app, { id: 4003, status: "running", sha: "gl-stale" });

    const events = await readPipelineEvents(app);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: "github", runId: "4001", status: "failure", commitSha: "sha-final" }),
        expect.objectContaining({ provider: "github", runId: "4002", status: "failure", commitSha: "sha-no-attempt" }),
        expect.objectContaining({ provider: "gitlab", runId: "4003", status: "failure", commitSha: "gl-final" }),
      ]),
    );

    const artifacts = taskRepo.getTaskById(taskId)!.artifacts;
    expect(artifacts.map((a) => ({ url: a.url, description: a.description }))).toEqual([
      { url: "https://github.com/waterworkshq/orcy/actions/runs/4001", description: "CI failed" },
      { url: "https://github.com/waterworkshq/orcy/actions/runs/4002", description: "CI failed" },
      { url: "https://gitlab.com/waterworkshq/orcy/-/pipelines/4003", description: "Pipeline failed" },
    ]);
  });

  it("accepts a genuinely newer provider-backed attempt (rerun) and completes normally while ignoring delayed old-attempt deliveries", async () => {
    app = await buildApp();

    // Attempt 1 fails
    await postGitHubRun(app, {
      id: 5001,
      status: "completed",
      conclusion: "failure",
      head_sha: "sha-1",
      run_attempt: 1,
    });

    // Attempt 2 starts (queued)
    await postGitHubRun(app, {
      id: 5001,
      status: "queued",
      conclusion: null,
      head_sha: "sha-2",
      run_attempt: 2,
    });
    let rows = await readPipelineEvents(app);
    expect(rows).toEqual([
      expect.objectContaining({ runId: "5001", status: "queued", commitSha: "sha-2" }),
    ]);
    expect(taskRepo.getTaskById(taskId)!.artifacts.map((a) => a.description)).toEqual(["CI queued"]);

    // Delayed attempt 1 in_progress cannot overwrite attempt 2
    await postGitHubRun(app, {
      id: 5001,
      status: "in_progress",
      conclusion: null,
      head_sha: "sha-1",
      run_attempt: 1,
    });
    rows = await readPipelineEvents(app);
    expect(rows).toEqual([
      expect.objectContaining({ runId: "5001", status: "queued", commitSha: "sha-2" }),
    ]);

    // Attempt 2 progresses to in_progress and completes with success
    await postGitHubRun(app, {
      id: 5001,
      status: "in_progress",
      conclusion: null,
      head_sha: "sha-2",
      run_attempt: 2,
    });
    await postGitHubRun(app, {
      id: 5001,
      status: "completed",
      conclusion: "success",
      head_sha: "sha-2",
      run_attempt: 2,
    });

    // Delayed attempt 1 failure arriving after attempt 2 success is ignored
    await postGitHubRun(app, {
      id: 5001,
      status: "completed",
      conclusion: "failure",
      head_sha: "sha-1",
      run_attempt: 1,
    });

    rows = await readPipelineEvents(app);
    expect(rows).toEqual([
      expect.objectContaining({ runId: "5001", status: "success", commitSha: "sha-2" }),
    ]);
    expect(taskRepo.getTaskById(taskId)!.artifacts.map((a) => a.description)).toEqual(["CI passed"]);
  });

  it("preserves #299 parent/child status authority alongside attempt ordering and pre-existing rows", async () => {
    app = await buildApp();

    // Seed a legacy pre-change terminal row (metadata: null)
    const legacy = pipelineRepo.createPipelineEvent({
      taskId,
      provider: "github",
      repo: "waterworkshq/orcy",
      runId: "6001",
      status: "failure",
      branch: `mission/${taskId}`,
      commitSha: "legacy-sha",
    });
    expect(legacy.metadata ?? null).toBeNull();

    // Delayed in_progress (attempt 1 or absent) cannot regress legacy failure
    await postGitHubRun(app, {
      id: 6001,
      status: "in_progress",
      conclusion: null,
      head_sha: "legacy-stale",
      run_attempt: 1,
    });
    expect(pipelineRepo.getById(legacy.id)?.status).toBe("failure");

    // A job arriving for run 6001 with attempt 2 still leaves whole-run status untouched (#299)
    await postGitHubJob(app, {
      runId: 6001,
      status: "completed",
      conclusion: "success",
      run_attempt: 2,
    });
    expect(pipelineRepo.getById(legacy.id)?.status).toBe("failure");

    // Parent rerun (run_attempt: 2) updates legacy row and completes normally
    await postGitHubRun(app, {
      id: 6001,
      status: "in_progress",
      conclusion: null,
      head_sha: "rerun-sha",
      run_attempt: 2,
    });
    expect(pipelineRepo.getById(legacy.id)?.status).toBe("in_progress");

    await postGitHubRun(app, {
      id: 6001,
      status: "completed",
      conclusion: "success",
      head_sha: "rerun-sha",
      run_attempt: 2,
    });
    expect(pipelineRepo.getById(legacy.id)?.status).toBe("success");
  });

  it("ignores delayed queued after in_progress, older provider timestamps, and converges /attempts/N URLs", async () => {
    app = await buildApp();

    // Delayed queued after in_progress (same attempt & absent attempt) does not regress
    await postGitHubRun(app, {
      id: 7001,
      status: "in_progress",
      conclusion: null,
      head_sha: "sha-running",
      run_attempt: 1,
      updated_at: "2026-12-10T10:05:00.000Z",
    });
    await postGitHubRun(app, {
      id: 7001,
      status: "queued",
      conclusion: null,
      head_sha: "sha-queued",
      run_attempt: 1,
      updated_at: "2026-12-10T10:01:00.000Z",
    });
    await postGitHubRun(app, {
      id: 7001,
      status: "in_progress",
      conclusion: null,
      head_sha: "sha-older-ts",
      run_attempt: 1,
      updated_at: "2026-12-10T10:02:00.000Z",
    });

    const rows = await readPipelineEvents(app);
    expect(rows).toEqual([
      expect.objectContaining({ runId: "7001", status: "in_progress", commitSha: "sha-running" }),
    ]);
    expect(taskRepo.getTaskById(taskId)!.artifacts.map((a) => a.description)).toEqual(["CI running"]);

    // Rerun with /attempts/N URLs converges to one log artifact pointing at the latest attempt
    await postGitHubRun(app, {
      id: 7002,
      status: "completed",
      conclusion: "failure",
      run_attempt: 1,
      html_url: "https://github.com/waterworkshq/orcy/actions/runs/7002/attempts/1",
    });
    await postGitHubRun(app, {
      id: 7002,
      status: "completed",
      conclusion: "success",
      run_attempt: 2,
      html_url: "https://github.com/waterworkshq/orcy/actions/runs/7002/attempts/2",
    });

    const run7002Artifacts = taskRepo
      .getTaskById(taskId)!
      .artifacts.filter((a) => a.url.includes("/runs/7002"));
    expect(run7002Artifacts).toEqual([
      expect.objectContaining({
        type: "log",
        url: "https://github.com/waterworkshq/orcy/actions/runs/7002/attempts/2",
        description: "CI passed",
      }),
    ]);
  });

  it("preserves default append behavior when addArtifact is called without matchExisting", () => {
    const ok1 = taskRepo.addArtifact(taskId, {
      type: "file",
      url: "https://example.com/a.txt",
      description: "File A",
    });
    const ok2 = taskRepo.addArtifact(taskId, {
      type: "file",
      url: "https://example.com/a.txt",
      description: "File A copy",
    });
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(taskRepo.getTaskById(taskId)!.artifacts).toHaveLength(2);
  });

  it("accepts a terminal retry with strictly newer finished_at on documented GitLab payload and updated_at on GitHub without run_attempt", async () => {
    app = await buildApp();

    // Documented GitLab Pipeline Hook: job retry keeps the same pipeline id, emits failed (finished_at),
    // transient running (finished_at: null), then success with a strictly later finished_at.
    await postGitLabPipeline(app, {
      id: 8001,
      status: "failed",
      sha: "gl-try-1",
      finished_at: "2026-01-01T10:00:00.000Z",
    });
    await postGitLabPipeline(app, {
      id: 8001,
      status: "running",
      sha: "gl-try-running",
      finished_at: null,
    });
    expect(taskRepo.getTaskById(taskId)!.artifacts.map((a) => a.description)).toEqual([
      "Pipeline failed",
    ]);
    await postGitLabPipeline(app, {
      id: 8001,
      status: "success",
      sha: "gl-try-2",
      finished_at: "2026-01-01T10:10:00.000Z",
    });

    // GitHub without run_attempt: failure -> in_progress -> success with strictly newer updated_at
    await postGitHubRun(app, {
      id: 8002,
      status: "completed",
      conclusion: "failure",
      head_sha: "gh-try-1",
      updated_at: "2026-01-01T11:00:00Z",
    });
    await postGitHubRun(app, {
      id: 8002,
      status: "in_progress",
      conclusion: null,
      head_sha: "gh-try-2",
      updated_at: "2026-01-01T11:05:00Z",
    });
    await postGitHubRun(app, {
      id: 8002,
      status: "completed",
      conclusion: "success",
      head_sha: "gh-try-2",
      updated_at: "2026-01-01T11:10:00Z",
    });

    const rows = await readPipelineEvents(app);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: "gitlab", runId: "8001", status: "success", commitSha: "gl-try-2" }),
        expect.objectContaining({ provider: "github", runId: "8002", status: "success", commitSha: "gh-try-2" }),
      ]),
    );

    const artifacts = taskRepo.getTaskById(taskId)!.artifacts;
    expect(artifacts.map((a) => ({ url: a.url, description: a.description }))).toEqual([
      { url: "https://gitlab.com/waterworkshq/orcy/-/pipelines/8001", description: "Pipeline passed" },
      { url: "https://github.com/waterworkshq/orcy/actions/runs/8002", description: "CI passed" },
    ]);
  });

  it("rejects terminal replacement when stored row lacks timestamp, incoming timestamp is older/equal, or attempt says same/older", async () => {
    app = await buildApp();

    // 1. Stored row without finished_at rejects incoming terminal and running deliveries
    await postGitLabPipeline(app, { id: 8101, status: "failed", sha: "gl-no-ts", finished_at: null });
    await postGitLabPipeline(app, {
      id: 8101,
      status: "success",
      sha: "gl-with-ts",
      finished_at: "2026-01-01T10:05:00.000Z",
    });
    await postGitLabPipeline(app, {
      id: 8101,
      status: "running",
      sha: "gl-running-late",
      finished_at: null,
    });

    // 2. Stored terminal row with finished_at rejects equal and older finished_at, and running (finished_at: null)
    await postGitLabPipeline(app, {
      id: 8102,
      status: "success",
      sha: "gl-ts-1",
      finished_at: "2026-01-01T10:05:00.000Z",
    });
    await postGitLabPipeline(app, {
      id: 8102,
      status: "failed",
      sha: "gl-ts-eq",
      finished_at: "2026-01-01T10:05:00.000Z",
    });
    await postGitLabPipeline(app, {
      id: 8102,
      status: "failed",
      sha: "gl-ts-old",
      finished_at: "2026-01-01T10:01:00.000Z",
    });
    await postGitLabPipeline(app, {
      id: 8102,
      status: "running",
      sha: "gl-ts-null",
      finished_at: null,
    });

    // 3. Same explicit run_attempt (1 === 1) rejects terminal regression even with newer updated_at
    await postGitHubRun(app, {
      id: 8103,
      status: "completed",
      conclusion: "failure",
      head_sha: "gh-a1",
      run_attempt: 1,
      updated_at: "2026-01-01T10:00:00Z",
    });
    await postGitHubRun(app, {
      id: 8103,
      status: "in_progress",
      conclusion: null,
      head_sha: "gh-a1-late",
      run_attempt: 1,
      updated_at: "2026-01-01T10:05:00Z",
    });

    // 4. Older explicit run_attempt (1 < 2) is rejected even with newer updated_at
    await postGitHubRun(app, {
      id: 8104,
      status: "completed",
      conclusion: "success",
      head_sha: "gh-a2",
      run_attempt: 2,
      updated_at: "2026-01-01T10:10:00Z",
    });
    await postGitHubRun(app, {
      id: 8104,
      status: "completed",
      conclusion: "failure",
      head_sha: "gh-a1-old",
      run_attempt: 1,
      updated_at: "2026-01-01T10:20:00Z",
    });

    const rows = await readPipelineEvents(app);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ runId: "8101", status: "failure", commitSha: "gl-no-ts" }),
        expect.objectContaining({ runId: "8102", status: "success", commitSha: "gl-ts-1" }),
        expect.objectContaining({ runId: "8103", status: "failure", commitSha: "gh-a1" }),
        expect.objectContaining({ runId: "8104", status: "success", commitSha: "gh-a2" }),
      ]),
    );
  });

  it("accepts a newer attempt queued delivery on a legacy non-terminal (in_progress, metadata null) row", async () => {
    app = await buildApp();

    const legacyInProgress = pipelineRepo.createPipelineEvent({
      taskId,
      provider: "github",
      repo: "waterworkshq/orcy",
      runId: "8201",
      status: "in_progress",
      branch: `mission/${taskId}`,
      commitSha: "legacy-sha-1",
    });
    expect(legacyInProgress.metadata ?? null).toBeNull();

    await postGitHubRun(app, {
      id: 8201,
      status: "queued",
      conclusion: null,
      head_sha: "rerun-sha-2",
      run_attempt: 2,
    });
    expect(pipelineRepo.getById(legacyInProgress.id)?.status).toBe("queued");
    expect(pipelineRepo.getById(legacyInProgress.id)?.commitSha).toBe("rerun-sha-2");

    await postGitHubRun(app, {
      id: 8201,
      status: "completed",
      conclusion: "success",
      head_sha: "rerun-sha-2",
      run_attempt: 2,
    });
    expect(pipelineRepo.getById(legacyInProgress.id)?.status).toBe("success");
    expect(taskRepo.getTaskById(taskId)!.artifacts.map((a) => a.description)).toEqual(["CI passed"]);
  });

  it("defaults missing workflow_run.name to CI without throwing and rejects older-timestamp failure over newer retry", async () => {
    app = await buildApp();

    // Missing workflow_run.name falls back cleanly to "CI"
    await postGitHubRun(app, {
      id: 8301,
      omitName: true,
      status: "in_progress",
      conclusion: null,
      updated_at: "2026-01-01T10:05:00Z",
    });

    // Older-timestamp failure (10:00) arriving after newer retry running (10:05) must NOT overwrite it
    await postGitHubRun(app, {
      id: 8301,
      omitName: true,
      status: "completed",
      conclusion: "failure",
      updated_at: "2026-01-01T10:00:00Z",
    });

    const rows = await readPipelineEvents(app);
    expect(rows).toEqual([
      expect.objectContaining({ runId: "8301", status: "in_progress" }),
    ]);
    expect(taskRepo.getTaskById(taskId)!.artifacts.map((a) => a.description)).toEqual(["CI running"]);
  });

  it("does not regress non-terminal in_progress to queued even with a newer provider timestamp", async () => {
    app = await buildApp();

    // GitLab states not in map (such as manual or waiting_for_resource) fall back to queued
    await postGitLabPipeline(app, {
      id: 8401,
      status: "running",
      sha: "gl-running",
      finished_at: null,
    });
    await postGitLabPipeline(app, {
      id: 8401,
      status: "manual",
      sha: "gl-manual",
      finished_at: null,
    });

    // GitHub in_progress followed by queued even with a strictly newer updated_at stays in_progress
    await postGitHubRun(app, {
      id: 8402,
      status: "in_progress",
      conclusion: null,
      head_sha: "gh-running",
      updated_at: "2026-01-01T10:00:00Z",
    });
    await postGitHubRun(app, {
      id: 8402,
      status: "queued",
      conclusion: null,
      head_sha: "gh-queued",
      updated_at: "2026-01-01T10:05:00Z",
    });

    const rows = await readPipelineEvents(app);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: "gitlab", runId: "8401", status: "in_progress", commitSha: "gl-running" }),
        expect.objectContaining({ provider: "github", runId: "8402", status: "in_progress", commitSha: "gh-running" }),
      ]),
    );
    expect(taskRepo.getTaskById(taskId)!.artifacts.map((a) => a.description)).toEqual([
      "Pipeline running",
      "CI running",
    ]);
  });

  it("sets parseable updatedAt on insert/update and normalizes legacy placeholder rows on read", async () => {
    app = await buildApp();
    await postGitHubRun(app, { id: 9001, status: "in_progress", conclusion: null, run_attempt: 1 });
    const [created] = await readPipelineEvents(app);
    expect(created.updatedAt).toBe(created.createdAt);
    expect(Number.isFinite(Date.parse(String(created.updatedAt)))).toBe(true);
    const db = getDb();
    expect(db.select().from(pipelineEvents).where(eq(pipelineEvents.id, String(created.id))).get()?.updatedAt).toBe(created.createdAt);

    await new Promise((r) => setTimeout(r, 10));
    await postGitHubRun(app, { id: 9001, status: "completed", conclusion: "success", run_attempt: 1 });
    const [updated] = await readPipelineEvents(app);
    expect(Date.parse(String(updated.updatedAt))).toBeGreaterThan(Date.parse(String(updated.createdAt)));
    expect(db.select().from(pipelineEvents).where(eq(pipelineEvents.id, String(updated.id))).get()?.updatedAt).toBe(updated.updatedAt);

    const base = { taskId, provider: "github" as const, repo: "waterworkshq/orcy", status: "success" as const, branch: `mission/${taskId}` };
    db.insert(pipelineEvents).values([
      { id: "pe-legacy-valid", ...base, runId: "9002", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "pe-legacy-bad", ...base, runId: "9003", createdAt: "(datetime('now'))" },
      { id: "pe-legacy-null", ...base, runId: "9004", createdAt: null },
      { id: "pe-real", ...base, runId: "9005", createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-03T00:00:00.000Z" },
    ]).run();
    const byRun = Object.fromEntries((await readPipelineEvents(app)).map((r) => [r.runId, r]));
    expect(byRun["9002"].updatedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(byRun["9003"].updatedAt).toBeNull();
    expect(byRun["9004"].updatedAt).toBeNull();
    expect(byRun["9005"].updatedAt).toBe("2026-01-03T00:00:00.000Z");
    expect(pipelineRepo.updatePipelineEvent("pe-real", {})?.updatedAt).toBe("2026-01-03T00:00:00.000Z");
    expect(pipelineRepo.getById("pe-legacy-valid")?.updatedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(pipelineRepo.findByProviderAndRunId("github", "waterworkshq/orcy", "9002")?.updatedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(pipelineRepo.findByProviderAndRunIdForHabitat("github", "waterworkshq/orcy", "9002", habitatId, taskId)?.updatedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(pipelineRepo.getAll().find((r) => r.id === "pe-legacy-valid")?.updatedAt).toBe("2026-01-01T00:00:00.000Z");
  });
});
