import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, within, act } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { queryKeys } from "../lib/queryKeys.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MissionDetailPage } from "./MissionDetailPage.js";
import { ApiError } from "../api/transport.js";
import type { MissionWithProgress, Task, MissionEvent } from "../types/index.js";

function makeMission(
  overrides: Partial<MissionWithProgress> & { id: string },
): MissionWithProgress {
  return {
    habitatId: "habitat-1",
    columnId: "col-1",
    title: "Test Feature",
    description: "A test feature description",
    acceptanceCriteria: "",
    priority: "high",
    labels: ["frontend", "urgent"],
    status: "in_progress",
    displayOrder: 0,
    dependsOn: [],
    blocks: [],
    dueAt: null,
    slaMinutes: null,
    slaDeadlineAt: null,
    createdBy: "user-1",
    createdAt: new Date(Date.now() - 3600_000).toISOString(),
    updatedAt: new Date().toISOString(),
    version: 1,
    isArchived: false,
    sprintId: null,
    actualMinutes: null,
    plannedMinutes: null,
    planningAccuracy: null,
    completedAt: null,
    progress: {
      total: 4,
      pending: 1,
      claimed: 0,
      inProgress: 1,
      submitted: 1,
      approved: 0,
      done: 1,
      failed: 0,
      rejected: 0,
      percentage: 0,
    },
    ...overrides,
    releaseGateType: overrides.releaseGateType ?? null,
    releaseGateVersion: overrides.releaseGateVersion ?? null,
    releaseDeadlineType: overrides.releaseDeadlineType ?? null,
    releaseDeadlineVersion: overrides.releaseDeadlineVersion ?? null,
  };
}

function makeTask(overrides: Partial<Task> & { id: string; missionId: string }): Task {
  return {
    title: "Test Task",
    description: "",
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
    createdBy: "user-1",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastActivityAt: null,
    version: 1,
    estimatedMinutes: null,
    actualMinutes: null,
    cycleTimeMinutes: null,
    leadTimeMinutes: null,
    estimationAccuracy: null,
    retryPolicy: null,
    retryCount: 0,
    nextRetryAt: null,
    labels: [],
    ...overrides,
  } as Task;
}

function makeEvent(
  overrides: Partial<MissionEvent> & { id: string; missionId: string },
): MissionEvent {
  return {
    actorType: "system",
    actorId: "user-1",
    action: "created",
    fromColumnId: null,
    toColumnId: null,
    fromStatus: null,
    toStatus: null,
    metadata: {},
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

const { mockFeatureDetails, mockOpenModal, mockCommentsList, mockCommentsCreate, mockMissionLinks } = vi.hoisted(() => ({
  mockFeatureDetails: vi.fn(),
  mockOpenModal: vi.fn(),
  mockCommentsList: vi.fn(),
  mockCommentsCreate: vi.fn(),
  mockMissionLinks: vi.fn(),
}));

const { mockListTemplates, mockRecordUsage, mockListAgents, mockPublishTask, mockGetTaskCreationAttempt, mockRetryAssignment } = vi.hoisted(() => ({
  mockListTemplates: vi.fn(),
  mockRecordUsage: vi.fn(),
  mockListAgents: vi.fn(),
  mockPublishTask: vi.fn(),
  mockGetTaskCreationAttempt: vi.fn(),
  mockRetryAssignment: vi.fn(),
}));

// Keep the real parser so the form's outcome/refusal handling runs for real.
vi.mock("../api/domains/taskPublications.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/domains/taskPublications.js")>();
  return {
    ...actual,
    taskPublicationsApi: {
      ...actual.taskPublicationsApi,
      publishTask: (...args: any[]) => mockPublishTask(...args),
      getTaskCreationAttempt: (...args: any[]) => mockGetTaskCreationAttempt(...args),
      retryAssignment: (...args: any[]) => mockRetryAssignment(...args),
    },
  };
});

vi.mock("../lib/toast.js", () => ({
  notify: { success: vi.fn(), error: vi.fn() },
}));

// RichTextViewer/isHtmlContent stay real for the sanitized-criteria tests; only the editor is stubbed.
vi.mock("../components/ui/RichTextEditor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../components/ui/RichTextEditor.js")>();
  return {
    ...actual,
    RichTextEditor: ({ placeholder }: { placeholder?: string }) => (
      <textarea placeholder={placeholder} data-testid="rich-text-editor" />
    ),
  };
});

vi.mock("../api/index.js", () => ({
  api: {
    missions: {
      details: (...args: any[]) => mockFeatureDetails(...args),
    },
    comments: {
      list: (...args: any[]) => mockCommentsList(...args),
      create: (...args: any[]) => mockCommentsCreate(...args),
    },
    featureComments: {
      list: vi.fn().mockResolvedValue({ comments: [], total: 0 }),
    },
    integrations: {
      listMissionLinks: (...args: any[]) => mockMissionLinks(...args),
    },
    pulse: {
      digest: vi.fn().mockResolvedValue({ pulses: [], total: 0 }),
    },
    templates: {
      list: (...args: any[]) => mockListTemplates(...args),
      recordUsage: (...args: any[]) => mockRecordUsage(...args),
    },
    agents: {
      list: (...args: any[]) => mockListAgents(...args),
    },
  },
}));

