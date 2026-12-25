import type {
  Task,
  TaskEvent,
  TaskStatus,
  Agent,
  PublicHabitat,
  Subtask,
  Mission,
  MissionWithProgress,
  ReviewRule,
  ReviewRuleCreateInput,
  ReviewRuleUpdateInput,
  ScheduledTask,
  TaskReviewer,
  TaskComment,
  MissionComment,
  Sprint,
  SprintCreateInput,
  SprintUpdateInput,
  WikiPage,
  WikiPageVersion,
  WikiPageLink,
  WikiCoverageMarker,
  SignalType,
} from "@orcy/shared";
import type {
  ClaimTaskResponse,
  SubmitTaskResponse,
  CompleteTaskResponse,
  ReleaseTaskResponse,
  HeartbeatResponse,
  TaskContext,
  ListSubtasksResponse,
  SendMessageResponse,
  ListMessagesResponse,
  ListWebhooksResponse,
  CreateWebhookResponse,
  ListTemplatesResponse,
  CreateTemplateResponse,
  AgentStats,
  HabitatSummary,
  MissionContext,
  MissionProgressResponse,
  MissionDetailsResponse,
  ProjectInsight,
  ListMissionsResponse,
  ListTasksInMissionResponse,
  Pulse,
  PulseDigest,
  PostPulseResponse,
  ListPulsesResponse,
} from "../types.js";

export interface TaskFilters {
  status?: string;
  priority?: string;
  isArchived?: boolean;
  limit?: number;
  offset?: number;
}

/**
 * T7 Phase 3a — clone preparation DTO mirror (dormant).
 *
 * Mirrors the allowlisted DTO the api's `prepareClonePublication` returns
 * (`services/taskClonePreparation.ts`, T7 P1, committed `9077583`). The shape
 * is constructed by EXPLICIT ALLOWLIST SELECTION — execution-history fields
 * (status, assignee, results, artifacts, comments, watchers, reviewers,
 * approvals, effort, retries, failures, Lifecycle Events, timestamps) are
 * structurally absent.
 *
 * The MCP-side type mirrors the api-side one so the MCP tool can hand the
 * DTO straight to the LLM after a thin HTTP transport fetch. The DTO carries
 * no field the api did not select — the type itself is the allowlist.
 */

// T7 P3a — mirror for the clone-preparation DTO. The MCP client is a thin
// HTTP wrapper; the canonical types live in `packages/api`.
export type TaskPriority = "low" | "medium" | "high" | "critical";

/** A Subtask in the clone-preparation DTO — RESET to incomplete + unassigned.
 *
 * Carries ONLY the editable work-structure fields (title + order). The
 * source Subtask's id, completed, assigneeId, and timestamps are
 * deliberately absent. */
export interface ClonePreparationSubtask {
  title: string;
  order: number;
}

/** A directional dependency edge suggested (NOT selected) by clone preparation.
 *
 * The user must explicitly select these; the kernel revalidates the final
 * dependency graph at publication time. */
export interface CloneDependencySuggestion {
  dependsOnId: string;
}

/** Provenance + scope reference to the clone source. */
export interface CloneSourceReference {
  taskId: string;
  missionId: string;
  habitatId: string;
}

/**
 * The allowlisted clone-preparation DTO. Carry only reusable work-definition
 * fields, RESET Subtasks, UNSELECTED dependency suggestions, the source
 * Mission as the default target, and source references. NO execution history.
 */
export interface ClonePreparation {
  source: CloneSourceReference;
  defaultTargetMissionId: string;
  title: string;
  description: string;
  priority: TaskPriority;
  labels: string[];
  requiredDomain: string | null;
  requiredCapabilities: string[];
  estimatedMinutes: number | null;
  subtasks: ClonePreparationSubtask[];
  dependencySuggestions: CloneDependencySuggestion[];
}

/**
 * Discriminated outcome of the dormant publication route
 * `POST /missions/:missionId/task-publications` (T6 P2, committed `fce30b8`).
 * Also reused by the T7 P3a clone publication route
 * `POST /tasks/:sourceTaskId/clone-publications`.
 *
 * Mirrors the body shapes the REST route sends in
 * `outcomeToHttpResponse` (`routes/taskPublication.ts`): each branch of the
 * adapter's {@link TaskCreationPublicationResult} is forwarded verbatim with
 * a derived HTTP status. The 2xx branches arrive as the client method's
 * resolved value; the 422/409/503 branches arrive as `ApiClientError` bodies
 * (the handler interprets them rather than re-throwing).
 *
 * DORMANT: the legacy `createTaskInMission` / `POST /missions/:id/tasks`
 * path stays the active production route until T11 swaps them.
 */
