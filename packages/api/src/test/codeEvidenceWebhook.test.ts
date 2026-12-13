import { describe, it, expect, vi, beforeEach } from "vitest";
import { createHmac } from "crypto";

const { mockEnsurePR, mockEnsurePipeline } = vi.hoisted(() => ({
  mockEnsurePR: vi.fn(),
  mockEnsurePipeline: vi.fn(),
}));

const {
  mockFindTaskIdByPattern,
  mockGetTaskById,
  mockGetHabitatIdForTask,
  mockListHabitats,
  mockGetHabitatById,
  mockFindByProviderAndNumber,
  mockCreatePullRequest,
  mockUpdatePullRequest,
  mockApproveTask,
  mockCreateEvent,
  mockPublish,
  mockCreatePipelineEvent,
  mockUpdatePipelineEvent,
  mockFindByProviderAndRunId,
  mockAddArtifact,
} = vi.hoisted(() => ({
  mockFindTaskIdByPattern: vi.fn(),
  mockGetTaskById: vi.fn(),
  mockGetHabitatIdForTask: vi.fn(),
  mockListHabitats: vi.fn(),
  mockGetHabitatById: vi.fn(),
  mockFindByProviderAndNumber: vi.fn(),
  mockCreatePullRequest: vi.fn(),
  mockUpdatePullRequest: vi.fn(),
  mockApproveTask: vi.fn(),
  mockCreateEvent: vi.fn(),
  mockPublish: vi.fn(),
  mockCreatePipelineEvent: vi.fn(),
  mockUpdatePipelineEvent: vi.fn(),
  mockFindByProviderAndRunId: vi.fn(),
  mockAddArtifact: vi.fn(),
}));

const { mockApproveForMergedPR } = vi.hoisted(() => ({
  mockApproveForMergedPR: vi.fn(),
}));

// Unit seam only: merge approval owns its own DB transaction; real admission
// and CAS behavior is covered against a seeded DB in reviewSafetyBypasses.test.ts.
vi.mock("../services/webhooks/mergeApproval.js", () => ({
  approveTaskForMergedPR: mockApproveForMergedPR,
}));

vi.mock("../services/codeEvidenceService.js", () => ({
  ensureEvidenceLinkForPullRequest: mockEnsurePR,
  ensureEvidenceLinkForPipelineEvent: mockEnsurePipeline,
}));

vi.mock("../repositories/pullRequest.js", () => ({
  findTaskIdByPattern: mockFindTaskIdByPattern,
  findByProviderAndNumber: mockFindByProviderAndNumber,
  createPullRequest: mockCreatePullRequest,
  updatePullRequest: mockUpdatePullRequest,
}));

vi.mock("../repositories/task.js", () => ({
  getTaskById: mockGetTaskById,
  getHabitatIdForTask: mockGetHabitatIdForTask,
  approveTask: mockApproveTask,
  addArtifact: mockAddArtifact,
}));

vi.mock("../repositories/habitat.js", () => ({
  listHabitats: mockListHabitats,
  getHabitatById: mockGetHabitatById,
}));

vi.mock("../repositories/event.js", () => ({
  createEvent: mockCreateEvent,
}));

vi.mock("../repositories/pipelineEvent.js", () => ({
  createPipelineEvent: mockCreatePipelineEvent,
  updatePipelineEvent: mockUpdatePipelineEvent,
  findByProviderAndRunId: mockFindByProviderAndRunId,
  findByProviderAndRunIdForHabitat: mockFindByProviderAndRunId,
}));

vi.mock("../sse/broadcaster.js", () => ({
  sseBroadcaster: { publish: mockPublish },
}));