vi.mock("../store/modalStore.js", () => ({
  useModalStore: (selector: any) => selector({ openModal: mockOpenModal }),
}));

vi.mock("../store/habitatStore.js", () => ({
  useHabitatStore: (selector: any) => selector({ agents: [] }),
}));

vi.mock("../components/habitat/MissionCommunicationBoard.js", () => ({
  MissionCommunicationBoard: () => <div data-testid="mission-communication-board" />,
}));

vi.mock("../components/ui/Button.js", () => ({
  Button: ({ children, onClick, ...props }: any) => (
    <button onClick={onClick} {...props}>
      {children}
    </button>
  ),
}));

vi.mock("../components/ui/Badge.js", () => ({
  Badge: ({ children, variant }: any) => (
    <span data-testid="badge" data-variant={variant}>
      {children}
    </span>
  ),
}));

vi.mock("lucide-react", () => ({
  ArrowLeft: () => <span data-testid="icon-arrow-left">←</span>,
  Loader2: ({ className }: any) => (
    <span data-testid="icon-loader" className={className}>
      ⟳
    </span>
  ),
  AlertCircle: () => <span data-testid="icon-alert">!</span>,
  Clock: () => <span data-testid="icon-clock">◷</span>,
  Tag: () => <span data-testid="icon-tag">🏷</span>,
  Calendar: () => <span data-testid="icon-calendar">📅</span>,
  BarChart3: () => <span data-testid="icon-chart">📊</span>,
  CheckCircle2: () => <span data-testid="icon-check">✓</span>,
  XCircle: () => <span data-testid="icon-x">✗</span>,
  Circle: () => <span data-testid="icon-circle">○</span>,
  Timer: () => <span data-testid="icon-timer">⏱</span>,
  Send: () => <span data-testid="icon-send">→</span>,
  Code: () => <span data-testid="icon-code">&lt;/&gt;</span>,
  FileCode: () => <span data-testid="icon-file-code">📄</span>,
  Bot: () => <span data-testid="icon-bot">🤖</span>,
  CheckCircle: () => <span data-testid="icon-check-circle">✓</span>,
  AlertTriangle: () => <span data-testid="icon-alert-triangle">⚠</span>,
  Info: () => <span data-testid="icon-info">ℹ</span>,
  Settings: () => <span data-testid="icon-settings">⚙</span>,
  ArrowRight: () => <span data-testid="icon-arrow-right">→</span>,
  Radio: () => <span data-testid="icon-radio">📻</span>,
  Activity: () => <span data-testid="icon-activity">📈</span>,
  ListTodo: () => <span data-testid="icon-list-todo">☑</span>,
  MessageSquare: () => <span data-testid="icon-message-square">💬</span>,
  Search: () => <span data-testid="icon-search">🔍</span>,
  ShieldAlert: () => <span data-testid="icon-shield-alert">🛡</span>,
  Handshake: () => <span data-testid="icon-handshake">🤝</span>,
  TriangleAlert: () => <span data-testid="icon-triangle-alert">⚠</span>,
  HelpCircle: () => <span data-testid="icon-help-circle">❓</span>,
  MessageCircle: () => <span data-testid="icon-message-circle">🗨</span>,
  Command: () => <span data-testid="icon-command">⌘</span>,
  ArrowRightLeft: () => <span data-testid="icon-arrow-right-left">↔</span>,
  ExternalLink: () => <span data-testid="icon-external-link">🔗</span>,
  Plus: () => <span data-testid="icon-plus">+</span>,
  ChevronDown: () => <span data-testid="icon-chevron-down">▼</span>,
  ChevronRight: () => <span data-testid="icon-chevron-right">▶</span>,
  X: () => <span data-testid="icon-x-close">✕</span>,
  Eye: () => <span data-testid="icon-eye">👁</span>,
  EyeOff: () => <span data-testid="icon-eye-off">🚫</span>,
  Shield: () => <span data-testid="icon-shield">🛡</span>,
  ThumbsUp: () => <span data-testid="icon-thumbs-up">👍</span>,
  Reply: () => <span data-testid="icon-reply">↩</span>,
  User: () => <span data-testid="icon-user">👤</span>,
  Pencil: () => <span data-testid="icon-pencil">✏</span>,
  Trash2: () => <span data-testid="icon-trash2">🗑</span>,
  Lightbulb: () => <span data-testid="icon-lightbulb">💡</span>,
  GitBranch: () => <span data-testid="icon-git-branch">⎇</span>,
  ScanLine: () => <span data-testid="icon-scan-line">📡</span>,
}));

