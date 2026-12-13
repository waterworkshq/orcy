import * as pipelineRepo from "../repositories/pipelineEvent.js";
import * as taskRepo from "../repositories/task.js";
import { getHabitatIdForTask } from "../repositories/task.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as eventRepo from "../repositories/event.js";
import * as prRepo from "../repositories/pullRequest.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import type { CiCdSettings, PipelineEventStatus } from "../models/index.js";
import {
  verifyGitHubHmac,
  verifyGitLabToken as secureVerifyGitLabToken,
} from "../config/integrationSecurity.js";
import * as codeEvidenceService from "./codeEvidenceService.js";
import { logger } from "../lib/logger.js";
import {
  isGithubRepoAllowed,
  isGitlabProjectAllowed,
  normalizeProviderRepoId,
} from "./webhooks/repoAllowlist.js";

function publishTaskUpdated(habitatId: string, taskId: string): void {
  const task = taskRepo.getTaskById(taskId);
  if (!task) {
    logger.warn({ taskId, habitatId }, "Skipping task.updated SSE: task no longer exists");
    return;
  }
  sseBroadcaster.publish(habitatId, { type: "task.updated", data: task });
}

/** Verifies an inbound GitHub webhook payload's HMAC signature against the shared secret. */
export function verifyGitHubSignature(payload: string, signature: string, secret: string): boolean {
  return verifyGitHubHmac(payload, signature, secret);
}

/** Verifies an inbound GitLab webhook's `X-Gitlab-Token` header against the shared secret. */
export function verifyGitLabToken(providedToken: string, secret: string): boolean {
  return secureVerifyGitLabToken(providedToken, secret);
}

function getCiCdSettingsForHabitat(habitatId: string): CiCdSettings | null {
  const habitat = habitatRepo.getHabitatById(habitatId);
  return habitat?.ciCdSettings ?? null;
}

function findTaskInHabitat(habitatId: string, branch: string): string | null {
  const settings = getCiCdSettingsForHabitat(habitatId);
  if (!settings) return null;
  const pattern = settings.taskPattern || "[?&;]taskId=([0-9a-f-]{36})";
  const taskId = prRepo.findTaskIdByPattern(branch, pattern);
  if (!taskId) return null;
  const task = taskRepo.getTaskById(taskId);
  if (!task || getHabitatIdForTask(taskId) !== habitatId) return null;
  return taskId;
}

interface GitHubRepository {
  id?: number | string;
  full_name?: string;
}

interface GitHubWorkflowRunEvent {
  action: string;
  repository?: GitHubRepository;
  workflow_run: {
    id: number;
    name: string;
    status: string;
    conclusion: string | null;
    head_branch: string;
    head_sha: string;
    repository?: GitHubRepository;
    html_url: string;
    run_attempt?: number;
    updated_at?: string;
  };
}

interface GitHubWorkflowJobEvent {
  action?: string;
  repository?: GitHubRepository;
  workflow_job: {
    id?: number;
    name?: string;
    status: string;
    conclusion?: string | null;
    head_branch: string | null;
    head_sha?: string;
    run_id: number;
    run_attempt?: number;
    repository?: GitHubRepository;
    html_url?: string;
  };
}

interface GitLabPipelineEvent {
  object_kind: "pipeline";
  object_attributes: {
    id: number;
    status: string;
    ref: string;
    sha: string;
    created_at?: string;
    finished_at?: string | null;
  };
  project: {
    id?: number | string;
    path_with_namespace: string;
    web_url: string;
  };
}

interface GitLabJobEvent {
  object_kind: "build";
  build_id: number;
  build_name: string;
  build_status: string;
  ref: string;
  sha: string;
  pipeline_id: number;
  project: {
    id?: number | string;
    path_with_namespace: string;
    web_url: string;
  };
}