const TASK_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const HABITAT_ID = "hab-1";
const PR_RECORD = {
  id: "pr-1",
  taskId: TASK_ID,
  provider: "github",
  repo: "org/repo",
  prNumber: 42,
  prTitle: "Fix something",
  prUrl: "https://github.com/org/repo/pull/42",
  branchName: "mission/test",
};
const TASK = { id: TASK_ID, habitatId: HABITAT_ID, status: "submitted", title: "Test task" };
const PIPELINE_RECORD = {
  id: "pipe-1",
  taskId: TASK_ID,
  provider: "github",
  repo: "org/repo",
  runId: "42",
  branch: "mission/test",
  commitSha: "abc123",
};

function setupHabitatWithPattern(pattern?: string) {
  const codeReviewSettings = {
    autoApproveOnMerge: false,
    githubSecret: "secret",
    gitlabSecret: "gl-secret",
    taskPattern: pattern || "([0-9a-f-]{36})",
    githubRepositories: [{ id: "987654", fullName: "org/repo" }],
    gitlabProjects: [{ id: "555", pathWithNamespace: "org/repo" }],
  };
  mockListHabitats.mockReturnValue([{ id: HABITAT_ID, codeReviewSettings }]);
  mockGetHabitatById.mockReturnValue({
    id: HABITAT_ID,
    codeReviewSettings,
    ciCdSettings: {
      githubSecret: "secret",
      taskPattern: pattern || "([0-9a-f-]{36})",
      gitlabSecret: null,
    },
  });
}

/** Real GitHub HMAC over the exact JSON bytes, signed with the mocked habitat secret. */
function githubIngress(body: unknown) {
  const rawBody = JSON.stringify(body);
  return {
    rawBody,
    signature: `sha256=${createHmac("sha256", "secret").update(rawBody).digest("hex")}`,
  };
}

function setupTaskFound() {
  mockFindTaskIdByPattern.mockReturnValue(TASK_ID);
  mockGetTaskById.mockReturnValue(TASK);
  mockGetHabitatIdForTask.mockReturnValue(HABITAT_ID);
}

