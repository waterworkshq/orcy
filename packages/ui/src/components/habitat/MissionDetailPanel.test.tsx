import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { FeatureDetailPanel } from "./MissionDetailPanel.js";
import { useHabitatStore } from "../../store/habitatStore.js";
import type { MissionStatus } from "../../types/index.js";

const state = vi.hoisted(() => ({ mission: null as Record<string, unknown> | null }));
vi.mock("../../lib/useHabitatData.js", () => ({
  useMission: () => ({ data: state.mission ? { mission: state.mission } : undefined }),
  useMissionDetails: () => ({ data: { tasks: [], events: [], progress: { completed: 0, total: 0, percentage: 0 } }, isLoading: false }),
  useMissionExternalLinks: () => ({ data: { externalLinks: [] } }),
}));
vi.mock("../../api/index.js", () => ({ api: { missions: { delete: vi.fn(), decompose: vi.fn(), archive: vi.fn(), unarchive: vi.fn() } } }));
vi.mock("./MissionCodeEvidence.js", () => ({ MissionCodeEvidence: () => null }));
vi.mock("./CreateTaskForm.js", () => ({ CreateTaskForm: ({ open }: { open: boolean }) => (open ? <div data-testid="create-task-form" /> : null) }));

function renderPanel(status: MissionStatus, isArchived = false) {
  state.mission = { id: "m1", habitatId: "h1", title: "Mission One", description: "", acceptanceCriteria: "", priority: "medium", status, labels: [], dependsOn: [], isArchived };
  useHabitatStore.setState({ selectedMissionId: "m1" });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={qc}><FeatureDetailPanel /></QueryClientProvider>);
  return { ...view, rerenderPanel: () => view.rerender(<QueryClientProvider client={qc}><FeatureDetailPanel /></QueryClientProvider>) };
}
const addTaskButton = () => screen.queryByRole("button", { name: /Add Task/ }) as HTMLButtonElement | null;

describe("MissionDetailPanel Add Task", () => {
  beforeEach(() => { state.mission = null; });
  afterEach(() => { cleanup(); useHabitatStore.setState({ selectedMissionId: null }); });

  it.each(["not_started", "in_progress", "review"] as const)("opens the form for an unarchived %s Mission", (status) => {
    renderPanel(status);
    const button = addTaskButton();
    expect(button?.disabled).toBe(false);
    fireEvent.click(button!);
    expect(screen.getByTestId("create-task-form")).toBeTruthy();
  });

  it.each(["done", "failed"] as const)("offers no enabled Add Task for a %s Mission", (status) => {
    renderPanel(status);
    const button = addTaskButton();
    expect(button === null || button.disabled).toBe(true);
    expect(screen.getByTitle("Mission is closed")).toBeTruthy();
    if (button) fireEvent.click(button);
    expect(screen.queryByTestId("create-task-form")).toBeNull();
  });

  it("keeps an open form mounted when the Mission goes done", () => {
    const view = renderPanel("in_progress");
    fireEvent.click(addTaskButton()!);
    state.mission = { ...state.mission, status: "done" };
    view.rerenderPanel();
    expect(screen.getByTestId("create-task-form")).toBeTruthy();
    expect(addTaskButton()?.disabled).toBe(true);
  });

  it("offers no enabled Add Task for an archived Mission", () => {
    renderPanel("in_progress", true);
    const button = addTaskButton();
    expect(button === null || button.disabled).toBe(true);
    expect(screen.getByTitle("Mission is archived")).toBeTruthy();
    if (button) fireEvent.click(button);
    expect(screen.queryByTestId("create-task-form")).toBeNull();
  });
});
