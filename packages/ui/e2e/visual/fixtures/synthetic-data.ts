import type {
  Agent,
  Column,
  DashboardStats,
  MissionEvent,
  MissionWithProgress,
  PublicHabitat,
  Subtask,
  Task,
  TaskEvent,
  WikiPageWithLinks,
} from "../../../src/types/index.js";
import type { TaskDetailsData } from "../../../src/lib/useTaskData.js";

/**
 * Disposable, fixed synthetic data for the visual regression fixture.
 * Nothing here is persisted or read from a real database.
 */
export const FIXED_NOW = "2026-06-15T12:00:00.000Z";
export const HABITAT_ID = "hab-visual";
export const MISSION_ID = "m-visual-1";
export const TASK_ID = "t-visual-1";

export const FONT_FILES = [
  "manrope-latin.woff2",
  "space-grotesk-latin.woff2",
] as const;

export const HABITAT: PublicHabitat = {
  id: HABITAT_ID,
  name: "Visual Habitat",
  description: "Deterministic fixture habitat for visual regression checks.",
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
  createdAt: "2026-05-01T09:00:00.000Z",
  updatedAt: "2026-06-10T09:00:00.000Z",
};

export const COLUMNS: Column[] = [
  {
    id: "col-backlog",
    habitatId: HABITAT_ID,
    name: "Backlog",
    order: 0,
    wipLimit: null,
    autoAdvance: false,
    requiresClaim: false,
    nextColumnId: "col-progress",
    isTerminal: false,
  },
  {
    id: "col-progress",
    habitatId: HABITAT_ID,
    name: "In Progress",
    order: 1,
    wipLimit: 3,
    autoAdvance: false,
    requiresClaim: true,
    nextColumnId: "col-review",
    isTerminal: false,
  },
  {
    id: "col-review",
    habitatId: HABITAT_ID,
    name: "Review",
    order: 2,
    wipLimit: 2,
    autoAdvance: false,
    requiresClaim: false,
    nextColumnId: "col-done",
    isTerminal: false,
  },
  {
    id: "col-done",
    habitatId: HABITAT_ID,
    name: "Done",
    order: 3,
    wipLimit: null,
    autoAdvance: true,
    requiresClaim: false,
    nextColumnId: null,
    isTerminal: true,
  },
];

export const AGENTS: Agent[] = [
  {
    id: "ag-visual-1",
    name: "Atlas",
    type: "claude-code",
    domain: "backend",
    capabilities: ["typescript", "sqlite"],
    status: "working",
    currentTaskId: "t-visual-1",
    apiKeyHash: "hash-visual-1",
    rateLimitPerMinute: 60,
    createdAt: "2026-05-10T09:00:00.000Z",
    lastHeartbeat: "2026-06-15T11:59:00.000Z",
    metadata: {},
  },
  {
    id: "ag-visual-2",
    name: "Juniper",
    type: "codex",
    domain: "frontend",
    capabilities: ["react"],
    status: "idle",
    currentTaskId: null,
    apiKeyHash: "hash-visual-2",
    rateLimitPerMinute: 60,
    createdAt: "2026-05-11T09:00:00.000Z",
    lastHeartbeat: "2026-06-15T11:58:00.000Z",
    metadata: {},
  },
];

function makeProgress(overrides: Partial<MissionWithProgress["progress"]> = {}) {
  return {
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
    ...overrides,
  };
}

function makeMission(overrides: Partial<MissionWithProgress> & Pick<MissionWithProgress, "id" | "columnId" | "title" | "displayOrder">): MissionWithProgress {
  return {
    habitatId: HABITAT_ID,
    description: "Synthetic mission for deterministic board checks.",
    acceptanceCriteria: "",
    priority: "medium",
    labels: [],
    status: "not_started",
    dependsOn: [],
    blocks: [],
    dueAt: null,
    slaMinutes: null,
    slaDeadlineAt: null,
    createdBy: "visual-fixture",
    createdAt: "2026-06-01T09:00:00.000Z",
    updatedAt: "2026-06-10T09:00:00.000Z",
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
    progress: makeProgress(),
    ...overrides,
  };
}

