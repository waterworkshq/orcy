import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { TaskDetailModal } from "./TaskDetailModal.js";
import type { Task, Agent, TaskEvent, Subtask, Task as TaskType } from "../../types/index.js";

const mockOpenModal = vi.fn();
const mockCloseModal = vi.fn();
const mockRequestClose = vi.fn(() => Promise.resolve(true));

let modalStoreState: {
  isOpen: boolean;
  selectedTaskId: string | null;
  requestSeq?: number;
  pending?: { seq: number; resolve: (accepted: boolean) => void } | null;
  switchIntent?: { seq: number; taskId: string } | null;
  draftStatus?: { dirty: boolean; saving: boolean } | null;
  openModal: typeof mockOpenModal;
  closeModal: typeof mockCloseModal;
  requestClose?: typeof mockRequestClose;
} = {
  isOpen: false,
  selectedTaskId: null,
  requestSeq: 0,
  pending: null,
  switchIntent: null,
  draftStatus: null,
  openModal: mockOpenModal,
  closeModal: mockCloseModal,
};

const useModalStoreMock = vi.fn((..._args: any[]) => modalStoreState);

vi.mock("../../store/modalStore.js", () => ({
  useModalStore: (...args: any[]) => useModalStoreMock(args[0]),
}));

let boardStoreState: Record<string, any> = {
  tasks: [],
  agents: [] as Agent[],
};

const useHabitatStoreMock = vi.fn((selector?: any) => {
  if (selector) return selector(boardStoreState);
  return boardStoreState;
});

vi.mock("../../store/habitatStore.js", () => ({
  useHabitatStore: (...args: any[]) => useHabitatStoreMock(...args),
}));

const mockTaskDetails = vi.fn();
vi.mock("../../lib/useTaskData.js", () => ({
  useTaskDetails: (taskId: string | undefined) => mockTaskDetails(taskId),
}));

vi.mock("../../lib/useHabitatData.js", () => ({
  useAgents: () => ({ data: boardStoreState.agents }),
  useMissionTasks: () => ({ data: { tasks: [], total: 0 }, isLoading: false }),
}));

vi.mock("./TaskActivityFeed.js", () => ({
  TaskActivityFeed: ({ events }: any) => (
    <div data-testid="task-activity-feed">Activity ({events.length} events)</div>
  ),
}));

vi.mock("../ui/MarkdownContent.js", () => ({
  MarkdownContent: ({ content, className }: any) => (
    <div data-testid="markdown-content" className={className}>
      {content}
    </div>
  ),
}));

vi.mock("./TaskSubtasks.js", () => ({
  TaskSubtasks: ({ subtasks }: any) => (
    <div data-testid="task-subtasks">Subtasks ({subtasks.length})</div>
  ),
}));

vi.mock("./TaskArtifacts.js", () => ({
  TaskArtifacts: ({ artifacts }: any) => (
    <div data-testid="task-artifacts">Artifacts ({artifacts.length})</div>
  ),
}));

vi.mock("./TaskDependencies.js", () => ({
  ReadOnlyTaskDependencies: ({ taskId }: any) => (
    <div data-testid="task-dependencies">Deps for {taskId}</div>
  ),
}));

vi.mock("../ui/Badge.js", () => ({
  Badge: ({ children, variant }: any) => (
    <span data-testid="badge" data-variant={variant}>
      {children}
    </span>
  ),
}));

const baseTask: Task = {
  id: "task-1",
  missionId: "feat-1",
  title: "Test Task Title",
  description: "This is a test task description with some details.",
  priority: "high",
  assignedAgentId: "agent-1",
  delegatedToAgentId: null,
  requiredDomain: "frontend",
  requiredCapabilities: ["react", "typescript"],
  status: "in_progress",
  claimedAt: null,
  startedAt: "2024-03-20T10:00:00Z",
  submittedAt: null,
  completedAt: null,
  rejectedCount: 0,
  rejectionReason: null,
  result: null,
  artifacts: [],
  order: 0,
  createdBy: "user-1",
  createdAt: "2024-03-18T10:00:00Z",
  updatedAt: "2024-03-20T12:00:00Z",
  lastActivityAt: null,
  version: 3,
  estimatedMinutes: 60,
  actualMinutes: null,
  cycleTimeMinutes: null,
  leadTimeMinutes: null,
  estimationAccuracy: null,
  retryPolicy: null,
  retryCount: 0,
  nextRetryAt: null,
  labels: [],
};