function mapGitHubStatus(status: string, conclusion: string | null): PipelineEventStatus {
  if (status === "queued") return "queued";
  if (status === "in_progress") return "in_progress";
  if (status === "completed") {
    if (conclusion === "success") return "success";
    if (conclusion === "failure") return "failure";
    if (conclusion === "cancelled") return "cancelled";
    return "failure";
  }
  return "queued";
}

function mapGitLabStatus(status: string): PipelineEventStatus {
  const map: Record<string, PipelineEventStatus> = {
    pending: "queued",
    running: "in_progress",
    success: "success",
    failed: "failure",
    canceled: "cancelled",
    created: "queued",
  };
  return map[status] ?? "queued";
}

const PIPELINE_STATUS_LABELS: Record<PipelineEventStatus, string> = {
  queued: "queued",
  in_progress: "running",
  success: "passed",
  failure: "failed",
  cancelled: "cancelled",
};

const CI_LOG_STATUS_SUFFIXES = new Set(Object.values(PIPELINE_STATUS_LABELS));

const TERMINAL_PIPELINE_STATUSES = new Set<PipelineEventStatus>([
  "success",
  "failure",
  "cancelled",
]);

const PIPELINE_PROGRESS_RANK: Record<PipelineEventStatus, number> = {
  queued: 0,
  in_progress: 1,
  success: 2,
  failure: 2,
  cancelled: 2,
};

function parsePositiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

interface CiRunOrderingMeta {
  attempt: number | null;
  providerUpdatedAt: string | null;
  providerUpdatedAtMs: number | null;
}

function extractCiRunMeta(metadata: Record<string, unknown> | null | undefined): CiRunOrderingMeta {
  if (!metadata || typeof metadata !== "object") {
    return { attempt: null, providerUpdatedAt: null, providerUpdatedAtMs: null };
  }
  const ci = metadata.ciRun;
  const source = ci && typeof ci === "object" ? (ci as Record<string, unknown>) : metadata;
  const providerUpdatedAt =
    typeof source.providerUpdatedAt === "string" && source.providerUpdatedAt.trim().length > 0
      ? source.providerUpdatedAt
      : null;
  return {
    attempt: parsePositiveInt(source.attempt),
    providerUpdatedAt,
    providerUpdatedAtMs: parseTimestampMs(providerUpdatedAt),
  };
}

function buildCiRunMetadata(
  existingMetadata: Record<string, unknown> | null | undefined,
  attempt: number | null,
  providerUpdatedAt: string | null,
  replaceTimestamp = false,
): Record<string, unknown> | undefined {
  const base = existingMetadata && typeof existingMetadata === "object" ? { ...existingMetadata } : {};
  const prevCi =
    base.ciRun && typeof base.ciRun === "object" ? { ...(base.ciRun as Record<string, unknown>) } : {};

  if (attempt !== null) {
    prevCi.attempt = attempt;
  }
  if (replaceTimestamp) {
    if (providerUpdatedAt !== null) {
      prevCi.providerUpdatedAt = providerUpdatedAt;
    } else {
      delete prevCi.providerUpdatedAt;
    }
  } else if (providerUpdatedAt !== null) {
    prevCi.providerUpdatedAt = providerUpdatedAt;
  }

  if (Object.keys(prevCi).length === 0) {
    return existingMetadata ?? undefined;
  }
  base.ciRun = prevCi;
  return base;
}

function normalizeCiRunUrl(url: string): string {
  return url.replace(/(\/actions\/runs\/\d+)\/attempts\/\d+$/, "$1");
}

function isCiLogArtifactForRunAndRole(
  existing: { type: string; url: string; description: string },
  url: string,
  roleName: string,
): boolean {
  if (existing.type !== "log") return false;
  if (normalizeCiRunUrl(existing.url) !== normalizeCiRunUrl(url)) return false;
  const prefix = `${roleName} `;
  if (!existing.description.startsWith(prefix)) return false;
  return CI_LOG_STATUS_SUFFIXES.has(existing.description.slice(prefix.length));
}