describe("GitHub Webhook - Evidence Linking", () => {
  let handlePullRequestEvent: typeof import("../services/githubWebhook.js").handlePullRequestEvent;

  beforeEach(async () => {
    vi.clearAllMocks();
    setupHabitatWithPattern();
    setupTaskFound();
    mockFindByProviderAndNumber.mockReturnValue(null);
    mockCreatePullRequest.mockReturnValue(PR_RECORD);
    const mod = await import("../services/githubWebhook.js");
    handlePullRequestEvent = mod.handlePullRequestEvent;
  });

  function makePRBody(action: string, overrides?: { merged?: boolean; state?: string }) {
    return {
      action,
      number: 42,
      pull_request: {
        title: `[${TASK_ID}] Fix something`,
        html_url: "https://github.com/org/repo/pull/42",
        state: overrides?.state ?? "open",
        merged: overrides?.merged ?? false,
        head: { ref: `mission/${TASK_ID}` },
        base: { repo: { id: 987654, full_name: "org/repo" } },
      },
    };
  }

  function callPR(action: string, overrides?: { merged?: boolean; state?: string }) {
    const body = makePRBody(action, overrides);
    return handlePullRequestEvent(body, githubIngress(body));
  }

  it("calls ensureEvidenceLinkForPullRequest on PR opened", () => {
    const result = callPR("opened");

    expect(result.status).toBe("linked");
    expect(mockEnsurePR).toHaveBeenCalledOnce();
    expect(mockEnsurePR).toHaveBeenCalledWith(PR_RECORD, "webhook", HABITAT_ID);
  });

  it("calls ensureEvidenceLinkForPullRequest on PR synchronize", () => {
    const result = callPR("synchronize");

    expect(result.status).toBe("linked");
    expect(mockEnsurePR).toHaveBeenCalledOnce();
    expect(mockEnsurePR).toHaveBeenCalledWith(PR_RECORD, "webhook", HABITAT_ID);
  });

  it("calls ensureEvidenceLinkForPullRequest on PR reopened", () => {
    const result = callPR("reopened");

    expect(result.status).toBe("linked");
    expect(mockEnsurePR).toHaveBeenCalledOnce();
  });

  it("calls ensureEvidenceLinkForPullRequest on PR merged (closed + merged)", () => {
    mockFindByProviderAndNumber.mockReturnValue(PR_RECORD);

    const result = callPR("closed", { merged: true, state: "closed" });

    expect(result.status).toBe("closed");
    expect(mockEnsurePR).toHaveBeenCalledOnce();
    expect(mockEnsurePR).toHaveBeenCalledWith(PR_RECORD, "webhook", HABITAT_ID);
    expect(mockApproveForMergedPR).toHaveBeenCalledOnce();
  });

  it("calls ensureEvidenceLinkForPullRequest on PR closed without merge", () => {
    mockFindByProviderAndNumber.mockReturnValue(PR_RECORD);

    const result = callPR("closed", { merged: false, state: "closed" });

    expect(result.status).toBe("closed");
    expect(mockEnsurePR).toHaveBeenCalledOnce();
  });

  it("does not call ensureEvidenceLinkForPullRequest when no matching task", () => {
    mockFindTaskIdByPattern.mockReturnValue(null);

    const result = callPR("opened");

    expect(result.status).toBe("no_matching_task");
    expect(mockEnsurePR).not.toHaveBeenCalled();
  });

  it("does not call ensureEvidenceLinkForPullRequest when task lookup returns null", () => {
    mockGetTaskById.mockReturnValue(null);

    const result = callPR("opened");

    expect(result.status).toBe("no_matching_task");
    expect(mockEnsurePR).not.toHaveBeenCalled();
  });

  it("task with no resolvable habitat is not linkable (habitat-scoped lookup)", () => {
    mockGetHabitatIdForTask.mockReturnValue(null);

    const result = callPR("opened");

    expect(result.status).toBe("no_matching_task");
    expect(mockEnsurePR).not.toHaveBeenCalled();
  });

  it("primary webhook succeeds even when evidence linking throws", () => {
    mockEnsurePR.mockImplementation(() => {
      throw new Error("evidence service down");
    });

    const result = callPR("opened");

    expect(result.status).toBe("linked");
    expect(mockPublish).toHaveBeenCalled();
  });

  it("primary webhook succeeds on closed event when evidence linking throws", () => {
    mockFindByProviderAndNumber.mockReturnValue(PR_RECORD);
    mockEnsurePR.mockImplementation(() => {
      throw new Error("evidence service down");
    });

    const result = callPR("closed", { merged: true, state: "closed" });

    expect(result.status).toBe("closed");
    expect(mockPublish).toHaveBeenCalled();
    expect(mockApproveForMergedPR).toHaveBeenCalledOnce();
  });

  it("does not call ensureEvidenceLinkForPullRequest for unrecognized action", () => {
    const result = callPR("labeled");

    expect(result.status).toBe("ignored");
    expect(mockEnsurePR).not.toHaveBeenCalled();
  });

  it("updates existing PR record instead of creating new one", () => {
    const existingRecord = { ...PR_RECORD, prTitle: "Old title" };
    mockFindByProviderAndNumber.mockReturnValue(existingRecord);

    const result = callPR("opened");

    expect(result.status).toBe("linked");
    expect(mockUpdatePullRequest).toHaveBeenCalledWith(
      existingRecord.id,
      expect.objectContaining({ prTitle: `[${TASK_ID}] Fix something`, state: "open" }),
    );
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(mockEnsurePR).toHaveBeenCalledWith(existingRecord, "webhook", HABITAT_ID);
  });
});