export function makeBoardMissions(): MissionWithProgress[] {
  const missions: MissionWithProgress[] = [];

  for (let index = 1; index <= 12; index++) {
    const suffix = String(index).padStart(2, "0");
    missions.push(
      makeMission({
        id: `m-backlog-${suffix}`,
        columnId: "col-backlog",
        title:
          index === 1
            ? "Extremely long mission title that must truncate cleanly inside the board card without overflowing its column width or losing the trailing ellipsis affordance"
            : `Backlog mission ${suffix}`,
        description:
          index === 1
            ? "A deliberately long synthetic description used to exercise truncation and card geometry."
            : "Synthetic backlog item.",
        priority: index === 1 ? "critical" : index % 3 === 0 ? "high" : index % 2 === 0 ? "low" : "medium",
        labels: index === 1 ? ["visual", "regression", "board", "extra"] : ["backlog"],
        status: index === 1 ? "in_progress" : "not_started",
        displayOrder: index,
        dependsOn: index === 1 ? ["m-progress-01"] : [],
        dueAt: index === 1 ? "2026-06-18T12:00:00.000Z" : null,
        sprintId: index === 1 ? "sprint-visual-1" : null,
        releaseGateType: index === 1 ? "minor" : null,
        releaseGateVersion: index === 1 ? "v0.52.0" : null,
        releaseDeadlineType: index === 1 ? "patch" : null,
        releaseDeadlineVersion: index === 1 ? "v0.51.1" : null,
        progress:
          index === 1
            ? makeProgress({ total: 4, done: 1, inProgress: 1, percentage: 25 })
            : makeProgress(),
        version: 1,
      }),
    );
  }

  missions.push(
    makeMission({
      id: "m-progress-01",
      columnId: "col-progress",
      title: "Ship board controls",
      description: "Visible card in the In Progress column.",
      priority: "high",
      labels: ["board"],
      status: "in_progress",
      displayOrder: 1,
      progress: makeProgress({ total: 3, inProgress: 1, done: 1, percentage: 33 }),
      version: 5,
    }),
    makeMission({
      id: "m-progress-02",
      columnId: "col-progress",
      title: "Tune mission detail",
      priority: "medium",
      labels: ["detail"],
      status: "not_started",
      displayOrder: 2,
      version: 2,
    }),
    makeMission({
      id: "m-review-01",
      columnId: "col-review",
      title: "Review keyboard traps",
      priority: "medium",
      status: "review",
      displayOrder: 1,
      progress: makeProgress({ total: 2, submitted: 1, done: 1, percentage: 50 }),
      version: 3,
    }),
    makeMission({
      id: "m-done-01",
      columnId: "col-done",
      title: "Baseline dark theme",
      priority: "low",
      status: "done",
      displayOrder: 1,
      completedAt: "2026-06-12T12:00:00.000Z",
      progress: makeProgress({ total: 1, done: 1, percentage: 100 }),
      version: 7,
    }),
  );

  return missions;
}

export const ARCHIVED_MISSIONS: MissionWithProgress[] = [
  makeMission({
    id: "m-archived-01",
    columnId: "col-done",
    title: "Archived visual probe",
    status: "done",
    displayOrder: 1,
    isArchived: true,
    completedAt: "2026-05-20T12:00:00.000Z",
    version: 4,
  }),
];

