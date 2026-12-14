import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";

const mockGetForMission = vi.fn();
const mockDetach = vi.fn();
const mockUnblockGate = vi.fn();
const mockNotifySuccess = vi.fn();
const mockNotifyError = vi.fn();
const mockNavigate = vi.fn();

vi.mock("../../api/index.js", () => ({
  api: {
    workflows: {
      getForMission: (...args: unknown[]) => mockGetForMission(...args),
      detach: (...args: unknown[]) => mockDetach(...args),
      unblockGate: (...args: unknown[]) => mockUnblockGate(...args),
    },
  },
}));

vi.mock("../../lib/toast.js", () => ({
  notify: {
    success: (...args: unknown[]) => mockNotifySuccess(...args),
    error: (...args: unknown[]) => mockNotifyError(...args),
  },
}));

vi.mock("react-router-dom", () => ({
  useNavigate: () => mockNavigate,
}));

import { WorkflowDagView } from "./WorkflowDagView.js";
import { ApiError } from "../../api/transport.js";
import { ApiClientError } from "@orcy/shared";
import type { Task } from "../../types/index.js";

function createWrapper(
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return React.createElement(QueryClientProvider, { client: qc }, children);
  };
}

const sampleTasks: Task[] = [
  {
    id: "task-a",
    title: "Build",
    status: "done",
    missionId: "m1",
    habitatId: "h1",
  } as unknown as Task,
  {
    id: "task-b",
    title: "Test",
    status: "pending",
    missionId: "m1",
    habitatId: "h1",
  } as unknown as Task,
  {
    id: "task-c",
    title: "Deploy",
    status: "pending",
    missionId: "m1",
    habitatId: "h1",
  } as unknown as Task,
];