describe("GitLab Webhook - Evidence Linking", () => {
  let handleMergeRequestEvent: typeof import("../services/gitlabWebhook.js").handleMergeRequestEvent;

  const MR_RECORD = {
    id: "mr-1",
    taskId: TASK_ID,
    provider: "gitlab",
    repo: "org/repo",
    prNumber: 7,
    prTitle: "Fix something",
    prUrl: "https://gitlab.com/org/repo/-/merge_requests/7",
    branchName: "mission/test",
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    setupHabitatWithPattern();
    setupTaskFound();
    mockFindByProviderAndNumber.mockReturnValue(null);
    mockCreatePullRequest.mockReturnValue(MR_RECORD);
    const mod = await import("../services/gitlabWebhook.js");
    handleMergeRequestEvent = mod.handleMergeRequestEvent;
  });

  /** Docs-conformant MR fixture: action lives in object_attributes, no top-level action. */
  function makeMRBody(action: string, state?: string) {
    return {
      object_kind: "merge_request" as const,
      object_attributes: {
        action,
        iid: 7,
        title: `[${TASK_ID}] Fix something`,
        url: "https://gitlab.com/org/repo/-/merge_requests/7",
        state: state ?? "opened",
        merge_status: "unchecked",
        source_branch: `mission/${TASK_ID}`,
        target_project_id: 1,
      },
      project: { id: 555, path_with_namespace: "org/repo" },
    };
  }

  function callMR(action: string, state?: string) {
    return handleMergeRequestEvent(makeMRBody(action, state), { token: "gl-secret" });
  }

  it("calls ensureEvidenceLinkForPullRequest on MR open", () => {
    const result = callMR("open");

    expect(result.status).toBe("linked");
    expect(mockEnsurePR).toHaveBeenCalledOnce();
    expect(mockEnsurePR).toHaveBeenCalledWith(MR_RECORD, "webhook", HABITAT_ID);
  });

  it("calls ensureEvidenceLinkForPullRequest on MR update", () => {
    const result = callMR("update");

    expect(result.status).toBe("linked");
    expect(mockEnsurePR).toHaveBeenCalledOnce();
  });

  it("calls ensureEvidenceLinkForPullRequest on MR reopen", () => {
    const result = callMR("reopen");

    expect(result.status).toBe("linked");
    expect(mockEnsurePR).toHaveBeenCalledOnce();
  });

  it("calls ensureEvidenceLinkForPullRequest on MR merge", () => {
    mockFindByProviderAndNumber.mockReturnValue(MR_RECORD);

    const result = callMR("merge", "merged");

    expect(result.status).toBe("merged");
    expect(mockEnsurePR).toHaveBeenCalledOnce();
    expect(mockEnsurePR).toHaveBeenCalledWith(MR_RECORD, "webhook", HABITAT_ID);
    expect(mockApproveForMergedPR).toHaveBeenCalledOnce();
  });

  it("does not call ensureEvidenceLinkForPullRequest on MR close without existing record", () => {
    const result = callMR("close", "closed");

    expect(result.status).toBe("closed");
    expect(mockEnsurePR).not.toHaveBeenCalled();
  });

  it("does not call ensureEvidenceLinkForPullRequest when no matching task", () => {
    mockFindTaskIdByPattern.mockReturnValue(null);

    const result = callMR("open");

    expect(result.status).toBe("no_matching_task");
    expect(mockEnsurePR).not.toHaveBeenCalled();
  });

  it("task with no resolvable habitat is not linkable (habitat-scoped lookup)", () => {
    mockGetHabitatIdForTask.mockReturnValue(null);

    const result = callMR("open");

    expect(result.status).toBe("no_matching_task");
    expect(mockEnsurePR).not.toHaveBeenCalled();
  });

  it("primary webhook succeeds even when evidence linking throws on open", () => {
    mockEnsurePR.mockImplementation(() => {
      throw new Error("evidence service down");
    });

    const result = callMR("open");

    expect(result.status).toBe("linked");
    expect(mockPublish).toHaveBeenCalled();
  });

  it("primary webhook succeeds even when evidence linking throws on merge", () => {
    mockFindByProviderAndNumber.mockReturnValue(MR_RECORD);
    mockEnsurePR.mockImplementation(() => {
      throw new Error("evidence service down");
    });

    const result = callMR("merge", "merged");

    expect(result.status).toBe("merged");
    expect(mockPublish).toHaveBeenCalled();
    expect(mockApproveForMergedPR).toHaveBeenCalledOnce();
  });

  it("does not call ensureEvidenceLinkForPullRequest for unrecognized action", () => {
    const result = callMR("approval");

    expect(result.status).toBe("ignored");
    expect(mockEnsurePR).not.toHaveBeenCalled();
  });

  it("updates existing MR record instead of creating new one on open", () => {
    const existingRecord = { ...MR_RECORD, prTitle: "Old title" };
    mockFindByProviderAndNumber.mockReturnValue(existingRecord);

    const result = callMR("open");

    expect(result.status).toBe("linked");
    expect(mockUpdatePullRequest).toHaveBeenCalledWith(
      existingRecord.id,
      expect.objectContaining({ prTitle: `[${TASK_ID}] Fix something` }),
    );
    expect(mockCreatePullRequest).not.toHaveBeenCalled();
    expect(mockEnsurePR).toHaveBeenCalledWith(existingRecord, "webhook", HABITAT_ID);
  });

  it("calls ensureEvidenceLinkForPullRequest on merge with existing record", () => {
    mockFindByProviderAndNumber.mockReturnValue(MR_RECORD);

    const result = callMR("merge", "merged");

    expect(result.status).toBe("merged");
    expect(mockEnsurePR).toHaveBeenCalledOnce();
    expect(mockUpdatePullRequest).toHaveBeenCalledWith(MR_RECORD.id, { state: "merged" });
    expect(mockApproveForMergedPR).toHaveBeenCalledOnce();
  });
});