type ParentUpdateDecision =
  | { apply: true; nextAttempt: number | null; nextUpdatedAt: string | null; isNewAttempt: boolean }
  | { apply: false; reason: "stale_attempt" | "stale_timestamp" | "stale_progress" | "exact_replay" };

function evaluateParentUpdate(
  existing: { status: PipelineEventStatus; metadata?: Record<string, unknown> | null },
  incomingStatus: PipelineEventStatus,
  incomingAttempt: number | null,
  incomingUpdatedAt: string | null,
): ParentUpdateDecision {
  const stored = extractCiRunMeta(existing.metadata);
  const incomingUpdatedAtMs = parseTimestampMs(incomingUpdatedAt);

  if (incomingAttempt !== null) {
    if (stored.attempt !== null) {
      if (incomingAttempt < stored.attempt) {
        return { apply: false, reason: "stale_attempt" };
      }
      if (incomingAttempt > stored.attempt) {
        return {
          apply: true,
          nextAttempt: incomingAttempt,
          nextUpdatedAt: incomingUpdatedAt,
          isNewAttempt: true,
        };
      }
    } else if (incomingAttempt >= 2) {
      return {
        apply: true,
        nextAttempt: incomingAttempt,
        nextUpdatedAt: incomingUpdatedAt,
        isNewAttempt: true,
      };
    }
  }

  if (
    stored.providerUpdatedAtMs !== null &&
    incomingUpdatedAtMs !== null &&
    incomingUpdatedAtMs < stored.providerUpdatedAtMs
  ) {
    return { apply: false, reason: "stale_timestamp" };
  }

  const sameExplicitAttempt =
    incomingAttempt !== null && stored.attempt !== null && incomingAttempt === stored.attempt;
  const hasStrictlyNewerTimestamp =
    !sameExplicitAttempt &&
    stored.providerUpdatedAtMs !== null &&
    incomingUpdatedAtMs !== null &&
    incomingUpdatedAtMs > stored.providerUpdatedAtMs;

  const nextAttempt = incomingAttempt ?? stored.attempt;
  const nextUpdatedAt =
    incomingUpdatedAt !== null &&
    (stored.providerUpdatedAtMs === null ||
      (incomingUpdatedAtMs !== null && incomingUpdatedAtMs >= stored.providerUpdatedAtMs))
      ? incomingUpdatedAt
      : stored.providerUpdatedAt;

  if (TERMINAL_PIPELINE_STATUSES.has(existing.status)) {
    if (hasStrictlyNewerTimestamp) {
      return {
        apply: true,
        nextAttempt,
        nextUpdatedAt,
        isNewAttempt: false,
      };
    }
    if (incomingStatus === existing.status) {
      return { apply: false, reason: "exact_replay" };
    }
    return { apply: false, reason: "stale_progress" };
  }

  if (PIPELINE_PROGRESS_RANK[incomingStatus] < PIPELINE_PROGRESS_RANK[existing.status]) {
    return { apply: false, reason: "stale_progress" };
  }

  return {
    apply: true,
    nextAttempt,
    nextUpdatedAt,
    isNewAttempt: false,
  };
}

export interface CiCdEventScopeOptions {
  authorizedHabitatId: string;
}

interface PipelineEventArgs {
  source: "parent" | "job";
  provider: "github" | "gitlab";
  repo: string | undefined;
  repoId: unknown;
  branch: string | null;
  runId: string;
  commitSha: string;
  mappedStatus: PipelineEventStatus;
  actorId: string;
  attempt?: number | null;
  providerUpdatedAt?: string | null;
  artifactInfo?: { name?: unknown; url?: unknown };
  authorizedHabitatId: string;
}

