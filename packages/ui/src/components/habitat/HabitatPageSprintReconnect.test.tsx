import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import App from "../../App.js";

class Stream {
  static instances: Stream[] = [];
  handlers: Record<string, (event: any) => void> = {};
  close = vi.fn();
  constructor(public url: string) {
    Stream.instances.push(this);
  }
  addEventListener(type: string, handler: (event: any) => void) {
    this.handlers[type] = handler;
  }
  emit(type: string) {
    this.handlers[type]?.({});
  }
  message(event: object) {
    this.handlers.message?.({ data: JSON.stringify(event) });
  }
}

type SprintState = {
  id: string;
  habitatId: string;
  name: string;
  goal: string;
  startDate: string;
  endDate: string;
  status: string;
  committedMissionIds: string[];
  completedMissionIds: string[];
  capacityMinutes: null;
  notes: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

function makeSprint(status: string): SprintState {
  return {
    id: "sprint-1",
    habitatId: "h1",
    name: "Sprint Alpha",
    goal: "Ship",
    startDate: "2026-06-01",
    endDate: "2026-06-14",
    status,
    committedMissionIds: ["m-1"],
    completedMissionIds: [],
    capacityMinutes: null,
    notes: "",
    createdBy: "user-1",
    createdAt: "2026-06-01T00:00:00Z",
    updatedAt: "2026-06-01T00:00:00Z",
  };
}

const mission = {
  id: "m-1",
  habitatId: "h1",
  title: "Mission One",
  description: "",
  acceptanceCriteria: "",
  priority: "medium",
  status: "in_progress",
  labels: [],
  dependsOn: [],
  blocks: [],
  progress: { total: 0, pending: 0, claimed: 0, inProgress: 0, submitted: 0, approved: 0, done: 0, failed: 0, rejected: 0, percentage: 0 },
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
};

const habitatPath = "/api/habitats/h1";
const sprintListPath = "/api/habitats/h1/sprints";
const activeSprintPath = "/api/habitats/h1/sprints/active";

function installServer(initial: SprintState) {
  const state = { sprint: { ...initial }, missions: [mission, { ...mission, id: "m-2", title: "Mission Two" }] };
  const requests: { method: string; url: string }[] = [];
  let holdingSprintReads = false;
  let holdingHabitatReads = false;
  const heldReleasers: Array<() => void> = [];
  const heldHabitatReleasers: Array<() => void> = [];
  const maybeHold = (body: unknown) => {
    if (!holdingSprintReads) return null;
    let release!: () => void;
    const pending = new Promise<Response>((resolve) => {
      release = () =>
        resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
    });
    heldReleasers.push(release);
    return pending;
  };
  const maybeHoldHabitat = (body: unknown) => holdingHabitatReads ? new Promise<Response>((resolve) => heldHabitatReleasers.push(() => resolve(new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } })))) : null;
  const respond = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      requests.push({ method, url });
      if (url.includes("/api/auth/stream-token")) return respond({ token: "stream" });
      if (method === "GET" && url === habitatPath)
        return maybeHoldHabitat({ habitat: { id: "h1", name: "Habitat One" }, columns: [], missions: state.missions.map((m) => ({ ...m })) }) ?? respond({ habitat: { id: "h1", name: "Habitat One" }, columns: [], missions: state.missions });
      if (method === "GET" && url === sprintListPath)
        return maybeHold({ sprints: [{ ...state.sprint }] }) ?? respond({ sprints: [state.sprint] });
      if (method === "GET" && url === activeSprintPath)
        return (
          maybeHold({ sprint: state.sprint.status === "active" ? { ...state.sprint } : null }) ??
          respond({ sprint: state.sprint.status === "active" ? state.sprint : null })
        );
      if (method === "POST" && /^\/api\/sprints\/[^/]+\/complete$/.test(url)) {
        if (state.sprint.status !== "active") return respond({ error: "Sprint is already completed" }, 400);
        state.sprint = { ...state.sprint, status: "completed" };
        return respond({ sprint: state.sprint });
      }
      if (method === "POST" && /^\/api\/sprints\/[^/]+\/(start|cancel)$/.test(url))
        return respond({ sprint: state.sprint });
      if (/^\/api\/sprints\/[^/]+\/metrics$/.test(url))
        return respond({ completionPercentage: 0, completedTasks: 0, totalTasks: 1, velocity: 0, remainingDays: 7, carryOverCount: 0, plannedMinutes: null, loggedEffortMinutes: 0, isOnTrack: true, warnings: [] });
      if (/^\/api\/sprints\/[^/]+\/burndown$/.test(url)) return respond({ data: [] });
      if (/^\/api\/sprints\/[^/]+\/carry-over$/.test(url)) return respond({ carriedOverMissions: [], warnings: [] });
      if (url === "/api/agents") return respond({ agents: [] });
      if (url.endsWith("/tasks")) return respond({ tasks: [] });
      if (url.includes("/saved-filters")) return respond({ savedFilters: [] });
      if (url.includes("/missions")) return respond({ missions: [], total: 0 });
      return respond({
        missions: [],
        total: 0,
        savedFilters: [],
        agents: [],
        tasks: [],
        data: [],
        events: [],
        anomalies: [],
        columns: [],
        sprints: [],
        sprint: null,
        habitat: { id: "h1", name: "Habitat One" },
        notifications: [],
        subscriptions: [],
        pulse: [],
        insights: [],
        skills: [],
        signals: [],
      });
    }),
  );
  const fetches = (path: string) => requests.filter((r) => r.method === "GET" && r.url === path).length;
  return {
    state,
    fetches,
    holdSprintReads: () => {
      holdingSprintReads = true;
    },
    releaseSprintReads: (fromIndex = 0) => {
      holdingSprintReads = false;
      heldReleasers.splice(fromIndex).forEach((release) => release());
    },
    holdHabitatReads: () => { holdingHabitatReads = true; },
    releaseHabitatReads: () => { holdingHabitatReads = false; heldHabitatReleasers.splice(0).forEach((r) => r()); },
  };
}