describe("CI/CD Service - GitHub Workflow Run - Evidence Linking", () => {
  let handleGitHubWorkflowRunEvent: typeof import("../services/ciCdService.js").handleGitHubWorkflowRunEvent;

  beforeEach(async () => {
    vi.clearAllMocks();
    setupHabitatWithPattern();
    setupTaskFound();
    mockFindByProviderAndRunId.mockReturnValue(null);
    mockCreatePipelineEvent.mockReturnValue(PIPELINE_RECORD);
    const mod = await import("../services/ciCdService.js");
    handleGitHubWorkflowRunEvent = mod.handleGitHubWorkflowRunEvent;
  });

  function makeWorkflowRunBody(status: string, conclusion: string | null) {
    return {
      action: "completed",
      workflow_run: {
        id: 42,
        name: "CI",
        status,
        conclusion,
        head_branch: `mission/${TASK_ID}`,
        head_sha: "abc123",
        repository: { id: 987654, full_name: "org/repo" },
        html_url: "https://github.com/org/repo/actions/runs/42",
      },
    };
  }

  const SCOPE = { authorizedHabitatId: HABITAT_ID };

  it("calls ensureEvidenceLinkForPipelineEvent on workflow_run completed with success", () => {
    const result = handleGitHubWorkflowRunEvent(makeWorkflowRunBody("completed", "success"), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockEnsurePipeline).toHaveBeenCalledOnce();
    expect(mockEnsurePipeline).toHaveBeenCalledWith(PIPELINE_RECORD, "webhook", HABITAT_ID);
  });

  it("calls ensureEvidenceLinkForPipelineEvent on workflow_run completed with failure", () => {
    const result = handleGitHubWorkflowRunEvent(makeWorkflowRunBody("completed", "failure"), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockEnsurePipeline).toHaveBeenCalledOnce();
  });

  it("calls ensureEvidenceLinkForPipelineEvent on workflow_run in_progress", () => {
    const result = handleGitHubWorkflowRunEvent(makeWorkflowRunBody("in_progress", null), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockEnsurePipeline).toHaveBeenCalledOnce();
  });

  it("calls ensureEvidenceLinkForPipelineEvent on workflow_run queued", () => {
    const result = handleGitHubWorkflowRunEvent(makeWorkflowRunBody("queued", null), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockEnsurePipeline).toHaveBeenCalledOnce();
  });

  it("does not call ensureEvidenceLinkForPipelineEvent when no matching task", () => {
    mockFindTaskIdByPattern.mockReturnValue(null);

    const result = handleGitHubWorkflowRunEvent(makeWorkflowRunBody("completed", "success"), SCOPE);

    expect(result.status).toBe("no_matching_task");
    expect(mockEnsurePipeline).not.toHaveBeenCalled();
  });

  it("does not call ensureEvidenceLinkForPipelineEvent when no habitatId", () => {
    mockGetHabitatIdForTask.mockReturnValue(null);

    const result = handleGitHubWorkflowRunEvent(makeWorkflowRunBody("completed", "success"), SCOPE);

    expect(result.status).toBe("no_matching_task");
    expect(mockEnsurePipeline).not.toHaveBeenCalled();
  });

  it("primary handler succeeds even when evidence linking throws", () => {
    mockEnsurePipeline.mockImplementation(() => {
      throw new Error("evidence service down");
    });

    const result = handleGitHubWorkflowRunEvent(makeWorkflowRunBody("completed", "success"), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockPublish).toHaveBeenCalled();
  });

  it("updates existing pipeline record and calls ensureEvidenceLinkForPipelineEvent", () => {
    const existingRecord = { ...PIPELINE_RECORD, status: "queued" };
    mockFindByProviderAndRunId.mockReturnValue(existingRecord);

    const result = handleGitHubWorkflowRunEvent(makeWorkflowRunBody("completed", "success"), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockUpdatePipelineEvent).toHaveBeenCalledWith(
      existingRecord.id,
      expect.objectContaining({ status: "success" }),
    );
    expect(mockCreatePipelineEvent).not.toHaveBeenCalled();
    expect(mockEnsurePipeline).toHaveBeenCalledWith(existingRecord, "webhook", HABITAT_ID);
  });
});

