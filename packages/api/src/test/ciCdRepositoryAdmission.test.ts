import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { codeEvidenceLinks, habitats, pipelineEvents, releases, taskEvents } from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import * as repositoryRepo from "../repositories/codeEvidenceRepository.js";
import * as columnRepo from "../repositories/column.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import * as releaseRepo from "../repositories/release.js";
import * as taskRepo from "../repositories/task.js";
import { rebuildCache } from "../services/habitatSecretCache.js";
import { sseBroadcaster } from "../sse/broadcaster.js";

const GITHUB_SECRET = "ci-admission-test-hmac";
const GITLAB_TOKEN = "ci-admission-test-token";
const GITHUB_ID = "101";
const GITLAB_ID = "202";
const CANONICAL_NAME = "example/canonical";
const RENAMED_REPOSITORY = "example/renamed";
type EventKind = "workflow_run" | "workflow_job" | "pipeline" | "build";

describe("CI repository admission through the production HTTP app", () => {
  let app: HttpRuntimeHandle | undefined;
  let habitatId: string;
  let taskId: string;

  beforeEach(async () => {
    vi.stubEnv("ORCY_RELEASE_AUTO_PROMOTE", "false");
    await initTestDb();
    const habitat = habitatRepo.createHabitat({ name: "CI admission" });
    habitatId = habitat.id;
    const otherHabitat = habitatRepo.createHabitat({ name: "Other allowlist" });
    const settings = { autoApproveOnMerge: false, taskPattern: "" };
    const db = getDb();
    db.update(habitats).set({
      ciCdSettings: {
        githubSecret: GITHUB_SECRET,
        gitlabSecret: GITLAB_TOKEN,
        taskPattern: "mission/([0-9a-f-]{36})",
      },
      codeReviewSettings: {
        ...settings,
        githubRepositories: [{ id: GITHUB_ID, fullName: CANONICAL_NAME }],
        gitlabProjects: [{ id: GITLAB_ID, pathWithNamespace: CANONICAL_NAME }],
      },
    }).where(eq(habitats.id, habitatId)).run();
    db.update(habitats).set({
      codeReviewSettings: {
        ...settings,
        githubRepositories: [{ id: GITLAB_ID }],
        gitlabProjects: [{ id: GITHUB_ID }],
      },
    }).where(eq(habitats.id, otherHabitat.id)).run();
    rebuildCache();

    const column = columnRepo.createColumn({ habitatId, name: "Todo", order: 0 });
    const mission = missionRepo.createMission({
      habitatId, columnId: column.id, title: "CI admission", createdBy: "user-1",
    });
    taskId = taskRepo.createTask({
      missionId: mission.id, title: "CI admission task", createdBy: "user-1",
    }).id;
    app = await createHttpApplication({ logger: false });
    await app.installPluginRoutes([]);
    await app.finalize();
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    closeDb();
  });

  function deliver(
    kind: EventKind,
    id: number | string | undefined,
    { name = CANONICAL_NAME, runId = 61, release = false, approvedSha = false } = {},
  ) {
    const ref = release ? "v1.2.3" : `mission/${taskId}`;
    const sha = approvedSha ? "approved-sha" : "other-sha";
    if (kind === "workflow_run" || kind === "workflow_job") {
      const status = { status: "completed", conclusion: "success", head_branch: ref, head_sha: sha };
      const repository = { id, full_name: name };
      const event = kind === "workflow_run"
        ? { workflow_run: {
            ...status, id: runId, name: release ? "release" : "CI",
            run_attempt: approvedSha ? 1 : 2,
            html_url: `https://github.example/${name}/actions/runs/${runId}`,
          } }
        : { workflow_job: { ...status, id: 8, run_id: runId } };
      const payload = JSON.stringify({ repository, ...event }, null, 2);
      return app!.inject({
        method: "POST",
        url: "/api/v1/webhooks/github-ci",
        payload,
        headers: {
          "content-type": "application/json",
          "x-github-event": kind,
          "x-hub-signature-256": `sha256=${createHmac("sha256", GITHUB_SECRET).update(payload).digest("hex")}`,
        },
      });
    }

    const project = { id, path_with_namespace: name, web_url: `https://gitlab.example/${name}` };
    const event = kind === "pipeline"
      ? { object_attributes: {
          id: runId, status: "success", ref, sha,
          finished_at: approvedSha ? "2026-01-01T00:00:00Z" : "2026-01-02T00:00:00Z",
        } }
      : { build_id: 8, build_status: "success", pipeline_id: runId, ref, sha };
    return app!.inject({
      method: "POST",
      url: "/api/v1/webhooks/gitlab-ci",
      headers: { "x-gitlab-token": GITLAB_TOKEN },
      payload: { object_kind: kind, project, ...event },
    });
  }

  function pipelineState() {
    const db = getDb();
    return {
      runs: db.select().from(pipelineEvents).where(eq(pipelineEvents.taskId, taskId)).all(),
      events: db.select().from(taskEvents).where(eq(taskEvents.taskId, taskId)).all(),
      evidence: db.select().from(codeEvidenceLinks).where(eq(codeEvidenceLinks.targetId, taskId)).all(),
      task: taskRepo.getTaskById(taskId),
    };
  }

  it.each([
    { kind: "workflow_run", provider: "github", id: GITHUB_ID, unapprovedId: GITLAB_ID, parent: true },
    { kind: "workflow_job", provider: "github", id: GITHUB_ID, unapprovedId: GITLAB_ID, parent: false },
    { kind: "pipeline", provider: "gitlab", id: GITLAB_ID, unapprovedId: GITHUB_ID, parent: true },
    { kind: "build", provider: "gitlab", id: GITLAB_ID, unapprovedId: GITHUB_ID, parent: false },
  ] as const)("checks immutable repository approval before $kind writes", async ({
    kind, provider, id, unapprovedId, parent,
  }) => {
    repositoryRepo.create({
      habitatId, provider, repoSlug: CANONICAL_NAME, externalId: id,
      verificationState: "verified",
    });
    const publish = vi.spyOn(sseBroadcaster, "publish");
    const valid = await deliver(kind, Number(id), { approvedSha: true });
    expect(valid.statusCode).toBe(200);
    expect(valid.json()).toEqual({ status: "processed", taskId });
    const before = pipelineState();
    expect(before.runs).toEqual([expect.objectContaining({
      provider, repo: CANONICAL_NAME, runId: "61", commitSha: "approved-sha",
      status: parent ? "success" : "queued",
    })]);
    expect(before.events).toEqual([expect.objectContaining({
      metadata: expect.objectContaining({ pipelineStatus: "success" }),
    })]);
    expect(before.evidence).toEqual([expect.objectContaining({
      evidenceType: "pipeline_run", verificationState: "verified",
    })]);
    expect(before.task?.artifacts).toHaveLength(parent ? 1 : 0);
    expect(publish).toHaveBeenCalledWith(habitatId, expect.objectContaining({ type: "task.updated" }));
    publish.mockClear();

    const notAllowed = provider === "github" ? "repo_not_allowed" : "project_not_allowed";
    const invalidId = provider === "github" ? "invalid_repository_id" : "invalid_project_id";
    for (const [candidateId, runId, status] of [
      [unapprovedId, 61, notAllowed],
      [unapprovedId, 62, notAllowed],
      [undefined, 62, invalidId],
      ["bad-id", 62, invalidId],
      [Number.MAX_SAFE_INTEGER + 1, 62, invalidId],
    ] as const) {
      const result = await deliver(kind, candidateId, { runId });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual({ status });
      expect(pipelineState()).toEqual(before);
      expect(publish).not.toHaveBeenCalled();
    }

    const renamed = await deliver(kind, id, { name: RENAMED_REPOSITORY, runId: 63 });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toEqual({ status: "processed", taskId });
    expect(pipelineState().runs).toContainEqual(expect.objectContaining({
      repo: RENAMED_REPOSITORY, runId: "63",
    }));

    // An absent allowlist or an explicitly empty one closes the same path.
    getDb().update(habitats).set({
      codeReviewSettings: { autoApproveOnMerge: false, taskPattern: "", githubRepositories: [] },
    }).where(eq(habitats.id, habitatId)).run();
    const beforeRemovalDelivery = pipelineState();
    publish.mockClear();
    const removed = await deliver(kind, id, { runId: 64 });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ status: notAllowed });
    expect(pipelineState()).toEqual(beforeRemovalDelivery);
    expect(publish).not.toHaveBeenCalled();
  });

  it("checks GitHub repository approval before CI release activation", async () => {
    const prior = releaseRepo.create({
      habitatId, version: "1.2.2", releaseType: "patch", detectedBy: "api",
    });
    const publish = vi.spyOn(sseBroadcaster, "publish");
    const before = pipelineState();
    const refused = await deliver("workflow_run", GITLAB_ID, { release: true });
    expect(refused.statusCode).toBe(200);
    expect(refused.json()).toEqual({ status: "repo_not_allowed" });
    expect(getDb().select().from(releases).where(eq(releases.habitatId, habitatId)).all()).toEqual([
      expect.objectContaining({ id: prior.id, version: prior.version }),
    ]);
    expect(pipelineState()).toEqual(before);
    expect(publish).not.toHaveBeenCalled();

    const approved = await deliver("workflow_run", GITHUB_ID, { release: true });
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json()).toEqual({ status: "recorded", prerelease: false });
    expect(releaseRepo.findByHabitatAndVersion(habitatId, "1.2.3")).toMatchObject({
      detectedBy: "cicd_pipeline",
    });
  });
});
