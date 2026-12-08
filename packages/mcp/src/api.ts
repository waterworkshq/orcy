import type {
  Task,
  Agent,
  PublicHabitat,
  TaskStatus,
  TaskEvent,
  TaskComment,
  MissionComment,
  Subtask,
  Mission,
  MissionWithProgress,
  ReviewRule,
  ReviewRuleCreateInput,
  ReviewRuleUpdateInput,
  ScheduledTask,
  TaskReviewer,
  Sprint,
  SprintCreateInput,
  SprintUpdateInput,
  WikiPage,
  WikiPageVersion,
  WikiPageLink,
  WikiCoverageMarker,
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
} from "./types.js";
import type {
  TaskClient as TaskClientIface,
  MissionClient as MissionClientIface,
  HabitatClient as HabitatClientIface,
  PulseClient as PulseClientIface,
  CodeEvidenceClient as CodeEvidenceClientIface,
  SkillClient as SkillClientIface,
  AgentClient as AgentClientIface,
  SprintClient as SprintClientIface,
  ScheduledTaskClient as ScheduledTaskClientIface,
  ScheduledTaskRunResult,
  ReviewClient as ReviewClientIface,
  EffortClient as EffortClientIface,
  MessageClient as MessageClientIface,
  CommentClient as CommentClientIface,
  AuditClient as AuditClientIface,
  InsightClient as InsightClientIface,
  QualityClient as QualityClientIface,
  DependencyClient as DependencyClientIface,
  HealthClient as HealthClientIface,
  DashboardClient as DashboardClientIface,
  WebhookClient as WebhookClientIface,
  TemplateClient as TemplateClientIface,
  TimeTrackingClient as TimeTrackingClientIface,
  IntegrationClient as IntegrationClientIface,
  WorkflowClient as WorkflowClientIface,
  WikiClient as WikiClientIface,
  WikiSearchHit,
  WikiSignalSurface,
  RoadmapContext,
  TaskPublicationOutcome,
  ClonePreparation,
} from "./api/interfaces.js";
import { composeMissionContext } from "./services/mission-context.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "crypto";
import {
  getOrcyConfig,
  getRemoteConfig,
  normalizeTaskId,
  normalizeMissionId,
  createApiClient,
  ApiClientError,
  type ReplayPolicy,
} from "@orcy/shared";

interface McpAuditToolContext {
  toolName: string;
  action?: string;
}

const mcpAuditToolStorage = new AsyncLocalStorage<McpAuditToolContext>();

/**
 * Route-level claim refusals that arrive as prose rather than a reason code,
 * keyed by the served `error` text. Conflict refusals already carry their code.
 */
const CLAIM_REFUSAL_REASONS: Record<string, string> = {
  "Domain mismatch": "domain_mismatch",
  "Task not found": "not_found",
};

export { ApiClientError as KanbanApiError } from "@orcy/shared";

export interface AnalyticsWarning {
  code: string;
  message: string;
  severity: "info" | "warning" | "critical";
}

export interface SprintMetricsResponse {
  sprintId: string;
  totalMissions: number;
  completedMissions: number;
  completionPercentage: number;
  totalTasks: number;
  completedTasks: number;
  velocity: number;
  remainingDays: number;
  isOnTrack: boolean;
  plannedMinutes: number | null;
  loggedEffortMinutes: number;
  inferredPresenceMinutes: number;
  carryOverCount: number;
  forecast: unknown | null;
  warnings: AnalyticsWarning[];
}

export interface SprintBurndownResponse {
  sprintId: string;
  generatedAt: string;
  totalTasks: number;
  completedTasks: number;
  remainingTasks: number;
  averageDailyVelocity: number;
  estimatedCompletionDate: string | null;
  days: unknown[];
  warnings: AnalyticsWarning[];
}

export interface SprintCarryOverResponse {
  sprintId: string;
  generatedAt: string;
  policy: string;
  carriedOverMissions: unknown[];
  warnings: AnalyticsWarning[];
}

export interface PredictionResponse {
  habitatId: string;
  velocity: unknown;
  forecasts: unknown[];
  atRiskTasks: unknown[];
  generatedAt: string;
}

export interface BottleneckResponse {
  habitatId: string;
  days: number;
  generatedAt: string;
  bottlenecks: unknown[];
  warnings: AnalyticsWarning[];
}

export interface AgentQualityResponse {
  habitatId: string;
  generatedAt: string;
  signals: unknown[];
}

export interface CumulativeFlowResponse {
  habitatId: string;
  days: number;
  generatedAt: string;
  data: unknown[];
  warnings: AnalyticsWarning[];
}

export interface HabitatHealthResponse {
  habitatId: string;
  generatedAt: string;
  score: number;
  dimensions: Record<string, unknown>;
  warnings: AnalyticsWarning[];
}