/** CI credentials bind the Habitat. Its existing provider allowlist authorizes the repository. */
export function getCiCdRepositoryRefusal(
  habitatId: string,
  provider: PipelineEventArgs["provider"],
  repoIdValue: unknown,
): { status: string } | null {
  if (!habitatId) return { status: "no_matching_habitat" };
  const repoId = normalizeProviderRepoId(repoIdValue);
  if (!repoId) {
    return { status: provider === "github" ? "invalid_repository_id" : "invalid_project_id" };
  }

  const settings = habitatRepo.getHabitatById(habitatId)?.codeReviewSettings;
  if (provider === "github") {
    return settings && isGithubRepoAllowed(settings, repoId) ? null : { status: "repo_not_allowed" };
  }
  return settings && isGitlabProjectAllowed(settings, repoId) ? null : { status: "project_not_allowed" };
}

function handlePipelineEvent(args: PipelineEventArgs): { status: string; taskId?: string } {
  const refusal = getCiCdRepositoryRefusal(args.authorizedHabitatId, args.provider, args.repoId);
  if (refusal) return refusal;
  const repo = nonEmptyString(args.repo);
  if (!repo) return { status: "invalid_repository" };
  if (args.branch === null) return { status: "no_matching_task" };

  const taskId = findTaskInHabitat(args.authorizedHabitatId, args.branch);
  if (!taskId) return { status: "no_matching_task" };

  const task = taskRepo.getTaskById(taskId);
  if (!task) return { status: "task_not_found" };

  if (getHabitatIdForTask(taskId) !== args.authorizedHabitatId) {
    return { status: "no_matching_task" };
  }

  const existing = pipelineRepo.findByProviderAndRunIdForHabitat(
    args.provider,
    repo,
    args.runId,
    args.authorizedHabitatId,
    taskId,
  );

  let pipelineRecord: {
    id: string;
    taskId: string;
    provider: string;
    repo: string;
    runId: string;
    branch: string;
    commitSha: string | null;
  } | null = null;

  const incomingAttempt = args.attempt ?? null;
  const incomingUpdatedAt = args.providerUpdatedAt ?? null;
  // Only a parent delivery sets the whole-run status. A job can identify a
  // new run, but its outcome belongs to the Task's event history.
  const runStatus = args.source === "parent" ? args.mappedStatus : undefined;
  let artifactStatus: PipelineEventStatus | null = null;

  if (existing) {
    if (args.source === "parent" && runStatus !== undefined) {
      const decision = evaluateParentUpdate(existing, runStatus, incomingAttempt, incomingUpdatedAt);
      if (decision.apply) {
        const nextMetadata = buildCiRunMetadata(
          existing.metadata,
          decision.nextAttempt,
          decision.nextUpdatedAt,
          decision.isNewAttempt,
        );
        const updated = pipelineRepo.updatePipelineEvent(existing.id, {
          status: runStatus,
          commitSha: args.commitSha || undefined,
          ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
        });
        pipelineRecord = updated ?? existing;
        artifactStatus = runStatus;
      } else {
        pipelineRecord = existing;
        if (decision.reason === "exact_replay") {
          artifactStatus = existing.status;
        }
      }
    } else {
      const stored = extractCiRunMeta(existing.metadata);
      const isOlderJobAttempt =
        incomingAttempt !== null && stored.attempt !== null && incomingAttempt < stored.attempt;
      if (!isOlderJobAttempt && args.commitSha) {
        pipelineRepo.updatePipelineEvent(existing.id, {
          commitSha: args.commitSha,
        });
      }
      pipelineRecord = existing;
    }
  } else {
    const initialMetadata = buildCiRunMetadata(null, incomingAttempt, incomingUpdatedAt, true);
    pipelineRecord = pipelineRepo.createPipelineEvent({
      taskId,
      provider: args.provider,
      repo,
      runId: args.runId,
      status: runStatus ?? "queued",
      branch: args.branch,
      commitSha: args.commitSha || null,
      ...(initialMetadata !== undefined ? { metadata: initialMetadata } : {}),
    });
    if (runStatus !== undefined) {
      artifactStatus = runStatus;
    }
  }

  if (
    args.artifactInfo &&
    typeof args.artifactInfo.url === "string" &&
    args.artifactInfo.url.trim().length > 0 &&
    artifactStatus !== null
  ) {
    const rawName = typeof args.artifactInfo.name === "string" ? args.artifactInfo.name.trim() : "";
    const roleName = rawName || (args.provider === "gitlab" ? "Pipeline" : "CI");
    const url = args.artifactInfo.url;
    const desc = `${roleName} ${PIPELINE_STATUS_LABELS[artifactStatus]}`;
    taskRepo.addArtifact(
      taskId,
      {
        type: "log",
        url,
        description: desc,
      },
      {
        matchExisting: (item) => isCiLogArtifactForRunAndRole(item, url, roleName),
      },
    );
  }

  eventRepo.createEvent({
    taskId,
    actorType: "system",
    actorId: args.actorId,
    action: "updated",
    metadata: {
      provider: args.provider,
      runId: args.runId,
      pipelineStatus: args.mappedStatus,
      repo,
      branch: args.branch,
    },
  });

  const habitatId = getHabitatIdForTask(taskId);
  if (habitatId) {
    if (pipelineRecord) {
      try {
        codeEvidenceService.ensureEvidenceLinkForPipelineEvent(
          pipelineRecord,
          "webhook",
          habitatId,
        );
      } catch {
        /* non-blocking enrichment */
      }
    }
    publishTaskUpdated(habitatId, taskId);
  }

  return { status: "processed", taskId };
}