export function makeTask(overrides: Partial<Task> & Pick<Task, "id" | "title" | "status">): Task {
  return {
    missionId: MISSION_ID,
    description: "",
    priority: "medium",
    assignedAgentId: null,
    delegatedToAgentId: null,
    requiredDomain: null,
    requiredCapabilities: [],
    claimedAt: null,
    startedAt: null,
    submittedAt: null,
    completedAt: null,
    rejectedCount: 0,
    rejectionReason: null,
    result: null,
    artifacts: [],
    order: 1,
    createdBy: "visual-fixture",
    createdAt: "2026-06-01T09:00:00.000Z",
    updatedAt: "2026-06-14T10:00:00.000Z",
    lastActivityAt: "2026-06-15T11:30:00.000Z",
    version: 1,
    estimatedMinutes: 45,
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

export const TASKS: Task[] = [
  makeTask({
    id: TASK_ID,
    title: "Implement deterministic visual controls",
    description:
      "Capture **stable** screenshots and pair them with computed style, focus, and layout assertions.\n\n- Fixed data\n- Fixed clock\n- Loaded fonts",
    priority: "high",
    assignedAgentId: "ag-visual-1",
    requiredDomain: "backend",
    requiredCapabilities: ["typescript", "playwright"],
    status: "in_progress",
    order: 1,
    estimatedMinutes: 90,
    actualMinutes: 30,
    version: 2,
  }),
  makeTask({
    id: "t-visual-2",
    title: "Review dialog stacking",
    priority: "medium",
    status: "submitted",
    order: 2,
    version: 3,
  }),
  makeTask({
    id: "t-visual-3",
    title: "Verify theme tokens",
    priority: "low",
    status: "approved",
    completedAt: "2026-06-14T09:00:00.000Z",
    order: 3,
    version: 4,
  }),
  makeTask({
    id: "t-visual-4",
    title: "Patch truncated card title",
    priority: "critical",
    status: "rejected",
    rejectedCount: 1,
    rejectionReason: "Please add the ellipsis assertion before re-submitting.",
    order: 4,
    version: 5,
  }),
];

export const MISSION: MissionWithProgress = {
  ...makeMission({
    id: MISSION_ID,
    columnId: "col-progress",
    title: "Visual regression coverage on Tailwind 3",
    description:
      "Pin **today's** appearance with deterministic screenshots and computed-style checks.\n\n- Board\n- Mission detail\n- Wiki",
    priority: "high",
    labels: ["visual", "regression"],
    status: "in_progress",
    displayOrder: 1,
    dependsOn: ["m-backlog-01"],
    blocks: ["m-review-01"],
    dueAt: "2026-06-18T12:00:00.000Z",
    sprintId: "sprint-visual-1",
    progress: makeProgress({
      total: 4,
      pending: 0,
      claimed: 0,
      inProgress: 1,
      submitted: 1,
      approved: 1,
      done: 0,
      failed: 0,
      rejected: 1,
      percentage: 50,
    }),
    version: 5,
  }),
  createdAt: "2026-06-01T09:00:00.000Z",
  updatedAt: "2026-06-14T12:00:00.000Z",
};

export const MISSION_EVENTS: MissionEvent[] = [
  {
    id: "me-visual-1",
    missionId: MISSION_ID,
    actorType: "human",
    actorId: "user-visual-1",
    action: "updated",
    fromColumnId: null,
    toColumnId: null,
    fromStatus: null,
    toStatus: null,
    metadata: {},
    timestamp: "2026-06-14T12:00:00.000Z",
  },
];

export const SUBTASKS: Subtask[] = [
  {
    id: "sub-1",
    taskId: TASK_ID,
    title: "Capture desktop baselines",
    completed: true,
    order: 1,
    assigneeId: "ag-visual-1",
    createdAt: "2026-06-10T09:00:00.000Z",
    updatedAt: "2026-06-11T09:00:00.000Z",
  },
  {
    id: "sub-2",
    taskId: TASK_ID,
    title: "Capture mobile baselines",
    completed: false,
    order: 2,
    assigneeId: "ag-visual-1",
    createdAt: "2026-06-10T09:05:00.000Z",
    updatedAt: "2026-06-11T09:05:00.000Z",
  },
];

export const TASK_EVENTS: TaskEvent[] = [
  {
    id: "te-visual-1",
    taskId: TASK_ID,
    actorType: "agent",
    actorId: "ag-visual-1",
    action: "claimed",
    fromColumnId: null,
    toColumnId: null,
    fromStatus: "pending",
    toStatus: "claimed",
    metadata: {},
    timestamp: "2026-06-14T10:00:00.000Z",
  },
];

export function makeTaskDetails(): TaskDetailsData {
  return {
    task: TASKS[0],
    mission: {
      id: MISSION_ID,
      title: MISSION.title,
      description: MISSION.description,
      acceptanceCriteria: MISSION.acceptanceCriteria,
      priority: MISSION.priority,
      status: MISSION.status,
      dueAt: MISSION.dueAt,
      slaMinutes: MISSION.slaMinutes,
    },
    siblingTasks: TASKS.filter((task) => task.id !== TASK_ID).map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      result: task.result,
    })),
    subtasks: SUBTASKS,
    pullRequests: [],
    pipelineEvents: [],
    events: TASK_EVENTS,
    comments: [],
    totalComments: 0,
    attachments: [],
    watchers: [],
    isWatching: false,
    dependencies: [],
    crossHabitatDependsOn: [],
    blockedBy: [],
    blocking: [],
    habitatContext: {
      name: HABITAT.name,
      columns: COLUMNS.map((column) => ({
        name: column.name,
        missionCount: column.name === "Backlog" ? 12 : 1,
      })),
    },
    canEditMetadata: true,
    metadataEditIdentity: "identity-t-visual-1",
  };
}

