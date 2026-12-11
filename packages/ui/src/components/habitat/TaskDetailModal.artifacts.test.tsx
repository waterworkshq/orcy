import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, act } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { TaskDetailModal } from "./TaskDetailModal.js";
import type { Task, Agent, TaskEvent, Subtask } from "../../types/index.js";

const mockOpenModal = vi.fn();
const mockCloseModal = vi.fn();

const modalStoreState = {
  isOpen: true,
  selectedTaskId: "task-1" as string | null,
  requestSeq: 1,
  pending: null,
  switchIntent: null,
  draftStatus: null,
  openModal: mockOpenModal,
  closeModal: mockCloseModal,
  requestClose: vi.fn(),
  resolveRequest: vi.fn(),
  acknowledgeSwitch: vi.fn(),
};

vi.mock("../../store/modalStore.js", () => ({
  useModalStore: (selector?: (s: typeof modalStoreState) => unknown) =>
    selector ? selector(modalStoreState) : modalStoreState,
}));

const mockTaskDetails = vi.fn();
vi.mock("../../lib/useTaskData.js", () => ({
  useTaskDetails: (taskId: string | undefined) => mockTaskDetails(taskId),
}));

vi.mock("../../lib/useHabitatData.js", () => ({
  useAgents: () => ({ data: [] as Agent[] }),
}));

vi.mock("./TaskActivityFeed.js", () => ({
  TaskActivityFeed: () => <div data-testid="task-activity-feed" />,
}));

vi.mock("../ui/MarkdownContent.js", () => ({
  MarkdownContent: ({ content }: { content: string }) => <div>{content}</div>,
}));

vi.mock("./TaskDependencies.js", () => ({
  ReadOnlyTaskDependencies: () => <div data-testid="task-dependencies" />,
}));

const baseTask: Task = {
  id: "task-1",
  missionId: "feat-1",
  title: "CI artifact presentation task",
  description: "Verifies mounted TaskDetailModal renders truthful CI log artifact links.",
  priority: "high",
  assignedAgentId: null,
  delegatedToAgentId: null,
  requiredDomain: "backend",
  requiredCapabilities: [],
  status: "in_progress",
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
  createdAt: "2026-12-10T00:00:00Z",
  updatedAt: "2026-12-10T00:00:00Z",
  lastActivityAt: null,
  version: 1,
  estimatedMinutes: null,
  actualMinutes: null,
  cycleTimeMinutes: null,
  leadTimeMinutes: null,
  estimationAccuracy: null,
  labels: [],
  retryPolicy: null,
  retryCount: 0,
  nextRetryAt: null,
};

function makeDetails(task: Task) {
  return {
    data: {
      task,
      mission: {
        id: "feat-1",
        title: "CI Mission",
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
      dependencies: [],
      crossHabitatDependsOn: [],
      blockedBy: [],
      blocking: [],
      habitatContext: { name: "Board", columns: [] },
    },
    isLoading: false,
  };
}

describe("TaskDetailModal — mounted CI log artifact rendering", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    modalStoreState.isOpen = true;
    modalStoreState.selectedTaskId = "task-1";
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("renders truthful non-failure, failure, independent run, and user-provided artifact descriptions", () => {
    const task: Task = {
      ...baseTask,
      artifacts: [
        { type: "pr", url: "https://github.com/org/repo/pull/42", description: "PR #42" },
        {
          type: "log",
          url: "https://github.com/org/repo/actions/runs/1001",
          description: "CI queued",
        },
        {
          type: "log",
          url: "https://github.com/org/repo/actions/runs/1002",
          description: "CI running",
        },
        {
          type: "log",
          url: "https://github.com/org/repo/actions/runs/1003",
          description: "CI cancelled",
        },
        {
          type: "log",
          url: "https://github.com/org/repo/actions/runs/1004",
          description: "CI passed",
        },
        {
          type: "log",
          url: "https://github.com/org/repo/actions/runs/1005",
          description: "CI failed",
        },
        {
          type: "log",
          url: "https://gitlab.com/org/repo/-/pipelines/2001",
          description: "Pipeline passed",
        },
        {
          type: "log",
          url: "https://logs.example.com/manual",
          description: "Operator debug log",
        },
      ],
    };
    mockTaskDetails.mockReturnValue(makeDetails(task));

    render(<TaskDetailModal />);
    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getByRole("link", { name: /PR #42/ })).toHaveAttribute(
      "href",
      "https://github.com/org/repo/pull/42",
    );
    expect(screen.getByRole("link", { name: /CI queued/ })).toHaveAttribute(
      "href",
      "https://github.com/org/repo/actions/runs/1001",
    );
    expect(screen.getByRole("link", { name: /CI running/ })).toHaveAttribute(
      "href",
      "https://github.com/org/repo/actions/runs/1002",
    );
    expect(screen.getByRole("link", { name: /CI cancelled/ })).toHaveAttribute(
      "href",
      "https://github.com/org/repo/actions/runs/1003",
    );
    expect(screen.getByRole("link", { name: /CI passed/ })).toHaveAttribute(
      "href",
      "https://github.com/org/repo/actions/runs/1004",
    );
    expect(screen.getByRole("link", { name: /CI failed/ })).toHaveAttribute(
      "href",
      "https://github.com/org/repo/actions/runs/1005",
    );
    expect(screen.getByRole("link", { name: /Pipeline passed/ })).toHaveAttribute(
      "href",
      "https://gitlab.com/org/repo/-/pipelines/2001",
    );
    expect(screen.getByRole("link", { name: /Operator debug log/ })).toHaveAttribute(
      "href",
      "https://logs.example.com/manual",
    );
  });

  it("updates the rendered artifact description cleanly when a run progresses from queued to passed", () => {
    mockTaskDetails.mockReturnValue(
      makeDetails({
        ...baseTask,
        artifacts: [
          {
            type: "log",
            url: "https://github.com/org/repo/actions/runs/3001",
            description: "CI queued",
          },
        ],
      }),
    );

    const { rerender } = render(<TaskDetailModal />);
    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getByRole("link", { name: /CI queued/ })).toBeInTheDocument();

    mockTaskDetails.mockReturnValue(
      makeDetails({
        ...baseTask,
        artifacts: [
          {
            type: "log",
            url: "https://github.com/org/repo/actions/runs/3001",
            description: "CI passed",
          },
        ],
      }),
    );

    rerender(<TaskDetailModal />);

    expect(screen.queryByRole("link", { name: /CI queued/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /CI passed/ })).toHaveAttribute(
      "href",
      "https://github.com/org/repo/actions/runs/3001",
    );
  });
});
