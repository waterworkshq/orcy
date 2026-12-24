import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { CreateTaskForm } from "./CreateTaskForm.js";

const mockListTemplates = vi.fn();
const mockRecordUsage = vi.fn();
const mockPublishTask = vi.fn();
const mockGetTaskCreationAttempt = vi.fn();
const mockRetryAssignment = vi.fn();
const mockListAgents = vi.fn();
const mockNotifySuccess = vi.fn();
const mockNotifyError = vi.fn();

vi.mock("../../api/index.js", () => ({
  api: {
    templates: {
      list: (...args: unknown[]) => mockListTemplates(...args),
      recordUsage: (...args: unknown[]) => mockRecordUsage(...args),
    },
    agents: {
      list: (...args: unknown[]) => mockListAgents(...args),
    },
  },
}));

vi.mock("../../api/domains/taskPublications.js", () => ({
  taskPublicationsApi: {
    publishTask: (...args: unknown[]) => mockPublishTask(...args),
    publishClone: vi.fn(),
    getClonePreparation: vi.fn(),
    getTaskCreationAttempt: (...args: unknown[]) => mockGetTaskCreationAttempt(...args),
    retryAssignment: (...args: unknown[]) => mockRetryAssignment(...args),
  },
  parsePublishTaskResponse: (status: number, body: unknown) => {
    // Mirror the real parser's behavior for tests that exercise the new path
    // directly — a body with an `outcome` field is treated as a typed
    // outcome, anything else is a generic error envelope.
    if (typeof body === "object" && body !== null && "outcome" in body) {
      return { kind: "outcome", outcome: body };
    }
    return { kind: "error", status, body: (body as Record<string, unknown>) ?? {} };
  },
  parseTaskPublicationsApiError: () => null,
}));

vi.mock("../../lib/toast.js", () => ({
  notify: {
    success: (...args: unknown[]) => mockNotifySuccess(...args),
    error: (...args: unknown[]) => mockNotifyError(...args),
  },
}));

vi.mock("../ui/RichTextEditor.js", () => ({
  RichTextEditor: ({ placeholder }: { placeholder?: string }) => (
    <textarea placeholder={placeholder} data-testid="rich-text-editor" />
  ),
}));

function createTestWrapper() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return React.createElement(QueryClientProvider, { client: qc }, children);
  };
}