function renderWithProviders(
  initialPath = "/missions/feat-123",
  options: { queryClient?: QueryClient } = {},
) {
  const qc =
    options.queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/missions/:id" element={<MissionDetailPage />} />
          <Route path="/habitats/:habitatId" element={<div>Board Page</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("MissionDetailPage", () => {
  beforeEach(() => {
    // Date-only pin: a fake clock advancing with real time adds ~20 ms per timer step.
    vi.setSystemTime(new Date("2024-06-15T14:30:00Z"));
    mockCommentsList.mockResolvedValue({ comments: [], total: 0 });
    mockMissionLinks.mockResolvedValue({ externalLinks: [] });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    mockFeatureDetails.mockReset();
    mockOpenModal.mockReset();
    mockCommentsList.mockReset();
    mockCommentsCreate.mockReset();
    mockMissionLinks.mockReset();
  });

  it("shows loading skeleton while fetching", async () => {
    mockFeatureDetails.mockReturnValue(new Promise(() => {}));

    const { container } = renderWithProviders();

    expect(container.querySelector(".animate-pulse")).toBeTruthy();
  });

  it("fetches feature details on mount with correct id", async () => {
    const feature = makeMission({ id: "feat-123" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders("/missions/feat-123");

    await waitFor(() => {
      expect(mockFeatureDetails).toHaveBeenCalledWith("feat-123", expect.any(AbortSignal));
    });
  });

  it("renders 3-panel grid layout", async () => {
    const feature = makeMission({ id: "feat-123" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    const { container } = renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("Test Feature")).toBeTruthy();
    });

    const asideElements = container.querySelectorAll("aside");
    expect(asideElements.length).toBe(2);
  });

  it("renders pipeline context sidebar with task list", async () => {
    const feature = makeMission({ id: "feat-123" });
    const tasks = [
      makeTask({
        id: "task-1",
        missionId: "feat-123",
        status: "in_progress",
        title: "Active Task",
      }),
      makeTask({ id: "task-2", missionId: "feat-123", status: "done", title: "Done Task" }),
    ];
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks,
      events: [],
      progress: { completed: 1, total: 2, percentage: 50, byStatus: { in_progress: 1, done: 1 } },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("Pipeline Context")).toBeTruthy();
      expect(screen.getAllByText("Active Task").length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText("Done Task").length).toBeGreaterThanOrEqual(1);
    });
  });

  it("renders risk analysis sidebar with projected impact", async () => {
    const feature = makeMission({ id: "feat-123" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("Risk Analysis")).toBeTruthy();
      expect(screen.getByText("Projected Impact")).toBeTruthy();
    });
  });

  it("renders code review section", async () => {
    const feature = makeMission({ id: "feat-123" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("Code Review")).toBeTruthy();
    });
  });

  it("renders agent reasoning trace section", async () => {
    const feature = makeMission({ id: "feat-123" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("Agent Reasoning Trace")).toBeTruthy();
    });
  });

  it("renders no Task comment composer and points to Communication instead", async () => {
    const feature = makeMission({ id: "feat-123" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [
        makeTask({ id: "task-1", missionId: "feat-123", title: "First Task" }),
        makeTask({ id: "task-2", missionId: "feat-123", title: "Second Task" }),
      ],
      events: [],
      progress: { completed: 0, total: 2, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("Test Feature")).toBeTruthy();
    });
    // The Task comment read surfaces stay; the unsupported write control does not.
    expect(screen.getByText("Code Review")).toBeTruthy();
    expect(screen.getByText("Agent Reasoning Trace")).toBeTruthy();
    expect(mockCommentsList.mock.calls.map(([taskId]) => taskId)).toEqual(["task-1", "task-2"]);
    expect(screen.queryByPlaceholderText("Add a review comment...")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText(/use the Communication tab/)).toBeTruthy();
    expect(mockCommentsCreate).not.toHaveBeenCalled();
  });


  it("renders feature header with title and status", async () => {
    const feature = makeMission({
      id: "feat-123",
      title: "My Feature",
      status: "in_progress",
      priority: "high",
    });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      const heading = within(screen.getByRole("heading", { level: 1, name: /My Feature/ }));
      expect(heading.getByText("My Feature")).toBeTruthy();
      expect(heading.getByText("In Progress").getAttribute("data-variant")).toBe("in_progress");
    });
  });

  it("renders feature description", async () => {
    const feature = makeMission({
      id: "feat-123",
      description: "Detailed description of the feature",
    });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("Detailed description of the feature")).toBeTruthy();
    });
  });

  it("renders labels when present", async () => {
    const feature = makeMission({
      id: "feat-123",
      labels: ["frontend", "bug"],
    });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("frontend")).toBeTruthy();
      expect(screen.getByText("bug")).toBeTruthy();
    });
  });

  it("renders metrics with completion percentage", async () => {
    const feature = makeMission({ id: "feat-123" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 3, total: 4, percentage: 75, byStatus: { done: 3, pending: 1 } },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("75%")).toBeTruthy();
      expect(screen.getByText("3 / 4 tasks")).toBeTruthy();
    });
  });

  it("renders metrics showing blocked dependencies", async () => {
    const feature = makeMission({ id: "feat-123" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 1, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: ["feat-999"], blocks: ["feat-888"] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("1 blocked")).toBeTruthy();
    });
  });

  it("renders Task cards in their four Kanban columns", async () => {
    const feature = makeMission({ id: "feat-123" });
    const tasks = [
      makeTask({ id: "task-1", missionId: "feat-123", status: "pending", title: "Pending Task" }),
      makeTask({
        id: "task-2",
        missionId: "feat-123",
        status: "in_progress",
        title: "Active Task",
      }),
      makeTask({ id: "task-3", missionId: "feat-123", status: "submitted", title: "Review Task" }),
      makeTask({ id: "task-4", missionId: "feat-123", status: "done", title: "Done Task" }),
    ];
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks,
      events: [],
      progress: {
        completed: 1,
        total: 4,
        percentage: 25,
        byStatus: { pending: 1, in_progress: 1, submitted: 1, done: 1 },
      },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    const kanbanTitle = await screen.findByText("Task Kanban");
    const columns = Array.from(kanbanTitle.parentElement?.nextElementSibling?.children ?? []);
    expect(columns).toHaveLength(4);

    const expectedColumns = [
      ["Pending", "Pending Task"],
      ["In Progress", "Active Task"],
      ["Review", "Review Task"],
      ["Done", "Done Task"],
    ];
    expectedColumns.forEach(([label, title], index) => {
      const column = columns[index] as HTMLElement;
      expect(within(column.firstElementChild as HTMLElement).getByText(label)).toBeTruthy();
      expect(within(column).getByRole("button", { name: new RegExp(title) })).toBeTruthy();
    });
  });

  it("opens the portable task modal from a feature task click", async () => {
    const feature = makeMission({ id: "feat-123" });
    const tasks = [
      makeTask({
        id: "task-feature-open",
        missionId: "feat-123",
        status: "pending",
        title: "Open From Feature",
      }),
    ];
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks,
      events: [],
      progress: { completed: 0, total: 1, percentage: 0, byStatus: { pending: 1 } },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getAllByText("Open From Feature").length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.click(screen.getAllByText("Open From Feature")[0]);
    expect(mockOpenModal).toHaveBeenCalledWith("task-feature-open");
  });

  it("renders total task count in kanban header", async () => {
    const feature = makeMission({ id: "feat-123" });
    const tasks = [
      makeTask({ id: "task-1", missionId: "feat-123", status: "pending" }),
      makeTask({ id: "task-2", missionId: "feat-123", status: "done" }),
    ];
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks,
      events: [],
      progress: { completed: 1, total: 2, percentage: 50, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("2 tasks")).toBeTruthy();
    });
  });

  it("renders task ID prefix in task cards", async () => {
    const feature = makeMission({ id: "feat-123" });
    const tasks = [
      makeTask({ id: "task-abcd1234", missionId: "feat-123", status: "pending", title: "A Task" }),
    ];
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks,
      events: [],
      progress: { completed: 0, total: 1, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getAllByText("#task").length).toBeGreaterThanOrEqual(1);
    });
  });

  it("renders estimated minutes on tasks that have them", async () => {
    const feature = makeMission({ id: "feat-123" });
    const tasks = [
      makeTask({
        id: "task-1",
        missionId: "feat-123",
        status: "pending",
        title: "Timed Task",
        estimatedMinutes: 30,
      }),
    ];
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks,
      events: [],
      progress: { completed: 0, total: 1, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getAllByText("~30m").length).toBeGreaterThanOrEqual(1);
    });
  });

  it("renders configure gates button in risk sidebar", async () => {
    const feature = makeMission({ id: "feat-123" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("Configure Gates")).toBeTruthy();
    });
  });

  it('shows "No review comments yet" when no comments exist', async () => {
    const feature = makeMission({ id: "feat-123" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("No review comments yet")).toBeTruthy();
    });
  });

  it('shows "No agent reasoning yet" when no agent comments exist', async () => {
    const feature = makeMission({ id: "feat-123" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("No agent reasoning yet")).toBeTruthy();
    });
  });

  it("shows acceptance criteria read-only when present, with no criteria edit control", async () => {
    const feature = makeMission({ id: "feat-123", acceptanceCriteria: "All tests pass" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("Acceptance Criteria")).toBeTruthy();
      expect(screen.getByText(/All tests pass/)).toBeTruthy();
    });
    // The only Edit control is the existing Mission edit; criteria have none.
    expect(screen.getAllByRole("button", { name: /edit/i })).toHaveLength(1);
    expect(screen.queryByText("Mission Context")).toBeNull();
  });

  it("does not crash or show criteria when acceptanceCriteria is null", async () => {
    const feature = makeMission({ id: "feat-123", acceptanceCriteria: null as unknown as string });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("Test Feature")).toBeTruthy();
    });
    expect(screen.queryByText("Acceptance Criteria")).toBeNull();
  });

  it("hides acceptance criteria when empty", async () => {
    const feature = makeMission({ id: "feat-123", acceptanceCriteria: "" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("Test Feature")).toBeTruthy();
    });
    expect(screen.queryByText("Acceptance Criteria")).toBeNull();
  });

  it("renders linked external issues with destination and target", async () => {
    const feature = makeMission({ id: "feat-123" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });
    mockMissionLinks.mockResolvedValue({
      externalLinks: [{
        id: "link-1",
        connectionId: "conn-1",
        habitatId: "habitat-1",
        missionId: "feat-123",
        provider: "github",
        externalId: "42",
        externalKey: "acme/repo#42",
        externalUrl: "https://github.com/acme/repo/issues/42",
        externalStatus: "open",
        externalUpdatedAt: null,
        providerLabels: [],
        lastSyncedAt: null,
        syncStatus: "synced",
        syncWarning: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }],
    });

    renderWithProviders();

    await waitFor(() => {
      expect(mockMissionLinks).toHaveBeenCalledWith("feat-123");
    });
    const link = await screen.findByRole("link", { name: /GitHub acme\/repo#42/ });
    expect(link.getAttribute("href")).toBe("https://github.com/acme/repo/issues/42");
    expect(link.getAttribute("target")).toBe("_blank");
  });

  it("renders stored HTML criteria sanitized: no handlers, scripts, or javascript: hrefs", async () => {
    const feature = makeMission({
      id: "feat-123",
      acceptanceCriteria:
        '<p onclick="alert(1)">Review approved</p><script>alert(2)</script><img src=x onerror="alert(3)"><a href="javascript:alert(4)">bad</a><a href="https://example.com/ok">ok</a><iframe src="https://evil.example"></iframe><object data="x"></object><embed src="x"><form action="https://evil.example"><input></form><svg onload="alert(5)"><circle/></svg>',
    });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    const { container } = renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("Review approved")).toBeTruthy();
    });
    for (const selector of ["script", "iframe", "object", "embed", "form", "svg", "[onerror]", "[onclick]", "[onload]"]) {
      expect(container.querySelector(selector)).toBeNull();
    }
    expect(screen.queryByRole("link", { name: "bad" })).toBeNull();
    const ok = screen.getByRole("link", { name: "ok" });
    expect(ok.getAttribute("href")).toBe("https://example.com/ok");
    expect(container.innerHTML).not.toContain("alert(2)");
  });

  it("still shows criteria text when sanitization leaves bare text", async () => {
    const feature = makeMission({
      id: "feat-123",
      acceptanceCriteria: '<script>alert(1)</script>Only the safe text remains',
    });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    const { container } = renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("Only the safe text remains")).toBeTruthy();
    });
    expect(container.querySelector("script")).toBeNull();
    expect(container.innerHTML).not.toContain("alert(1)");
  });

  it("renders legitimate HTML criteria formatting after sanitization", async () => {
    const feature = makeMission({
      id: "feat-123",
      acceptanceCriteria:
        '<h2>Done when</h2><p><strong>Review approved</strong> and <em>metrics verified</em></p><ul><li>First</li><li>Second</li></ul><p><code>npm test</code></p><p><a href="https://example.com/spec">Spec</a></p>',
    });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Done when" })).toBeTruthy();
      expect(screen.getByText("Review approved").tagName).toBe("STRONG");
      expect(screen.getByText("metrics verified").tagName).toBe("EM");
      expect(screen.getByText("First").tagName).toBe("LI");
      expect(screen.getByText("npm test").tagName).toBe("CODE");
      expect(screen.getByRole("link", { name: "Spec" }).getAttribute("href")).toBe("https://example.com/spec");
    });
  });

  it("renders nothing for external links when none exist", async () => {
    const feature = makeMission({ id: "feat-123" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });
    mockMissionLinks.mockResolvedValue({ externalLinks: [] });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByText("Test Feature")).toBeTruthy();
    });
    expect(screen.queryByRole("link", { name: /GitHub/ })).toBeNull();
  });
});