describe("CI/CD Service - GitHub Workflow Job - Evidence Linking", () => {
  let handleGitHubWorkflowJobEvent: typeof import("../services/ciCdService.js").handleGitHubWorkflowJobEvent;
  const SCOPE = { authorizedHabitatId: HABITAT_ID };

  beforeEach(async () => {
    vi.clearAllMocks();
    setupHabitatWithPattern();
    setupTaskFound();
    mockFindByProviderAndRunId.mockReturnValue(null);
    mockCreatePipelineEvent.mockReturnValue(PIPELINE_RECORD);
    const mod = await import("../services/ciCdService.js");
    handleGitHubWorkflowJobEvent = mod.handleGitHubWorkflowJobEvent;
  });

  function makeWorkflowJobBody(status: string, conclusion: string | null) {
    return {
      action: "completed",
      workflow_job: {
        id: 99,
        name: "test",
        status,
        conclusion,
        head_branch: `mission/${TASK_ID}`,
        head_sha: "abc123",
        run_id: 42,
        repository: { id: 987654, full_name: "org/repo" },
        html_url: "https://github.com/org/repo/actions/runs/42",
      },
    };
  }

  it("calls ensureEvidenceLinkForPipelineEvent on workflow_job completed", () => {
    const result = handleGitHubWorkflowJobEvent(makeWorkflowJobBody("completed", "success"), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockEnsurePipeline).toHaveBeenCalledOnce();
    expect(mockEnsurePipeline).toHaveBeenCalledWith(PIPELINE_RECORD, "webhook", HABITAT_ID);
  });

  it("calls ensureEvidenceLinkForPipelineEvent on workflow_job in_progress", () => {
    const result = handleGitHubWorkflowJobEvent(makeWorkflowJobBody("in_progress", null), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockEnsurePipeline).toHaveBeenCalledOnce();
  });

  it("does not call ensureEvidenceLinkForPipelineEvent when no matching task", () => {
    mockFindTaskIdByPattern.mockReturnValue(null);

    const result = handleGitHubWorkflowJobEvent(makeWorkflowJobBody("completed", "success"), SCOPE);

    expect(result.status).toBe("no_matching_task");
    expect(mockEnsurePipeline).not.toHaveBeenCalled();
  });

  it("does not call ensureEvidenceLinkForPipelineEvent when no habitatId", () => {
    mockGetHabitatIdForTask.mockReturnValue(null);

    const result = handleGitHubWorkflowJobEvent(makeWorkflowJobBody("completed", "success"), SCOPE);

    expect(result.status).toBe("no_matching_task");
    expect(mockEnsurePipeline).not.toHaveBeenCalled();
  });

  it("primary handler succeeds even when evidence linking throws", () => {
    mockEnsurePipeline.mockImplementation(() => {
      throw new Error("evidence service down");
    });

    const result = handleGitHubWorkflowJobEvent(makeWorkflowJobBody("completed", "success"), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockPublish).toHaveBeenCalled();
  });
});