export const DASHBOARD_THROUGHPUT = [
  { date: "2026-06-09", count: 2 },
  { date: "2026-06-10", count: 4 },
  { date: "2026-06-11", count: 3 },
  { date: "2026-06-12", count: 6 },
  { date: "2026-06-13", count: 5 },
  { date: "2026-06-14", count: 7 },
];

export const DASHBOARD_PRIORITY = { critical: 2, high: 5, medium: 8, low: 3 };
export const DASHBOARD_STATUS = {
  pending: 4,
  claimed: 2,
  in_progress: 5,
  submitted: 3,
  done: 4,
};

export const DASHBOARD_STATS: DashboardStats = {
  throughput: DASHBOARD_THROUGHPUT,
  cycleTime: [
    { date: "2026-06-09", avgMinutes: 120, medianMinutes: 100 },
    { date: "2026-06-14", avgMinutes: 96, medianMinutes: 88 },
  ],
  rejectionRate: [],
  agentLeaderboard: [],
  unresolvedReviewDecisions: 0,
  taskByPriority: DASHBOARD_PRIORITY,
  taskByStatus: DASHBOARD_STATUS,
  wipHealth: [
    {
      columnId: "col-backlog",
      columnName: "Backlog",
      habitatId: HABITAT_ID,
      habitatName: HABITAT.name,
      current: 12,
      limit: null,
      health: "ok",
    },
    {
      columnId: "col-progress",
      columnName: "In Progress",
      habitatId: HABITAT_ID,
      habitatName: HABITAT.name,
      current: 2,
      limit: 3,
      health: "ok",
    },
    {
      columnId: "col-review",
      columnName: "Review",
      habitatId: HABITAT_ID,
      habitatName: HABITAT.name,
      current: 2,
      limit: 2,
      health: "exceeded",
    },
  ],
  webhookStats: { total: 10, success: 10, failed: 0, pending: 0, successRate: 1 },
  summary: {
    totalTasksCompleted: 27,
    totalTasksInProgress: 5,
    averageCycleTimeMinutes: 96,
    overallRejectionRate: 0.08,
    activeAgents: 2,
  },
};

export const WORKFLOW_TASKS: Task[] = [
  makeTask({ id: "t-wf-1", title: "Prepare design tokens", status: "done", order: 1 }),
  makeTask({ id: "t-wf-2", title: "Port component classes", status: "submitted", order: 2 }),
  makeTask({ id: "t-wf-3", title: "Verify production build", status: "pending", order: 3 }),
];