const baseAgent: Agent = {
  id: "agent-1",
  name: "Agent Alpha",
  type: "claude-code",
  domain: "frontend",
  capabilities: ["react", "typescript"],
  status: "working",
  currentTaskId: "task-1",
  createdAt: "2024-01-01T00:00:00Z",
  lastHeartbeat: "2024-03-20T12:00:00Z",
  metadata: {},
  apiKeyHash: "test-hash",
  rateLimitPerMinute: null,
};

describe("TaskDetailModal", () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });

    modalStoreState = {
      isOpen: false,
      selectedTaskId: null,
      requestSeq: 0,
      pending: null,
      switchIntent: null,
      draftStatus: null,
      openModal: mockOpenModal,
      closeModal: mockCloseModal,
    };

    boardStoreState = {
      tasks: [],
      agents: [baseAgent],
    };

    mockTaskDetails.mockReturnValue({
      data: {
        task: baseTask,
        mission: {
          id: "feat-1",
          title: "Test Feature",
          description: "",
          acceptanceCriteria: "",
          priority: "medium",
          status: "in_progress",
        },
        subtasks: [] as Subtask[],
        pullRequests: [],
        pipelineEvents: [],
        events: [] as TaskEvent[],
        comments: [],
        totalComments: 0,
        attachments: [],
        watchers: [],
        isWatching: false,
        dependencies: [] as TaskType[],
        crossHabitatDependsOn: [],
        blockedBy: [] as TaskType[],
        blocking: [] as TaskType[],
        habitatContext: { name: "Board", columns: [] },
      },
      isLoading: false,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it("shows only current rejection feedback as text", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";
    const response = mockTaskDetails.mock.results[0]?.value ?? mockTaskDetails();
    const reason = '<img src=x onerror="alert(1)">\nPlease revise';
    response.data.task = { ...baseTask, status: "rejected", rejectionReason: reason, result: "Result text" };
    const { rerender } = render(<TaskDetailModal />);
    expect(screen.getByText("Rejection feedback")).toBeInTheDocument();
    expect(screen.getByText(reason, { normalizer: (text) => text })).toBeInTheDocument();
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect(screen.getByText("Result text")).toBeInTheDocument();
    expect(screen.getByTestId("task-activity-feed")).toBeInTheDocument();
    response.data.task = { ...response.data.task, rejectionReason: "" };
    rerender(<TaskDetailModal />);
    expect(screen.queryByText("Rejection feedback")).not.toBeInTheDocument();
    response.data.task = { ...response.data.task, status: "in_progress", rejectionReason: reason };
    rerender(<TaskDetailModal />);
    expect(screen.queryByText("Rejection feedback")).not.toBeInTheDocument();
    expect(screen.queryByText(reason, { normalizer: (text) => text })).not.toBeInTheDocument();
  });

  it("returns null when modal is closed", () => {
    modalStoreState.isOpen = false;
    const { container } = render(<TaskDetailModal />);
    expect(container.innerHTML).toBe("");
  });

  it("renders with glass-modal class when open", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    const modal = document.querySelector(".glass-modal");
    expect(modal).toBeTruthy();
  });

  it("shows task title in header", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getByText("Test Task Title")).toBeTruthy();
  });

  it("shows feature breadcrumb when feature exists", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getByText("Test Feature")).toBeTruthy();
  });

  it("shows assignee name from agents list", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getAllByText("Agent Alpha").length).toBeGreaterThan(0);
  });

  it("shows unassigned when no agent assigned", () => {
    const unassignedTask = { ...baseTask, assignedAgentId: null };
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    mockTaskDetails.mockReturnValue({
      data: {
        task: unassignedTask,
        mission: {
          id: "feat-1",
          title: "Test Feature",
          description: "",
          acceptanceCriteria: "",
          priority: "medium",
          status: "in_progress",
        },
        subtasks: [] as Subtask[],
        pullRequests: [],
        pipelineEvents: [],
        events: [] as TaskEvent[],
        comments: [],
        totalComments: 0,
        attachments: [],
        watchers: [],
        isWatching: false,
        dependencies: [] as TaskType[],
        crossHabitatDependsOn: [],
        blockedBy: [] as TaskType[],
        blocking: [] as TaskType[],
        habitatContext: { name: "Board", columns: [] },
      },
      isLoading: false,
    });

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getAllByText("Unassigned").length).toBeGreaterThan(0);
  });

  it("shows priority dot", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getAllByText("High").length).toBeGreaterThan(0);
  });

  it("shows status badge", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getAllByText("In Progress").length).toBeGreaterThan(0);
  });

  it("shows description in left column", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getByText("Description")).toBeTruthy();
    expect(screen.getByText("This is a test task description with some details.")).toBeTruthy();
  });

  it("renders 7/5 split layout without tabs", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    const left = document.querySelector(".col-span-7");
    const right = document.querySelector(".col-span-5");
    expect(left).toBeTruthy();
    expect(right).toBeTruthy();
    expect(screen.queryByRole("button", { name: /overview/i })).toBeNull();
  });

  it("shows activity feed in the right column simultaneously with description", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getByText("Description")).toBeTruthy();
    expect(screen.getByText("Activity Feed")).toBeTruthy();
    expect(screen.getByTestId("task-activity-feed")).toBeTruthy();
  });

  it("shows dependencies in the left column without switching tabs", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getByTestId("task-dependencies")).toBeTruthy();
  });

  // GROUND: T5 Step 5 read-mode footer (placeholder assertion update): the
  // disabled Save placeholder is replaced by Close; Edit appears only with the
  // server's edit hint, which this fixture does not provide. PRD E9 journey 1.
  it("renders footer actions with Close and no save placeholder in read mode", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getByRole("button", { name: "Share" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Archive" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });

  it("close button calls closeModal", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    const closeBtn = screen.getByLabelText("Close modal");
    fireEvent.click(closeBtn);

    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(mockCloseModal).toHaveBeenCalled();
  });

  it("escape key triggers close", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    fireEvent.keyDown(document, { key: "Escape" });

    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(mockCloseModal).toHaveBeenCalled();
  });

  // IME composition: a composing Escape cancels text composition, so the
  // mounted modal must neither close (clean) nor start the dirty-draft
  // confirmation. Ordinary Escape/Close/backdrop keep the guarded path.
  it("ignores composing Escape while clean, then closes on ordinary Escape", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    const dialog = document.querySelector('[role="dialog"]')!;
    fireEvent.keyDown(dialog, { key: "Escape", isComposing: true });

    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(mockCloseModal).not.toHaveBeenCalled();
    expect(screen.getByText("Test Task Title")).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });

    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(mockCloseModal).toHaveBeenCalledTimes(1);
  });

  it("ignores legacy IME keyCode 229 Escape while clean, then closes on ordinary Escape", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    const dialog = document.querySelector('[role="dialog"]')!;
    fireEvent.keyDown(dialog, { key: "Escape", keyCode: 229 });

    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(mockCloseModal).not.toHaveBeenCalled();
    expect(screen.getByText("Test Task Title")).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });

    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(mockCloseModal).toHaveBeenCalledTimes(1);
  });

  it("ignores composing Escape with a dirty draft and does not ask to confirm", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";
    modalStoreState.draftStatus = { dirty: true, saving: false };
    modalStoreState.requestClose = mockRequestClose;

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    const dialog = document.querySelector('[role="dialog"]')!;
    fireEvent.keyDown(dialog, { key: "Escape", isComposing: true });

    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(mockRequestClose).not.toHaveBeenCalled();
    expect(mockCloseModal).not.toHaveBeenCalled();
    expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();
    expect(screen.getByText("Test Task Title")).toBeInTheDocument();
  });

  it("asks to confirm on ordinary Escape with a dirty draft instead of closing directly", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";
    modalStoreState.draftStatus = { dirty: true, saving: false };
    modalStoreState.requestClose = mockRequestClose;

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    fireEvent.keyDown(document, { key: "Escape" });

    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(mockRequestClose).toHaveBeenCalledTimes(1);
    expect(mockCloseModal).not.toHaveBeenCalled();
  });

  it("asks to confirm on Close and backdrop with a dirty draft", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";
    modalStoreState.draftStatus = { dirty: true, saving: false };
    modalStoreState.requestClose = mockRequestClose;

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(mockRequestClose).toHaveBeenCalledTimes(1);

    mockRequestClose.mockClear();

    const overlay = document.querySelector('[role="dialog"]')!;
    fireEvent.click(overlay);
    expect(mockRequestClose).toHaveBeenCalledTimes(1);
    expect(mockCloseModal).not.toHaveBeenCalled();
  });

  it("closes on backdrop click", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    const overlay = document.querySelector('[role="dialog"]');
    expect(overlay).toBeTruthy();

    fireEvent.click(overlay!);

    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(mockCloseModal).toHaveBeenCalled();
  });

  it("does not close when clicking inside the modal", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    const modalContent = document.querySelector(".glass-modal")!;
    fireEvent.click(modalContent);

    expect(mockCloseModal).not.toHaveBeenCalled();
  });

  it("shows loading spinner when isLoading is true", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";
    mockTaskDetails.mockReturnValue({ data: undefined, isLoading: true });

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    const spinner = document.querySelector(".animate-spin");
    expect(spinner).toBeTruthy();
  });

  it("shows error state when task is null and not loading", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    mockTaskDetails.mockReturnValue({ data: undefined, isLoading: false });

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getByText("Failed to load task")).toBeTruthy();
  });

  it("sets body overflow hidden when open", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(document.body.style.overflow).toBe("hidden");
  });

  it("restores body overflow on close", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    const { unmount } = render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    unmount();
    expect(document.body.style.overflow).not.toBe("hidden");
  });

  it("shows subtasks in overview when present", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    mockTaskDetails.mockReturnValue({
      data: {
        task: baseTask,
        mission: {
          id: "feat-1",
          title: "Test Feature",
          description: "",
          acceptanceCriteria: "",
          priority: "medium",
          status: "in_progress",
        },
        subtasks: [
          {
            id: "st-1",
            taskId: "task-1",
            title: "Subtask A",
            completed: true,
            order: 0,
            assigneeId: null,
            createdAt: "",
            updatedAt: "",
          },
          {
            id: "st-2",
            taskId: "task-1",
            title: "Subtask B",
            completed: false,
            order: 1,
            assigneeId: null,
            createdAt: "",
            updatedAt: "",
          },
        ],
        pullRequests: [],
        pipelineEvents: [],
        events: [],
        comments: [],
        totalComments: 0,
        attachments: [],
        watchers: [],
        isWatching: false,
        dependencies: [],
        crossHabitatDependsOn: [],
        blockedBy: [],
        blocking: [],
        habitatContext: { name: "Board", columns: [] },
      },
      isLoading: false,
    });

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getByText("Subtask A")).toBeTruthy();
    expect(screen.getByText("Subtask B")).toBeTruthy();
  });

  it("renders task artifacts in overview", () => {
    const taskWithArtifacts = {
      ...baseTask,
      artifacts: [
        { type: "file" as const, url: "https://example.com/file.txt", description: "Test file" },
      ],
    };
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    mockTaskDetails.mockReturnValue({
      data: {
        task: taskWithArtifacts,
        mission: {
          id: "feat-1",
          title: "Test Feature",
          description: "",
          acceptanceCriteria: "",
          priority: "medium",
          status: "in_progress",
        },
        subtasks: [] as Subtask[],
        pullRequests: [],
        pipelineEvents: [],
        events: [] as TaskEvent[],
        comments: [],
        totalComments: 0,
        attachments: [],
        watchers: [],
        isWatching: false,
        dependencies: [] as TaskType[],
        crossHabitatDependsOn: [],
        blockedBy: [] as TaskType[],
        blocking: [] as TaskType[],
        habitatContext: { name: "Board", columns: [] },
      },
      isLoading: false,
    });

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getByTestId("task-artifacts")).toBeTruthy();
  });

  it("shows capabilities as glass badges", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getByText("react")).toBeTruthy();
    expect(screen.getByText("typescript")).toBeTruthy();
  });

  it("does not render decorative blur elements", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    const blurElements = document.querySelectorAll('[class*="blur-[100px]"]');
    expect(blurElements.length).toBe(0);
  });

  it("overlay does not use backdrop-blur-sm", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    const overlay = document.querySelector('[role="dialog"]');
    expect(overlay).toBeTruthy();
    expect(overlay!.className).not.toContain("backdrop-blur-sm");
  });

  it("overlay has solid semi-transparent background", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    const overlay = document.querySelector('[role="dialog"]');
    expect(overlay).toBeTruthy();
    expect(overlay!.className).toContain("bg-surface-container-lowest/80");
  });

  it("overlay preserves z-index stacking", () => {
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";

    render(<TaskDetailModal />);

    act(() => {
      vi.advanceTimersByTime(50);
    });

    const overlay = document.querySelector('[role="dialog"]');
    expect(overlay).toBeTruthy();
    expect(overlay!.className).toContain("z-50");
  });
});