async function renderOpenPanel() {
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/habitats/h1");
  render(<App />);
  const opener = await screen.findByRole("button", { name: /Open sprint management/ });
  fireEvent.click(opener);
  await screen.findByRole("button", { name: "Complete sprint Sprint Alpha" });
}

async function expandPanel() {
  fireEvent.click(await screen.findByRole("button", { name: /Open sprint management/ }));
  const panel = within(screen.getByRole("dialog", { name: "Sprint Management" }));
  fireEvent.click(await panel.findByText("Sprint Alpha"));
  return panel;
}

async function renderExpandedPanel() {
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/habitats/h1");
  render(<App />);
  return expandPanel();
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  Stream.instances = [];
});

it("converges an open Sprint panel after a stream-only reconnect gap", async () => {
  const { state, fetches } = installServer(makeSprint("active"));
  await renderOpenPanel();
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  const listBefore = fetches(sprintListPath);
  const activeBefore = fetches(activeSprintPath);

  // Stream drops; a peer completes the sprint during the gap (no event reaches us).
  act(() => Stream.instances[0].emit("error"));
  state.sprint = { ...state.sprint, status: "completed" };

  await waitFor(() => expect(Stream.instances).toHaveLength(2), { timeout: 2500 });
  act(() => Stream.instances[1].emit("open"));

  await waitFor(() => expect(fetches(sprintListPath)).toBeGreaterThan(listBefore));
  await waitFor(() => expect(fetches(activeSprintPath)).toBeGreaterThan(activeBefore));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Complete sprint Sprint Alpha" })).toBeNull(),
  );
});

it("refreshes Sprint data when a stale Complete action is refused", async () => {
  const { state, fetches } = installServer(makeSprint("active"));
  await renderOpenPanel();
  const listBefore = fetches(sprintListPath);
  const activeBefore = fetches(activeSprintPath);

  // A peer completed it first; our panel still shows the stale Complete action.
  state.sprint = { ...state.sprint, status: "completed" };
  fireEvent.click(screen.getByRole("button", { name: "Complete sprint Sprint Alpha" }));

  expect(await screen.findByText(/Sprint is already completed/)).toBeTruthy();
  await waitFor(() => expect(fetches(sprintListPath)).toBeGreaterThan(listBefore));
  await waitFor(() => expect(fetches(activeSprintPath)).toBeGreaterThan(activeBefore));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Complete sprint Sprint Alpha" })).toBeNull(),
  );
});

it("does not let a pre-gap in-flight Sprint read satisfy the reconnect invalidation", async () => {
  const { state, fetches, holdSprintReads, releaseSprintReads } = installServer(makeSprint("active"));
  holdSprintReads();
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/habitats/h1");
  render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: /Open sprint management/ }));
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  await waitFor(() => {
    expect(fetches(sprintListPath)).toBe(1);
    expect(fetches(activeSprintPath)).toBe(1);
  });

  // Stream drops with the initial Sprint reads still in flight; a peer
  // completes the Sprint before those held responses are released.
  act(() => Stream.instances[0].emit("error"));
  state.sprint = { ...state.sprint, status: "completed" };
  await waitFor(() => expect(Stream.instances).toHaveLength(2), { timeout: 2500 });
  act(() => Stream.instances[1].emit("open"));
  await act(async () => {
    await Promise.resolve();
  });
  releaseSprintReads();

  await waitFor(() => {
    expect(fetches(sprintListPath)).toBeGreaterThan(1);
    expect(fetches(activeSprintPath)).toBeGreaterThan(1);
  });
  await screen.findByText("Completed");
  expect(screen.queryByRole("button", { name: "Complete sprint Sprint Alpha" })).toBeNull();
});