/** Selects the delivery repository, falling back to the run repository only when omitted. */
export function getGitHubWorkflowRunRepository(body: GitHubWorkflowRunEvent) {
  return body.repository === undefined ? body.workflow_run?.repository : body.repository;
}

/** Processes a GitHub `workflow_run` webhook by persisting the pipeline status for the matching task and emitting a `task.updated` SSE event to its habitat. */
export function handleGitHubWorkflowRunEvent(
  body: GitHubWorkflowRunEvent,
  options: CiCdEventScopeOptions,
) {
  const run = body.workflow_run;
  const repository = getGitHubWorkflowRunRepository(body);
  return handlePipelineEvent({
    source: "parent",
    provider: "github",
    repo: repository?.full_name,
    repoId: repository?.id,
    branch: run.head_branch,
    runId: String(run.id),
    commitSha: run.head_sha,
    mappedStatus: mapGitHubStatus(run.status, run.conclusion),
    actorId: "github-ci",
    attempt: parsePositiveInt(run.run_attempt),
    providerUpdatedAt: typeof run.updated_at === "string" ? run.updated_at : null,
    artifactInfo: {
      name: run.name,
      url: run.html_url,
    },
    authorizedHabitatId: options.authorizedHabitatId,
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

const VALID_GITHUB_WORKFLOW_JOB_STATUSES = new Set([
  "queued",
  "in_progress",
  "completed",
  "waiting",
  "requested",
  "pending",
]);

function workflowJobValidationError(error: string) {
  return { status: "error", statusCode: 400, error };
}

/** Records GitHub job evidence for the matching task and emits `task.updated` to its habitat. */
export function handleGitHubWorkflowJobEvent(
  body: GitHubWorkflowJobEvent,
  options: CiCdEventScopeOptions,
) {
  if (!isPlainObject(body)) {
    return workflowJobValidationError("Invalid workflow_job payload: expected JSON object");
  }
  const job = body.workflow_job;
  if (!isPlainObject(job)) {
    return workflowJobValidationError("Invalid workflow_job payload: missing workflow_job");
  }

  // GitHub's documented workflow_job webhook places `repository` at the delivery
  // top level; keep `job.repository` only as a fallback when top-level is absent.
  const repository = body.repository === undefined ? job.repository : body.repository;
  if (body.repository !== undefined && !isPlainObject(repository)) {
    return workflowJobValidationError("Invalid workflow_job payload: malformed repository");
  }

  const repoFullName = isPlainObject(repository) ? nonEmptyString(repository.full_name) : null;
  if (!repoFullName) {
    return workflowJobValidationError("Invalid workflow_job payload: missing repository.full_name");
  }

  if (typeof job.run_id !== "number" || !Number.isInteger(job.run_id) || job.run_id <= 0) {
    return workflowJobValidationError(
      "Invalid workflow_job payload: invalid or missing workflow_job.run_id",
    );
  }

  let headBranch: string | null = null;
  if (job.head_branch !== null) {
    headBranch = nonEmptyString(job.head_branch);
    if (!headBranch) {
      return workflowJobValidationError(
        "Invalid workflow_job payload: missing workflow_job.head_branch",
      );
    }
  }

  const jobStatus = nonEmptyString(job.status);
  if (!jobStatus || !VALID_GITHUB_WORKFLOW_JOB_STATUSES.has(jobStatus)) {
    return workflowJobValidationError(
      "Invalid workflow_job payload: invalid or missing workflow_job.status",
    );
  }

  if (job.conclusion !== undefined && job.conclusion !== null && typeof job.conclusion !== "string") {
    return workflowJobValidationError(
      "Invalid workflow_job payload: invalid workflow_job.conclusion",
    );
  }
  if (jobStatus === "completed" && !nonEmptyString(job.conclusion)) {
    return workflowJobValidationError(
      "Invalid workflow_job payload: missing workflow_job.conclusion for completed job",
    );
  }

  if (job.head_sha !== undefined && job.head_sha !== null && typeof job.head_sha !== "string") {
    return workflowJobValidationError("Invalid workflow_job payload: invalid workflow_job.head_sha");
  }

  return handlePipelineEvent({
    source: "job",
    provider: "github",
    repo: repoFullName,
    repoId: repository?.id,
    branch: headBranch,
    runId: String(job.run_id),
    commitSha: typeof job.head_sha === "string" ? job.head_sha : "",
    mappedStatus: mapGitHubStatus(jobStatus, job.conclusion ?? null),
    actorId: "github-ci",
    attempt: parsePositiveInt(job.run_attempt),
    authorizedHabitatId: options.authorizedHabitatId,
  });
}

/** Processes a GitLab `pipeline` webhook by persisting the pipeline status for the matching task and emitting a `task.updated` SSE event to its habitat. */
export function handleGitLabPipelineEvent(
  body: GitLabPipelineEvent,
  options: CiCdEventScopeOptions,
) {
  const attrs = body.object_attributes;
  return handlePipelineEvent({
    source: "parent",
    provider: "gitlab",
    repo: body.project?.path_with_namespace,
    repoId: body.project?.id,
    branch: attrs.ref,
    runId: String(attrs.id),
    commitSha: attrs.sha,
    mappedStatus: mapGitLabStatus(attrs.status),
    actorId: "gitlab-ci",
    providerUpdatedAt: typeof attrs.finished_at === "string" ? attrs.finished_at : null,
    artifactInfo: {
      name: "Pipeline",
      url: body.project?.web_url && `${body.project.web_url}/-/pipelines/${attrs.id}`,
    },
    authorizedHabitatId: options.authorizedHabitatId,
  });
}

/** Records GitLab job evidence for the matching task and emits `task.updated` to its habitat. */
export function handleGitLabJobEvent(body: GitLabJobEvent, options: CiCdEventScopeOptions) {
  return handlePipelineEvent({
    source: "job",
    provider: "gitlab",
    repo: body.project?.path_with_namespace,
    repoId: body.project?.id,
    branch: body.ref,
    runId: String(body.pipeline_id),
    commitSha: body.sha,
    mappedStatus: mapGitLabStatus(body.build_status),
    actorId: "gitlab-ci",
    authorizedHabitatId: options.authorizedHabitatId,
  });
}
