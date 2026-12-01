import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { TaskDependencies } from "../habitat/TaskDependencies.js";
import { SessionStateProvider } from "../../lib/sessionState.js";
import { useModalStore } from "../../store/modalStore.js";
import type { Task } from "../../types/index.js";
import { AppShell } from "./AppShell.js";

// Keep the real shell, modal store, queries, and dependencies UI. The shell
// chrome is unrelated to opening the modal and would add its own reads.
vi.mock("../habitat/SideNavBar.js", () => ({ SideNavBar: () => null }));
vi.mock("./TopAppBar.js", () => ({ TopAppBar: () => null }));

const task: Task = {
  id: "task-1",
  missionId: "mission-1",
  title: "Ship checklist",
  description: "",
  status: "pending",
  priority: "medium",
  assignedAgentId: null,
  delegatedToAgentId: null,
  requiredDomain: "frontend",
  claimedAt: null,
  startedAt: null,
  submittedAt: null,
  completedAt: null,
  rejectedCount: 0,
  rejectionReason: null,
  result: null,
  order: 0,
  createdBy: "human-1",
  createdAt: "2026-11-20T10:00:00Z",
  updatedAt: "2026-11-20T10:00:00Z",
  artifacts: [],
  requiredCapabilities: [],
  labels: [],
  version: 1,
  lastActivityAt: null,
  estimatedMinutes: null,
  actualMinutes: null,
  cycleTimeMinutes: null,
  leadTimeMinutes: null,
  estimationAccuracy: null,
  retryPolicy: null,
  retryCount: 0,
  nextRetryAt: null,
};

function openTask(dependencies: unknown, status = 200) {
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    if ((init?.method ?? "GET") !== "GET") throw new Error("Unexpected write");
    switch (input) {
      case "/api/tasks/task-1/details":
        // Matches the served detail envelope. Dependency edges come from their own route.
        return Response.json({
          task,
          mission: {
            id: "mission-1",
            title: "Release mission",
            description: "",
            acceptanceCriteria: "",
            priority: "medium",
            status: "in_progress",
            dueAt: null,
            slaMinutes: null,
          },
          siblingTasks: [],
          subtasks: [],
          pullRequests: [],
          pipelineEvents: [],
          events: [],
          comments: [],
          totalComments: 0,
          attachments: [],
          watchers: [],
          isWatching: false,
          habitatContext: { name: "Release habitat", columns: [] },
          canEditMetadata: false,
        });
      case "/api/tasks/task-1/dependencies":
        return Response.json(dependencies, { status });
      case "/api/agents":
        return Response.json({ agents: [] });
      case "/api/missions/mission-1/tasks":
        // The old implementation used these siblings to offer an Add action.
        return Response.json({ tasks: [{ id: "candidate", title: "Sibling candidate", status: "pending" }], total: 1 });
      default:
        throw new Error(`Unexpected request to ${String(input)}`);
    }
  });
  vi.stubGlobal("fetch", fetchMock);

  render(
    <SessionStateProvider>
      <MemoryRouter>
        <Routes>
          <Route element={<AppShell />}>
            <Route index element={<div />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </SessionStateProvider>,
  );
  act(() => useModalStore.getState().openModal(task.id));
  return fetchMock;
}

afterEach(() => {
  cleanup();
  useModalStore.getState().closeModal();
  vi.unstubAllGlobals();
});

const crossHabitatEdge = {
  taskId: "remote-approval",
  title: "Other habitat approval",
  status: "in_progress",
  completedAt: null,
};

it.each([false, true])("shows authorized dependencies as plain rows (include local and reverse edges: %s)", async (includeLocalEdges) => {
  const fetchMock = openTask({
    dependsOn: includeLocalEdges
      ? [{ taskId: "local", title: "Local checklist", status: "done", completedAt: task.updatedAt }, crossHabitatEdge]
      : [crossHabitatEdge],
    blocking: includeLocalEdges
      ? [{ taskId: "reverse", title: "Publish release", status: "pending" }]
      : [],
  });

  const modal = within(await screen.findByRole("dialog"));
  expect(await modal.findByText(crossHabitatEdge.title)).toBeVisible();
  const section = within(modal.getByRole("region", { name: "Dependencies" }));
  expect(section.getByText("in progress")).toBeVisible();
  expect(section.getByRole("heading", { name: /Depends On/i })).toBeVisible();
  if (includeLocalEdges) {
    expect(section.getByText("Local checklist")).toBeVisible();
    expect(section.getByText("done")).toBeVisible();
    expect(section.getByRole("heading", { name: /Blocking/i })).toBeVisible();
    expect(section.getByText("Publish release")).toBeVisible();
    expect(section.getByText("pending")).toBeVisible();
  }
  expect(section.queryByRole("button")).not.toBeInTheDocument();
  expect(section.queryByRole("link")).not.toBeInTheDocument();
  expect(modal.queryByRole("button", { name: "Add dependency" })).not.toBeInTheDocument();
  expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method ?? "GET"])).toEqual(
    expect.arrayContaining([["/api/tasks/task-1/dependencies", "GET"]]),
  );
  expect(fetchMock.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
  expect(fetchMock.mock.calls.some(([url]) => url === "/api/missions/mission-1/tasks")).toBe(false);
});

it("shows the empty state after a successful dependency read", async () => {
  openTask({ dependsOn: [], blocking: [] });
  expect(await screen.findByText("No dependencies.")).toBeVisible();
});

it("reports a refused dependency read as unavailable", async () => {
  openTask({ error: "Forbidden" }, 403);
  expect(await screen.findByText("Could not load dependencies.")).toBeVisible();
  expect(screen.queryByText("No dependencies.")).not.toBeInTheDocument();
});

it("keeps the editable dependency component's select, add and remove actions", async () => {
  const existing: Task = { ...task, id: "existing", title: "Existing dependency" };
  const onSelectTask = vi.fn();
  const onRemoveDependency = vi.fn(async () => {});
  const onAddDependency = vi.fn(async () => {});
  render(
    <TaskDependencies
      task={{ dependsOn: [existing.id] }}
      taskId={task.id}
      dependencies={[existing]}
      crossHabitatDependsOn={[]}
      blockedBy={[]}
      blocking={[]}
      boardTasks={[{ id: "candidate", title: "Sibling candidate", status: "pending" }]}
      onSelectTask={onSelectTask}
      onRemoveDependency={onRemoveDependency}
      onAddDependency={onAddDependency}
      addingDep={false}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: /Existing dependency/ }));
  expect(onSelectTask).toHaveBeenCalledWith(existing.id);
  fireEvent.click(screen.getByTitle("Remove dependency"));
  expect(onRemoveDependency).toHaveBeenCalledWith(existing.id);
  fireEvent.click(screen.getByRole("button", { name: "Add dependency" }));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "candidate" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add" })));
  expect(onAddDependency).toHaveBeenCalledWith("candidate");
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
});