describe("CI/CD Service - GitLab Pipeline - Evidence Linking", () => {
  let handleGitLabPipelineEvent: typeof import("../services/ciCdService.js").handleGitLabPipelineEvent;
  const SCOPE = { authorizedHabitatId: HABITAT_ID };

  const GITLAB_PIPELINE_RECORD = {
    id: "pipe-gl-1",
    taskId: TASK_ID,
    provider: "gitlab",
    repo: "org/repo",
    runId: "100",
    branch: "mission/test",
    commitSha: "abc123",
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    setupHabitatWithPattern();
    setupTaskFound();
    mockFindByProviderAndRunId.mockReturnValue(null);
    mockCreatePipelineEvent.mockReturnValue(GITLAB_PIPELINE_RECORD);
    const mod = await import("../services/ciCdService.js");
    handleGitLabPipelineEvent = mod.handleGitLabPipelineEvent;
  });

  function makeGitLabPipelineBody(status: string) {
    return {
      object_kind: "pipeline" as const,
      object_attributes: {
        id: 100,
        status,
        ref: `mission/${TASK_ID}`,
        sha: "abc123",
      },
      project: {
        id: 555,
        path_with_namespace: "org/repo",
        web_url: "https://gitlab.com/org/repo",
      },
    };
  }

  it("calls ensureEvidenceLinkForPipelineEvent on pipeline success", () => {
    const result = handleGitLabPipelineEvent(makeGitLabPipelineBody("success"), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockEnsurePipeline).toHaveBeenCalledOnce();
    expect(mockEnsurePipeline).toHaveBeenCalledWith(GITLAB_PIPELINE_RECORD, "webhook", HABITAT_ID);
  });

  it("calls ensureEvidenceLinkForPipelineEvent on pipeline failure", () => {
    const result = handleGitLabPipelineEvent(makeGitLabPipelineBody("failed"), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockEnsurePipeline).toHaveBeenCalledOnce();
  });

  it("calls ensureEvidenceLinkForPipelineEvent on pipeline running", () => {
    const result = handleGitLabPipelineEvent(makeGitLabPipelineBody("running"), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockEnsurePipeline).toHaveBeenCalledOnce();
  });

  it("calls ensureEvidenceLinkForPipelineEvent on pipeline pending", () => {
    const result = handleGitLabPipelineEvent(makeGitLabPipelineBody("pending"), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockEnsurePipeline).toHaveBeenCalledOnce();
  });

  it("does not call ensureEvidenceLinkForPipelineEvent when no matching task", () => {
    mockFindTaskIdByPattern.mockReturnValue(null);

    const result = handleGitLabPipelineEvent(makeGitLabPipelineBody("success"), SCOPE);

    expect(result.status).toBe("no_matching_task");
    expect(mockEnsurePipeline).not.toHaveBeenCalled();
  });

  it("does not call ensureEvidenceLinkForPipelineEvent when no habitatId", () => {
    mockGetHabitatIdForTask.mockReturnValue(null);

    const result = handleGitLabPipelineEvent(makeGitLabPipelineBody("success"), SCOPE);

    expect(result.status).toBe("no_matching_task");
    expect(mockEnsurePipeline).not.toHaveBeenCalled();
  });

  it("primary handler succeeds even when evidence linking throws", () => {
    mockEnsurePipeline.mockImplementation(() => {
      throw new Error("evidence service down");
    });

    const result = handleGitLabPipelineEvent(makeGitLabPipelineBody("success"), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockPublish).toHaveBeenCalled();
  });
});