describe("MissionDetailPage integration", () => {
  beforeEach(() => {
    // Date-only pin: a fake clock advancing with real time adds ~20 ms per timer step.
    vi.setSystemTime(new Date("2024-06-15T14:30:00Z"));
    mockCommentsList.mockResolvedValue({ comments: [], total: 0 });
    mockMissionLinks.mockResolvedValue({ externalLinks: [] });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    mockFeatureDetails.mockReset();
    mockOpenModal.mockReset();
    mockCommentsList.mockReset();
    mockCommentsCreate.mockReset();
    mockMissionLinks.mockReset();
  });

  it("navigates to /missions/:id and shows feature detail", async () => {
    const feature = makeMission({
      id: "feat-456",
      title: "Integration Feature",
      status: "review",
    });
    const tasks = [
      makeTask({
        id: "task-10",
        missionId: "feat-456",
        status: "submitted",
        title: "Integration Task",
      }),
    ];
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks,
      events: [],
      progress: { completed: 0, total: 1, percentage: 0, byStatus: { submitted: 1 } },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders("/missions/feat-456");

    await waitFor(() => {
      expect(screen.getByText("Integration Feature")).toBeTruthy();
      expect(screen.getAllByText("Integration Task").length).toBeGreaterThanOrEqual(1);
    });
  });

  it("renders complete page with all sections", async () => {
    const feature = makeMission({
      id: "feat-789",
      title: "Full Page Feature",
      priority: "critical",
      labels: ["infra"],
    });
    const tasks = [
      makeTask({ id: "task-a", missionId: "feat-789", status: "pending", title: "Setup task" }),
      makeTask({ id: "task-b", missionId: "feat-789", status: "in_progress", title: "Build task" }),
      makeTask({ id: "task-c", missionId: "feat-789", status: "done", title: "Done task" }),
    ];
    const events = [makeEvent({ id: "evt-1", missionId: "feat-789", action: "created" })];
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks,
      events,
      progress: {
        completed: 1,
        total: 3,
        percentage: 33,
        byStatus: { pending: 1, in_progress: 1, done: 1 },
      },
      dependencies: { dependsOn: ["feat-other"], blocks: [] },
    });

    renderWithProviders("/missions/feat-789");

    await waitFor(() => {
      expect(screen.getByText("Full Page Feature")).toBeTruthy();
    });

    expect(screen.getByText("33%")).toBeTruthy();
    expect(screen.getByText("1 / 3 tasks")).toBeTruthy();
    expect(screen.getAllByText("Setup task").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Build task").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Done task").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Pipeline Context")).toBeTruthy();
    expect(screen.getByText("Risk Analysis")).toBeTruthy();
    expect(screen.getByText("Code Review")).toBeTruthy();
    expect(screen.getByText("Agent Reasoning Trace")).toBeTruthy();
    expect(screen.getByRole("button", { name: /communication/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^pulse$/i })).toBeNull();
  });

  it("opens the Communication board from the tab", async () => {
    const feature = makeMission({ id: "feat-123" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /communication/i })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /communication/i }));
    expect(screen.getByTestId("mission-communication-board")).toBeTruthy();
    expect(screen.queryByPlaceholderText("Add a review comment...")).toBeNull();
  });

  it("task click in pipeline sidebar opens TaskDetailModal", async () => {
    const feature = makeMission({ id: "feat-123" });
    const tasks = [
      makeTask({
        id: "task-sidebar",
        missionId: "feat-123",
        status: "pending",
        title: "Sidebar Task",
      }),
    ];
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks,
      events: [],
      progress: { completed: 0, total: 1, percentage: 0, byStatus: { pending: 1 } },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      expect(screen.getAllByText("Sidebar Task").length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.click(screen.getAllByText("Sidebar Task")[0]);
    expect(mockOpenModal).toHaveBeenCalledWith("task-sidebar");
  });

  it("shows 404 error for not found mission", async () => {
    mockFeatureDetails.mockRejectedValue(new Error("Not Found"));

    renderWithProviders("/missions/nonexistent");

    await waitFor(() => {
      expect(screen.getByText("Mission not found")).toBeTruthy();
    });
  });

  it("shows generic error on fetch failure", async () => {
    mockFeatureDetails.mockRejectedValue(new Error("Network error"));

    renderWithProviders("/missions/feat-123");

    await waitFor(() => {
      expect(screen.getByText("Failed to load mission")).toBeTruthy();
    });
  });

  it("renders back to habitat link", async () => {
    const feature = makeMission({ id: "feat-123", habitatId: "habitat-1" });
    mockFeatureDetails.mockResolvedValue({
      mission: feature,
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });

    renderWithProviders();

    await waitFor(() => {
      const backLink = screen.getByText("Back to Habitat").closest("a");
      expect(backLink?.getAttribute("href")).toBe("/habitats/habitat-1");
    });
  });
});