const sampleWorkflow = {
  workflow: {
    id: "wf-1",
    missionId: "m1",
    habitatId: "h1",
    status: "active",
    version: 1,
    failureHandler: null,
    joinSpecs: null,
    createdAt: "2026-06-21T10:00:00Z",
  },
  gates: [
    {
      id: "gate-1",
      workflowId: "wf-1",
      upstreamTaskId: "task-a",
      downstreamTaskId: "task-b",
      gateType: "on_complete",
      satisfied: true,
      satisfiedAt: "2026-06-21T11:00:00Z",
      satisfiedByEventId: "evt-1",
      matchConfig: null,
      condition: null,
      recoveryTaskId: null,
      recoveryDepth: null,
    },
    {
      id: "gate-2",
      workflowId: "wf-1",
      upstreamTaskId: "task-b",
      downstreamTaskId: "task-c",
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

afterEach(() => {
  cleanup();
});

describe("WorkflowDagView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetForMission.mockResolvedValue(sampleWorkflow);
    mockDetach.mockResolvedValue({ detached: true });
    mockUnblockGate.mockResolvedValue({ satisfied: true });
  });

  it("renders loading state", async () => {
    mockGetForMission.mockReturnValue(new Promise(() => {}));

    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    expect(screen.getByText("Loading workflow...")).toBeTruthy();
  });

  it("renders empty state when no workflow attached", async () => {
    mockGetForMission.mockRejectedValue(
      new ApiError("No active workflow attached to this mission", 404),
    );

    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("workflow-dag-empty")).toBeTruthy();
    });
    expect(screen.getByTestId("workflow-dag-empty").textContent).toContain(
      "No workflow attached to this mission.",
    );
  });

  it("renders empty state for the shared client's no-workflow 404", async () => {
    mockGetForMission.mockRejectedValue(
      new ApiClientError(404, "No active workflow attached to this mission"),
    );

    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("workflow-dag-empty")).toBeTruthy();
    });
  });

  it("renders a permission message, not absence, on a 403", async () => {
    mockGetForMission.mockRejectedValue(new ApiError("Forbidden", 403));

    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={false} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("workflow-dag-denied")).toBeTruthy();
    });
    expect(screen.getByTestId("workflow-dag-denied").textContent).toMatch(/administrator/i);
    expect(screen.queryByTestId("workflow-dag-empty")).toBeNull();
  });

  it("renders an error with Retry on a 500, and Retry refetches", async () => {
    mockGetForMission.mockRejectedValueOnce(new ApiError("Internal server error", 500));

    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("workflow-dag-error")).toBeTruthy();
    });
    expect(screen.getByTestId("workflow-dag-error").textContent).toContain(
      "Internal server error",
    );
    expect(screen.queryByTestId("workflow-dag-empty")).toBeNull();

    fireEvent.click(screen.getByTestId("workflow-dag-retry"));

    await waitFor(() => {
      expect(screen.getByTestId("workflow-dag-view")).toBeTruthy();
    });
    expect(mockGetForMission).toHaveBeenCalledTimes(2);
  });

  it("renders an error with Retry on a network failure", async () => {
    mockGetForMission.mockRejectedValue(new TypeError("fetch failed"));

    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("workflow-dag-error")).toBeTruthy();
    });
    expect(screen.getByTestId("workflow-dag-error").textContent).toContain("fetch failed");
    expect(screen.getByTestId("workflow-dag-retry")).toBeTruthy();
    expect(screen.queryByTestId("workflow-dag-empty")).toBeNull();
  });

  it("renders an error with Retry on an aborted request", async () => {
    mockGetForMission.mockRejectedValue(
      new DOMException("The operation was aborted", "AbortError"),
    );

    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("workflow-dag-error")).toBeTruthy();
    });
    expect(screen.getByTestId("workflow-dag-retry")).toBeTruthy();
    expect(screen.queryByTestId("workflow-dag-empty")).toBeNull();
  });

  it("renders the server message in the error state for a missing-Mission 404", async () => {
    mockGetForMission.mockRejectedValue(new ApiError("Mission not found", 404));

    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("workflow-dag-error")).toBeTruthy();
    });
    expect(screen.getByTestId("workflow-dag-error").textContent).toContain("Mission not found");
    expect(screen.queryByTestId("workflow-dag-empty")).toBeNull();
  });

  it("renders DAG with gates and task nodes", async () => {
    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("workflow-dag-view")).toBeTruthy();
    });

    expect(screen.getByTestId("dag-task-task-a")).toBeTruthy();
    expect(screen.getByTestId("dag-task-task-b")).toBeTruthy();
    expect(screen.getByTestId("dag-task-task-c")).toBeTruthy();
    expect(screen.getByTestId("dag-gate-gate-1")).toBeTruthy();
    expect(screen.getByTestId("dag-gate-gate-2")).toBeTruthy();
  });

  it("opens gate panel on gate click", async () => {
    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("dag-gate-gate-1")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("dag-gate-gate-1"));

    expect(screen.getByTestId("workflow-gate-panel")).toBeTruthy();
    expect(screen.getByTestId("gate-state").textContent).toBe("Satisfied");
  });

  it("hides detach button for non-admin", async () => {
    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={false} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("workflow-dag-view")).toBeTruthy();
    });

    expect(screen.queryByTestId("detach-workflow-btn")).toBeNull();
  });

  it("shows confirmation dialog on detach click", async () => {
    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("detach-workflow-btn")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("detach-workflow-btn"));

    expect(screen.getByTestId("detach-confirm")).toBeTruthy();
    expect(screen.getByText(/Stop enforcing all gates/)).toBeTruthy();
  });

  it("calls detach API on confirm", async () => {
    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("detach-workflow-btn")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("detach-workflow-btn"));
    fireEvent.click(screen.getByTestId("detach-confirm"));

    await waitFor(() => {
      expect(mockDetach).toHaveBeenCalledWith("wf-1");
      expect(mockNotifySuccess).toHaveBeenCalledWith("Workflow detached");
    });
  });

  it("navigates to task on node click", async () => {
    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("dag-task-task-a")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("dag-task-task-a"));
    expect(mockNavigate).toHaveBeenCalledWith("/tasks/task-a");
  });

  it("shows gate count in header", async () => {
    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByText(/2 gates/)).toBeTruthy();
    });
  });

  it("renders failed gate state when upstream task is failed", async () => {
    const failedTasks: Task[] = [
      {
        id: "task-a",
        title: "Build",
        status: "failed",
        missionId: "m1",
        habitatId: "h1",
      } as unknown as Task,
      ...sampleTasks.slice(1),
    ];
    const failedWorkflow = {
      ...sampleWorkflow,
      gates: [
        {
          ...sampleWorkflow.gates[0],
          satisfied: false,
          gateType: "on_fail",
        },
      ],
    };
    mockGetForMission.mockResolvedValue(failedWorkflow);

    render(<WorkflowDagView missionId="m1" tasks={failedTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("dag-gate-gate-1")).toBeTruthy();
    });

    const gateElement = screen.getByTestId("dag-gate-gate-1");
    const path = gateElement.querySelector("path");
    expect(path?.getAttribute("stroke")).toBe("#ef4444");
  });

  it("handles workflow with no gates", async () => {
    const noGateWorkflow = {
      ...sampleWorkflow,
      gates: [],
    };
    mockGetForMission.mockResolvedValue(noGateWorkflow);

    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByText(/no gates/i)).toBeTruthy();
    });
  });

  it("renders same-pair parallel gates with distinct paths and independently selects and unblocks the manual gate", async () => {
    const parallelWorkflow = {
      ...sampleWorkflow,
      gates: [
        {
          id: "gate-manual",
          workflowId: "wf-1",
          upstreamTaskId: "task-a",
          downstreamTaskId: "task-b",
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
          id: "gate-complete",
          workflowId: "wf-1",
          upstreamTaskId: "task-a",
          downstreamTaskId: "task-b",
          gateType: "on_complete",
          satisfied: true,
          satisfiedAt: "2026-06-21T11:00:00Z",
          satisfiedByEventId: "evt-1",
          matchConfig: null,
          condition: null,
          recoveryTaskId: null,
          recoveryDepth: null,
        },
        {
          id: "gate-approve",
          workflowId: "wf-1",
          upstreamTaskId: "task-b",
          downstreamTaskId: "task-c",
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
    mockGetForMission.mockResolvedValue(parallelWorkflow);

    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("dag-gate-gate-manual")).toBeTruthy();
    });

    const manualEl = screen.getByTestId("dag-gate-gate-manual");
    const completeEl = screen.getByTestId("dag-gate-gate-complete");
    const approveEl = screen.getByTestId("dag-gate-gate-approve");

    const paths = [manualEl, completeEl, approveEl].map((gate) =>
      gate.querySelector('path[stroke]:not([stroke="transparent"])')?.getAttribute("d")?.trim(),
    );
    for (const path of paths) {
      expect(path).toMatch(/\S/);
    }
    expect(new Set(paths).size).toBe(3);

    fireEvent.click(completeEl);
    expect(screen.getByTestId("workflow-gate-panel").getAttribute("data-gate-id")).toBe(
      "gate-complete",
    );
    expect(screen.getByTestId("gate-state").textContent).toBe("Satisfied");
    expect(screen.queryByTestId("gate-unblock-btn")).toBeNull();

    fireEvent.click(manualEl);
    expect(screen.getByTestId("workflow-gate-panel").getAttribute("data-gate-id")).toBe(
      "gate-manual",
    );
    expect(screen.getByTestId("gate-state").textContent).toBe("Waiting");
    fireEvent.click(screen.getByTestId("gate-unblock-btn"));

    await waitFor(() => {
      expect(mockUnblockGate).toHaveBeenCalledWith("wf-1", "gate-manual");
    });

    fireEvent.keyDown(approveEl, { key: "Enter" });
    expect(screen.getByTestId("workflow-gate-panel").getAttribute("data-gate-id")).toBe(
      "gate-approve",
    );
    expect(approveEl.getAttribute("aria-pressed")).toBe("true");
  });

  it("hides manual unblock for non-admin on parallel manual gate while allowing inspection", async () => {
    const parallelWorkflow = {
      ...sampleWorkflow,
      gates: [
        {
          id: "gate-complete",
          workflowId: "wf-1",
          upstreamTaskId: "task-a",
          downstreamTaskId: "task-b",
          gateType: "on_complete",
          satisfied: true,
          satisfiedAt: "2026-06-21T11:00:00Z",
          satisfiedByEventId: "evt-1",
          matchConfig: null,
          condition: null,
          recoveryTaskId: null,
          recoveryDepth: null,
        },
        {
          id: "gate-manual",
          workflowId: "wf-1",
          upstreamTaskId: "task-a",
          downstreamTaskId: "task-b",
          gateType: "on_manual",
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
    mockGetForMission.mockResolvedValue(parallelWorkflow);

    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={false} />, {
      wrapper: createWrapper(),
    });

    await waitFor(() => {
      expect(screen.getByTestId("dag-gate-gate-manual")).toBeTruthy();
    });

    fireEvent.keyDown(screen.getByTestId("dag-gate-gate-manual"), { key: " " });
    expect(screen.getByTestId("workflow-gate-panel").getAttribute("data-gate-id")).toBe(
      "gate-manual",
    );
    expect(screen.queryByTestId("gate-unblock-btn")).toBeNull();
    expect(screen.getByText(/Admin access required/)).toBeTruthy();
  });

  it("keeps the cached graph on a failed background refresh and clears it on a successful Retry", async () => {
    const updatedWorkflow = { ...sampleWorkflow, gates: [sampleWorkflow.gates[0]] };
    let resolveRetry: (value: typeof sampleWorkflow) => void = () => {};
    const pendingRetry = new Promise<typeof sampleWorkflow>((resolve) => {
      resolveRetry = resolve;
    });
    mockGetForMission.mockReset();
    mockGetForMission
      .mockResolvedValueOnce(sampleWorkflow)
      .mockRejectedValueOnce(new ApiError("Internal server error", 500))
      .mockImplementationOnce(() => pendingRetry);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(qc),
    });
    await waitFor(() => expect(screen.getByTestId("workflow-dag-view")).toBeTruthy());

    await qc.invalidateQueries({ queryKey: ["workflow", "mission", "m1"] });

    await waitFor(() => expect(screen.getByTestId("workflow-dag-refresh-error")).toBeTruthy());
    expect(screen.getByTestId("workflow-dag-view")).toBeTruthy();
    expect(screen.queryByTestId("workflow-dag-error")).toBeNull();
    expect(screen.getByTestId("workflow-dag-refresh-error").textContent).toContain(
      "Internal server error",
    );
    expect(screen.getByTestId("workflow-dag-retry")).toBeTruthy();

    fireEvent.click(screen.getByTestId("workflow-dag-retry"));
    await waitFor(() =>
      expect((screen.getByTestId("workflow-dag-retry") as HTMLButtonElement).disabled).toBe(true),
    );
    resolveRetry(updatedWorkflow);

    await waitFor(() => expect(screen.queryByTestId("workflow-dag-refresh-error")).toBeNull());
    expect(screen.getByTestId("workflow-dag-view")).toBeTruthy();
    expect(screen.getByText(/1 gate/)).toBeTruthy();
    expect(screen.queryByText(/2 gates/)).toBeNull();
  });

  it.each([
    [
      "absent",
      new ApiError("No active workflow attached to this mission", 404),
      "workflow-dag-empty",
    ],
    ["denied", new ApiError("Forbidden", 403), "workflow-dag-denied"],
  ])(
    "shows %s instead of the cached graph when a later refetch establishes it",
    async (_label, refetchError, expectedTestId) => {
      mockGetForMission.mockReset();
      mockGetForMission
        .mockResolvedValueOnce(sampleWorkflow)
        .mockRejectedValueOnce(refetchError);
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
        wrapper: createWrapper(qc),
      });
      await waitFor(() => expect(screen.getByTestId("workflow-dag-view")).toBeTruthy());

      await qc.invalidateQueries({ queryKey: ["workflow", "mission", "m1"] });

      await waitFor(() => expect(screen.getByTestId(expectedTestId)).toBeTruthy());
      expect(screen.queryByTestId("workflow-dag-view")).toBeNull();
      expect(screen.queryByTestId("workflow-dag-refresh-error")).toBeNull();
    },
  );

  it("does not resurrect the cached graph after absent, then a failed refetch", async () => {
    mockGetForMission.mockReset();
    mockGetForMission
      .mockResolvedValueOnce(sampleWorkflow)
      .mockRejectedValueOnce(new ApiError("No active workflow attached to this mission", 404))
      .mockRejectedValueOnce(new ApiError("Internal server error", 500));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, {
      wrapper: createWrapper(qc),
    });
    await waitFor(() => expect(screen.getByTestId("workflow-dag-view")).toBeTruthy());
    await qc.invalidateQueries({ queryKey: ["workflow", "mission", "m1"] });
    await waitFor(() => expect(screen.getByTestId("workflow-dag-empty")).toBeTruthy());
    await qc.invalidateQueries({ queryKey: ["workflow", "mission", "m1"] });
    await waitFor(() => expect(screen.getByTestId("workflow-dag-error")).toBeTruthy());
    expect(screen.queryByTestId("workflow-dag-view")).toBeNull();
    expect(screen.queryByTestId("workflow-dag-refresh-error")).toBeNull();
  });

  it("keeps the recovered graph on a failed refetch after a successful read clears the latch", async () => {
    mockGetForMission.mockReset();
    mockGetForMission
      .mockResolvedValueOnce(sampleWorkflow)
      .mockRejectedValueOnce(new ApiError("No active workflow attached to this mission", 404))
      .mockResolvedValueOnce(sampleWorkflow)
      .mockRejectedValueOnce(new ApiError("Internal server error", 500));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<WorkflowDagView missionId="m1" tasks={sampleTasks} isAdmin={true} />, { wrapper: createWrapper(qc) });
    await waitFor(() => expect(screen.getByTestId("workflow-dag-view")).toBeTruthy());
    await qc.invalidateQueries({ queryKey: ["workflow", "mission", "m1"] });
    await waitFor(() => expect(screen.getByTestId("workflow-dag-empty")).toBeTruthy());
    await qc.invalidateQueries({ queryKey: ["workflow", "mission", "m1"] });
    await waitFor(() => expect(screen.getByTestId("workflow-dag-view")).toBeTruthy());
    await qc.invalidateQueries({ queryKey: ["workflow", "mission", "m1"] });
    await waitFor(() => expect(screen.getByTestId("workflow-dag-refresh-error")).toBeTruthy());
    expect(screen.getByTestId("workflow-dag-view")).toBeTruthy();
    expect(screen.queryByTestId("workflow-dag-error")).toBeNull();
  });

  it("keeps mission A withheld after mission B succeeds in the same mount", async () => {
    mockGetForMission.mockReset();
    let aCalls = 0;
    mockGetForMission.mockImplementation((missionId: string) => {
      if (missionId === "m2") return Promise.resolve(sampleWorkflow);
      aCalls += 1;
      if (aCalls === 1) return Promise.resolve(sampleWorkflow);
      if (aCalls === 2) return Promise.reject(new ApiError("No active workflow attached to this mission", 404));
      return Promise.reject(new ApiError("Internal server error", 500));
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (id: string) => <WorkflowDagView missionId={id} tasks={sampleTasks} isAdmin={true} />;
    const { rerender } = render(view("m1"), { wrapper: createWrapper(qc) });
    await waitFor(() => expect(screen.getByTestId("workflow-dag-view")).toBeTruthy());
    await qc.invalidateQueries({ queryKey: ["workflow", "mission", "m1"] });
    await waitFor(() => expect(screen.getByTestId("workflow-dag-empty")).toBeTruthy());
    rerender(view("m2"));
    await waitFor(() => expect(screen.getByTestId("workflow-dag-view")).toBeTruthy());
    await qc.refetchQueries({ queryKey: ["workflow", "mission", "m1"], type: "all" });
    rerender(view("m1"));
    await waitFor(() => expect(screen.getByTestId("workflow-dag-error")).toBeTruthy());
    expect(screen.queryByTestId("workflow-dag-view")).toBeNull();
    expect(screen.queryByTestId("workflow-dag-refresh-error")).toBeNull();
  });
});
