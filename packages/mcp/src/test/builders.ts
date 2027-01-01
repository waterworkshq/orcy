import type {
  Agent,
  Mission,
  MissionTemplate,
  MissionWithProgress,
  PublicHabitat,
  ReviewRule,
  Subtask,
  Task,
  TaskReviewer,
} from "@orcy/shared";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type {
  CompleteTaskResponse,
  MissionContext,
  Pulse,
  ReleaseTaskResponse,
  SubmitTaskResponse,
  TaskContext,
} from "../types.js";

export function toolProperties(tool: Tool): Record<string, unknown> {
  const properties = tool.inputSchema.properties;
  if (!properties) throw new Error(`${tool.name} has no input schema properties`);
  return properties;
}

/** Full typed fixtures for MCP unit mocks; the package typecheck enforces every required field. */
export function makeTask(overrides: Partial<Task> = {}): Task {
  const now = "2026-01-01T00:00:00Z";
  return {
    id: "task-1",
    missionId: "mission-1",
    title: "Test task",
    description: "A test task",
    priority: "medium",
    assignedAgentId: null,
    delegatedToAgentId: null,
    requiredDomain: null,
    requiredCapabilities: [],
    status: "pending",
    claimedAt: null,
    startedAt: null,
    submittedAt: null,
    completedAt: null,
    rejectedCount: 0,
    rejectionReason: null,
    result: null,
    artifacts: [],
    order: 0,
    createdBy: "test",
    createdAt: now,
    updatedAt: now,
    lastActivityAt: null,
    version: 1,
    estimatedMinutes: null,
    labels: [],
    retryPolicy: null,
    retryCount: 0,
    nextRetryAt: null,
    actualMinutes: null,
    cycleTimeMinutes: null,
    leadTimeMinutes: null,
    estimationAccuracy: null,
    ...overrides,
  };
}

export function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const now = "2026-01-01T00:00:00Z";
  return {
    id: "agent-1",
    name: "Test Agent",
    type: "claude-code",
    domain: "backend",
    capabilities: [],
    status: "idle",
    currentTaskId: null,
    apiKeyHash: "hash",
    rateLimitPerMinute: null,
    createdAt: now,
    lastHeartbeat: now,
    metadata: {},
    ...overrides,
  };
}