export interface TaskPublicationOutcome {
  outcome:
    | "created"
    | "replayed"
    | "rejected_validation"
    | "vetoed"
    | "rejected_fingerprint"
    | "guard_mismatch"
    | "governance_denied";
  attemptId: string;
  /** Present on `created` (fresh or recovering-replay). */
  taskId?: string;
  /** `true` when the Task committed but is not yet observed (HTTP 202). */
  recovering?: boolean;
  recoveringState?: string;
  /** `rejected_validation` detail. */
  errors?: unknown;
  /** `vetoed` governance refusal. */
  veto?: unknown;
  /** `rejected_fingerprint` / `governance_denied` human-readable detail. */
  message?: string;
  /** `guard_mismatch` detail. */
  reasons?: unknown;
  /** `governance_denied` interceptor kind. */
  kind?: string;
  reason?: string;
  interceptorKey?: string;
}

export interface MissionClient {
  listMissions(habitatId: string, options?: TaskFilters): Promise<ListMissionsResponse>;
  getMission(missionId: string): Promise<{ mission: MissionWithProgress }>;
  getMissionDetails(missionId: string): Promise<MissionDetailsResponse>;
  createMission(
    habitatId: string,
    input: {
      title: string;
      description?: string;
      acceptanceCriteria?: string;
      priority?: "low" | "medium" | "high" | "critical";
      labels?: string[];
      dependsOn?: string[];
      blocks?: string[];
      dueAt?: string;
      slaMinutes?: number;
      releaseGateType?: "patch" | "minor" | "major";
      releaseGateVersion?: string;
    },
  ): Promise<{ mission: Mission }>;
  /** PATCH an existing mission (used by map_orphan_mission to set deps/gate). */
  updateMission(
    missionId: string,
    input: {
      title?: string;
      description?: string;
      priority?: "low" | "medium" | "high" | "critical";
      labels?: string[];
      dependsOn?: string[];
      blocks?: string[];
      dueAt?: string | null;
      slaMinutes?: number | null;
      releaseGateType?: "patch" | "minor" | "major" | null;
      releaseGateVersion?: string | null;
      releaseDeadlineType?: "patch" | "minor" | "major" | null;
      releaseDeadlineVersion?: string | null;
      version?: number;
    },
  ): Promise<{ mission: Mission }>;
  deleteMission(missionId: string): Promise<void>;
  archiveMission(missionId: string): Promise<{ mission: Mission }>;
  unarchiveMission(missionId: string): Promise<{ mission: Mission }>;
  getMissionContext(missionId: string): Promise<MissionContext>;
  getMissionProgress(missionId: string): Promise<MissionProgressResponse>;
  /** Roadmap DAG context for a habitat (missions + deps + nextInLine + recentReleases). Feeds the triage investigation surface. RM-14: summary=true bounds the payload (counts + nextInLine, arrays omitted). */
  getRoadmapContext(habitatId: string, summary?: boolean): Promise<RoadmapContext>;
}

/** Roadmap DAG snapshot returned by {@link MissionClient.getRoadmapContext}. In
 * `summary` mode (RM-14) the raw `missions`/`dependencies` arrays are omitted in
 * favour of counts — used by the triage signal-cluster investigation to bound the
 * payload on large habitats. Full mode (default, and required for orphan-positioning)
 * returns the arrays. */
export interface RoadmapContext {
  /** Present and true when the response is a summary (arrays omitted). */
  summary?: true;
  missionCount?: number;
  dependencyCount?: number;
  missions?: Array<{
    id: string;
    title: string;
    status: string;
    releaseGateType: "patch" | "minor" | "major" | null;
    releaseGateVersion: string | null;
    priority: string;
    displayOrder: number;
  }>;
  dependencies?: Array<{ missionId: string; dependsOnId: string }>;
  nextInLine: string[];
  recentReleases: Array<{ version: string; releaseType: string; detectedAt: string; prerelease: boolean }>;
}