describe("CreateTaskForm", () => {
  const defaultProps = {
    open: true,
    onClose: vi.fn(),
    habitatId: "board-1",
    missionId: "feat-1",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockListTemplates.mockResolvedValue({ templates: [] });
    mockRecordUsage.mockResolvedValue(undefined);
    mockListAgents.mockResolvedValue([{ id: "agent-1", name: "Agent One" }]);
    mockRetryAssignment.mockResolvedValue({
      outcome: "assigned",
      taskId: "task-1",
      assigneeId: "agent-1",
    });
    mockPublishTask.mockResolvedValue({ outcome: "created", attemptId: "attempt-1", taskId: "task-1" });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  describe("Tags input widget", () => {
    it("renders the required capabilities label and input", () => {
      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });
      expect(screen.getByText("Required Capabilities")).toBeTruthy();
      expect(screen.getByPlaceholderText("e.g., typescript, react, python, node.js")).toBeTruthy();
    });

    it("adds a tag on Enter key press", () => {
      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });
      const input = screen.getByPlaceholderText("e.g., typescript, react, python, node.js");
      fireEvent.change(input, { target: { value: "typescript" } });
      fireEvent.keyDown(input, { key: "Enter" });

      expect(screen.getByText("typescript")).toBeTruthy();
    });

    it("adds a tag on comma key press", () => {
      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });
      const input = screen.getByPlaceholderText("e.g., typescript, react, python, node.js");
      fireEvent.change(input, { target: { value: "react" } });
      fireEvent.keyDown(input, { key: "," });

      expect(screen.getByText("react")).toBeTruthy();
    });

    it("adds a tag on blur when input has content", () => {
      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });
      const input = screen.getByPlaceholderText("e.g., typescript, react, python, node.js");
      fireEvent.change(input, { target: { value: "python" } });
      fireEvent.blur(input);

      expect(screen.getByText("python")).toBeTruthy();
    });

    it("does not add empty tags", () => {
      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });
      const input = screen.getByPlaceholderText("e.g., typescript, react, python, node.js");
      fireEvent.change(input, { target: { value: "   " } });
      fireEvent.keyDown(input, { key: "Enter" });

      const chips = screen.queryAllByText("×");
      expect(chips.length).toBe(0);
    });

    it("does not add duplicate tags", () => {
      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });
      const input = screen.getByPlaceholderText("e.g., typescript, react, python, node.js");
      fireEvent.change(input, { target: { value: "typescript" } });
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.change(input, { target: { value: "typescript" } });
      fireEvent.keyDown(input, { key: "Enter" });

      const chips = screen.getAllByText("typescript");
      expect(chips.length).toBe(1);
    });

    it("clears input after adding a tag", () => {
      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });
      const input = screen.getByPlaceholderText(
        "e.g., typescript, react, python, node.js",
      ) as HTMLInputElement;
      fireEvent.change(input, { target: { value: "typescript" } });
      fireEvent.keyDown(input, { key: "Enter" });

      expect(input.value).toBe("");
    });

    it("trims whitespace from tags", () => {
      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });
      const input = screen.getByPlaceholderText("e.g., typescript, react, python, node.js");
      fireEvent.change(input, { target: { value: "  typescript  " } });
      fireEvent.keyDown(input, { key: "Enter" });

      expect(screen.getByText("typescript")).toBeTruthy();
    });

    it("removes a tag when X button is clicked", () => {
      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });
      const input = screen.getByPlaceholderText("e.g., typescript, react, python, node.js");
      fireEvent.change(input, { target: { value: "typescript" } });
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.change(input, { target: { value: "react" } });
      fireEvent.keyDown(input, { key: "Enter" });

      expect(screen.getByText("typescript")).toBeTruthy();
      expect(screen.getByText("react")).toBeTruthy();

      const removeButtons = screen.getAllByLabelText(/Remove/);
      fireEvent.click(removeButtons[0]);

      expect(screen.queryByText("typescript")).toBeNull();
      expect(screen.getByText("react")).toBeTruthy();
    });

    it("renders multiple tags", () => {
      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });
      const input = screen.getByPlaceholderText("e.g., typescript, react, python, node.js");
      const tags = ["typescript", "react", "python"];
      tags.forEach((tag) => {
        fireEvent.change(input, { target: { value: tag } });
        fireEvent.keyDown(input, { key: "Enter" });
      });

      tags.forEach((tag) => {
        expect(screen.getByText(tag)).toBeTruthy();
      });
    });
  });

  describe("Form submission with capabilities", () => {
    it("includes capabilities in form submission payload", async () => {
      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });

      const titleInput = screen.getByPlaceholderText("Task title");
      fireEvent.change(titleInput, { target: { value: "My Task" } });

      const capsInput = screen.getByPlaceholderText("e.g., typescript, react, python, node.js");
      fireEvent.change(capsInput, { target: { value: "typescript" } });
      fireEvent.keyDown(capsInput, { key: "Enter" });
      fireEvent.change(capsInput, { target: { value: "react" } });
      fireEvent.keyDown(capsInput, { key: "Enter" });

      const submitButton = screen.getByRole("button", { name: "Create Task" });
      fireEvent.click(submitButton);

      await waitFor(() => {
        expect(mockPublishTask).toHaveBeenCalledWith(
          "feat-1",
          expect.objectContaining({
            requiredCapabilities: ["typescript", "react"],
          }),
        );
      });
    });

    it("sends undefined capabilities when none are added", async () => {
      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });

      const titleInput = screen.getByPlaceholderText("Task title");
      fireEvent.change(titleInput, { target: { value: "My Task" } });

      const submitButton = screen.getByRole("button", { name: "Create Task" });
      fireEvent.click(submitButton);

      await waitFor(() => {
        expect(mockPublishTask).toHaveBeenCalledWith(
          "feat-1",
          expect.objectContaining({
            requiredCapabilities: undefined,
          }),
        );
      });
    });

    it("does not submit when title is empty", async () => {
      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });

      const submitButton = screen.getByRole("button", { name: "Create Task" });
      fireEvent.click(submitButton);

      await waitFor(() => {
        expect(mockPublishTask).not.toHaveBeenCalled();
      });
    });
  });

  describe("Template selection with capabilities", () => {
    const templateWithCaps = {
      id: "tmpl-1",
      name: "Frontend Task",
      titlePattern: "Build Component",
      descriptionPattern: "Implement UI",
      priority: "high" as const,
      requiredDomain: "frontend",
      requiredCapabilities: ["typescript", "react"],
      habitatId: "board-1",
      labels: [] as string[],
    };

    it("clears capabilities when template is deselected", async () => {
      mockListTemplates.mockResolvedValue({ templates: [templateWithCaps] });

      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });

      await waitFor(() => {
        expect(screen.getByText("Frontend Task (board)")).toBeTruthy();
      });

      const templateSelect = screen.getAllByRole("combobox")[0];
      fireEvent.change(templateSelect, { target: { value: "tmpl-1" } });

      expect(screen.getByText("typescript")).toBeTruthy();
      expect(screen.getByText("react")).toBeTruthy();

      fireEvent.change(templateSelect, { target: { value: "" } });

      expect(screen.queryByText("typescript")).toBeNull();
      expect(screen.queryByText("react")).toBeNull();
    });
  });

  describe("React Query integration", () => {
    it("renders template options from useTemplates", async () => {
      mockListTemplates.mockResolvedValue({
        templates: [
          { id: "t1", name: "Bug Fix", titlePattern: "Fix: ", habitatId: "board-1", labels: [] },
          { id: "t2", name: "Feature", titlePattern: "Add: ", habitatId: null, labels: [] },
        ],
      });

      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });

      await waitFor(() => {
        expect(screen.getByText("Bug Fix (board)")).toBeTruthy();
      });
      expect(screen.getByText("Feature (global)")).toBeTruthy();
    });

    it("does not show template selector when no templates", () => {
      mockListTemplates.mockResolvedValue({ templates: [] });

      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });

      expect(screen.queryByText("Template")).toBeNull();
    });
  });

  describe("Mission picker eligibility", () => {
    it.each(["not_started", "in_progress", "review"] as const)("offers a %s Mission", (status) => {
      render(<CreateTaskForm {...defaultProps} missionId={undefined} missions={[{ id: "m1", title: "Eligible Mission", status }]} />, { wrapper: createTestWrapper() });
      const selector = screen.getByLabelText("Mission *") as HTMLSelectElement;
      expect([...selector.options].map((o) => o.textContent)).toEqual(["Choose a Mission", "Eligible Mission"]);
    });

    it("offers no Mission and explains why when every Mission is terminal", () => {
      render(<CreateTaskForm {...defaultProps} missionId={undefined} missions={[{ id: "m1", title: "Done Mission", status: "done" }, { id: "m2", title: "Failed Mission", status: "failed" }]} />, { wrapper: createTestWrapper() });
      const selector = screen.getByLabelText("Mission *") as HTMLSelectElement;
      expect([...selector.options].map((o) => o.textContent)).toEqual(["No eligible Missions"]);
      expect(screen.getByText(/No Mission can accept a Task/)).toBeTruthy();
    });
  });

  describe("publication recovery outcomes", () => {
    it("keeps created_unassigned open with the failure reason and assignment retry", async () => {
      mockPublishTask.mockResolvedValue({
        outcome: "replayed",
        attemptId: "attempt-1",
        taskId: "task-1",
        assignmentFailure: { category: "ineligible", reason: "dependencies_unmet" },
      });

      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });
      fireEvent.change(screen.getByPlaceholderText("Task title"), {
        target: { value: "Committed task" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Create Task" }));

      await waitFor(() => expect(screen.getByTestId("assignment-warning")).toBeTruthy());
      expect(screen.getByText(/dependencies_unmet/)).toBeTruthy();
      expect(defaultProps.onClose).not.toHaveBeenCalled();

      fireEvent.change(screen.getByLabelText("Agent for assignment retry"), {
        target: { value: "agent-1" },
      });
      fireEvent.click(screen.getByTestId("retry-assignment"));

      await waitFor(() => {
        expect(mockRetryAssignment).toHaveBeenCalledWith("task-1", "agent-1");
      });
    });

    it("shows a neutral refresh state when a valid attempt exceeds the UI polling cap", async () => {
      vi.useFakeTimers();
      mockPublishTask.mockResolvedValue({
        outcome: "created",
        attemptId: "attempt-settling",
        taskId: "task-settling",
        recovering: true,
        recoveringState: "published_pending_assignment",
      });
      mockGetTaskCreationAttempt.mockResolvedValue({
        attemptId: "attempt-settling",
        state: "published_pending_assignment",
        habitatId: "board-1",
        reservedAt: "2026-07-22T00:00:00Z",
        publishedAt: "2026-07-22T00:00:01Z",
        completedAt: null,
        committedTaskId: "task-settling",
        committedMissionId: "feat-1",
        envelopeEventId: "event-1",
        reservationId: "reservation-1",
        terminalOutcome: null,
        terminalResult: null,
        leaseOwner: null,
        leaseExpiresAt: null,
      });

      render(<CreateTaskForm {...defaultProps} />, { wrapper: createTestWrapper() });
      fireEvent.change(screen.getByPlaceholderText("Task title"), {
        target: { value: "Settling task" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(screen.getByTestId("polling-status")).toBeTruthy();
      vi.setSystemTime(Date.now() + 61_000);
      await vi.runOnlyPendingTimersAsync();

      expect(screen.getByTestId("still-settling-status")).toBeTruthy();
      expect(screen.queryByTestId("submit-error")).toBeNull();
      expect(defaultProps.onClose).not.toHaveBeenCalled();
    });

    const pendingAttempt = (attemptId: string, taskId: string, state = "published_pending_assignment") => ({
      attemptId,
      state,
      habitatId: "board-1",
      reservedAt: "2026-07-22T00:00:00Z",
      publishedAt: "2026-07-22T00:00:01Z",
      completedAt: null,
      committedTaskId: taskId,
      committedMissionId: "feat-1",
      envelopeEventId: "event-1",
      reservationId: "reservation-1",
      terminalOutcome: null,
      terminalResult: null,
      leaseOwner: null,
      leaseExpiresAt: null,
    });

    it("resumes an active poll on reopen after being hidden mid-poll and closes on the observed created outcome", async () => {
      vi.useFakeTimers();
      const onClose = vi.fn();
      const onCloseForNow = vi.fn();
      mockPublishTask.mockResolvedValue({
        outcome: "created",
        attemptId: "attempt-p",
        taskId: "task-p",
        recovering: true,
        recoveringState: "published_pending_assignment",
      });
      mockGetTaskCreationAttempt.mockResolvedValue(pendingAttempt("attempt-p", "task-p"));

      const { rerender } = render(
        <CreateTaskForm {...defaultProps} onClose={onClose} onCloseForNow={onCloseForNow} open={true} />,
        { wrapper: createTestWrapper() },
      );
      fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "Poll across hide" } });
      fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByTestId("polling-status")).toBeTruthy();
      expect(mockGetTaskCreationAttempt).not.toHaveBeenCalled();

      rerender(<CreateTaskForm {...defaultProps} onClose={onClose} onCloseForNow={onCloseForNow} open={false} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(1500 * 3); });
      expect(mockGetTaskCreationAttempt).not.toHaveBeenCalled();

      mockGetTaskCreationAttempt.mockResolvedValueOnce({
        ...pendingAttempt("attempt-p", "task-p", "created"),
        completedAt: "2026-07-22T00:00:05Z",
        terminalOutcome: "created",
      });
      rerender(<CreateTaskForm {...defaultProps} onClose={onClose} onCloseForNow={onCloseForNow} open={true} />);
      expect(screen.getByTestId("polling-status")).toBeTruthy();

      await act(async () => { await vi.advanceTimersByTimeAsync(1500 + 10); });
      await act(async () => { await Promise.resolve(); });
      expect(mockGetTaskCreationAttempt).toHaveBeenCalledWith("attempt-p");
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("does not resume polling on reopen when the attempt already moved to still-settling", async () => {
      vi.useFakeTimers();
      const onClose = vi.fn();
      const onCloseForNow = vi.fn();
      mockPublishTask.mockResolvedValue({
        outcome: "created",
        attemptId: "attempt-settling",
        taskId: "task-settling",
        recovering: true,
        recoveringState: "published_pending_assignment",
      });
      mockGetTaskCreationAttempt.mockResolvedValue(pendingAttempt("attempt-settling", "task-settling"));

      const { rerender } = render(
        <CreateTaskForm {...defaultProps} onClose={onClose} onCloseForNow={onCloseForNow} open={true} />,
        { wrapper: createTestWrapper() },
      );
      fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "Settling task" } });
      fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByTestId("polling-status")).toBeTruthy();
      vi.setSystemTime(Date.now() + 61_000);
      await vi.runOnlyPendingTimersAsync();
      expect(screen.getByTestId("still-settling-status")).toBeTruthy();

      mockGetTaskCreationAttempt.mockClear();
      rerender(<CreateTaskForm {...defaultProps} onClose={onClose} onCloseForNow={onCloseForNow} open={false} />);
      rerender(<CreateTaskForm {...defaultProps} onClose={onClose} onCloseForNow={onCloseForNow} open={true} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(1500 * 3); });
      expect(mockGetTaskCreationAttempt).not.toHaveBeenCalled();
      expect(screen.getByTestId("still-settling-status")).toBeTruthy();

      fireEvent.click(screen.getByTestId("refresh-publication-status"));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(mockGetTaskCreationAttempt).toHaveBeenCalledTimes(1);
    });
  });
});