describe("MissionDetailPage Add Task", () => {
  beforeEach(() => {
    vi.useRealTimers();
    mockListTemplates.mockResolvedValue({ templates: [] });
    mockListAgents.mockResolvedValue([]);
    mockRecordUsage.mockResolvedValue(undefined);
    mockFeatureDetails.mockResolvedValue({
      mission: makeMission({ id: "feat-123" }),
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });
    mockCommentsList.mockResolvedValue({ comments: [], total: 0 });
    mockMissionLinks.mockResolvedValue({ externalLinks: [] });
  });

  afterEach(() => {
    cleanup();
    for (const fn of [mockListTemplates, mockRecordUsage, mockListAgents, mockPublishTask, mockGetTaskCreationAttempt, mockRetryAssignment]) {
      fn.mockReset();
    }
  });

  const openForm = async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Add Task" }));
    return screen.findByRole("dialog");
  };

  it("opens the live Create Task form with no Mission picker", async () => {
    const { container } = renderWithProviders();
    const dialog = await openForm();
    expect(dialog).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Create Task" })).toBeTruthy();
    expect(container.querySelector("#task-mission")).toBeNull();
    expect(screen.queryByText("Choose a Mission")).toBeNull();
    expect(screen.getByRole("button", { name: /Edit/ })).toBeTruthy();
    for (const tab of ["Tasks", "Workflow", "Communication", "Activity"]) {
      expect(screen.getByText(tab)).toBeTruthy();
    }
  });

  it("closes the form on Cancel and sends no publication request", async () => {
    renderWithProviders();
    await openForm();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mockPublishTask).not.toHaveBeenCalled();
  });

  it("publishes one task bound to this Mission, refreshes Mission detail, and closes", async () => {
    mockPublishTask.mockResolvedValue({ outcome: "created", attemptId: "attempt-1", taskId: "task-1" });
    renderWithProviders();
    await waitFor(() => expect(mockFeatureDetails).toHaveBeenCalled());
    const callsBefore = mockFeatureDetails.mock.calls.length;
    await openForm();
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "Mission-scoped task" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    await waitFor(() => {
      expect(mockPublishTask).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(mockPublishTask.mock.calls[0][0]).toBe("feat-123");
    expect(mockPublishTask.mock.calls[0][1]).toMatchObject({ title: "Mission-scoped task" });
    await waitFor(() => expect(mockFeatureDetails.mock.calls.length).toBeGreaterThan(callsBefore));
  });

  it("hides Add Task for an archived Mission", async () => {
    // Positive control first: an unarchived Mission shows the action, so the
    // archived absence below cannot pass vacuously (RED on base).
    const { unmount } = renderWithProviders();
    expect(await screen.findByRole("button", { name: "Add Task" })).toBeTruthy();
    unmount();

    mockFeatureDetails.mockResolvedValue({
      mission: makeMission({ id: "feat-123", isArchived: true }),
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });
    renderWithProviders();
    await waitFor(() => expect(screen.getByText("Test Feature")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Add Task" })).toBeNull();
    expect(screen.getByRole("button", { name: /Edit/ })).toBeTruthy();
    expect(mockPublishTask).not.toHaveBeenCalled();
  });

  it("surfaces the server refusal message and stays on the Mission page", async () => {
    mockPublishTask.mockRejectedValue(
      new ApiError("Mission is archived and cannot accept tasks", 403, {
        code: "FORBIDDEN",
        error: "Mission is archived and cannot accept tasks",
      }),
    );
    renderWithProviders();
    await openForm();
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "Refused task" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    expect(await screen.findByText("Mission is archived and cannot accept tasks")).toBeTruthy();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.queryByText("Board Page")).toBeNull();
    expect(mockPublishTask).toHaveBeenCalledTimes(1);
  });

  it("keeps the create form unmounted until Add Task is clicked", async () => {
    renderWithProviders();
    await waitFor(() => expect(screen.getByText("Test Feature")).toBeTruthy());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mockListTemplates).not.toHaveBeenCalled();
    const dialog = await openForm();
    expect(dialog).toBeTruthy();
    await waitFor(() => expect(mockListTemplates).toHaveBeenCalled());
  });

  it.each(["done", "failed"] as const)(
    "hides Add Task for a non-archived %s Mission",
    async (status) => {
      // Positive control: button shows on an in-progress Mission, so the
      // terminal absence below cannot pass vacuously (RED on base).
      const { unmount } = renderWithProviders();
      expect(await screen.findByRole("button", { name: "Add Task" })).toBeTruthy();
      unmount();

      mockFeatureDetails.mockResolvedValue({
        mission: makeMission({ id: "feat-123", status, isArchived: false }),
        tasks: [],
        events: [],
        progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
        dependencies: { dependsOn: [], blocks: [] },
      });
      renderWithProviders();
      await waitFor(() => expect(screen.getByText("Test Feature")).toBeTruthy());
      expect(screen.queryByRole("button", { name: "Add Task" })).toBeNull();
      // Edit button accessible name carries the pencil icon glyph.
      expect(screen.getByRole("button", { name: /Edit/ })).toBeTruthy();
      expect(mockPublishTask).not.toHaveBeenCalled();
    },
  );

  it("closes the open form when the route Mission id changes", async () => {
    function RouteJump() {
      const nav = useNavigate();
      return <button onClick={() => nav("/missions/feat-456")}>jump</button>;
    }
    mockFeatureDetails.mockImplementation((mid: string) =>
      Promise.resolve({
        mission: makeMission({ id: mid }),
        tasks: [],
        events: [],
        progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
        dependencies: { dependsOn: [], blocks: [] },
      }),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={["/missions/feat-123"]}>
          <Routes>
            <Route
              path="/missions/:id"
              element={
                <>
                  <RouteJump />
                  <MissionDetailPage />
                </>
              }
            />
            <Route path="/habitats/:habitatId" element={<div>Board Page</div>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await openForm();
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "jump" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mockPublishTask).not.toHaveBeenCalled();
    await waitFor(() => expect(mockFeatureDetails).toHaveBeenCalledWith("feat-456", expect.any(AbortSignal)));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("unmounts the open form when the Mission becomes archived", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderWithProviders("/missions/feat-123", { queryClient: qc });
    await openForm();
    expect(screen.getByRole("dialog")).toBeTruthy();

    mockFeatureDetails.mockResolvedValue({
      mission: makeMission({ id: "feat-123", isArchived: true }),
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });
    await qc.invalidateQueries({ queryKey: queryKeys.missions.details("feat-123") });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mockPublishTask).not.toHaveBeenCalled();
  });

  it("keeps a locked draft attemptKey and title across Close for now and reopen, retrying with the same key", async () => {
    mockPublishTask
      .mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValueOnce({ outcome: "created", attemptId: "attempt-1", taskId: "task-1" });
    renderWithProviders();
    await openForm();
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "Keep my draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));

    const closeForNowBtn = await screen.findByRole("button", { name: "Close for now" });
    fireEvent.click(closeForNowBtn);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mockPublishTask).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Add Task" }));
    await screen.findByRole("dialog");
    expect((screen.getByPlaceholderText("Task title") as HTMLInputElement).value).toBe("Keep my draft");
    expect(screen.getByRole("button", { name: "Retry publication" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Retry publication" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mockPublishTask).toHaveBeenCalledTimes(2);
    const k0 = mockPublishTask.mock.calls[0][1].attemptKey;
    expect(typeof k0).toBe("string");
    expect(k0.length).toBeGreaterThan(0);
    expect(mockPublishTask.mock.calls[1][1].attemptKey).toBe(k0);
    expect(mockPublishTask.mock.calls[1][0]).toBe("feat-123");
  });

  it("never resurrects the create dialog when a Mission leaves and re-enters Add Task eligibility", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderWithProviders("/missions/feat-123", { queryClient: qc });
    await openForm();
    expect(screen.getByRole("dialog")).toBeTruthy();

    mockFeatureDetails.mockResolvedValue({
      mission: makeMission({ id: "feat-123", isArchived: true }),
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });
    await qc.invalidateQueries({ queryKey: queryKeys.missions.details("feat-123") });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    mockFeatureDetails.mockResolvedValue({
      mission: makeMission({ id: "feat-123", isArchived: false }),
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });
    await qc.invalidateQueries({ queryKey: queryKeys.missions.details("feat-123") });
    await waitFor(() => expect(screen.getByRole("button", { name: "Add Task" })).toBeTruthy());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mockPublishTask).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Add Task" }));
    await screen.findByRole("dialog");
    expect((screen.getByPlaceholderText("Task title") as HTMLInputElement).value).toBe("");
  });

  it("keeps a locked attemptKey across archive and unarchive without auto-opening, retrying on explicit Add Task", async () => {
    mockPublishTask
      .mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValueOnce({ outcome: "created", attemptId: "attempt-1", taskId: "task-1" });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderWithProviders("/missions/feat-123", { queryClient: qc });
    await openForm();
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "Retain attempt" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    expect(await screen.findByRole("button", { name: "Retry publication" })).toBeTruthy();
    expect(mockPublishTask).toHaveBeenCalledTimes(1);

    mockFeatureDetails.mockResolvedValue({
      mission: makeMission({ id: "feat-123", isArchived: true }),
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });
    await qc.invalidateQueries({ queryKey: queryKeys.missions.details("feat-123") });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mockPublishTask).toHaveBeenCalledTimes(1);

    mockFeatureDetails.mockResolvedValue({
      mission: makeMission({ id: "feat-123", isArchived: false }),
      tasks: [],
      events: [],
      progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
      dependencies: { dependsOn: [], blocks: [] },
    });
    await qc.invalidateQueries({ queryKey: queryKeys.missions.details("feat-123") });
    await waitFor(() => expect(screen.getByRole("button", { name: "Add Task" })).toBeTruthy());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mockPublishTask).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Add Task" }));
    await screen.findByRole("dialog");
    expect((screen.getByPlaceholderText("Task title") as HTMLInputElement).value).toBe("Retain attempt");
    expect(screen.getByRole("button", { name: "Retry publication" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Retry publication" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mockPublishTask).toHaveBeenCalledTimes(2);
    const k0 = mockPublishTask.mock.calls[0][1].attemptKey;
    expect(k0).toBeTruthy();
    expect(mockPublishTask.mock.calls[1][1].attemptKey).toBe(k0);
    expect(mockPublishTask.mock.calls[1][0]).toBe("feat-123");
  });

  it("ignores a late onClose from a superseded Mission's form so the current Mission's open dialog stays open", async () => {
    let resolveA: ((v: unknown) => void) | undefined;
    mockPublishTask.mockImplementationOnce(
      () => new Promise((r) => { resolveA = r; }),
    );
    mockFeatureDetails.mockImplementation((mid: string) =>
      Promise.resolve({
        mission: makeMission({ id: mid, title: mid === "feat-123" ? "Alpha Mission" : "Beta Mission" }),
        tasks: [],
        events: [],
        progress: { completed: 0, total: 0, percentage: 0, byStatus: {} },
        dependencies: { dependsOn: [], blocks: [] },
      }),
    );
    function RouteJump() {
      const nav = useNavigate();
      return <button onClick={() => nav("/missions/feat-456")}>jump</button>;
    }
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={["/missions/feat-123"]}>
          <Routes>
            <Route
              path="/missions/:id"
              element={
                <>
                  <RouteJump />
                  <MissionDetailPage />
                </>
              }
            />
            <Route path="/habitats/:habitatId" element={<div>Board Page</div>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await screen.findByText("Alpha Mission");
    await openForm();
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "Task from A" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    await waitFor(() => expect(mockPublishTask).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "jump" }));
    await screen.findByText("Beta Mission");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Add Task" }));
    await screen.findByRole("dialog");
    expect((screen.getByPlaceholderText("Task title") as HTMLInputElement).value).toBe("");

    await act(async () => { resolveA!({ outcome: "created", attemptId: "attempt-a", taskId: "task-a" }); });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect((screen.getByPlaceholderText("Task title") as HTMLInputElement).value).toBe("");
    expect(mockPublishTask).toHaveBeenCalledTimes(1);
  });
});
