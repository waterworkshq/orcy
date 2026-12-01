import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SprintPlanningPanel } from "./SprintPlanningPanel.js";

function makeSprint(overrides: Partial<{
  id: string;
  name: string;
  status: "planning" | "active" | "completed" | "cancelled";
  committedMissionIds: string[];
}> = {}) {
  return {
    id: overrides.id ?? "sprint-1",
    habitatId: "hab-1",
    name: overrides.name ?? "Sprint Alpha",
    goal: "Ship",
    startDate: "2026-06-01",
    endDate: "2026-06-14",
    status: overrides.status ?? "planning",
    committedMissionIds: overrides.committedMissionIds ?? ["m-1"],
    completedMissionIds: [],
    capacityMinutes: null,
    notes: "",
    createdBy: "user-1",
    createdAt: "2026-06-01T00:00:00Z",
    updatedAt: "2026-06-01T00:00:00Z",
  };
}

function createSyntheticTransport(options: {
  sprints: ReturnType<typeof makeSprint>[];
  activeSprint: ReturnType<typeof makeSprint> | null;
  onStart?: (sprintId: string) => Promise<void> | void;
  onComplete?: (sprintId: string) => Promise<void> | void;
  onCancel?: (sprintId: string) => Promise<void> | void;
}) {
  const requests: { method: string; url: string }[] = [];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    requests.push({ method, url });

    let data: unknown;
    if (method === "GET" && url === "/api/habitats/hab-1") {
      data = { missions: [{ id: "m-1", title: "Mission One" }] };
    } else if (method === "GET" && url === "/api/habitats/hab-1/sprints") {
      data = { sprints: options.sprints };
    } else if (method === "GET" && url === "/api/habitats/hab-1/sprints/active") {
      data = { sprint: options.activeSprint };
    } else if (method === "GET" && url === "/api/habitats/hab-1/tasks") {
      data = { tasks: [{ id: "t-1", missionId: "m-1", status: "pending" }] };
    } else if (method === "GET" && /^\/api\/sprints\/[^/]+\/metrics$/.test(url)) {
      data = {
        completionPercentage: 0,
        completedTasks: 0,
        totalTasks: 1,
        velocity: 0,
        remainingDays: 7,
        carryOverCount: 0,
        plannedMinutes: null,
        loggedEffortMinutes: 0,
        isOnTrack: true,
        warnings: [],
      };
    } else if (method === "GET" && /^\/api\/sprints\/[^/]+\/burndown$/.test(url)) {
      data = { data: [] };
    } else if (method === "GET" && /^\/api\/sprints\/[^/]+\/carry-over$/.test(url)) {
      data = { carriedOverMissions: [], warnings: [] };
    } else if (method === "POST" && /^\/api\/sprints\/([^/]+)\/start$/.test(url)) {
      const id = url.match(/^\/api\/sprints\/([^/]+)\/start$/)![1];
      await options.onStart?.(id);
      data = { sprint: makeSprint({ id, status: "active" }) };
    } else if (method === "POST" && /^\/api\/sprints\/([^/]+)\/complete$/.test(url)) {
      const id = url.match(/^\/api\/sprints\/([^/]+)\/complete$/)![1];
      await options.onComplete?.(id);
      data = { sprint: makeSprint({ id, status: "completed" }) };
    } else if (method === "POST" && /^\/api\/sprints\/([^/]+)\/cancel$/.test(url)) {
      const id = url.match(/^\/api\/sprints\/([^/]+)\/cancel$/)![1];
      await options.onCancel?.(id);
      data = { sprint: makeSprint({ id, status: "cancelled" }) };
    } else {
      throw new Error(`Unexpected request: ${method} ${url}`);
    }

    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });

  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, requests };
}

function renderRealPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <SprintPlanningPanel habitatId="hab-1" onClose={() => {}} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SprintPlanningPanel mounted SprintCard controls", () => {
  it("renders planning, active, and completed cards without nested interactive controls or React warnings", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const activeSprint = makeSprint({ id: "sprint-active", name: "Active Sprint", status: "active" });
    const planningSprint = makeSprint({ id: "sprint-plan", name: "Planned Sprint", status: "planning" });
    const completedSprint = makeSprint({ id: "sprint-done", name: "Done Sprint", status: "completed" });

    createSyntheticTransport({
      sprints: [activeSprint, planningSprint, completedSprint],
      activeSprint,
    });

    const { container } = renderRealPanel();

    const activeExpand = await screen.findByRole("button", { name: /^Active Sprint\b/ });
    const planExpand = screen.getByRole("button", { name: /^Planned Sprint\b/ });
    const doneExpand = screen.getByRole("button", { name: /^Done Sprint\b/ });

    const completeBtn = screen.getByRole("button", { name: "Complete sprint Active Sprint" });
    const activeCancelBtn = screen.getByRole("button", { name: "Cancel sprint Active Sprint" });
    const startBtn = screen.getByRole("button", { name: "Start sprint Planned Sprint" });
    const planCancelBtn = screen.getByRole("button", { name: "Cancel sprint Planned Sprint" });

    expect(
      container.querySelectorAll(
        "button button, button a, button input, button select, button textarea, a button, [role='button'] button, button [role='button']",
      ),
    ).toHaveLength(0);

    expect(activeExpand.contains(completeBtn)).toBe(false);
    expect(activeExpand.contains(activeCancelBtn)).toBe(false);
    expect(planExpand.contains(startBtn)).toBe(false);
    expect(planExpand.contains(planCancelBtn)).toBe(false);

    // Preservation control: completed sprint card exposes expansion only (no lifecycle actions).
    expect(doneExpand).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "Cancel sprint Done Sprint" })).toBeNull();

    const errorCalls = errorSpy.mock.calls.map((args) => args.join(" "));
    // React logs the raw format string ("%s cannot be a descendant of <%s>"), so match the wording, not the tag.
    const nestingWarnings = errorCalls.filter((msg) =>
      /cannot be a descendant of|cannot contain a nested/i.test(msg),
    );
    expect(nestingWarnings).toEqual([]);
  });

  it("exposes expansion state and supports independent focus and expansion toggling", async () => {
    const activeSprint = makeSprint({ id: "sprint-active", name: "Active Sprint", status: "active" });
    const planningSprint = makeSprint({ id: "sprint-plan", name: "Planned Sprint", status: "planning" });

    createSyntheticTransport({
      sprints: [activeSprint, planningSprint],
      activeSprint,
    });

    renderRealPanel();

    const planExpand = await screen.findByRole("button", { name: /^Planned Sprint\b/ });
    const startBtn = screen.getByRole("button", { name: "Start sprint Planned Sprint" });
    const planCancelBtn = screen.getByRole("button", { name: "Cancel sprint Planned Sprint" });

    for (const control of [planExpand, startBtn, planCancelBtn]) {
      expect(control.tagName).toBe("BUTTON");
      expect(control).toHaveAttribute("type", "button");
      control.focus();
      expect(document.activeElement).toBe(control);
    }

    expect(planExpand).toHaveAttribute("aria-expanded", "false");
    expect(planExpand).not.toHaveAttribute("aria-controls");

    fireEvent.click(planExpand);
    expect(planExpand).toHaveAttribute("aria-expanded", "true");
    const controlsId = planExpand.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();
    const details = document.getElementById(controlsId!);
    expect(details).not.toBeNull();
    expect(within(details!).getByText("Committed Missions")).toBeInTheDocument();

    fireEvent.click(planExpand);
    expect(planExpand).toHaveAttribute("aria-expanded", "false");
    expect(planExpand).not.toHaveAttribute("aria-controls");
    expect(document.getElementById(controlsId!)).toBeNull();
  });

  it("preserves Start, Complete, and Cancel confirmation without accidentally toggling expansion", async () => {
    const activeSprint = makeSprint({ id: "sprint-active", name: "Active Sprint", status: "active" });
    const planningSprint = makeSprint({ id: "sprint-plan", name: "Planned Sprint", status: "planning" });

    const { requests } = createSyntheticTransport({
      sprints: [activeSprint, planningSprint],
      activeSprint,
    });

    renderRealPanel();

    const activeExpand = await screen.findByRole("button", { name: /^Active Sprint\b/ });
    const planExpand = screen.getByRole("button", { name: /^Planned Sprint\b/ });
    const startBtn = screen.getByRole("button", { name: "Start sprint Planned Sprint" });
    const completeBtn = screen.getByRole("button", { name: "Complete sprint Active Sprint" });
    const planCancelBtn = screen.getByRole("button", { name: "Cancel sprint Planned Sprint" });

    fireEvent.click(startBtn);
    await waitFor(() => {
      expect(requests).toContainEqual({ method: "POST", url: "/api/sprints/sprint-plan/start" });
    });
    expect(planExpand).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(completeBtn);
    await waitFor(() => {
      expect(requests).toContainEqual({ method: "POST", url: "/api/sprints/sprint-active/complete" });
    });
    expect(activeExpand).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(planCancelBtn);
    expect(planExpand).toHaveAttribute("aria-expanded", "false");

    const dialogs = screen.getAllByRole("dialog");
    const confirmDialog = dialogs.find((d) => within(d).queryByRole("heading", { name: "Cancel Sprint" }));
    expect(confirmDialog).toBeTruthy();

    fireEvent.click(within(confirmDialog!).getByRole("button", { name: /^Cancel Sprint$/ }));
    await waitFor(() => {
      expect(requests).toContainEqual({ method: "POST", url: "/api/sprints/sprint-plan/cancel" });
    });
    expect(planExpand).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps action controls disabled and busy-stable while a mutation is in flight", async () => {
    const activeSprint = makeSprint({ id: "sprint-active", name: "Active Sprint", status: "active" });
    const planningSprint = makeSprint({ id: "sprint-plan", name: "Planned Sprint", status: "planning" });

    let resolveStart!: () => void;
    const startDeferred = new Promise<void>((resolve) => {
      resolveStart = resolve;
    });

    const { requests } = createSyntheticTransport({
      sprints: [activeSprint, planningSprint],
      activeSprint,
      onStart: () => startDeferred,
    });

    renderRealPanel();

    const planExpand = await screen.findByRole("button", { name: /^Planned Sprint\b/ });
    const startBtn = screen.getByRole("button", { name: "Start sprint Planned Sprint" });
    const planCancelBtn = screen.getByRole("button", { name: "Cancel sprint Planned Sprint" });
    const completeBtn = screen.getByRole("button", { name: "Complete sprint Active Sprint" });
    const activeCancelBtn = screen.getByRole("button", { name: "Cancel sprint Active Sprint" });

    fireEvent.click(startBtn);

    await waitFor(() => {
      expect(startBtn).toBeDisabled();
      expect(planCancelBtn).toBeDisabled();
      expect(completeBtn).toBeDisabled();
      expect(activeCancelBtn).toBeDisabled();
    });

    // Repeated clicks while disabled must not trigger duplicate mutations or open confirmation.
    fireEvent.click(startBtn);
    fireEvent.click(planCancelBtn);
    expect(requests.filter((r) => r.method === "POST")).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "Cancel Sprint" })).toBeNull();

    // Expansion remains independent while action controls are busy.
    fireEvent.click(planExpand);
    expect(planExpand).toHaveAttribute("aria-expanded", "true");

    resolveStart();

    await waitFor(() => {
      expect(startBtn).not.toBeDisabled();
      expect(planCancelBtn).not.toBeDisabled();
      expect(completeBtn).not.toBeDisabled();
      expect(activeCancelBtn).not.toBeDisabled();
    });
  });
});