export class KanbanApiClient
  implements
    TaskClientIface,
    MissionClientIface,
    HabitatClientIface,
    PulseClientIface,
    CodeEvidenceClientIface,
    SkillClientIface,
    AgentClientIface,
    SprintClientIface,
    ScheduledTaskClientIface,
    ReviewClientIface,
    EffortClientIface,
    MessageClientIface,
    CommentClientIface,
    AuditClientIface,
    InsightClientIface,
    QualityClientIface,
    DependencyClientIface,
    HealthClientIface,
    DashboardClientIface,
    WebhookClientIface,
    TemplateClientIface,
    TimeTrackingClientIface,
    IntegrationClientIface,
    WorkflowClientIface,
    WikiClientIface
{
  private transport: ReturnType<typeof createApiClient>;
  private baseUrl: string;

  constructor(
    baseUrl: string,
    timeoutMs?: number,
    options?: { maxRetries?: number; baseDelay?: number; maxDelay?: number },
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.transport = createApiClient({
      baseUrl,
      timeoutMs: timeoutMs ?? 30_000,
      maxRetries: options?.maxRetries ?? 3,
      baseDelay: options?.baseDelay ?? 1_000,
      maxDelay: options?.maxDelay ?? 30_000,
      replayPolicy: "safe-methods",
    });
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  private getCredentials(): { apiKey: string; agentId: string } {
    const config = getOrcyConfig();
    return {
      apiKey: config.apiKey,
      agentId: config.agentId,
    };
  }

  /**
   * v0.19 Phase D — return the remote-mode credentials (X-Orcy-Remote-Key).
   * Used by remote-mode MCP clients configured with ORCY_REMOTE_KEY.
   */
  private getRemoteCredentials(): { remoteKey: string } {
    const config = getRemoteConfig();
    return { remoteKey: config.remoteKey };
  }

  withAuditToolContext<T>(toolName: string, action: string | undefined, callback: () => T): T {
    return mcpAuditToolStorage.run({ toolName, action }, callback);
  }

  private getAuditHeaders(): Record<string, string> {
    const context = mcpAuditToolStorage.getStore();
    if (!context) return {};
    return {
      "X-Orcy-Audit-Source": "mcp_tool",
      "X-Orcy-MCP-Tool": context.toolName,
      ...(context.action ? { "X-Orcy-MCP-Action": context.action } : {}),
    };
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    replayPolicy?: ReplayPolicy,
  ): Promise<T> {
    const { apiKey } = this.getCredentials();
    return this.transport.request<T>(method, path, {
      body,
      replayPolicy,
      headers: { "X-Agent-API-Key": apiKey, ...this.getAuditHeaders() },
    });
  }

  /**
   * v0.19 Phase D — make a request as a remote participant using
   * X-Orcy-Remote-Key instead of X-Agent-API-Key. Routes hit
   * `/api/shared/*` endpoints. Writes send an Idempotency-Key. The caller
   * can allow replay on routes covered by the server's idempotency ledger.
   */
  async requestRemote<T>(
    method: string,
    path: string,
    options?: {
      body?: unknown;
      idempotencyKey?: string;
      action?: string;
      replayPolicy?: ReplayPolicy;
    },
  ): Promise<T> {
    if (!path.startsWith("/api/shared/")) {
      throw new Error("Remote requests must target /api/shared/* endpoints");
    }
    const { remoteKey } = this.getRemoteCredentials();
    const idempotencyKey =
      options?.idempotencyKey ??
      (method !== "GET" && method !== "HEAD" ? `mcp-${randomUUID()}` : undefined);
    return this.withAuditToolContext(`remote_${path}`, options?.action, () =>
      this.transport.request<T>(method, path, {
        body: options?.body,
        replayPolicy: idempotencyKey ? options?.replayPolicy : undefined,
        headers: {
          "X-Orcy-Remote-Key": remoteKey,
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
          ...this.getAuditHeaders(),
        },
      }),
    );
  }

  async listMissions(
    habitatId: string,
    options?: {
      status?: string;
      priority?: string;
      limit?: number;
      offset?: number;
      isArchived?: boolean;
    },
  ): Promise<ListMissionsResponse> {
    const params = new URLSearchParams();
    if (options?.status) params.set("status", options.status);
    if (options?.priority) params.set("priority", options.priority);
    if (options?.isArchived !== undefined) params.set("isArchived", String(options.isArchived));
    if (options?.limit) params.set("limit", String(options.limit));
    if (options?.offset) params.set("offset", String(options.offset));
    const query = params.toString();
    return this.request<ListMissionsResponse>(
      "GET",
      `/api/habitats/${habitatId}/missions${query ? `?${query}` : ""}`,
    );
  }

  async getMission(missionId: string): Promise<{ mission: MissionWithProgress }> {
    missionId = normalizeMissionId(missionId);
    return this.request<{ mission: MissionWithProgress }>("GET", `/api/missions/${missionId}`);
  }

  async getMissionDetails(missionId: string): Promise<MissionDetailsResponse> {
    missionId = normalizeMissionId(missionId);
    return this.request<MissionDetailsResponse>("GET", `/api/missions/${missionId}/details`);
  }

  async createMission(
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
  ): Promise<{ mission: Mission }> {
    return this.request<{ mission: Mission }>("POST", `/api/habitats/${habitatId}/missions`, {
      title: input.title,
      description: input.description,
      acceptanceCriteria: input.acceptanceCriteria,
      priority: input.priority,
      labels: input.labels,
      dependsOn: input.dependsOn,
      blocks: input.blocks,
      dueAt: input.dueAt,
      slaMinutes: input.slaMinutes,
      releaseGateType: input.releaseGateType,
      releaseGateVersion: input.releaseGateVersion,
    });
  }

  /** PATCH an existing mission (RM-7 map_orphan_mission uses this to set deps/gate). */
  async updateMission(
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
  ): Promise<{ mission: Mission }> {
    return this.request<{ mission: Mission }>("PATCH", `/api/missions/${missionId}`, input);
  }

  async deleteMission(missionId: string): Promise<void> {
    missionId = normalizeMissionId(missionId);
    await this.request<void>("DELETE", `/api/missions/${missionId}`);
  }

  async archiveMission(missionId: string): Promise<{ mission: Mission }> {
    missionId = normalizeMissionId(missionId);
    return this.request<{ mission: Mission }>("POST", `/api/missions/${missionId}/archive`);
  }

  async unarchiveMission(missionId: string): Promise<{ mission: Mission }> {
    missionId = normalizeMissionId(missionId);
    return this.request<{ mission: Mission }>("POST", `/api/missions/${missionId}/unarchive`);
  }

  async listTasksInMission(missionId: string): Promise<ListTasksInMissionResponse> {
    missionId = normalizeMissionId(missionId);
    return this.request<ListTasksInMissionResponse>("GET", `/api/missions/${missionId}/tasks`);
  }

  async createTaskInMission(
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
  ): Promise<{ task: Task }> {
    missionId = normalizeMissionId(missionId);
    return this.request<{ task: Task }>("POST", `/api/missions/${missionId}/tasks`, {
      title: input.title,
      description: input.description,
      priority: input.priority,
      requiredDomain: input.requiredDomain,
      requiredCapabilities: input.requiredCapabilities,
      estimatedMinutes: input.estimatedMinutes,
      order: input.order,
    });
  }

  /**
   * Publish a Task through the served, attempt-keyed publication route.
   *
   * `POST /missions/:missionId/task-publications` looks up prior attempts
   * for the authenticated caller and checks the input before replaying.
   *
   * Provenance (`auditSource:"rest_api"` + `actorType:"agent"`) is derived
   * server-side from the authenticated MCP caller — this client MUST NOT
   * assert `auditSource` in the body (an untrusted LLM client could spoof
   * it). The MCP-initiated publication therefore carries
   * `auditSource:"rest_api"` + `actorType:"agent"` → causal root type
   * `"api"`. A future `"mcp_tool"` distinction would require a trusted
   * server-side header + a route read (post-cutover hardening, out of scope).
   *
   * The body mirrors {@link taskPublicationSchema}: NO `order` (the kernel
   * allocates `max(order)+1`); NO `auditSource`. Non-2xx domain outcomes
   * (422 validation / 409 veto / 409 fingerprint / 503 guard) arrive as
   * `ApiClientError` throws — the MCP tool handler interprets them rather
   * than treating them as failures (validation/veto/recovering are normal
   * publication results, not errors).
   */
  async publishTaskInMission(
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
  ): Promise<TaskPublicationOutcome> {
    missionId = normalizeMissionId(missionId);
    return this.request<TaskPublicationOutcome>(
      "POST",
      `/api/missions/${encodeURIComponent(missionId)}/task-publications`,
      {
        attemptKey: input.attemptKey,
        title: input.title,
        ...(input.description !== undefined && { description: input.description }),
        ...(input.priority !== undefined && { priority: input.priority }),
        ...(input.requiredDomain !== undefined && { requiredDomain: input.requiredDomain }),
        ...(input.requiredCapabilities !== undefined && {
          requiredCapabilities: input.requiredCapabilities,
        }),
        ...(input.estimatedMinutes !== undefined && { estimatedMinutes: input.estimatedMinutes }),
        ...(input.labels !== undefined && { labels: input.labels }),
        ...(input.dependsOn !== undefined && { dependsOn: input.dependsOn }),
        ...(input.assignment !== undefined && { assignment: input.assignment }),
        ...(input.targetedAssignmentDeadline !== undefined && {
          targetedAssignmentDeadline: input.targetedAssignmentDeadline,
        }),
      },
      "replay-safe",
    );
  }

  /**
   * T7 Phase 3a — clone preparation client method (dormant).
   *
   * Calls the dormant REST route
   * `GET /tasks/:sourceTaskId/clone-preparation` (T7 P2, committed `3fd1c04`)
   * which fronts {@link prepareClonePublication} (T7 P1, committed `9077583`).
   *
   * Returns the allowlisted {@link ClonePreparation} DTO — reusable
   * work-definition fields + RESET Subtasks + UNSELECTED dependency
   * suggestions + source refs + the source Mission as the default target.
   * PURE/READ-ONLY — no writes, no attempt, no reservation (opening the
   * clone form creates nothing).
   *
   * Authorization (read access to the source's Habitat) is enforced at the
   * route layer. A missing source Task or its Mission returns 404; a
   * cross-habitat source returns 403 (no information leak).
   *
   * DORMANT: the legacy {@link KanbanApiClient.cloneTask} +
   * `POST /tasks/:id/clone` stays the active production path until T11
   * swaps them. Tests are the sole exerciser.
   */
  async getClonePreparation(sourceTaskId: string): Promise<ClonePreparation> {
    sourceTaskId = normalizeTaskId(sourceTaskId);
    return this.request<ClonePreparation>("GET", `/api/tasks/${sourceTaskId}/clone-preparation`);
  }

  /**
   * T7 Phase 3a — clone publication client method (dormant).
   *
   * Calls the dormant REST route
   * `POST /tasks/:sourceTaskId/clone-publications` (T7 P2, committed
   * `3fd1c04`) which fronts the extended `publishTaskCreation` adapter with
   * `cloneSourceTaskId` (T7 P1, committed `9077583`).
   *
   * Provenance (`auditSource:"rest_api"` + `actorType:"agent"`) is derived
   * server-side from the authenticated MCP caller — this client MUST NOT
   * assert `auditSource` in the body (an untrusted LLM client could spoof
   * it). The MCP-initiated clone publication therefore carries
   * `auditSource:"rest_api"` + `actorType:"agent"` → causal root type
   * `"api"`. A future `"mcp_tool"` distinction requires a trusted server-
   * side header + a route read (post-cutover hardening, out of scope).
   *
   * The body mirrors {@link clonePublicationSchema}: NO `order` (the
   * kernel allocates `max(order)+1`); NO `auditSource`; NO
   * `includeSubtasks`/`includeComments` (the legacy options are retired in
   * T7 P2). Non-2xx domain outcomes (422 validation / 409 veto / 409
   * fingerprint / 503 guard) arrive as `ApiClientError` throws — the MCP
   * tool handler interprets them rather than treating them as failures
   * (validation/veto/recovering are normal publication results, not
   * errors).
   *
   * DORMANT: the legacy {@link KanbanApiClient.cloneTask} +
   * `POST /tasks/:id/clone` stays the active production path until T11
   * swaps them. Tests are the sole exerciser.
   */
  async publishTaskClone(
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
  ): Promise<TaskPublicationOutcome> {
    sourceTaskId = normalizeTaskId(sourceTaskId);
    return this.request<TaskPublicationOutcome>(
      "POST",
      `/api/tasks/${encodeURIComponent(sourceTaskId)}/clone-publications`,
      {
        attemptKey: input.attemptKey,
        title: input.title,
        ...(input.description !== undefined && { description: input.description }),
        ...(input.priority !== undefined && { priority: input.priority }),
        ...(input.requiredDomain !== undefined && { requiredDomain: input.requiredDomain }),
        ...(input.requiredCapabilities !== undefined && {
          requiredCapabilities: input.requiredCapabilities,
        }),
        ...(input.estimatedMinutes !== undefined && { estimatedMinutes: input.estimatedMinutes }),
        ...(input.labels !== undefined && { labels: input.labels }),
        ...(input.subtasks !== undefined && { subtasks: input.subtasks }),
        ...(input.selectedDependencies !== undefined && {
          selectedDependencies: input.selectedDependencies,
        }),
        targetMissionId: input.targetMissionId,
        ...(input.assignment !== undefined && { assignment: input.assignment }),
        ...(input.targetedAssignmentDeadline !== undefined && {
          targetedAssignmentDeadline: input.targetedAssignmentDeadline,
        }),
      },
      "replay-safe",
    );
  }

  async getMissionContext(missionId: string): Promise<MissionContext> {
    return composeMissionContext(
      {
        mission: this,
        pulse: this,
        insight: this,
        skill: this,
      },
      missionId,
    );
  }

  async postPulse(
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
  ): Promise<PostPulseResponse> {
    missionId = normalizeMissionId(missionId);
    return this.request<PostPulseResponse>("POST", `/api/missions/${missionId}/pulse`, input);
  }

  async getPulses(
    missionId: string,
    filters?: {
      signalType?: string;
      isAuto?: boolean;
      since?: string;
      limit?: number;
      offset?: number;
    },
  ): Promise<ListPulsesResponse> {
    missionId = normalizeMissionId(missionId);
    const params = new URLSearchParams();
    if (filters?.signalType) params.set("signalType", filters.signalType);
    if (filters?.isAuto !== undefined) params.set("isAuto", String(filters.isAuto));
    if (filters?.since) params.set("since", filters.since);
    if (filters?.limit) params.set("limit", String(filters.limit));
    if (filters?.offset) params.set("offset", String(filters.offset));
    const query = params.toString();
    return this.request<ListPulsesResponse>(
      "GET",
      `/api/missions/${missionId}/pulse${query ? `?${query}` : ""}`,
    );
  }

  async getPulseDigest(missionId: string): Promise<PulseDigest> {
    missionId = normalizeMissionId(missionId);
    return this.request<PulseDigest>("GET", `/api/missions/${missionId}/pulse/digest`);
  }

  async getPulseInbox(filters?: {
    signalType?: string;
    limit?: number;
    offset?: number;
  }): Promise<ListPulsesResponse> {
    const params = new URLSearchParams();
    if (filters?.signalType) params.set("signalType", filters.signalType);
    if (filters?.limit) params.set("limit", String(filters.limit));
    if (filters?.offset) params.set("offset", String(filters.offset));
    const query = params.toString();
    return this.request<ListPulsesResponse>("GET", `/api/pulse/inbox${query ? `?${query}` : ""}`);
  }

  async deletePulse(pulseId: string): Promise<void> {
    await this.request<void>("DELETE", `/api/pulse/${pulseId}`);
  }

  async getPulseReplies(pulseId: string): Promise<{ items: Pulse[] }> {
    return this.request<{ items: Pulse[] }>("GET", `/api/pulse/${pulseId}/replies`);
  }

  async postHabitatPulse(
    habitatId: string,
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
  ): Promise<PostPulseResponse> {
    return this.request<PostPulseResponse>("POST", `/api/habitats/${habitatId}/pulse`, input);
  }

  async getHabitatPulses(
    habitatId: string,
    filters?: {
      signalType?: string;
      scope?: string;
      limit?: number;
      offset?: number;
    },
  ): Promise<ListPulsesResponse> {
    const params = new URLSearchParams();
    if (filters?.signalType) params.set("signalType", filters.signalType);
    if (filters?.scope) params.set("scope", filters.scope);
    if (filters?.limit) params.set("limit", String(filters.limit));
    if (filters?.offset) params.set("offset", String(filters.offset));
    const query = params.toString();
    return this.request<ListPulsesResponse>(
      "GET",
      `/api/habitats/${habitatId}/pulse${query ? `?${query}` : ""}`,
    );
  }

  async getHabitatPulseDigest(habitatId: string): Promise<PulseDigest> {
    return this.request<PulseDigest>("GET", `/api/habitats/${habitatId}/pulse/digest`);
  }

  async promoteInsight(
    habitatId: string,
    input: {
      sourcePulseId: string;
      relevanceTags?: string[];
      subject?: string;
      body?: string;
    },
  ): Promise<{ insight: ProjectInsight }> {
    return this.request<{ insight: ProjectInsight }>(
      "POST",
      `/api/habitats/${habitatId}/insights`,
      input,
    );
  }

  async getInsights(
    habitatId: string,
    filters?: {
      signalType?: string;
      isActive?: boolean;
      limit?: number;
      offset?: number;
    },
  ): Promise<{ insights: ProjectInsight[]; total: number }> {
    const params = new URLSearchParams();
    if (filters?.signalType) params.set("signalType", filters.signalType);
    if (filters?.isActive !== undefined) params.set("isActive", String(filters.isActive));
    if (filters?.limit) params.set("limit", String(filters.limit));
    if (filters?.offset) params.set("offset", String(filters.offset));
    const query = params.toString();
    return this.request<{ insights: ProjectInsight[]; total: number }>(
      "GET",
      `/api/habitats/${habitatId}/insights${query ? `?${query}` : ""}`,
    );
  }

  async deactivateInsight(habitatId: string, insightId: string): Promise<void> {
    await this.request<void>("DELETE", `/api/habitats/${habitatId}/insights/${insightId}`);
  }

  async getRelevantInsights(habitatId: string, tags: string[]): Promise<ProjectInsight[]> {
    const params = new URLSearchParams({ tags: tags.join(",") });
    const query = params.toString();
    const result = await this.request<{ items: ProjectInsight[]; total: number }>(
      "GET",
      `/api/habitats/${habitatId}/insights?${query}`,
    );
    return result.items;
  }

  async reactToPulse(
    pulseId: string,
    reaction: string,
  ): Promise<{ added: boolean; counts: Record<string, number> }> {
    return this.request<{ added: boolean; counts: Record<string, number> }>(
      "POST",
      `/api/pulse/${pulseId}/react`,
      { reaction },
    );
  }

  async getMissionProgress(missionId: string): Promise<MissionProgressResponse> {
    missionId = normalizeMissionId(missionId);
    return this.request<MissionProgressResponse>("GET", `/api/missions/${missionId}/progress`);
  }

  /** Roadmap DAG context (missions + deps + nextInLine + recentReleases) for the triage investigation surface.
   * RM-14: pass `summary=true` to bound the payload on large habitats (counts + nextInLine, arrays omitted). */
  async getRoadmapContext(habitatId: string, summary = false): Promise<RoadmapContext> {
    const qs = summary ? "?summary=true" : "";
    return this.request<RoadmapContext>("GET", `/api/habitats/${habitatId}/roadmap${qs}`);
  }

  /** RM-15: set the roadmap focus goal (agent-callable scoped route). */
  async setRoadmapFocus(
    habitatId: string,
    focusMissionId: string | null,
  ): Promise<{ roadmapSettings: unknown }> {
    return this.request<{ roadmapSettings: unknown }>(
      "PATCH",
      `/api/habitats/${habitatId}/roadmap-focus`,
      { focusMissionId },
    );
  }

  async claimTask(
    taskId: string,
  ): Promise<
    | ClaimTaskResponse
    | { success: false; reason: string; message: string; missingCapabilities?: string[] }
  > {
    taskId = normalizeTaskId(taskId);
    // The ID becomes a URL path segment: anything that could retarget the
    // authenticated POST to another route is refused before any request.
    if (!/^[A-Za-z0-9_-]+$/.test(taskId)) {
      return { success: false, reason: "not_found", message: "Invalid task ID" };
    }
    try {
      // The served route requires an object body (the claiming agent comes from
      // the API key) and answers success with the bare `{ task }` envelope.
      const { task } = await this.request<{ task: Task }>(
        "POST",
        `/api/tasks/${taskId}/claim`,
        {},
      );
      return { success: true, task };
    } catch (err) {
      if (err instanceof ApiClientError) {
        // Refusals use the error-handler envelope `{ error, code, details }`.
        const body = err.message.replace(/^API \d+: /, "");
        let parsed: { error?: string; details?: { missingCapabilities?: string[] } } | undefined;
        try {
          parsed = JSON.parse(body);
        } catch {
          /* non-JSON body */
        }
        const missingCapabilities = parsed?.details?.missingCapabilities;
        if (Array.isArray(missingCapabilities) && missingCapabilities.length > 0) {
          return {
            success: false,
            reason: "capability_mismatch",
            message: `Missing capabilities: ${missingCapabilities.join(", ")}`,
            missingCapabilities,
          };
        }
        const error = typeof parsed?.error === "string" ? parsed.error : undefined;
        return {
          success: false,
          reason: (error && CLAIM_REFUSAL_REASONS[error]) || error || "unknown",
          message: body,
        };
      }
      return { success: false, reason: "unknown", message: String(err) };
    }
  }

  async startTask(taskId: string, executionToken?: string | null): Promise<{ task: Task }> {
    taskId = normalizeTaskId(taskId);
    return this.request<{ task: Task }>("POST", `/api/tasks/${taskId}/start`, {
      executionToken: executionToken ?? null,
    });
  }

  async updateTaskStatus(
    taskId: string,
    status: TaskStatus,
    options?: { result?: string; artifacts?: Task["artifacts"] },
  ): Promise<{ task: Task }> {
    taskId = normalizeTaskId(taskId);
    return this.request<{ task: Task }>("PATCH", `/api/tasks/${taskId}`, {
      status,
      ...(options?.result !== undefined && { result: options.result }),
      ...(options?.artifacts !== undefined && { artifacts: options.artifacts }),
    });
  }

  async failTask(
    taskId: string,
    reason: string,
    executionToken?: string | null,
  ): Promise<{ task: Task }> {
    taskId = normalizeTaskId(taskId);
    return this.request<{ task: Task }>("POST", `/api/tasks/${taskId}/fail`, {
      reason,
      executionToken: executionToken ?? null,
    });
  }

  async submitTask(
    taskId: string,
    result: string,
    artifacts?: Task["artifacts"],
    executionToken?: string | null,
  ): Promise<SubmitTaskResponse> {
    taskId = normalizeTaskId(taskId);
    return this.request<SubmitTaskResponse>("POST", `/api/tasks/${taskId}/submit`, {
      result,
      artifacts: artifacts ?? [],
      executionToken: executionToken ?? null,
    });
  }

  async completeTask(
    taskId: string,
    reviewNote?: string,
    artifacts?: Task["artifacts"],
  ): Promise<CompleteTaskResponse> {
    taskId = normalizeTaskId(taskId);
    return this.request<CompleteTaskResponse>("POST", `/api/tasks/${taskId}/complete`, {
      reviewNote,
      artifacts: artifacts ?? [],
    });
  }

  /** Review decision (token-free): reviewer identity derives from the
   * authenticated principal; admitted humans or pending agent-typed
   * reviewer-row holders only (server-enforced). */
  async approveTask(taskId: string): Promise<{ task: Task }> {
    taskId = normalizeTaskId(taskId);
    // Empty-object body: the approve schema is a (non-strict) object, so a
    // missing/null body is a 400 validation error, not an empty decision.
    return this.request<{ task: Task }>("POST", `/api/tasks/${taskId}/approve`, {});
  }

  /** Review decision (token-free): same admission contract as approveTask;
   * `reason` is required (1–1000 chars, server-validated). */
  async rejectTask(taskId: string, reason: string): Promise<{ task: Task }> {
    taskId = normalizeTaskId(taskId);
    return this.request<{ task: Task }>("POST", `/api/tasks/${taskId}/reject`, { reason });
  }

  async getTaskContext(taskId: string): Promise<TaskContext> {
    taskId = normalizeTaskId(taskId);
    return this.request<TaskContext>("GET", `/api/tasks/${taskId}`);
  }

  async releaseTask(
    taskId: string,
    reason: string,
    executionToken?: string | null,
  ): Promise<ReleaseTaskResponse> {
    taskId = normalizeTaskId(taskId);
    return this.request<ReleaseTaskResponse>("POST", `/api/tasks/${taskId}/release`, {
      reason,
      executionToken: executionToken ?? null,
    });
  }

  async retryTask(taskId: string): Promise<{ task: Task }> {
    taskId = normalizeTaskId(taskId);
    return this.request<{ task: Task }>("POST", `/api/tasks/${taskId}/retry`);
  }

  async heartbeat(taskId?: string, progress?: string): Promise<HeartbeatResponse> {
    const { agentId } = this.getCredentials();
    const result = await this.request<{
      status: "idle" | "working" | "offline";
      nextCheckIn: number;
      taskStatus: string | null;
    }>("POST", `/api/agents/${agentId}/heartbeat`, { taskId, progress });
    return {
      success: true,
      agentStatus: result.status,
      nextCheckIn: result.nextCheckIn,
      taskStatus: result.taskStatus as TaskStatus | null,
    };
  }

  async getAgent(): Promise<{ agent: Agent }> {
    const { agentId } = this.getCredentials();
    return this.request<{ agent: Agent }>("GET", `/api/agents/${agentId}`);
  }

  async getAgentById(agentId: string): Promise<{ agent: Agent } | null> {
    try {
      return await this.request<{ agent: Agent }>("GET", `/api/agents/${agentId}`);
    } catch (err) {
      if ((err as { status?: number }).status === 404) return null;
      throw err;
    }
  }

  async listAgents(options?: {
    status?: string;
    domain?: string;
    include?: string;
  }): Promise<{ agents: Agent[] | { agent: Agent; currentTaskTitle: string | null }[] }> {
    const params = new URLSearchParams();
    if (options?.status) params.set("status", options.status);
    if (options?.domain) params.set("domain", options.domain);
    if (options?.include) params.set("include", options.include);
    const query = params.toString();
    return this.request<{ agents: Agent[] | { agent: Agent; currentTaskTitle: string | null }[] }>(
      "GET",
      `/api/agents${query ? `?${query}` : ""}`,
    );
  }

  async getTask(taskId: string): Promise<{ task: Task }> {
    taskId = normalizeTaskId(taskId);
    return this.request<{ task: Task }>("GET", `/api/tasks/${taskId}`);
  }

  async listHabitats(name?: string): Promise<{ habitats: PublicHabitat[] }> {
    const params = new URLSearchParams();
    if (name) params.set("name", name);
    const query = params.toString();
    return this.request<{ habitats: PublicHabitat[] }>(
      "GET",
      `/api/habitats${query ? `?${query}` : ""}`,
    );
  }

  async getHabitat(habitatId: string): Promise<{ habitat: PublicHabitat }> {
    return this.request<{ habitat: PublicHabitat }>("GET", `/api/habitats/${habitatId}`);
  }

  async getTaskEvents(
    taskId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<{ events: TaskEvent[]; total: number }> {
    taskId = normalizeTaskId(taskId);
    const params = new URLSearchParams();
    if (options?.limit) params.set("limit", String(options.limit));
    if (options?.offset) params.set("offset", String(options.offset));
    const query = params.toString() ? `?${params.toString()}` : "";
    return this.request<{ events: TaskEvent[]; total: number }>(
      "GET",
      `/api/tasks/${taskId}/events${query}`,
    );
  }

  async updateTask(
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
  ): Promise<{ task: Task }> {
    taskId = normalizeTaskId(taskId);
    return this.request<{ task: Task }>("PATCH", `/api/tasks/${taskId}`, {
      title: input.title,
      description: input.description,
      priority: input.priority,
      requiredDomain: input.requiredDomain,
      requiredCapabilities: input.requiredCapabilities,
      version: input.version,
      estimatedMinutes: input.estimatedMinutes,
    });
  }

  async deleteTask(taskId: string): Promise<void> {
    taskId = normalizeTaskId(taskId);
    await this.request<void>("DELETE", `/api/tasks/${taskId}`);
  }

  async registerAgent(input: {
    name: string;
    type: "claude-code" | "codex" | "opencode" | "cursor" | "gemini";
    domain: string;
    capabilities?: string[];
  }): Promise<{ agent: Agent; apiKey: string }> {
    const registrationToken = process.env.ORCY_REGISTRATION_TOKEN ?? "";
    const headers: Record<string, string> = {};
    if (registrationToken) {
      headers["X-Registration-Token"] = registrationToken;
    }
    return this.transport.request<{ agent: Agent; apiKey: string }>("POST", "/api/agents", {
      body: input,
      headers,
    });
  }

  async createHabitat(input: {
    name: string;
    description?: string;
    defaultColumns?: boolean;
  }): Promise<{ success: true; habitat: PublicHabitat; columns: PublicHabitat["columns"] }> {
    return this.request<{
      success: true;
      habitat: PublicHabitat;
      columns: PublicHabitat["columns"];
    }>("POST", "/api/habitats/agent", input);
  }

  async delegateTask(taskId: string, toAgentId: string, reason?: string): Promise<{ task: Task }> {
    taskId = normalizeTaskId(taskId);
    return this.request<{ task: Task }>("POST", `/api/tasks/${taskId}/delegate`, {
      toAgentId,
      reason,
    });
  }

  async cloneTask(
    taskId: string,
    options?: { includeSubtasks?: boolean; includeComments?: boolean },
  ): Promise<{ task: Task }> {
    taskId = normalizeTaskId(taskId);
    return this.request<{ task: Task }>("POST", `/api/tasks/${taskId}/clone`, {
      includeSubtasks: options?.includeSubtasks ?? false,
      includeComments: options?.includeComments ?? false,
    });
  }

  async getTaskComments(
    taskId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<{ comments: TaskComment[]; total: number }> {
    taskId = normalizeTaskId(taskId);
    const params = new URLSearchParams();
    if (options?.limit) params.set("limit", String(options.limit));
    if (options?.offset) params.set("offset", String(options.offset));
    const query = params.toString() ? `?${params.toString()}` : "";
    return this.request<{ comments: TaskComment[]; total: number }>(
      "GET",
      `/api/tasks/${taskId}/comments${query}`,
    );
  }

  async addComment(
    taskId: string,
    content: string,
    parentId?: string,
  ): Promise<{ comment: TaskComment }> {
    taskId = normalizeTaskId(taskId);
    return this.request<{ comment: TaskComment }>("POST", `/api/tasks/${taskId}/comments`, {
      content,
      ...(parentId !== undefined && { parentId }),
    });
  }

  async getMissionComments(
    missionId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<{ comments: MissionComment[]; total: number }> {
    missionId = normalizeMissionId(missionId);
    const params = new URLSearchParams();
    if (options?.limit !== undefined) params.set("limit", String(options.limit));
    if (options?.offset !== undefined) params.set("offset", String(options.offset));
    const query = params.toString() ? `?${params.toString()}` : "";
    return this.request<{ comments: MissionComment[]; total: number }>(
      "GET",
      `/api/missions/${missionId}/comments${query}`,
    );
  }

  async addMissionComment(
    missionId: string,
    content: string,
    parentId?: string,
  ): Promise<{ comment: MissionComment }> {
    missionId = normalizeMissionId(missionId);
    return this.request<{ comment: MissionComment }>(
      "POST",
      `/api/missions/${missionId}/comments`,
      {
        content,
        ...(parentId !== undefined && { parentId }),
      },
    );
  }

  async exportAuditLog(
    habitatId: string,
    options: {
      format: "csv" | "json" | "jsonl";
      since?: string;
      until?: string;
      actions?: string;
      actorType?: string;
      actorId?: string;
      entityTypes?: string;
      entityType?: string;
      entityId?: string;
      taskId?: string;
      missionId?: string;
      source?: string;
      provider?: string;
      preset?: string;
      includeProvenance?: boolean;
      includeIntegrity?: boolean;
      includeHealthSnapshots?: boolean;
    },
  ): Promise<string> {
    const params = new URLSearchParams({ format: options.format });
    if (options.since) params.set("since", options.since);
    if (options.until) params.set("until", options.until);
    if (options.actions) params.set("actions", options.actions);
    if (options.actorType) params.set("actorType", options.actorType);
    if (options.actorId) params.set("actorId", options.actorId);
    if (options.entityTypes) params.set("entityTypes", options.entityTypes);
    if (options.entityType) params.set("entityType", options.entityType);
    if (options.entityId) params.set("entityId", options.entityId);
    if (options.taskId) params.set("taskId", options.taskId);
    if (options.missionId) params.set("missionId", options.missionId);
    if (options.source) params.set("source", options.source);
    if (options.provider) params.set("provider", options.provider);
    if (options.preset) params.set("preset", options.preset);
    if (options.includeProvenance) params.set("includeProvenance", "true");
    if (options.includeIntegrity) params.set("includeIntegrity", "true");
    if (options.includeHealthSnapshots) params.set("includeHealthSnapshots", "true");

    return this.request<string>(
      "GET",
      `/api/habitats/${habitatId}/audit/export?${params.toString()}`,
    );
  }

  async getAuditSummary(
    habitatId: string,
    options?: { since?: string; until?: string },
  ): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    if (options?.since) params.set("since", options.since);
    if (options?.until) params.set("until", options.until);
    const qs = params.toString();

    return this.request<Record<string, unknown>>(
      "GET",
      `/api/habitats/${habitatId}/audit/summary${qs ? `?${qs}` : ""}`,
    );
  }

  async getTaskAuditBundle(
    taskId: string,
    options?: { includeHealthSnapshots?: boolean },
  ): Promise<Record<string, unknown>> {
    taskId = normalizeTaskId(taskId);
    const params = new URLSearchParams();
    if (options?.includeHealthSnapshots) params.set("includeHealthSnapshots", "true");
    const qs = params.toString();
    return this.request<Record<string, unknown>>(
      "GET",
      `/api/tasks/${taskId}/audit/bundle${qs ? `?${qs}` : ""}`,
    );
  }

  async getMissionAuditBundle(
    missionId: string,
    options?: { includeHealthSnapshots?: boolean },
  ): Promise<Record<string, unknown>> {
    missionId = normalizeMissionId(missionId);
    const params = new URLSearchParams();
    if (options?.includeHealthSnapshots) params.set("includeHealthSnapshots", "true");
    const qs = params.toString();
    return this.request<Record<string, unknown>>(
      "GET",
      `/api/missions/${missionId}/audit/bundle${qs ? `?${qs}` : ""}`,
    );
  }

  async getHabitatHealth(habitatId: string): Promise<HabitatHealthResponse> {
    return this.request<HabitatHealthResponse>("GET", `/api/habitats/${habitatId}/health`);
  }

  async getHabitatHealthHistory(habitatId: string, days?: number): Promise<HabitatHealthResponse> {
    const params = new URLSearchParams();
    if (days) params.set("days", String(days));
    const qs = params.toString();
    return this.request<HabitatHealthResponse>(
      "GET",
      `/api/habitats/${habitatId}/health/history${qs ? `?${qs}` : ""}`,
    );
  }

  async getHabitatPredictions(habitatId: string): Promise<PredictionResponse> {
    return this.request<PredictionResponse>("GET", `/api/habitats/${habitatId}/predictions`);
  }

  async getHabitatBottlenecks(habitatId: string, days?: number): Promise<BottleneckResponse> {
    const params = new URLSearchParams();
    if (days) params.set("days", String(days));
    const qs = params.toString();
    return this.request<BottleneckResponse>(
      "GET",
      `/api/habitats/${habitatId}/bottlenecks${qs ? `?${qs}` : ""}`,
    );
  }

  async getHabitatAgentQuality(habitatId: string): Promise<AgentQualityResponse> {
    return this.request<AgentQualityResponse>("GET", `/api/habitats/${habitatId}/agent-quality`);
  }

  async listSubtasks(taskId: string): Promise<ListSubtasksResponse> {
    taskId = normalizeTaskId(taskId);
    return this.request<ListSubtasksResponse>("GET", `/api/tasks/${taskId}/subtasks`);
  }

  async createSubtask(
    taskId: string,
    input: { title: string; order?: number; assigneeId?: string },
  ): Promise<{ subtask: Subtask }> {
    taskId = normalizeTaskId(taskId);
    return this.request<{ subtask: Subtask }>("POST", `/api/tasks/${taskId}/subtasks`, {
      title: input.title,
      ...(input.order !== undefined && { order: input.order }),
      ...(input.assigneeId !== undefined && { assigneeId: input.assigneeId }),
    });
  }

  async updateSubtask(
    taskId: string,
    subtaskId: string,
    input: { title?: string; completed?: boolean; order?: number; assigneeId?: string | null },
  ): Promise<{ subtask: Subtask }> {
    taskId = normalizeTaskId(taskId);
    return this.request<{ subtask: Subtask }>(
      "PATCH",
      `/api/tasks/${taskId}/subtasks/${subtaskId}`,
      {
        ...(input.title !== undefined && { title: input.title }),
        ...(input.completed !== undefined && { completed: input.completed }),
        ...(input.order !== undefined && { order: input.order }),
        ...(input.assigneeId !== undefined && { assigneeId: input.assigneeId }),
      },
    );
  }

  async deleteSubtask(taskId: string, subtaskId: string): Promise<void> {
    taskId = normalizeTaskId(taskId);
    await this.request<void>("DELETE", `/api/tasks/${taskId}/subtasks/${subtaskId}`);
  }

  async sendMessage(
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
  ): Promise<SendMessageResponse> {
    const { agentId } = this.getCredentials();
    return this.request<SendMessageResponse>("POST", `/api/agents/${agentId}/messages`, {
      // Outgoing wire key is the backend-canonical `habitatId`; the legacy
      // `boardId` input alias is normalized here and never emitted as-is.
      habitatId: input.habitatId ?? input.boardId,
      toAgentId,
      taskId: input.taskId,
      subject: input.subject,
      body: input.body,
      messageType: input.messageType,
      priority: input.priority,
    });
  }

  async getMessages(options?: {
    unreadOnly?: boolean;
    taskId?: string;
    limit?: number;
    offset?: number;
  }): Promise<ListMessagesResponse> {
    const { agentId } = this.getCredentials();
    const params = new URLSearchParams();
    if (options?.unreadOnly) params.set("unreadOnly", "true");
    if (options?.taskId) params.set("taskId", options.taskId);
    if (options?.limit) params.set("limit", String(options.limit));
    if (options?.offset) params.set("offset", String(options.offset));
    const query = params.toString();
    return this.request<ListMessagesResponse>(
      "GET",
      `/api/agents/${agentId}/messages${query ? `?${query}` : ""}`,
    );
  }

  async markMessageRead(
    messageId: string,
  ): Promise<{ message: import("./types.js").AgentMessage }> {
    return this.request<{ message: import("./types.js").AgentMessage }>(
      "PUT",
      `/api/agents/messages/${messageId}/read`,
    );
  }

  async markAllMessagesRead(): Promise<{ updated: number }> {
    const { agentId } = this.getCredentials();
    return this.request<{ updated: number }>("PUT", `/api/agents/${agentId}/messages/read-all`);
  }

  async deleteMessage(messageId: string): Promise<void> {
    await this.request<void>("DELETE", `/api/agents/messages/${messageId}`);
  }

  async getSuggestions(
    agentId: string,
    habitatId: string,
    limit: number = 5,
  ): Promise<{
    suggestions: Array<{
      taskId: string;
      taskTitle: string;
      score: number;
      reasons: string[];
      factors: {
        priorityWeight: number;
        urgencyWeight: number;
        capabilityWeight: number;
        dependencyBonus: number;
        prioritizationBonus: number;
        specializationBonus: number;
        workloadPenalty: number;
        stalePickupBonus: number;
      };
    }>;
    agentWorkload: { claimed: number; inProgress: number; maxRecommended: number };
  }> {
    const params = new URLSearchParams();
    params.set("habitatId", habitatId);
    params.set("limit", String(limit));
    return this.request("GET", `/api/agents/${agentId}/suggestions?${params.toString()}`);
  }

  async listWebhooks(habitatId: string): Promise<ListWebhooksResponse> {
    return this.request<ListWebhooksResponse>("GET", `/api/habitats/${habitatId}/webhooks`);
  }

  async createWebhook(
    habitatId: string,
    input: {
      name: string;
      url: string;
      events: string[];
      format?: "standard" | "slack" | "discord";
    },
  ): Promise<CreateWebhookResponse> {
    return this.request<CreateWebhookResponse>(
      "POST",
      `/api/habitats/${habitatId}/webhooks`,
      input,
    );
  }

  async deleteWebhook(webhookId: string): Promise<void> {
    await this.request<void>("DELETE", `/api/webhooks/${webhookId}`);
  }

  async listTemplates(habitatId: string): Promise<ListTemplatesResponse> {
    return this.request<ListTemplatesResponse>("GET", `/api/habitats/${habitatId}/templates`);
  }

  async createTemplate(
    habitatId: string,
    input: {
      name: string;
      titlePattern?: string;
      descriptionPattern?: string;
      priority?: "low" | "medium" | "high" | "critical";
      labels?: string[];
      requiredDomain?: string;
    },
  ): Promise<CreateTemplateResponse> {
    return this.request<CreateTemplateResponse>(
      "POST",
      `/api/habitats/${habitatId}/templates`,
      input,
    );
  }

  async deleteTemplate(templateId: string): Promise<void> {
    await this.request<void>("DELETE", `/api/templates/${templateId}`);
  }

  async getAgentStats(agentId: string): Promise<{ stats: AgentStats }> {
    return this.request<{ stats: AgentStats }>("GET", `/api/agents/${agentId}/stats`);
  }

  async getHabitatSummary(
    habitatId: string,
    options?: { since?: string; maxTasks?: number; includeDigest?: boolean },
  ): Promise<HabitatSummary> {
    const params = new URLSearchParams();
    if (options?.since) params.set("since", options.since);
    if (options?.maxTasks) params.set("maxTasks", String(options.maxTasks));
    if (options?.includeDigest === false) params.set("includeDigest", "false");
    const query = params.toString() ? `?${params.toString()}` : "";
    return this.request<HabitatSummary>("GET", `/api/habitats/${habitatId}/summary${query}`);
  }

  async getWorktree(taskId: string): Promise<{
    worktree: { path: string; branch: string; repoRoot: string } | null;
    enabled: boolean;
  }> {
    taskId = normalizeTaskId(taskId);
    // No fallback on failure: an unavailable or denied read must surface as a
    // typed ApiClientError, never as the "worktree integration disabled" answer.
    return this.request<{
      worktree: { path: string; branch: string; repoRoot: string } | null;
      enabled: boolean;
    }>("GET", `/api/tasks/${taskId}/worktree`);
  }

  async getTaskTimeReport(taskId: string): Promise<{
    taskId: string;
    estimatedMinutes: number | null;
    actualMinutes: number | null;
    cycleTimeMinutes: number | null;
    leadTimeMinutes: number | null;
    estimationAccuracy: number | null;
    heartbeatHistory: {
      id: string;
      taskId: string;
      agentId: string | null;
      minutesSpent: number;
      recordedAt: string;
      statusDuringWork: string;
    }[];
  }> {
    taskId = normalizeTaskId(taskId);
    return this.request("GET", `/api/tasks/${taskId}/time-report`);
  }

  async logEffort(
    taskId: string,
    minutes: number,
    note?: string,
    startedAt?: string,
    endedAt?: string,
  ): Promise<{ entry: unknown }> {
    taskId = normalizeTaskId(taskId);
    return this.request("POST", `/api/tasks/${taskId}/effort-entries`, {
      minutes,
      ...(note !== undefined && { note }),
      ...(startedAt !== undefined && { startedAt }),
      ...(endedAt !== undefined && { endedAt }),
    });
  }

  async listEffortEntries(
    taskId: string,
    options: { includeCorrections?: boolean; limit?: number; offset?: number } = {},
  ): Promise<{ entries: unknown[] }> {
    taskId = normalizeTaskId(taskId);
    const params = new URLSearchParams();
    if (options.includeCorrections !== undefined) {
      params.set("includeCorrections", String(options.includeCorrections));
    }
    if (options.limit !== undefined) {
      params.set("limit", String(options.limit));
    }
    if (options.offset !== undefined) {
      params.set("offset", String(options.offset));
    }
    const query = params.toString();
    return this.request("GET", `/api/tasks/${taskId}/effort-entries${query ? `?${query}` : ""}`);
  }

  async getEffortReport(taskId: string): Promise<{ report: unknown }> {
    taskId = normalizeTaskId(taskId);
    return this.request("GET", `/api/tasks/${taskId}/effort-report`);
  }

  async correctEffortEntry(
    taskId: string,
    entryId: string,
    minutesDelta: number,
    correctionReason: string,
    note?: string,
  ): Promise<{ entry: unknown }> {
    taskId = normalizeTaskId(taskId);
    return this.request("POST", `/api/tasks/${taskId}/effort-entries/${entryId}/correct`, {
      minutesDelta,
      correctionReason,
      ...(note !== undefined && { note }),
    });
  }

  async getMissionEffortReport(missionId: string): Promise<{ report: unknown }> {
    missionId = normalizeMissionId(missionId);
    return this.request("GET", `/api/missions/${missionId}/effort-report`);
  }

  async getHabitatMetrics(habitatId: string): Promise<{
    averageCycleTime: number;
    averageLeadTime: number;
    averageEstimationAccuracy: number;
    totalPlannedMinutes: number;
    totalActualMinutes: number;
    overdueTasks: number;
    onTimeCompletionRate: number;
    agentMetrics: {
      agentId: string;
      agentName: string;
      tasksCompleted: number;
      averageCycleTime: number;
      averageEstimationAccuracy: number;
      totalTimeTracked: number;
    }[];
  }> {
    return this.request("GET", `/api/habitats/${habitatId}/metrics`);
  }

  async addTaskDependency(taskId: string, dependsOnTaskId: string): Promise<{ success: boolean }> {
    taskId = normalizeTaskId(taskId);
    return this.request("POST", `/api/tasks/${taskId}/dependencies`, { dependsOnTaskId });
  }

  async removeTaskDependency(taskId: string, depId: string): Promise<{ success: boolean }> {
    taskId = normalizeTaskId(taskId);
    return this.request("DELETE", `/api/tasks/${taskId}/dependencies/${depId}`);
  }

  async getTaskDependencies(taskId: string): Promise<{
    dependsOn: { taskId: string; title: string; status: string; completedAt: string | null }[];
    blocking: { taskId: string; title: string; status: string }[];
  }> {
    taskId = normalizeTaskId(taskId);
    return this.request("GET", `/api/tasks/${taskId}/dependencies`);
  }

  async getTaskBlockedStatus(taskId: string): Promise<{
    taskId: string;
    isBlocked: boolean;
    canComplete: boolean;
    blockedBy: { taskId: string; title: string; status: string }[];
    blocking: { taskId: string; title: string; status: string }[];
  }> {
    taskId = normalizeTaskId(taskId);
    return this.request("GET", `/api/tasks/${taskId}/blocked-status`);
  }

  async getTaskQualityChecklist(taskId: string): Promise<{
    taskId: string;
    overallStatus: string;
    canApprove: boolean;
    checklists: {
      id: string;
      templateId: string;
      templateName: string;
      category: string;
      required: boolean;
      status: string;
      progress: { total: number; completed: number };
      items: {
        id: string;
        title: string;
        required: boolean;
        isCompleted: boolean;
        completedBy: string | null;
        completedAt: string | null;
        evidenceUrl: string | null;
        notes: string;
      }[];
    }[];
    missingRequirements: { category: string; missingItems: string[] }[];
  }> {
    taskId = normalizeTaskId(taskId);
    return this.request("GET", `/api/tasks/${taskId}/quality-checklist`);
  }

  async updateQualityChecklistItem(
    taskId: string,
    checklistId: string,
    itemId: string,
    input: { isCompleted?: boolean; evidenceUrl?: string; notes?: string },
  ): Promise<{
    id: string;
    checklistId: string;
    itemId: string;
    isCompleted: boolean;
    completedBy: string | null;
    completedAt: string | null;
    evidenceUrl: string | null;
    notes: string;
  }> {
    taskId = normalizeTaskId(taskId);
    return this.request(
      "PUT",
      `/api/tasks/${taskId}/quality-checklist/${checklistId}/items/${itemId}`,
      input,
    );
  }

  async validateQualityGates(
    taskId: string,
  ): Promise<{ passed: boolean; failures: { category: string; missingItems: string[] }[] }> {
    taskId = normalizeTaskId(taskId);
    return this.request(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/quality-checklist/validate`,
      undefined,
      "replay-safe",
    );
  }

  async getTaskCodeEvidence(
    taskId: string,
    includeHistory = false,
  ): Promise<Record<string, unknown>> {
    taskId = normalizeTaskId(taskId);
    return this.request(
      "GET",
      `/api/tasks/${taskId}/code-evidence?includeHistory=${includeHistory}`,
    );
  }

  async linkTaskCodeEvidence(
    taskId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    taskId = normalizeTaskId(taskId);
    return this.request("POST", `/api/tasks/${taskId}/code-evidence`, input);
  }

  async correctTaskEvidenceLink(
    taskId: string,
    linkId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    taskId = normalizeTaskId(taskId);
    return this.request("POST", `/api/tasks/${taskId}/code-evidence/${linkId}/correct`, input);
  }

  async markTaskEvidenceNotApplicable(
    taskId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    taskId = normalizeTaskId(taskId);
    return this.request("POST", `/api/tasks/${taskId}/code-evidence/not-applicable`, input);
  }

  async clearTaskEvidenceNotApplicable(taskId: string): Promise<{ success: boolean }> {
    taskId = normalizeTaskId(taskId);
    return this.request("DELETE", `/api/tasks/${taskId}/code-evidence/not-applicable`);
  }

  async reportTaskEvidenceGap(
    taskId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    taskId = normalizeTaskId(taskId);
    return this.request("POST", `/api/tasks/${taskId}/code-evidence/gaps`, input);
  }

  async resolveTaskEvidenceGap(
    taskId: string,
    gapId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    taskId = normalizeTaskId(taskId);
    return this.request("POST", `/api/tasks/${taskId}/code-evidence/gaps/${gapId}/resolve`, input);
  }

  async getMissionCodeEvidence(
    missionId: string,
    includeHistory = false,
  ): Promise<Record<string, unknown>> {
    missionId = normalizeMissionId(missionId);
    return this.request(
      "GET",
      `/api/missions/${missionId}/code-evidence?includeHistory=${includeHistory}`,
    );
  }

  async linkMissionCodeEvidence(
    missionId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    missionId = normalizeMissionId(missionId);
    return this.request("POST", `/api/missions/${missionId}/code-evidence`, input);
  }

  async correctMissionEvidenceLink(
    missionId: string,
    linkId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    missionId = normalizeMissionId(missionId);
    return this.request(
      "POST",
      `/api/missions/${missionId}/code-evidence/${linkId}/correct`,
      input,
    );
  }

  async markMissionEvidenceNotApplicable(
    missionId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    missionId = normalizeMissionId(missionId);
    return this.request("POST", `/api/missions/${missionId}/code-evidence/not-applicable`, input);
  }

  async clearMissionEvidenceNotApplicable(missionId: string): Promise<{ success: boolean }> {
    missionId = normalizeMissionId(missionId);
    return this.request("DELETE", `/api/missions/${missionId}/code-evidence/not-applicable`);
  }

  async reportMissionEvidenceGap(
    missionId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    missionId = normalizeMissionId(missionId);
    return this.request("POST", `/api/missions/${missionId}/code-evidence/gaps`, input);
  }

  async resolveMissionEvidenceGap(
    missionId: string,
    gapId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    missionId = normalizeMissionId(missionId);
    return this.request(
      "POST",
      `/api/missions/${missionId}/code-evidence/gaps/${gapId}/resolve`,
      input,
    );
  }

  async getHabitatRepository(
    habitatId: string,
  ): Promise<{ repository: Record<string, unknown> | null }> {
    return this.request("GET", `/api/habitats/${habitatId}/repository`);
  }

  async setHabitatRepository(
    habitatId: string,
    input: Record<string, unknown>,
  ): Promise<{ repository: Record<string, unknown> }> {
    return this.request("PUT", `/api/habitats/${habitatId}/repository`, input);
  }

  async inferRepositoryFromWorktree(
    habitatId: string,
    input?: Record<string, unknown>,
  ): Promise<{ repository: Record<string, unknown> }> {
    return this.request(
      "POST",
      `/api/habitats/${habitatId}/repository/infer-from-worktree`,
      input ?? {},
    );
  }

  async inferRepositoryFromIntegration(
    habitatId: string,
    input?: Record<string, unknown>,
  ): Promise<{ repository: Record<string, unknown> }> {
    return this.request(
      "POST",
      `/api/habitats/${habitatId}/repository/infer-from-integration`,
      input ?? {},
    );
  }

  async getTaskApprovalStatus(taskId: string): Promise<{
    canBeApproved: boolean;
    reasons: string[];
    requirements: {
      qualityChecklist: { status: string; completed: number; total: number };
      dependencies: { status: string };
      timeTracking: { status: string };
    };
  }> {
    taskId = normalizeTaskId(taskId);
    return this.request("GET", `/api/tasks/${taskId}/approval-status`);
  }

  async batchAssignTasks(
    habitatId: string,
    taskIds: string[],
    agentId: string,
  ): Promise<{
    successCount: number;
    failureCount: number;
    results: Array<{ taskId: string; success: boolean; error?: string }>;
  }> {
    return this.request("POST", `/api/habitats/${habitatId}/tasks/batch`, {
      taskIds,
      operation: "assign",
      payload: { assignedAgentId: agentId },
    });
  }

  async batchSetTaskPriority(
    habitatId: string,
    taskIds: string[],
    priority: string,
  ): Promise<{
    successCount: number;
    failureCount: number;
    results: Array<{ taskId: string; success: boolean; error?: string }>;
  }> {
    return this.request("POST", `/api/habitats/${habitatId}/tasks/batch`, {
      taskIds,
      operation: "priority",
      payload: { priority },
    });
  }

  async batchDeleteTasks(
    habitatId: string,
    taskIds: string[],
  ): Promise<{
    successCount: number;
    failureCount: number;
    results: Array<{ taskId: string; success: boolean; error?: string }>;
  }> {
    return this.request("POST", `/api/habitats/${habitatId}/tasks/batch`, {
      taskIds,
      operation: "delete",
      payload: {},
    });
  }

  async getPrioritizationRules(habitatId: string): Promise<{ rules: Record<string, unknown> }> {
    return this.request<{ rules: Record<string, unknown> }>(
      "GET",
      `/api/habitats/${habitatId}/rules`,
    );
  }

  async updatePrioritizationRules(
    habitatId: string,
    rules: Record<string, unknown>,
  ): Promise<{ rules: Record<string, unknown> }> {
    return this.request<{ rules: Record<string, unknown> }>(
      "PUT",
      `/api/habitats/${habitatId}/rules`,
      rules,
    );
  }

  async evaluatePrioritizationRules(
    habitatId: string,
  ): Promise<{ evaluation: Record<string, unknown> }> {
    return this.request<{ evaluation: Record<string, unknown> }>(
      "POST",
      `/api/habitats/${habitatId}/rules/evaluate`,
    );
  }

  async listScheduledTasks(habitatId: string): Promise<{ scheduledTasks: ScheduledTask[] }> {
    return this.request<{ scheduledTasks: ScheduledTask[] }>(
      "GET",
      `/api/habitats/${habitatId}/scheduled-tasks`,
    );
  }

  async createScheduledTask(
    habitatId: string,
    input: {
      name: string;
      description?: string;
      scheduleType: "once" | "interval" | "cron";
      cronExpression?: string;
      intervalMinutes?: number;
      timezone?: string;
      missionTitle: string;
      missionDescription?: string;
      missionPriority?: "low" | "medium" | "high" | "critical";
      missionLabels?: string[];
      missionDomain?: string;
      tasksTemplate?: Array<{
        title: string;
        description?: string;
        priority?: "low" | "medium" | "high" | "critical";
        requiredDomain?: string;
        requiredCapabilities?: string[];
        estimatedMinutes?: number;
        order?: number;
      }>;
    },
  ): Promise<{ scheduledTask: ScheduledTask }> {
    return this.request<{ scheduledTask: ScheduledTask }>(
      "POST",
      `/api/habitats/${habitatId}/scheduled-tasks`,
      input,
    );
  }

  async getScheduledTask(scheduledTaskId: string): Promise<{ scheduledTask: ScheduledTask }> {
    return this.request<{ scheduledTask: ScheduledTask }>(
      "GET",
      `/api/scheduled-tasks/${scheduledTaskId}`,
    );
  }

  async updateScheduledTask(
    scheduledTaskId: string,
    input: Record<string, unknown>,
  ): Promise<{ scheduledTask: ScheduledTask }> {
    return this.request<{ scheduledTask: ScheduledTask }>(
      "PATCH",
      `/api/scheduled-tasks/${scheduledTaskId}`,
      input,
    );
  }

  async deleteScheduledTask(scheduledTaskId: string): Promise<void> {
    await this.request<void>("DELETE", `/api/scheduled-tasks/${scheduledTaskId}`);
  }

  async runScheduledTask(
    scheduledTaskId: string,
    expectedScheduledFor?: string,
  ): Promise<ScheduledTaskRunResult> {
    return this.request<ScheduledTaskRunResult>(
      "POST",
      `/api/scheduled-tasks/${scheduledTaskId}/run`,
      expectedScheduledFor !== undefined ? { expectedScheduledFor } : undefined,
    );
  }

  async enableScheduledTask(scheduledTaskId: string): Promise<{ scheduledTask: ScheduledTask }> {
    return this.request<{ scheduledTask: ScheduledTask }>(
      "POST",
      `/api/scheduled-tasks/${scheduledTaskId}/enable`,
    );
  }

  async disableScheduledTask(scheduledTaskId: string): Promise<{ scheduledTask: ScheduledTask }> {
    return this.request<{ scheduledTask: ScheduledTask }>(
      "POST",
      `/api/scheduled-tasks/${scheduledTaskId}/disable`,
    );
  }

  // -- Review Rules --

  async listReviewRules(habitatId: string): Promise<{ reviewRules: ReviewRule[] }> {
    return this.request<{ reviewRules: ReviewRule[] }>(
      "GET",
      `/api/habitats/${habitatId}/review-rules`,
    );
  }

  async createReviewRule(
    habitatId: string,
    input: ReviewRuleCreateInput,
  ): Promise<{ reviewRule: ReviewRule }> {
    return this.request<{ reviewRule: ReviewRule }>(
      "POST",
      `/api/habitats/${habitatId}/review-rules`,
      input,
    );
  }

  async updateReviewRule(
    ruleId: string,
    input: ReviewRuleUpdateInput,
  ): Promise<{ reviewRule: ReviewRule | null }> {
    return this.request<{ reviewRule: ReviewRule | null }>(
      "PATCH",
      `/api/review-rules/${ruleId}`,
      input,
    );
  }

  async deleteReviewRule(ruleId: string, expectedVersion?: number): Promise<void> {
    const qs = expectedVersion !== undefined ? `?expectedVersion=${expectedVersion}` : "";
    await this.request<void>("DELETE", `/api/review-rules/${ruleId}${qs}`);
  }

  // -- Task Reviewers --

  async listTaskReviewers(taskId: string): Promise<{ reviewers: TaskReviewer[]; reviewersToken?: string }> {
    return this.request<{ reviewers: TaskReviewer[]; reviewersToken?: string }>(
      "GET",
      `/api/tasks/${taskId}/reviewers`,
    );
  }

  async addTaskReviewer(
    taskId: string,
    input: { reviewerId: string; reviewerType: "human" | "agent"; expectedReviewersToken?: string },
  ): Promise<{ reviewer: TaskReviewer }> {
    return this.request<{ reviewer: TaskReviewer }>(
      "POST",
      `/api/tasks/${taskId}/reviewers`,
      input,
    );
  }

  async removeTaskReviewer(
    taskId: string,
    reviewerId: string,
    expectedReviewersToken?: string,
  ): Promise<void> {
    // undefined = legacy LWW (param omitted); "" = explicit invalid → server 400.
    const qs =
      expectedReviewersToken !== undefined
        ? `?expectedReviewersToken=${encodeURIComponent(expectedReviewersToken)}`
        : "";
    await this.request<void>("DELETE", `/api/tasks/${taskId}/reviewers/${reviewerId}${qs}`);
  }

  // -- Sprints --

  async listSprints(habitatId: string): Promise<{ sprints: Sprint[] }> {
    return this.request<{ sprints: Sprint[] }>("GET", `/api/habitats/${habitatId}/sprints`);
  }

  async getActiveSprint(habitatId: string): Promise<{ sprint: Sprint | null }> {
    return this.request<{ sprint: Sprint | null }>(
      "GET",
      `/api/habitats/${habitatId}/sprints/active`,
    );
  }

  async getSprint(sprintId: string): Promise<{ sprint: Sprint }> {
    return this.request<{ sprint: Sprint }>("GET", `/api/sprints/${sprintId}`);
  }

  async getSprintMetrics(sprintId: string): Promise<SprintMetricsResponse> {
    return this.request<SprintMetricsResponse>("GET", `/api/sprints/${sprintId}/metrics`);
  }

  async getSprintBurndown(sprintId: string): Promise<SprintBurndownResponse> {
    return this.request<SprintBurndownResponse>("GET", `/api/sprints/${sprintId}/burndown`);
  }

  async getSprintCarryOver(sprintId: string): Promise<SprintCarryOverResponse> {
    return this.request<SprintCarryOverResponse>("GET", `/api/sprints/${sprintId}/carry-over`);
  }

  async createSprint(habitatId: string, input: SprintCreateInput): Promise<{ sprint: Sprint }> {
    return this.request<{ sprint: Sprint }>("POST", `/api/habitats/${habitatId}/sprints`, input);
  }

  async updateSprint(sprintId: string, input: SprintUpdateInput): Promise<{ sprint: Sprint }> {
    return this.request<{ sprint: Sprint }>("PATCH", `/api/sprints/${sprintId}`, input);
  }

  async deleteSprint(sprintId: string): Promise<void> {
    await this.request<void>("DELETE", `/api/sprints/${sprintId}`);
  }

  async startSprint(sprintId: string): Promise<{ sprint: Sprint }> {
    return this.request<{ sprint: Sprint }>("POST", `/api/sprints/${sprintId}/start`);
  }

  async completeSprint(sprintId: string): Promise<{ sprint: Sprint }> {
    return this.request<{ sprint: Sprint }>("POST", `/api/sprints/${sprintId}/complete`);
  }

  async cancelSprint(sprintId: string): Promise<{ sprint: Sprint }> {
    return this.request<{ sprint: Sprint }>("POST", `/api/sprints/${sprintId}/cancel`);
  }

  async addMissionToSprint(sprintId: string, missionId: string): Promise<{ sprint: Sprint }> {
    return this.request<{ sprint: Sprint }>("POST", `/api/sprints/${sprintId}/missions`, {
      missionId,
    });
  }

  async removeMissionFromSprint(sprintId: string, missionId: string): Promise<{ sprint: Sprint }> {
    return this.request<{ sprint: Sprint }>(
      "DELETE",
      `/api/sprints/${sprintId}/missions/${missionId}`,
    );
  }

  async getHabitatSkill(habitatId: string): Promise<{
    skill: {
      id: string;
      content: string;
      signalCount: number;
      avgStrength: number;
      generationCount: number;
      lastGeneratedAt: string;
    } | null;
  }> {
    return this.request("GET", `/api/habitats/${habitatId}/skill`);
  }

  async refreshHabitatSkill(habitatId: string): Promise<{
    success: boolean;
    message: string;
    signalCount: number;
  }> {
    return this.request("POST", `/api/habitats/${habitatId}/skill/refresh`, {});
  }

  async contributeHabitatSkill(
    habitatId: string,
    body: { insight: string; skillCategory?: string },
  ): Promise<{
    success: boolean;
    signal: { id: string; strength: number; clusterKey: string } | null;
  }> {
    return this.request("POST", `/api/habitats/${habitatId}/skill/contribute`, body);
  }

  async listSkillSignals(
    habitatId: string,
    params?: { minStrength?: number; skillCategory?: string; limit?: number; offset?: number },
  ): Promise<{
    signals: {
      id: string;
      clusterKey: string;
      skillCategory: string;
      sourceType: string;
      subject: string;
      summary: string | null;
      strength: number;
      frequency: number;
      corroboratingAgents: number;
      crossMissionCount: number;
      successfulTasks: number;
      failedTasks: number;
      promotedToSkill: number;
    }[];
    total: number;
  }> {
    const qs = params
      ? "?" +
        new URLSearchParams(
          Object.entries(params)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, String(v)] as [string, string]),
        ).toString()
      : "";
    return this.request("GET", `/api/habitats/${habitatId}/skill/signals${qs}`);
  }

  // Notification V2 — MCP self-service (read-only + own attention state)
  async getInbox(
    habitatId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<unknown> {
    const qs = options
      ? "?" +
        new URLSearchParams(
          Object.entries(options)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, String(v)] as [string, string]),
        ).toString()
      : "";
    return this.request("GET", `/api/habitats/${habitatId}/notifications/inbox${qs}`);
  }

  async getHistory(
    habitatId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<unknown> {
    const qs = options
      ? "?" +
        new URLSearchParams(
          Object.entries(options)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, String(v)] as [string, string]),
        ).toString()
      : "";
    return this.request("GET", `/api/habitats/${habitatId}/notifications/history${qs}`);
  }

  async getDelivery(habitatId: string, deliveryId: string): Promise<unknown> {
    return this.request("GET", `/api/habitats/${habitatId}/notifications/deliveries/${deliveryId}`);
  }

  async acknowledgeDelivery(habitatId: string, deliveryId: string): Promise<unknown> {
    return this.request(
      "POST",
      `/api/habitats/${habitatId}/notifications/deliveries/${deliveryId}/ack`,
    );
  }

  async snoozeDelivery(
    habitatId: string,
    deliveryId: string,
    snoozedUntil: string,
  ): Promise<unknown> {
    return this.request(
      "POST",
      `/api/habitats/${habitatId}/notifications/deliveries/${deliveryId}/snooze`,
      { snoozedUntil },
    );
  }

  async clearDelivery(habitatId: string, deliveryId: string): Promise<unknown> {
    return this.request(
      "POST",
      `/api/habitats/${habitatId}/notifications/deliveries/${deliveryId}/clear`,
    );
  }

  async getSubscriptions(habitatId: string): Promise<unknown> {
    return this.request("GET", `/api/habitats/${habitatId}/notifications/subscriptions`);
  }

  // Automation — MCP read/simulate/history-only
  async listAutomationRules(habitatId: string): Promise<unknown> {
    return this.request("GET", `/api/habitats/${habitatId}/automation-rules`);
  }

  async getAutomationRule(ruleId: string): Promise<unknown> {
    return this.request("GET", `/api/automation-rules/${ruleId}`);
  }

  async simulateAutomationRule(ruleId: string, input: Record<string, unknown>): Promise<unknown> {
    return this.request(
      "POST",
      `/api/automation-rules/${encodeURIComponent(ruleId)}/simulate`,
      input,
      "replay-safe",
    );
  }

  async listAutomationRuns(
    habitatId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<unknown> {
    const qs = options
      ? "?" +
        new URLSearchParams(
          Object.entries(options)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, String(v)] as [string, string]),
        ).toString()
      : "";
    return this.request("GET", `/api/habitats/${habitatId}/automation-runs${qs}`);
  }

  async getAutomationRuleRuns(
    ruleId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<unknown> {
    const qs = options
      ? "?" +
        new URLSearchParams(
          Object.entries(options)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, String(v)] as [string, string]),
        ).toString()
      : "";
    return this.request("GET", `/api/automation-rules/${ruleId}/runs${qs}`);
  }

  /** Reads the most recent unresolved failure context for a task (used by the orcy_get_failure_context MCP tool). */
  async getTaskFailureContext(
    taskId: string,
  ): Promise<{ failureContext: Record<string, unknown> }> {
    taskId = normalizeTaskId(taskId);
    return this.request("GET", `/api/tasks/${taskId}/failure-context`);
  }

  /** Reads the upstream and downstream workflow gates for a task (used by the orcy_get_workflow_context MCP tool). */
  async getTaskWorkflowContext(
    taskId: string,
  ): Promise<{ upstream: Record<string, unknown>[]; downstream: Record<string, unknown>[] }> {
    taskId = normalizeTaskId(taskId);
    return this.request("GET", `/api/tasks/${taskId}/workflow-context`);
  }

  // ---------------------------------------------------------------------------
  // Habitat wiki (v0.21 / seed 10) — backs the `orcy_wiki` MCP dispatch tool.
  // Routes mounted at `/api/habitats/:habitatId/wiki/...` by `packages/api/src/routes/wiki.ts`.
  // ---------------------------------------------------------------------------

  /** List wiki pages in a habitat, optionally filtered by parent/tag/status. */
  async listWikiPages(
    habitatId: string,
    filters?: { parentId?: string | null; tag?: string; status?: string },
  ): Promise<WikiPage[]> {
    const params = new URLSearchParams();
    if (filters?.parentId !== undefined && filters.parentId !== null) {
      params.set("parentId", filters.parentId);
    }
    if (filters?.tag) params.set("tag", filters.tag);
    if (filters?.status) params.set("status", filters.status);
    const query = params.toString();
    const res = await this.request<{ pages: WikiPage[] }>(
      "GET",
      `/api/habitats/${habitatId}/wiki/pages${query ? `?${query}` : ""}`,
    );
    return res.pages;
  }

  /** Fetch one wiki page with its links (dangling links flagged). */
  async getWikiPage(
    habitatId: string,
    pageId: string,
  ): Promise<WikiPage & { links: (WikiPageLink & { dangling?: boolean })[] }> {
    const res = await this.request<{
      page: WikiPage & { links: (WikiPageLink & { dangling?: boolean })[] };
    }>("GET", `/api/habitats/${habitatId}/wiki/pages/${pageId}`);
    return res.page;
  }

  /** Create a new wiki page (initial draft). */
  async createWikiPage(
    habitatId: string,
    input: {
      title: string;
      content: string;
      parentId?: string | null;
      tags?: string[];
      coverageFrom?: string;
      coverageTo?: string;
    },
  ): Promise<WikiPage> {
    const res = await this.request<{ page: WikiPage }>(
      "POST",
      `/api/habitats/${habitatId}/wiki/pages`,
      input,
    );
    return res.page;
  }

  /** Patch wiki page metadata (parent, tags, status, coverage window). No version bump. */
  async updateWikiPageMetadata(
    habitatId: string,
    pageId: string,
    patch: {
      parentId?: string | null;
      tags?: string[];
      status?: "draft" | "published";
      coverageFrom?: string;
      coverageTo?: string;
    },
  ): Promise<WikiPage> {
    const res = await this.request<{ page: WikiPage }>(
      "PATCH",
      `/api/habitats/${habitatId}/wiki/pages/${pageId}`,
      patch,
    );
    return res.page;
  }

  /** Delete a wiki page. `stayGone: true` holds the cadence watermark via a `no_update_needed` marker. Returns `{ success: true }` to match the REST route. */
  async deleteWikiPage(
    habitatId: string,
    pageId: string,
    opts?: { stayGone?: boolean; reason?: string },
  ): Promise<{ success: true }> {
    return this.request<{ success: true }>(
      "DELETE",
      `/api/habitats/${habitatId}/wiki/pages/${pageId}`,
      opts ?? {},
    );
  }

  /** List all versions of a wiki page (newest first per repo). */
  async listWikiVersions(habitatId: string, pageId: string): Promise<WikiPageVersion[]> {
    const res = await this.request<{ versions: WikiPageVersion[] }>(
      "GET",
      `/api/habitats/${habitatId}/wiki/pages/${pageId}/versions`,
    );
    return res.versions;
  }

  /** Fetch a specific wiki page version. */
  async getWikiVersion(
    habitatId: string,
    pageId: string,
    versionNumber: number,
  ): Promise<WikiPageVersion> {
    const res = await this.request<{ version: WikiPageVersion }>(
      "GET",
      `/api/habitats/${habitatId}/wiki/pages/${pageId}/versions/${versionNumber}`,
    );
    return res.version;
  }

  /** Append a new wiki page version (denormalizes current content + bumps version number). */
  async saveWikiVersion(
    habitatId: string,
    pageId: string,
    input: { title: string; content: string; editSummary?: string },
  ): Promise<WikiPage> {
    const res = await this.request<{ page: WikiPage }>(
      "POST",
      `/api/habitats/${habitatId}/wiki/pages/${pageId}/versions`,
      input,
    );
    return res.page;
  }

  /** Restore a prior version by appending a new version that copies the old content. */
  async restoreWikiVersion(
    habitatId: string,
    pageId: string,
    versionNumber: number,
  ): Promise<WikiPage> {
    const res = await this.request<{ page: WikiPage }>(
      "POST",
      `/api/habitats/${habitatId}/wiki/pages/${pageId}/versions/${versionNumber}/restore`,
      {},
    );
    return res.page;
  }

  /** List a wiki page's polymorphic links, with dangling flags resolved at read time. */
  async listWikiLinks(
    habitatId: string,
    pageId: string,
  ): Promise<(WikiPageLink & { dangling?: boolean })[]> {
    const res = await this.request<{ links: (WikiPageLink & { dangling?: boolean })[] }>(
      "GET",
      `/api/habitats/${habitatId}/wiki/pages/${pageId}/links`,
    );
    return res.links;
  }

  /** Add a polymorphic citation link to a wiki page. */
  async addWikiPageLink(
    habitatId: string,
    pageId: string,
    input: { targetType: string; targetId: string; note?: string },
  ): Promise<WikiPageLink> {
    const res = await this.request<{ link: WikiPageLink }>(
      "POST",
      `/api/habitats/${habitatId}/wiki/pages/${pageId}/links`,
      input,
    );
    return res.link;
  }

  /** Remove a polymorphic citation link from a wiki page. Returns `{ success: true }` to match the REST route. */
  async removeWikiPageLink(
    habitatId: string,
    pageId: string,
    linkId: string,
  ): Promise<{ success: true }> {
    return this.request<{ success: true }>(
      "DELETE",
      `/api/habitats/${habitatId}/wiki/pages/${pageId}/links/${linkId}`,
      {},
    );
  }

  /** Free-text search over published wiki pages (FTS5 with LIKE fallback). */
  async searchWiki(
    habitatId: string,
    query: string,
    opts?: { limit?: number; offset?: number },
  ): Promise<WikiSearchHit[]> {
    const params = new URLSearchParams();
    params.set("q", query);
    if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts?.offset !== undefined) params.set("offset", String(opts.offset));
    const res = await this.request<{ results: WikiSearchHit[] }>(
      "GET",
      `/api/habitats/${habitatId}/wiki/search?${params.toString()}`,
    );
    return res.results;
  }

  /** Post a `no_update_needed` coverage marker (ADR-0009) — holds the cadence watermark. Returns the created marker (REST unwraps `{ marker }`). */
  async markNoUpdateNeeded(
    habitatId: string,
    input: { from: string; to: string; reason?: string },
  ): Promise<WikiCoverageMarker> {
    const res = await this.request<{ marker: WikiCoverageMarker }>(
      "POST",
      `/api/habitats/${habitatId}/wiki/coverage/no-update-needed`,
      input,
    );
    return res.marker;
  }

  /** Returns the authoring context (delta mode) for an existing page — primitives since the page's lastUpdatedAt. */
  async getAuthoringContextForEdit(
    habitatId: string,
    pageId: string,
  ): Promise<Record<string, unknown>> {
    const res = await this.request<{ context: Record<string, unknown> }>(
      "GET",
      `/api/habitats/${habitatId}/wiki/pages/${pageId}/authoring-context`,
    );
    return res.context;
  }

  /** Returns the authoring context (chunk mode) for a date range — primitives in [from, to] scoped to the habitat. */
  async getAuthoringContextForChunk(
    habitatId: string,
    input: { from: string; to: string; query?: string },
  ): Promise<Record<string, unknown>> {
    const res = await this.request<{ context: Record<string, unknown> }>(
      "POST",
      `/api/habitats/${habitatId}/wiki/authoring-context`,
      input,
    );
    return res.context;
  }

  /** Triggers a one-shot refresh of the wiki coverage gap for the habitat (ADR-0008). */
  async triggerWikiRefresh(habitatId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      "POST",
      `/api/habitats/${habitatId}/wiki/refresh`,
      {},
    );
  }

  /** Returns the parallel-array signal surface (experience aggregates + findings) for a habitat. Seed 14 — privacy boundary enforced server-side; no individual experience pulse / task / comment / agent IDs are returned. */
  async getSignalSurface(
    habitatId: string,
    opts?: {
      domain?: string;
      timeWindow?: string;
      signalClass?: "experience" | "finding" | "both" | "detected";
    },
  ): Promise<WikiSignalSurface> {
    const params = new URLSearchParams();
    if (opts?.domain !== undefined) params.set("domain", opts.domain);
    if (opts?.timeWindow !== undefined) params.set("timeWindow", opts.timeWindow);
    if (opts?.signalClass !== undefined) params.set("signalClass", opts.signalClass);
    const query = params.toString();
    return this.request<WikiSignalSurface>(
      "GET",
      `/api/habitats/${habitatId}/wiki/signal-surface${query ? `?${query}` : ""}`,
    );
  }

  /** Lists finding triage records for a habitat, optionally filtered by status/bucket (v0.23 Triage). */
  async listTriageFindings(
    habitatId: string,
    filters?: { status?: string; bucket?: string },
  ): Promise<{ findings: Record<string, unknown>[]; findingsPage: { limit: number; partial: boolean } }> {
    const params = new URLSearchParams({ habitatId });
    if (filters?.status) params.set("status", filters.status);
    if (filters?.bucket) params.set("bucket", filters.bucket);
    return this.request("GET", `/api/triage/findings?${params.toString()}`);
  }

  /** Reads a bounded active-findings page and the selected cluster's investigation facts. */
  async getTriageClusterFindings(habitatId: string, clusterKey: string) {
    const params = new URLSearchParams({ habitatId, clusterKey });
    const response = await this.request<{
      findings: Record<string, unknown>[];
      findingsPage: { limit: number; partial: boolean };
      signalCount: number;
      status: "under_investigation" | "awaiting_triage";
      investigationProvenance: {
        findingId: string;
        admittedByTriageMissionId: string;
        admittedByInvestigationTaskId: string | null;
      } | null;
    }>("GET", `/api/triage/findings?${params.toString()}`);
    // Older servers ignore the clusterKey query and return the Habitat-wide page.
    if (response.investigationProvenance === undefined) {
      throw new Error("The API does not support selected-cluster triage findings. Update the API server.");
    }
    return response;
  }

  /** Fetches a single finding triage record by id (v0.23 Triage). */
  async getTriageFinding(id: string): Promise<{ finding: Record<string, unknown> }> {
    return this.request<{ finding: Record<string, unknown> }>("GET", `/api/triage/findings/${id}`);
  }

  /**
   * Routes a finding through the lifecycle route intent (restored lifecycle
   * T8): ONE atomic command that creates + links the corrective Mission
   * (work-bearing buckets) or commits the no-work bucket. Replaces the old
   * two-call create-Mission-then-PATCH-link flow, whose failure between calls
   * could leave an orphaned gated Mission.
   *
   * Wire names map 1:1 onto the backend Zod schema (`missionTitle`,
   * `missionDescription`, `dependencies`, `releaseGateType`,
   * `releaseGateVersion`) EXCEPT `dependsOn`, which the MCP wire uses — the
   * tools/triage.ts handler performs the explicit wire→backend mapping.
   */
  async routeTriageFinding(
    id: string,
    route: {
      bucket:
        | "fix_now"
        | "defer_to_patch"
        | "defer_to_release"
        | "document_as_known_limitation"
        | "needs_investigation";
      missionTitle?: string;
      missionDescription?: string;
      dependencies?: string[];
      releaseGateType?: "patch" | "minor" | "major";
      releaseGateVersion?: string;
      /**
       * The Habitat the caller believes the finding lives in. Verified
       * against the persisted finding's ACTUAL habitat inside the lifecycle
       * kernel's writer reservation BEFORE any write — a mismatch refuses
       * with zero writes (INVALID_INPUT). The result's habitat is always
       * the persisted one.
       */
      expectedHabitatId?: string;
    },
  ): Promise<{ finding: Record<string, unknown> }> {
    return this.request<{ finding: Record<string, unknown> }>(
      "POST",
      `/api/triage/findings/${id}/route`,
      route,
    );
  }

  /**
   * Narrowly scoped junction read for the orphan-mission investigation
   * branch: reports whether an OPEN orphan investigation currently exists
   * for the exact (habitat, mission) pair, whether the target Mission is
   * currently ELIGIBLE for mapping under the same status predicate the scan
   * and the map write use (done/failed targets are not mappable), plus the
   * investigation Mission id when open. The map WRITE remains the sole
   * authority; this read is advisory context only.
   */
  async getTriageOrphanInvestigation(
    habitatId: string,
    missionId: string,
  ): Promise<{ open: boolean; targetEligible: boolean; investigationMissionId?: string }> {
    return this.request<{
      open: boolean;
      targetEligible: boolean;
      investigationMissionId?: string;
    }>("GET", `/api/habitats/${habitatId}/triage/orphans/${missionId}/investigation`);
  }

  /**
   * Positions an EXISTING orphan mission in the roadmap DAG through the
   * bounded agent-owned triage route (RM-7 restoration): ONE
   * `POST /api/habitats/:habitatId/triage/orphans/:missionId/map`. The
   * server verifies — inside its writer reservation — that the mission
   * belongs to this habitat, is an unmapped orphan, has an OPEN orphan
   * investigation, and that the calling agent currently claims that
   * investigation's single active task. Any mismatch refuses with no write.
   */
  async mapTriageOrphanMission(
    habitatId: string,
    missionId: string,
    body: {
      dependsOn: string[];
      releaseGateType?: "patch" | "minor" | "major" | null;
      releaseGateVersion?: string | null;
      expectedVersion?: number;
    },
  ): Promise<{
    mission: Mission;
    habitatId: string;
    clusterKey: string;
    investigationMissionId: string;
    investigationTaskId: string;
  }> {
    return this.request("POST", `/api/habitats/${habitatId}/triage/orphans/${missionId}/map`, body);
  }

  /** Looks up historical triage resolutions recorded against a cluster key (v0.23 Triage). */
  async getTriageResolutions(
    habitatId: string,
    clusterKey: string,
  ): Promise<{ resolutions: Record<string, unknown>[] }> {
    const params = new URLSearchParams({ habitatId, clusterKey });
    return this.request<{ resolutions: Record<string, unknown>[] }>(
      "GET",
      `/api/triage/resolutions?${params.toString()}`,
    );
  }

  /** Returns the top unresolved triage clusters for a habitat, ranked by signal count (v0.23 Triage). */
  async getTopTriageClusters(
    habitatId: string,
    limit?: number,
  ): Promise<{
    clusters: Array<{
      clusterKey: string;
      signalCount: number;
      statuses: string[];
      findingKinds: string[];
      status: "under_investigation" | "awaiting_triage";
    }>;
  }> {
    const params = new URLSearchParams({ habitatId });
    if (limit !== undefined) params.set("limit", String(limit));
    return this.request("GET", `/api/triage/clusters/top?${params.toString()}`);
  }

  // ---------------------------------------------------------------------------
  // Learning Loop agent accepted-finding reads
  // (v0.39 / Learning Loop Ticket 8 — backs the `orcy_learning` MCP dispatch tool)
  // Routes mounted at `/api/habitats/:habitatId/extraction/agent/findings` by
  // `packages/api/src/routes/extraction.ts`. Both are `agentOrHumanAuth` +
  // `requireHabitatAccess` — agent-auth accessible via `X-Agent-API-Key`.
  // The repository applies the actor-bound predicate (NOT a middleware precheck).
  // ---------------------------------------------------------------------------

  /**
   * List accepted findings scoped to the calling agent's active task.
   * Calls `GET /api/habitats/:habitatId/extraction/agent/findings?taskId=…`.
   * The REST route applies the actor-bound predicate server-side.
   */
  async listAcceptedFindings(
    habitatId: string,
    taskId: string,
    filters?: {
      findingType?: string;
      domain?: string;
      maxAgeSeconds?: number;
      limit?: number;
      maxChars?: number;
    },
  ): Promise<{ findings: unknown[] }> {
    const params = new URLSearchParams({ taskId });
    if (filters?.findingType) params.set("findingType", filters.findingType);
    if (filters?.domain) params.set("domain", filters.domain);
    if (filters?.maxAgeSeconds !== undefined)
      params.set("maxAgeSeconds", String(filters.maxAgeSeconds));
    if (filters?.limit !== undefined) params.set("limit", String(filters.limit));
    if (filters?.maxChars !== undefined) params.set("maxChars", String(filters.maxChars));
    return this.request(
      "GET",
      `/api/habitats/${habitatId}/extraction/agent/findings?${params.toString()}`,
    );
  }

  /**
   * Get one accepted finding scoped to the calling agent's active task.
   * Calls `GET /api/habitats/:habitatId/extraction/agent/findings/:findingId?taskId=…`.
   * Returns 404 for ALL denial cases (not-found, forbidden, wrong scope).
   */
  async getAcceptedFinding(
    habitatId: string,
    findingId: string,
    taskId: string,
  ): Promise<{ finding: unknown }> {
    return this.request(
      "GET",
      `/api/habitats/${habitatId}/extraction/agent/findings/${findingId}?taskId=${encodeURIComponent(taskId)}`,
    );
  }
}