export interface TaskClient {
  listTasksInMission(missionId: string): Promise<ListTasksInMissionResponse>;
  createTaskInMission(
    missionId: string,
    input: {
      title: string;
      description?: string;
      priority?: "low" | "medium" | "high" | "critical";
      requiredDomain?: string | null;
      requiredCapabilities?: string[];
      estimatedMinutes?: number;
      order?: number;
    },
  ): Promise<{ task: Task }>;
  /**
   * T6 Phase 3a — dormant publication client. Calls the dormant REST route
   * `POST /missions/:missionId/task-publications` (P2, committed `fce30b8`).
   *
   * The MCP client is an HTTP wrapper — the REST route derives provenance
   * (`auditSource:"rest_api"` + `actorType:"agent"`) from the authenticated
   * caller. This method MUST NOT carry `auditSource` or `order` in the body
   * (the route does not accept them; the kernel allocates order).
   *
   * DORMANT: the legacy {@link TaskClient.createTaskInMission} stays the
   * active production path until T11.
   */
  publishTaskInMission(
    missionId: string,
    input: {
      attemptKey: string;
      title: string;
      description?: string;
      priority?: "low" | "medium" | "high" | "critical";
      requiredDomain?: string | null;
      requiredCapabilities?: string[];
      estimatedMinutes?: number;
      labels?: string[];
      dependsOn?: string[];
      assignment?: { kind: "auto" } | { kind: "targeted"; agentId: string };
      targetedAssignmentDeadline?: string;
    },
  ): Promise<TaskPublicationOutcome>;
  /**
   * T7 Phase 3a — clone preparation client (dormant). Calls the dormant
   * REST route `GET /tasks/:sourceTaskId/clone-preparation` (T7 P2, committed
   * `3fd1c04`) which fronts `prepareClonePublication` (T7 P1, committed
   * `9077583`). Returns the allowlisted {@link ClonePreparation} DTO —
   * reusable work-definition fields + RESET Subtasks + UNSELECTED dep
   * suggestions + source refs + default target Mission. PURE/READ-ONLY —
   * no writes, no attempt, no reservation.
   *
   * DORMANT: the legacy {@link TaskClient.cloneTask} stays the active
   * production path until T11.
   */
  getClonePreparation(sourceTaskId: string): Promise<ClonePreparation>;
  /**
   * T7 Phase 3a — clone publication client (dormant). Calls the dormant
   * REST route `POST /tasks/:sourceTaskId/clone-publications` (T7 P2,
   * committed `3fd1c04`) which fronts the extended `publishTaskCreation`
   * adapter with `cloneSourceTaskId` (T7 P1, committed `9077583`).
   *
   * Provenance (`auditSource:"rest_api"` + `actorType:"agent"`) is derived
   * server-side from the authenticated MCP caller — this method MUST NOT
   * carry `auditSource` or `actorType` or `actorId` in the body (an
   * untrusted LLM client could spoof them). The MCP-initiated clone
   * publication therefore carries `auditSource:"rest_api"` +
   * `actorType:"agent"`. A future `"mcp_tool"` distinction requires a
   * trusted server-side header + a route read (post-cutover hardening).
   *
   * Body mirrors {@link clonePublicationSchema}: NO `order`, NO
   * `auditSource`, NO `includeSubtasks`/`includeComments` (the legacy
   * options are retired in T7 P2). Non-2xx domain outcomes
   * (422 validation / 409 veto / 409 fingerprint / 503 guard) arrive as
   * `ApiClientError` throws — the MCP tool handler interprets them rather
   * than treating them as failures (validation/veto/recovering are normal
   * publication results, not errors).
   *
   * DORMANT: the legacy {@link TaskClient.cloneTask} +
   * `POST /tasks/:id/clone` stays the active production path until T11
   * swaps them. Tests are the sole exerciser.
   */
  publishTaskClone(
    sourceTaskId: string,
    input: {
      attemptKey: string;
      title: string;
      description?: string;
      priority?: "low" | "medium" | "high" | "critical";
      requiredDomain?: string | null;
      requiredCapabilities?: string[];
      estimatedMinutes?: number;
      labels?: string[];
      subtasks?: { title: string; order?: number; assigneeId?: string | null }[];
      selectedDependencies?: string[];
      targetMissionId: string;
      assignment?: { kind: "auto" } | { kind: "targeted"; agentId: string };
      targetedAssignmentDeadline?: string;
    },
  ): Promise<TaskPublicationOutcome>;
  claimTask(
    taskId: string,
    agentId: string,
  ): Promise<
    | ClaimTaskResponse
    | { success: false; reason: string; message: string; missingCapabilities?: string[] }
  >;
  /**
   * Epoch-mutation guard: `executionToken` is the claim-pinned epoch token
   * from the caller's claim response (`task.executionToken`). Typed-null ≡
   * omitted; on a tokened task both reject with 409 EPOCH_MISMATCH.
   */
  startTask(taskId: string, executionToken?: string | null): Promise<{ task: Task }>;
  updateTaskStatus(
    taskId: string,
    status: TaskStatus,
    options?: { result?: string; artifacts?: Task["artifacts"] },
  ): Promise<{ task: Task }>;
  failTask(taskId: string, reason: string, executionToken?: string | null): Promise<{ task: Task }>;
  submitTask(
    taskId: string,
    result: string,
    artifacts?: Task["artifacts"],
    executionToken?: string | null,
  ): Promise<SubmitTaskResponse>;
  completeTask(
    taskId: string,
    reviewNote?: string,
    artifacts?: Task["artifacts"],
  ): Promise<CompleteTaskResponse>;
  /**
   * Review decision (token-free): admits a human or an agent holding a
   * pending agent-typed reviewer row. Reviewer identity derives from the
   * authenticated principal — a body `reviewerId` is ignored; an agent
   * equal to the current assignee is refused server-side (typed anti-self).
   */
  approveTask(taskId: string): Promise<{ task: Task }>;
  /**
   * Review decision (token-free): same admission contract as
   * {@link TaskClient.approveTask}; `reason` is required (1–1000 chars).
   */
  rejectTask(taskId: string, reason: string): Promise<{ task: Task }>;
  getTaskContext(taskId: string): Promise<TaskContext>;
  releaseTask(
    taskId: string,
    reason: string,
    executionToken?: string | null,
  ): Promise<ReleaseTaskResponse>;
  retryTask(taskId: string): Promise<{ task: Task }>;
  getTask(taskId: string): Promise<{ task: Task }>;
  getTaskEvents(
    taskId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<{ events: TaskEvent[]; total: number }>;
  updateTask(
    taskId: string,
    input: {
      title?: string;
      description?: string;
      priority?: "low" | "medium" | "high" | "critical";
      requiredDomain?: string | null;
      requiredCapabilities?: string[];
      version?: number;
      estimatedMinutes?: number | null;
    },
  ): Promise<{ task: Task }>;
  deleteTask(taskId: string): Promise<void>;
  delegateTask(
    taskId: string,
    fromAgentId: string,
    toAgentId: string,
    reason?: string,
  ): Promise<{ task: Task }>;
  cloneTask(
    taskId: string,
    options?: { includeSubtasks?: boolean; includeComments?: boolean },
  ): Promise<{ task: Task }>;
  listSubtasks(taskId: string): Promise<ListSubtasksResponse>;
  createSubtask(
    taskId: string,
    input: { title: string; order?: number; assigneeId?: string },
  ): Promise<{ subtask: Subtask }>;
  updateSubtask(
    taskId: string,
    subtaskId: string,
    input: { title?: string; completed?: boolean; order?: number; assigneeId?: string | null },
  ): Promise<{ subtask: Subtask }>;
  deleteSubtask(taskId: string, subtaskId: string): Promise<void>;
  getWorktree(taskId: string): Promise<unknown>;
  batchAssignTasks(
    habitatId: string,
    taskIds: string[],
    agentId: string,
  ): Promise<{ successCount: number; failureCount: number; results: unknown[] }>;
  batchSetTaskPriority(
    habitatId: string,
    taskIds: string[],
    priority: string,
  ): Promise<{ successCount: number; failureCount: number; results: unknown[] }>;
  batchDeleteTasks(
    habitatId: string,
    taskIds: string[],
  ): Promise<{ successCount: number; failureCount: number; results: unknown[] }>;
}

export interface HabitatClient {
  getHabitat(habitatId: string): Promise<{ habitat: PublicHabitat }>;
  listHabitats(name?: string): Promise<{ habitats: PublicHabitat[] }>;
  createHabitat(input: { name: string; description?: string }): Promise<{ habitat: PublicHabitat }>;
  getHabitatRepository(habitatId: string): Promise<unknown>;
  setHabitatRepository(habitatId: string, repo: unknown): Promise<unknown>;
  inferRepositoryFromWorktree(
    habitatId: string,
    input?: Record<string, unknown>,
  ): Promise<{ repository: Record<string, unknown> }>;
  getPrioritizationRules(habitatId: string): Promise<unknown>;
  updatePrioritizationRules(habitatId: string, rules: unknown): Promise<unknown>;
  evaluatePrioritizationRules(habitatId: string, options?: { dryRun?: boolean }): Promise<unknown>;
}

export interface PulseClient {
  postPulse(
    missionId: string,
    input: {
      signalType: string;
      subject: string;
      body?: string;
      taskId?: string;
      toAgentName?: string;
      toAgentId?: string;
      replyToId?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<PostPulseResponse>;
  getPulses(
    missionId: string,
    filters?: {
      signalType?: string;
      isAuto?: boolean;
      since?: string;
      limit?: number;
      offset?: number;
    },
  ): Promise<ListPulsesResponse>;
  getPulseDigest(missionId: string): Promise<PulseDigest>;
  getPulseInbox(filters?: {
    signalType?: string;
    limit?: number;
    offset?: number;
  }): Promise<ListPulsesResponse>;
  deletePulse(pulseId: string): Promise<void>;
  getPulseReplies(pulseId: string): Promise<{ items: Pulse[] }>;
  postHabitatPulse(
    habitatId: string,
    input: { signalType: string; subject: string; body?: string },
  ): Promise<PostPulseResponse>;
  getHabitatPulses(
    habitatId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<ListPulsesResponse>;
  getHabitatPulseDigest(habitatId: string): Promise<PulseDigest>;
  reactToPulse(
    pulseId: string,
    reaction: string,
  ): Promise<{ added: boolean; counts: Record<string, number> }>;
}

export interface CodeEvidenceClient {
  getTaskCodeEvidence(taskId: string, includeHistory?: boolean): Promise<Record<string, unknown>>;
  linkTaskCodeEvidence(
    taskId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  correctTaskEvidenceLink(
    taskId: string,
    linkId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  markTaskEvidenceNotApplicable(
    taskId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  clearTaskEvidenceNotApplicable(taskId: string): Promise<{ success: boolean }>;
  reportTaskEvidenceGap(
    taskId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  resolveTaskEvidenceGap(
    taskId: string,
    gapId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  getMissionCodeEvidence(
    missionId: string,
    includeHistory?: boolean,
  ): Promise<Record<string, unknown>>;
  linkMissionCodeEvidence(
    missionId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  correctMissionEvidenceLink(
    missionId: string,
    linkId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  markMissionEvidenceNotApplicable(
    missionId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  clearMissionEvidenceNotApplicable(missionId: string): Promise<{ success: boolean }>;
  reportMissionEvidenceGap(
    missionId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  resolveMissionEvidenceGap(
    missionId: string,
    gapId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
}

export interface SkillClient {
  getHabitatSkill(habitatId: string): Promise<{
    skill: {
      id: string;
      content: string;
      signalCount: number;
      avgStrength: number;
      generationCount: number;
      lastGeneratedAt: string;
    } | null;
  }>;
  refreshHabitatSkill(
    habitatId: string,
  ): Promise<{ success: boolean; message: string; signalCount: number }>;
  contributeHabitatSkill(habitatId: string, input: Record<string, unknown>): Promise<unknown>;
  listSkillSignals(
    habitatId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<{ signals: unknown[] }>;
}

export interface AgentClient {
  heartbeat(taskId?: string, progress?: string): Promise<HeartbeatResponse>;
  getAgent(): Promise<{ agent: Agent }>;
  getAgentById(agentId: string): Promise<{ agent: Agent } | null>;
  listAgents(options?: { status?: string; domain?: string; include?: string }): Promise<{
    agents: Agent[] | { agent: Agent; currentTaskTitle: string | null }[];
  }>;
  registerAgent(input: unknown): Promise<{ agent: Agent; apiKey: string }>;
  getAgentStats(agentId: string): Promise<AgentStats>;
  getSuggestions(
    agentId: string,
    habitatId: string,
    limit?: number,
  ): Promise<{ suggestions: unknown[]; agentWorkload: unknown }>;
}

export interface SprintClient {
  listSprints(habitatId: string): Promise<{ sprints: Sprint[] }>;
  getActiveSprint(habitatId: string): Promise<{ sprint: Sprint | null }>;
  getSprint(sprintId: string): Promise<{ sprint: Sprint }>;
  createSprint(habitatId: string, input: SprintCreateInput): Promise<{ sprint: Sprint }>;
  updateSprint(sprintId: string, input: SprintUpdateInput): Promise<{ sprint: Sprint }>;
  deleteSprint(sprintId: string): Promise<void>;
  startSprint(sprintId: string): Promise<{ sprint: Sprint }>;
  completeSprint(sprintId: string): Promise<{ sprint: Sprint }>;
  cancelSprint(sprintId: string): Promise<{ sprint: Sprint }>;
  addMissionToSprint(sprintId: string, missionId: string): Promise<{ sprint: Sprint }>;
  removeMissionFromSprint(sprintId: string, missionId: string): Promise<{ sprint: Sprint }>;
}

/** HTTP manual-run result; bodyless legacy failures contain only success/error. */
export type { ScheduledTaskRunResult } from "@orcy/shared";
import type { ScheduledTaskRunResult } from "@orcy/shared";

export interface ScheduledTaskClient {
  listScheduledTasks(habitatId: string): Promise<{ scheduledTasks: ScheduledTask[] }>;
  createScheduledTask(habitatId: string, input: unknown): Promise<{ scheduledTask: ScheduledTask }>;
  getScheduledTask(id: string): Promise<{ scheduledTask: ScheduledTask }>;
  updateScheduledTask(id: string, input: unknown): Promise<{ scheduledTask: ScheduledTask }>;
  deleteScheduledTask(id: string): Promise<void>;
  runScheduledTask(
    scheduledTaskId: string,
    expectedScheduledFor?: string,
  ): Promise<ScheduledTaskRunResult>;
  enableScheduledTask(id: string): Promise<{ scheduledTask: ScheduledTask }>;
  disableScheduledTask(id: string): Promise<{ scheduledTask: ScheduledTask }>;
}

export interface ReviewClient {
  listReviewRules(habitatId: string): Promise<{ reviewRules: ReviewRule[] }>;
  createReviewRule(
    habitatId: string,
    input: ReviewRuleCreateInput,
  ): Promise<{ reviewRule: ReviewRule }>;
  updateReviewRule(
    ruleId: string,
    input: ReviewRuleUpdateInput,
  ): Promise<{ reviewRule: ReviewRule | null }>;
  deleteReviewRule(ruleId: string, expectedVersion?: number): Promise<void>;
  listTaskReviewers(taskId: string): Promise<{ reviewers: TaskReviewer[]; reviewersToken?: string }>;
  addTaskReviewer(
    taskId: string,
    input: {
      reviewerId: string;
      reviewerType: "human" | "agent";
      /** Optional roster token from a prior list; stale = 409. */
      expectedReviewersToken?: string;
    },
  ): Promise<{ reviewer: TaskReviewer }>;
  removeTaskReviewer(
    taskId: string,
    reviewerId: string,
    /** Optional roster token; stale = 409. */
    expectedReviewersToken?: string,
  ): Promise<void>;
}

export interface EffortClient {
  logEffort(taskId: string, input: unknown): Promise<{ entry: unknown }>;
  listEffortEntries(
    taskId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<{ entries: unknown[] }>;
  getEffortReport(habitatId: string, options?: { days?: number }): Promise<unknown>;
  correctEffortEntry(
    taskId: string,
    entryId: string,
    minutesDelta: number,
    correctionReason: string,
    note?: string,
  ): Promise<{ entry: unknown }>;
  getMissionEffortReport(missionId: string, options?: { days?: number }): Promise<unknown>;
}

export interface MessageClient {
  sendMessage(
    toAgentId: string,
    input: {
      habitatId?: string;
      boardId?: string;
      taskId?: string;
      subject: string;
      body: string;
      messageType?: "info" | "request" | "response" | "alert";
      priority?: "low" | "normal" | "high" | "urgent";
    },
  ): Promise<SendMessageResponse>;
  getMessages(options?: {
    limit?: number;
    offset?: number;
    unreadOnly?: boolean;
  }): Promise<ListMessagesResponse>;
  markMessageRead(messageId: string): Promise<{ message: unknown }>;
  markAllMessagesRead(): Promise<{ updated: number }>;
  deleteMessage(messageId: string): Promise<void>;
}

export interface CommentClient {
  getTaskComments(
    taskId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<{ comments: TaskComment[] }>;
  addComment(taskId: string, content: string, parentId?: string): Promise<{ comment: TaskComment }>;
  getMissionComments(
    missionId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<{ comments: MissionComment[] }>;
  addMissionComment(
    missionId: string,
    content: string,
    parentId?: string,
  ): Promise<{ comment: MissionComment }>;
}

export interface AuditClient {
  exportAuditLog(
    habitatId: string,
    options?: { format?: string; fromDate?: string; toDate?: string },
  ): Promise<unknown>;
  getAuditSummary(
    habitatId: string,
    options?: { since?: string; until?: string },
  ): Promise<Record<string, unknown>>;
  getTaskAuditBundle(taskId: string): Promise<unknown>;
  getMissionAuditBundle(missionId: string): Promise<unknown>;
}

export interface InsightListFilters {
  signalType?: SignalType;
  isActive?: boolean;
  limit?: number;
  offset?: number;
}

export interface InsightListResponse {
  items: ProjectInsight[];
  total: number;
}

export interface InsightClient {
  promoteInsight(
    habitatId: string,
    input: {
      sourcePulseId: string;
      relevanceTags?: string[];
      subject?: string;
      body?: string;
    },
  ): Promise<{ insight: ProjectInsight }>;
  getInsights(habitatId: string, options?: InsightListFilters): Promise<InsightListResponse>;
  deactivateInsight(habitatId: string, insightId: string): Promise<void>;
  getRelevantInsights(habitatId: string, tags: string[], limit?: number): Promise<ProjectInsight[]>;
}

export interface QualityClient {
  getTaskQualityChecklist(taskId: string): Promise<unknown>;
  updateQualityChecklistItem(
    taskId: string,
    checklistId: string,
    itemId: string,
    input: { isCompleted?: boolean; evidenceUrl?: string; notes?: string },
  ): Promise<unknown>;
  validateQualityGates(taskId: string): Promise<{ passed: boolean; failures: unknown[] }>;
  getTaskApprovalStatus(taskId: string): Promise<{
    canBeApproved: boolean;
    reasons: string[];
    requirements: unknown;
  }>;
}

export interface DependencyClient {
  addTaskDependency(taskId: string, dependsOnId: string): Promise<unknown>;
  removeTaskDependency(taskId: string, dependsOnId: string): Promise<unknown>;
  getTaskDependencies(taskId: string): Promise<{ dependsOn: unknown[]; blocking: unknown[] }>;
  getTaskBlockedStatus(taskId: string): Promise<{
    taskId: string;
    isBlocked: boolean;
    canComplete: boolean;
    blockedBy: unknown[];
    blocking: unknown[];
  }>;
}

export interface HealthClient {
  getHabitatHealth(habitatId: string): Promise<unknown>;
  getHabitatHealthHistory(habitatId: string, days?: number): Promise<unknown>;
}

export interface DashboardClient {
  getHabitatSummary(habitatId: string): Promise<HabitatSummary>;
  getHabitatMetrics(habitatId: string, options?: { days?: number }): Promise<unknown>;
}

export interface WebhookClient {
  listWebhooks(habitatId: string): Promise<ListWebhooksResponse>;
  createWebhook(habitatId: string, input: unknown): Promise<CreateWebhookResponse>;
  deleteWebhook(webhookId: string): Promise<void>;
}

export interface TemplateClient {
  listTemplates(habitatId: string): Promise<ListTemplatesResponse>;
  createTemplate(habitatId: string, input: unknown): Promise<CreateTemplateResponse>;
  deleteTemplate(templateId: string): Promise<void>;
}

export interface TimeTrackingClient {
  getTaskTimeReport(taskId: string): Promise<unknown>;
}

export interface IntegrationClient {
  inferRepositoryFromIntegration(habitatId: string): Promise<unknown>;
}

export interface NotificationClient {
  getInbox(habitatId: string, options?: { limit?: number; offset?: number }): Promise<unknown>;
  getHistory(habitatId: string, options?: { limit?: number; offset?: number }): Promise<unknown>;
  getDelivery(habitatId: string, deliveryId: string): Promise<unknown>;
  acknowledgeDelivery(habitatId: string, deliveryId: string): Promise<unknown>;
  snoozeDelivery(habitatId: string, deliveryId: string, snoozedUntil: string): Promise<unknown>;
  clearDelivery(habitatId: string, deliveryId: string): Promise<unknown>;
  getSubscriptions(habitatId: string): Promise<unknown>;
}

export interface AutomationClient {
  listRules(habitatId: string): Promise<unknown>;
  getRule(ruleId: string): Promise<unknown>;
  simulateRule(ruleId: string, input: Record<string, unknown>): Promise<unknown>;
  listRuns(habitatId: string, options?: { limit?: number; offset?: number }): Promise<unknown>;
  getRuleRuns(ruleId: string, options?: { limit?: number; offset?: number }): Promise<unknown>;
}

/** Read-only workflow context methods used by MCP tools (orcy_get_failure_context, orcy_get_workflow_context). */
export interface WorkflowClient {
  getTaskFailureContext(taskId: string): Promise<{ failureContext: Record<string, unknown> }>;
  getTaskWorkflowContext(
    taskId: string,
  ): Promise<{ upstream: Record<string, unknown>[]; downstream: Record<string, unknown>[] }>;
}

/** Search hit row returned by {@link WikiClient.searchWiki} — BM25-ranked excerpt over published pages. */
export interface WikiSearchHit {
  id: string;
  slug: string;
  title: string;
  excerpt: string;
  rank: number;
}

/** Aggregated experience cluster projected for reader-facing surfaces (ADR-0009-adjacent privacy boundary — see ARCHITECTURE.md §11.7). Individual pulse / task / comment / agent IDs are NOT exposed. */
export interface WikiExperienceAggregate {
  id: string;
  subject: string;
  summary: string | null;
  skillCategory: string;
  sourceSignalType: string;
  strength: number;
  frequency: number;
  corroboratingAgents: number;
  successfulTasks: number;
  failedTasks: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

/** Subset of the pulse shape returned by {@link WikiClient.getSignalSurface} — attribution preserved (no privacy gate on findings). */
export type WikiFindingPulse = Record<string, unknown>;

/** Parallel-array surface returned by {@link WikiClient.getSignalSurface}. Experience and findings are NOT cross-correlated (deferred to v0.23). */
export interface WikiSignalSurface {
  experiencePatterns?: WikiExperienceAggregate[];
  findings?: WikiFindingPulse[];
  unstructuredFindings?: WikiFindingPulse[];
  /** Plugin-detector output rows (ADR-0013); only populated when `signalClass === "detected"`. */
  detectedSignals?: WikiFindingPulse[];
}

/** Habitat wiki methods used by the `orcy_wiki` MCP dispatch tool (seed 10, v0.21). */
export interface WikiClient {
  listWikiPages(
    habitatId: string,
    filters?: { parentId?: string | null; tag?: string; status?: string },
  ): Promise<WikiPage[]>;
  getWikiPage(
    habitatId: string,
    pageId: string,
  ): Promise<WikiPage & { links: (WikiPageLink & { dangling?: boolean })[] }>;
  createWikiPage(
    habitatId: string,
    input: {
      title: string;
      content: string;
      parentId?: string | null;
      tags?: string[];
      coverageFrom?: string;
      coverageTo?: string;
    },
  ): Promise<WikiPage>;
  updateWikiPageMetadata(
    habitatId: string,
    pageId: string,
    patch: {
      parentId?: string | null;
      tags?: string[];
      status?: "draft" | "published";
      coverageFrom?: string;
      coverageTo?: string;
    },
  ): Promise<WikiPage>;
  deleteWikiPage(
    habitatId: string,
    pageId: string,
    opts?: { stayGone?: boolean; reason?: string },
  ): Promise<{ success: true }>;
  listWikiVersions(habitatId: string, pageId: string): Promise<WikiPageVersion[]>;
  getWikiVersion(
    habitatId: string,
    pageId: string,
    versionNumber: number,
  ): Promise<WikiPageVersion>;
  saveWikiVersion(
    habitatId: string,
    pageId: string,
    input: { title: string; content: string; editSummary?: string },
  ): Promise<WikiPage>;
  restoreWikiVersion(habitatId: string, pageId: string, versionNumber: number): Promise<WikiPage>;
  listWikiLinks(
    habitatId: string,
    pageId: string,
  ): Promise<(WikiPageLink & { dangling?: boolean })[]>;
  addWikiPageLink(
    habitatId: string,
    pageId: string,
    input: { targetType: string; targetId: string; note?: string },
  ): Promise<WikiPageLink>;
  removeWikiPageLink(habitatId: string, pageId: string, linkId: string): Promise<{ success: true }>;
  searchWiki(
    habitatId: string,
    query: string,
    opts?: { limit?: number; offset?: number },
  ): Promise<WikiSearchHit[]>;
  markNoUpdateNeeded(
    habitatId: string,
    input: { from: string; to: string; reason?: string },
  ): Promise<WikiCoverageMarker>;
  /** Returns the authoring context for an existing page (delta mode). */
  getAuthoringContextForEdit(habitatId: string, pageId: string): Promise<Record<string, unknown>>;
  /** Returns the authoring context for a date range (chunk mode). */
  getAuthoringContextForChunk(
    habitatId: string,
    input: { from: string; to: string; query?: string },
  ): Promise<Record<string, unknown>>;
  /** Triggers a one-shot refresh of the wiki coverage gap for the habitat. */
  triggerWikiRefresh(habitatId: string): Promise<Record<string, unknown>>;
  /** Returns the parallel-array signal surface for a habitat (seed 14 — experience + findings, NOT cross-correlated). */
  getSignalSurface(
    habitatId: string,
    opts?: {
      domain?: string;
      timeWindow?: string;
      signalClass?: "experience" | "finding" | "both" | "detected";
    },
  ): Promise<WikiSignalSurface>;
}