export function makeSubtask(overrides: Partial<Subtask> = {}): Subtask {
  const now = "2026-01-01T00:00:00Z";
  return {
    id: "sub-1",
    taskId: "task-1",
    title: "Subtask",
    completed: false,
    order: 0,
    assigneeId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export function makeMission(overrides: Partial<Mission> = {}): Mission {
  const now = "2026-01-01T00:00:00Z";
  return {
    id: "mission-1",
    habitatId: "board-1",
    columnId: "col-1",
    title: "Test Mission",
    description: "A test mission",
    acceptanceCriteria: "",
    priority: "medium",
    labels: [],
    status: "not_started",
    displayOrder: 0,
    dependsOn: [],
    blocks: [],
    dueAt: null,
    slaMinutes: null,
    slaDeadlineAt: null,
    createdBy: "test",
    createdAt: now,
    updatedAt: now,
    version: 1,
    actualMinutes: null,
    plannedMinutes: null,
    planningAccuracy: null,
    completedAt: null,
    isArchived: false,
    sprintId: null,
    releaseGateType: null,
    releaseGateVersion: null,
    releaseDeadlineType: null,
    releaseDeadlineVersion: null,
    ...overrides,
  };
}

export function makeMissionWithProgress(
  overrides: Partial<MissionWithProgress> = {},
): MissionWithProgress {
  return {
    ...makeMission(),
    progress: {
      total: 0,
      pending: 0,
      claimed: 0,
      inProgress: 0,
      submitted: 0,
      approved: 0,
      done: 0,
      failed: 0,
      rejected: 0,
      percentage: 0,
    },
    ...overrides,
  };
}

export function makeMissionContext(overrides: Partial<MissionContext> = {}): MissionContext {
  return {
    mission: makeMission(),
    tasks: [],
    dependencies: [],
    blocking: [],
    ...overrides,
  };
}

export function makeTaskContext(overrides: Partial<TaskContext> = {}): TaskContext {
  return {
    task: makeTask(),
    mission: {
      id: "mission-1",
      title: "Test Mission",
      description: "",
      acceptanceCriteria: "",
      status: "in_progress",
      priority: "medium",
    },
    siblingTasks: [],
    dependencies: [],
    blockedBy: [],
    blocking: [],
    habitatContext: { name: "Test Habitat", columns: [] },
    ...overrides,
  };
}

export function makeMissionTemplate(overrides: Partial<MissionTemplate> = {}): MissionTemplate {
  const now = "2026-01-01T00:00:00Z";
  return {
    id: "tpl-1",
    habitatId: "board-1",
    name: "Test Template",
    titlePattern: "",
    descriptionPattern: "",
    priority: "medium",
    labels: [],
    requiredDomain: null,
    requiredCapabilities: [],
    isDefault: false,
    usageCount: 0,
    createdBy: "test",
    createdAt: now,
    tasksTemplate: [],
    ...overrides,
  };
}

export function makePublicHabitat(overrides: Partial<PublicHabitat> = {}): PublicHabitat {
  const now = "2026-01-01T00:00:00Z";
  return {
    id: "board-1",
    name: "Test Habitat",
    description: "A test habitat",
    teamId: null,
    ownerUserId: null,
    carryOverPolicy: "backlog",
    retrySettings: null,
    anomalySettings: null,
    autoAssignSettings: null,
    codeReviewSettings: null,
    ciCdSettings: null,
    gitWorktreeSettings: null,
    prioritizationSettings: null,
    automationSettings: null,
    remoteGovernanceSettings: null,
    wikiSettings: null,
    triageSettings: null,
    releaseSettings: null,
    roadmapSettings: null,
    lifecycleSettings: null,
    eventRetentionDays: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

export function makePulse(overrides: Partial<Pulse> = {}): Pulse {
  const now = "2026-01-01T00:00:00Z";
  return {
    id: "pulse-1",
    missionId: null,
    habitatId: "board-1",
    scope: "mission",
    fromType: "agent",
    fromId: "agent-1",
    toType: null,
    toId: null,
    signalType: "experience",
    subject: "Test pulse",
    body: "",
    taskId: null,
    replyToId: null,
    linkedTaskId: null,
    metadata: {},
    createdAt: now,
    pinned: 0,
    isAuto: false,
    ...overrides,
  };
}

export function makeTaskReviewer(overrides: Partial<TaskReviewer> = {}): TaskReviewer {
  const now = "2026-01-01T00:00:00Z";
  return {
    id: "reviewer-row",
    taskId: "task-1",
    reviewerType: "human",
    reviewerId: "reviewer-1",
    status: "pending",
    assignedAt: now,
    reviewedAt: null,
    reviewNote: null,
    ...overrides,
  };
}

export function makeReviewRule(overrides: Partial<ReviewRule> = {}): ReviewRule {
  const now = "2026-01-01T00:00:00Z";
  return {
    id: "rule-1",
    habitatId: "board-1",
    name: "Test rule",
    enabled: 1,
    priority: 0,
    matchDomain: null,
    matchLabels: [],
    matchPriority: null,
    assignmentStrategy: "round_robin",
    requiredReviews: 1,
    antiSelfReview: 0,
    fixedReviewerIds: [],
    createdAt: now,
    updatedAt: now,
    version: 1,
    ...overrides,
  };
}

export function makeSubmitResponse(
  task: Partial<SubmitTaskResponse["task"]> = {},
): SubmitTaskResponse {
  return {
    success: true,
    task: {
      id: "task-1",
      status: "submitted",
      submittedAt: "2026-04-20T00:00:00Z",
      ...task,
    },
    message: "Task submitted for review.",
  };
}

export function makeCompleteResponse(
  task: Partial<CompleteTaskResponse["task"]> = {},
): CompleteTaskResponse {
  return {
    success: true,
    task: {
      id: "task-1",
      status: "done",
      completedAt: "2026-04-20T00:00:00Z",
      result: null,
      artifacts: [],
      ...task,
    },
    message: "Task completed.",
  };
}

export function makeReleaseResponse(
  task: Partial<ReleaseTaskResponse["task"]> = {},
): ReleaseTaskResponse {
  return {
    success: true,
    task: {
      id: "task-1",
      status: "pending",
      assignedAgentId: null,
      ...task,
    },
  };
}