export const WORKFLOW_RESPONSE = {
  workflow: {
    id: "wf-visual-1",
    missionId: MISSION_ID,
    habitatId: HABITAT_ID,
    status: "active",
    version: 1,
    failureHandler: null,
    joinSpecs: null,
    createdAt: "2026-06-01T09:00:00.000Z",
  },
  gates: [
    {
      id: "gate-visual-1",
      workflowId: "wf-visual-1",
      upstreamTaskId: "t-wf-1",
      downstreamTaskId: "t-wf-2",
      gateType: "on_complete",
      satisfied: true,
      satisfiedAt: "2026-06-13T10:00:00.000Z",
      satisfiedByEventId: "event-1",
      matchConfig: null,
      condition: null,
      recoveryTaskId: null,
      recoveryDepth: null,
    },
    {
      id: "gate-visual-2",
      workflowId: "wf-visual-1",
      upstreamTaskId: "t-wf-2",
      downstreamTaskId: "t-wf-3",
      gateType: "on_manual",
      satisfied: false,
      satisfiedAt: null,
      satisfiedByEventId: null,
      matchConfig: null,
      condition: null,
      recoveryTaskId: null,
      recoveryDepth: null,
    },
    {
      id: "gate-visual-3",
      workflowId: "wf-visual-1",
      upstreamTaskId: "t-wf-1",
      downstreamTaskId: "t-wf-3",
      gateType: "on_approve",
      satisfied: false,
      satisfiedAt: null,
      satisfiedByEventId: null,
      matchConfig: null,
      condition: null,
      recoveryTaskId: null,
      recoveryDepth: null,
    },
  ],
};

export const WIKI_CONTENT = `# Visual baseline notes

## Typography and rhythm

The wiki viewer renders **bold** copy, *emphasis*, \`inline code\`, and structured blocks.

- First bullet with a [runbook link](https://example.test/runbook)
- Second bullet with \`inline code\`
- Third bullet for spacing

1. Ordered step one
2. Ordered step two
3. Ordered step three

> Quoted context stays readable in both themes.

\`\`\`ts
export function answer(): number {
  return 42;
}
\`\`\`

### Small heading

Closing paragraph with a link to [Mission detail](https://example.test/mission).`;

export const WIKI_PAGE: WikiPageWithLinks = {
  id: "wiki-visual-1",
  habitatId: HABITAT_ID,
  parentId: null,
  slug: "visual-baseline-notes",
  title: "Visual baseline notes",
  content: WIKI_CONTENT,
  status: "published",
  tags: ["visual", "regression"],
  currentVersionNumber: 3,
  createdBy: "user-visual-1",
  lastUpdatedBy: "user-visual-1",
  lastUpdatedAt: "2026-06-14T10:00:00.000Z",
  createdAt: "2026-06-01T09:00:00.000Z",
  updatedAt: "2026-06-14T10:00:00.000Z",
  links: [
    {
      id: "link-visual-1",
      pageId: "wiki-visual-1",
      targetType: "mission",
      targetId: MISSION_ID,
      linkNote: "Source mission",
      createdBy: "user-visual-1",
      createdAt: "2026-06-14T10:00:00.000Z",
      dangling: false,
    },
  ],
};

export const RICH_TEXT_CONTENT = `<h1>Draft heading</h1><p>Some <strong>bold</strong> text with an <a href="https://example.test/rte">existing link</a>.</p><ul><li><p>Bullet one</p></li><li><p>Bullet two</p></li></ul><pre><code>const answer = 42;</code></pre>`;

export const NOTIFICATION_PREFS = {
  taskAssigned: true,
  taskSubmitted: true,
  taskApproved: true,
  taskRejected: true,
  taskOverdue: true,
  taskMentioned: true,
  taskWatching: false,
  taskReviewAssigned: true,
  taskPriorityChanged: false,
  email: true,
  slack: false,
};