it("still refreshes after a normally delivered sprint.completed event (control)", async () => {
  const { state, fetches } = installServer(makeSprint("active"));
  await renderOpenPanel();
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  const listBefore = fetches(sprintListPath);
  const activeBefore = fetches(activeSprintPath);

  state.sprint = { ...state.sprint, status: "completed" };
  act(() =>
    Stream.instances[0].message({
      type: "sprint.completed",
      data: { sprintId: "sprint-1", habitatId: "h1" },
    }),
  );

  await waitFor(() => {
    expect(fetches(sprintListPath)).toBe(listBefore + 1);
    expect(fetches(activeSprintPath)).toBe(activeBefore + 1);
  });
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Complete sprint Sprint Alpha" })).toBeNull(),
  );
  expect(fetches(sprintListPath)).toBe(listBefore + 1);
  expect(fetches(activeSprintPath)).toBe(activeBefore + 1);
});

it("does not let a pre-event held Sprint read satisfy a delivered sprint.completed invalidation", async () => {
  const { state, fetches, holdSprintReads, releaseSprintReads } = installServer(makeSprint("active"));
  holdSprintReads();
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/habitats/h1");
  render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: /Open sprint management/ }));
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  await waitFor(() => {
    expect(fetches(sprintListPath)).toBe(1);
    expect(fetches(activeSprintPath)).toBe(1);
  });

  state.sprint = { ...state.sprint, status: "completed" };
  act(() =>
    Stream.instances[0].message({
      type: "sprint.completed",
      data: { sprintId: "sprint-1", habitatId: "h1" },
    }),
  );

  await waitFor(() => {
    expect(fetches(sprintListPath)).toBe(2);
    expect(fetches(activeSprintPath)).toBe(2);
  });

  releaseSprintReads(2);
  await screen.findByText("Completed");
  expect(screen.queryByRole("button", { name: "Complete sprint Sprint Alpha" })).toBeNull();

  releaseSprintReads();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(screen.getByText("Completed")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Complete sprint Sprint Alpha" })).toBeNull();
  expect(fetches(sprintListPath)).toBe(2);
  expect(fetches(activeSprintPath)).toBe(2);
});

it("refreshes open Sprint panel Mission data after a stream-only reconnect gap", async () => {
  const { state, fetches } = installServer(makeSprint("planning"));
  const panel = await renderExpandedPanel();
  await panel.findByText("Mission Two");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  const detailBefore = fetches(habitatPath);

  act(() => Stream.instances[0].emit("error"));
  state.missions = [{ ...mission, title: "Mission One Renamed" }];
  await waitFor(() => expect(Stream.instances).toHaveLength(2), { timeout: 2500 });
  act(() => Stream.instances[1].emit("open"));

  await waitFor(() => expect(fetches(habitatPath)).toBeGreaterThan(detailBefore));
  await panel.findByText("Mission One Renamed");
  expect(panel.queryByText("Mission One")).toBeNull();
  expect(panel.queryByText("Mission Two")).toBeNull();
  expect(fetches("/api/habitats/h2")).toBe(0);
});

it("does not let a pre-gap in-flight Habitat read satisfy the reconnect refresh", async () => {
  const { state, fetches, holdHabitatReads, releaseHabitatReads } = installServer(makeSprint("planning"));
  holdHabitatReads();
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/habitats/h1");
  render(<App />);
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  await waitFor(() => expect(fetches(habitatPath)).toBeGreaterThan(0));
  const detailBefore = fetches(habitatPath);

  // Cold first Habitat read still in flight (no data yet) when the stream drops.
  act(() => Stream.instances[0].emit("error"));
  state.missions = [{ ...mission, title: "Mission One Renamed" }];
  await waitFor(() => expect(Stream.instances).toHaveLength(2), { timeout: 2500 });
  act(() => Stream.instances[1].emit("open"));
  await act(async () => { await Promise.resolve(); });
  releaseHabitatReads();

  await waitFor(() => expect(fetches(habitatPath)).toBeGreaterThan(detailBefore));
  const panel = await expandPanel();
  await panel.findByText("Mission One Renamed");
});