describe("CI/CD Service - GitLab Job/Build - Evidence Linking", () => {
  let handleGitLabJobEvent: typeof import("../services/ciCdService.js").handleGitLabJobEvent;
  const SCOPE = { authorizedHabitatId: HABITAT_ID };

  const GITLAB_JOB_RECORD = {
    id: "pipe-job-1",
    taskId: TASK_ID,
    provider: "gitlab",
    repo: "org/repo",
    runId: "200",
    branch: "mission/test",
    commitSha: "abc123",
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    setupHabitatWithPattern();
    setupTaskFound();
    mockFindByProviderAndRunId.mockReturnValue(null);
    mockCreatePipelineEvent.mockReturnValue(GITLAB_JOB_RECORD);
    const mod = await import("../services/ciCdService.js");
    handleGitLabJobEvent = mod.handleGitLabJobEvent;
  });

  function makeGitLabJobBody(buildStatus: string) {
    return {
      object_kind: "build" as const,
      build_id: 50,
      build_name: "test-job",
      build_status: buildStatus,
      ref: `mission/${TASK_ID}`,
      sha: "abc123",
      pipeline_id: 200,
      project: {
        id: 555,
        path_with_namespace: "org/repo",
        web_url: "https://gitlab.com/org/repo",
      },
    };
  }

  it("calls ensureEvidenceLinkForPipelineEvent on job success", () => {
    const result = handleGitLabJobEvent(makeGitLabJobBody("success"), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockEnsurePipeline).toHaveBeenCalledOnce();
    expect(mockEnsurePipeline).toHaveBeenCalledWith(GITLAB_JOB_RECORD, "webhook", HABITAT_ID);
  });

  it("calls ensureEvidenceLinkForPipelineEvent on job failure", () => {
    const result = handleGitLabJobEvent(makeGitLabJobBody("failed"), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockEnsurePipeline).toHaveBeenCalledOnce();
  });

  it("calls ensureEvidenceLinkForPipelineEvent on job running", () => {
    const result = handleGitLabJobEvent(makeGitLabJobBody("running"), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockEnsurePipeline).toHaveBeenCalledOnce();
  });

  it("does not call ensureEvidenceLinkForPipelineEvent when no matching task", () => {
    mockFindTaskIdByPattern.mockReturnValue(null);

    const result = handleGitLabJobEvent(makeGitLabJobBody("success"), SCOPE);

    expect(result.status).toBe("no_matching_task");
    expect(mockEnsurePipeline).not.toHaveBeenCalled();
  });

  it("does not call ensureEvidenceLinkForPipelineEvent when no habitatId", () => {
    mockGetHabitatIdForTask.mockReturnValue(null);

    const result = handleGitLabJobEvent(makeGitLabJobBody("success"), SCOPE);

    expect(result.status).toBe("no_matching_task");
    expect(mockEnsurePipeline).not.toHaveBeenCalled();
  });

  it("primary handler succeeds even when evidence linking throws", () => {
    mockEnsurePipeline.mockImplementation(() => {
      throw new Error("evidence service down");
    });

    const result = handleGitLabJobEvent(makeGitLabJobBody("success"), SCOPE);

    expect(result.status).toBe("processed");
    expect(mockPublish).toHaveBeenCalled();
  });
});
