import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import type { QueryClient } from "@tanstack/react-query";
import App from "../../App.js";
import { queryKeys } from "../../lib/queryKeys.js";
import type { Pulse, ProjectInsight, Task } from "../../types/index.js";

// Capture the app's real session QueryClient (created inside SessionStateProvider)
// without mocking it: pass the actual hook through and remember the instance.
const captured = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-query")>();
  return {
    ...actual,
    useQueryClient: () => {
      const client = actual.useQueryClient();
      captured.client = client;
      return client;
    },
  };
});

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
const tasksPath = "/api/habitats/h1/tasks";
const pulsePath = "/api/habitats/h1/pulse";
const insightsPath = "/api/habitats/h1/insights";

const baseTask: Task = {
  id: "task-1",
  missionId: "m-1",
  title: "Pre-gap task title",
  description: "",
  status: "pending",
  priority: "high",
  assignedAgentId: null,
  delegatedToAgentId: null,
  requiredDomain: null,
  requiredCapabilities: [],
  estimatedMinutes: 60,
  rejectionReason: null,
  rejectedCount: 0,
  result: null,
  artifacts: [],
  claimedAt: null,
  startedAt: null,
  submittedAt: null,
  completedAt: null,
  labels: [],
  retryPolicy: null,
  retryCount: 0,
  nextRetryAt: null,
  actualMinutes: null,
  cycleTimeMinutes: null,
  leadTimeMinutes: null,
  estimationAccuracy: null,
  createdBy: "user-1",
  createdAt: "2026-06-01T00:00:00Z",
  updatedAt: "2026-06-01T00:00:00Z",
  lastActivityAt: null,
  version: 1,
  order: 0,
};

function makePulse(subject: string): Pulse {
  return {
    id: "pulse-1",
    missionId: null,
    habitatId: "h1",
    scope: "habitat",
    fromType: "human",
    fromId: "user-1",
    toType: null,
    toId: null,
    signalType: "context",
    subject,
    body: "Peer body",
    taskId: null,
    replyToId: null,
    linkedTaskId: null,
    metadata: {},
    createdAt: "2026-06-01T00:00:00Z",
    pinned: 0,
    isAuto: false,
  };
}

function makeInsight(subject: string): ProjectInsight {
  return {
    id: "insight-1",
    habitatId: "h1",
    sourcePulseId: null,
    sourceMission: null,
    signalType: "finding",
    subject,
    body: "Peer insight body",
    relevanceTags: [],
    promotedBy: "user-1",
    promotedAt: "2026-06-01T00:00:00Z",
    isActive: true,
    createdAt: "2026-06-01T00:00:00Z",
  };
}

type HeldRead = { family: "tasks" | "pulse" | "insights"; signal?: AbortSignal; release: () => void };

function installServer(initial: SprintState) {
  const state = {
    sprint: { ...initial },
    missions: [mission, { ...mission, id: "m-2", title: "Mission Two" }],
    tasks: [{ ...baseTask }],
    pulses: [makePulse("Pre-gap pulse subject")],
    insights: [makeInsight("Pre-gap insight subject")],
  };
  const requests: { method: string; url: string }[] = [];
  let holdingSprintReads = false;
  let holdingHabitatReads = false;
  const heldReleasers: Array<() => void> = [];
  const heldHabitatReleasers: Array<() => void> = [];
  let holdingListReads = false;
  const heldListReads: HeldRead[] = [];
  // ponytail: payload snapshot captured at request time, so a held pre-gap
  // request really carries pre-gap data even after fixtures mutate.
  const listPayload = (family: HeldRead["family"]) =>
    family === "tasks"
      ? { tasks: state.tasks.map((t) => ({ ...t })), total: state.tasks.length }
      : family === "pulse"
        ? { items: state.pulses.map((p) => ({ ...p })), total: state.pulses.length }
        : { items: state.insights.map((i) => ({ ...i })), total: state.insights.length };
  const maybeHoldList = (family: HeldRead["family"], signal?: AbortSignal) => {
    const body = listPayload(family);
    if (!holdingListReads) return null;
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
    heldListReads.push({ family, signal, release });
    return pending;
  };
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
      // Explicit stateful handlers for the covered families (pathname match,
      // query string excluded) — placed BEFORE the fallthrough.
      const pathname = new URL(url, "http://localhost").pathname;
      if (method === "GET" && pathname === tasksPath)
        return maybeHoldList("tasks", init?.signal ?? undefined) ?? respond(listPayload("tasks"));
      if (method === "GET" && pathname === pulsePath)
        return maybeHoldList("pulse", init?.signal ?? undefined) ?? respond(listPayload("pulse"));
      if (method === "GET" && pathname === insightsPath)
        return maybeHoldList("insights", init?.signal ?? undefined) ?? respond(listPayload("insights"));
      if (method === "GET" && pathname.startsWith("/api/habitats/h2/"))
        return respond({ tasks: [], total: 0, items: [] });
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
    holdListReads: () => { holdingListReads = true; },
    heldListReads,
    releaseListReads: () => {
      holdingListReads = false;
      heldListReads.splice(0).forEach((r) => r.release());
    },
    fetchesMatching: (path: string, part: string) =>
      requests.filter((r) => r.method === "GET" && r.url.startsWith(path) && r.url.includes(part)).length,
    totalListFetches: (path: string) =>
      requests.filter((r) => r.method === "GET" && new URL(r.url, "http://localhost").pathname === path).length,
    client: () => captured.client as QueryClient,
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
  captured.client = null;
});

// Table view mounts TaskTableView alongside Pulse/Insights panels.
async function renderHabitatTable(path = "/habitats/h1?view=table") {
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", path);
  render(<App />);
  await screen.findByText("Pre-gap task title");
  await screen.findByText("Pre-gap pulse subject");
  await screen.findByText("Pre-gap insight subject");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
}

function ageQueries(client: QueryClient, prefix: readonly unknown[]) {
  act(() => {
    client
      .getQueryCache()
      .findAll({ queryKey: prefix as never })
      .forEach((q) => q.setState({ ...q.state, dataUpdatedAt: Date.now() - 32_000 }));
  });
}

async function dropAndReconnect() {
  act(() => Stream.instances[0].emit("error"));
  await waitFor(() => expect(Stream.instances).toHaveLength(2), { timeout: 2500 });
  act(() => Stream.instances[1].emit("open"));
}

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

it("reconciles task, Pulse and Insights lists after a stream-only reconnect gap", async () => {
  const server = installServer(makeSprint("active"));
  await renderHabitatTable();
  const tasksBefore = server.totalListFetches(tasksPath);
  const pulseBefore = server.totalListFetches(pulsePath);
  const insightsBefore = server.totalListFetches(insightsPath);

  act(() => Stream.instances[0].emit("error"));
  server.state.tasks = [{ ...baseTask, title: "Post-gap task title" }];
  server.state.pulses = [makePulse("Post-gap pulse subject")];
  server.state.insights = [makeInsight("Post-gap insight subject")];
  await waitFor(() => expect(Stream.instances).toHaveLength(2), { timeout: 2500 });
  act(() => Stream.instances[1].emit("open"));

  await screen.findByText("Post-gap task title");
  await screen.findByText("Post-gap pulse subject");
  await screen.findByText("Post-gap insight subject");
  expect(screen.queryByText("Pre-gap task title")).toBeNull();
  await waitFor(() => {
    expect(server.totalListFetches(tasksPath)).toBeGreaterThan(tasksBefore);
    expect(server.totalListFetches(pulsePath)).toBeGreaterThan(pulseBefore);
    expect(server.totalListFetches(insightsPath)).toBeGreaterThan(insightsBefore);
  });
});

it("reconciles a filtered task-list variant after a stream-only reconnect gap", async () => {
  const server = installServer(makeSprint("active"));
  await renderHabitatTable("/habitats/h1?view=table&search=alpha");
  await waitFor(() => expect(server.fetchesMatching(tasksPath, "search=alpha")).toBeGreaterThan(0));
  const filteredBefore = server.fetchesMatching(tasksPath, "search=alpha");

  act(() => Stream.instances[0].emit("error"));
  server.state.tasks = [{ ...baseTask, title: "Post-gap alpha task" }];
  await waitFor(() => expect(Stream.instances).toHaveLength(2), { timeout: 2500 });
  act(() => Stream.instances[1].emit("open"));

  await screen.findByText("Post-gap alpha task");
  await waitFor(() =>
    expect(server.fetchesMatching(tasksPath, "search=alpha")).toBeGreaterThan(filteredBefore),
  );
});

it("does not refetch task, Pulse or Insights lists without a stream gap (no-gap control)", async () => {
  const server = installServer(makeSprint("active"));
  await renderHabitatTable();
  await waitFor(() => expect(server.client().isFetching()).toBe(0));
  const before = {
    tasks: server.totalListFetches(tasksPath),
    pulse: server.totalListFetches(pulsePath),
    insights: server.totalListFetches(insightsPath),
    habitat: server.fetches(habitatPath),
  };
  await act(async () => {
    await new Promise((r) => setTimeout(r, 1200));
  });
  expect(server.totalListFetches(tasksPath)).toBe(before.tasks);
  expect(server.totalListFetches(pulsePath)).toBe(before.pulse);
  expect(server.totalListFetches(insightsPath)).toBe(before.insights);
  expect(server.fetches(habitatPath)).toBe(before.habitat);
});

it("does not self-heal at 32s stale, then reconciles all three families on reconnect", async () => {
  const server = installServer(makeSprint("active"));
  await renderHabitatTable();
  await waitFor(() => expect(server.client().isFetching()).toBe(0));
  const client = server.client();
  // Simulate 32s age deterministically (staleTime is 30s): no refetch on age alone.
  ageQueries(client, ["habitats", "tasks", "h1"]);
  ageQueries(client, queryKeys.pulse.byHabitat("h1"));
  ageQueries(client, queryKeys.insights.byHabitat("h1"));
  const before = {
    tasks: server.totalListFetches(tasksPath),
    pulse: server.totalListFetches(pulsePath),
    insights: server.totalListFetches(insightsPath),
  };
  await act(async () => {
    await new Promise((r) => setTimeout(r, 400));
  });
  expect(server.totalListFetches(tasksPath)).toBe(before.tasks);
  expect(server.totalListFetches(pulsePath)).toBe(before.pulse);
  expect(server.totalListFetches(insightsPath)).toBe(before.insights);

  act(() => Stream.instances[0].emit("error"));
  server.state.tasks = [{ ...baseTask, title: "Post-gap stale task" }];
  server.state.pulses = [makePulse("Post-gap stale pulse")];
  server.state.insights = [makeInsight("Post-gap stale insight")];
  await waitFor(() => expect(Stream.instances).toHaveLength(2), { timeout: 2500 });
  act(() => Stream.instances[1].emit("open"));

  await screen.findByText("Post-gap stale task");
  await screen.findByText("Post-gap stale pulse");
  await screen.findByText("Post-gap stale insight");
  await waitFor(() => {
    expect(server.totalListFetches(tasksPath)).toBeGreaterThan(before.tasks);
    expect(server.totalListFetches(pulsePath)).toBeGreaterThan(before.pulse);
    expect(server.totalListFetches(insightsPath)).toBeGreaterThan(before.insights);
  });
});

it.each([
  ["tasks", tasksPath, "Post-gap cold task", "Pre-gap task title"] as const,
  ["pulse", pulsePath, "Post-gap cold pulse", "Pre-gap pulse subject"] as const,
  ["insights", insightsPath, "Post-gap cold insight", "Pre-gap insight subject"] as const,
])("cancels a pre-gap in-flight %s read so reconnect converges to post-gap data", async (family, path, postTitle, preTitle) => {
  const server = installServer(makeSprint("active"));
  // Cold read: hold the INITIAL reads from mount (no cached data yet). This is
  // the discriminating case — `invalidateQueries`' refetch reuses an in-flight
  // cold fetch (`cancelRefetch` only applies once data exists), so only the
  // explicit `cancelQueries` in the reconnect callback can abort it.
  server.holdListReads();
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/habitats/h1?view=table");
  render(<App />);
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  await waitFor(() =>
    expect(server.heldListReads.some((r) => r.family === family)).toBe(true),
  );
  const held = server.heldListReads.filter((r) => r.family === family);
  const totalBefore = server.totalListFetches(path);

  // Peer change lands during the gap (held payloads already snapshot pre-gap).
  if (family === "tasks") server.state.tasks = [{ ...baseTask, title: postTitle }];
  else if (family === "pulse") server.state.pulses = [makePulse(postTitle)];
  else server.state.insights = [makeInsight(postTitle)];

  await dropAndReconnect();
  await act(async () => {
    await Promise.resolve();
  });
  // cancelQueries must abort the pre-gap request signals.
  for (const read of held) expect(read.signal?.aborted).toBe(true);

  server.releaseListReads();
  await screen.findByText(postTitle);
  expect(screen.queryByText(preTitle)).toBeNull();
  await waitFor(() => expect(server.totalListFetches(path)).toBeGreaterThan(totalBefore));
});

it("still converges queued families on delivered task.updated and pulse.signal_posted events", async () => {
  const server = installServer(makeSprint("active"));
  await renderHabitatTable();
  const tasksBefore = server.totalListFetches(tasksPath);
  const pulseBefore = server.totalListFetches(pulsePath);

  server.state.tasks = [{ ...baseTask, title: "Delivered task title", missionId: "m-1" }];
  act(() =>
    Stream.instances[0].message({
      type: "task.updated",
      data: { ...baseTask, title: "Delivered task title", missionId: "m-1" },
    }),
  );
  // Habitat-scope invalidation is coalesced over a 50ms window (registry.ts).
  await screen.findByText("Delivered task title", {}, { timeout: 3000 });
  await waitFor(() => expect(server.totalListFetches(tasksPath)).toBeGreaterThan(tasksBefore));

  server.state.pulses = [makePulse("Delivered pulse subject")];
  act(() =>
    Stream.instances[0].message({
      type: "pulse.signal_posted",
      data: { pulseId: "pulse-1", missionId: null, signalType: "context", fromType: "human", fromId: "user-1", subject: "Delivered pulse subject" },
    }),
  );
  await screen.findByText("Delivered pulse subject");
  await waitFor(() => expect(server.totalListFetches(pulsePath)).toBeGreaterThan(pulseBefore));
});

it("does not invalidate another Habitat's task, Pulse or Insights cache on reconnect", async () => {
  const server = installServer(makeSprint("active"));
  await renderHabitatTable();
  const client = server.client();
  act(() => {
    client.setQueryData(queryKeys.habitats.tasks("h2", { status: "pending" }), { tasks: [], total: 0 });
    client.setQueryData(queryKeys.pulse.byHabitat("h2"), { items: [], total: 0 });
    client.setQueryData(queryKeys.insights.byHabitat("h2"), { items: [], total: 0 });
  });
  const h2Keys = [
    queryKeys.habitats.tasks("h2", { status: "pending" }),
    queryKeys.pulse.byHabitat("h2"),
    queryKeys.insights.byHabitat("h2"),
  ];

  await dropAndReconnect();
  await screen.findByText("Pre-gap task title");
  await waitFor(() => expect(client.isFetching()).toBe(0));

  for (const key of h2Keys) expect(client.getQueryState(key)?.isInvalidated).toBe(false);
  expect(server.totalListFetches("/api/habitats/h2/tasks")).toBe(0);
  expect(server.totalListFetches("/api/habitats/h2/pulse")).toBe(0);
  expect(server.totalListFetches("/api/habitats/h2/insights")).toBe(0);
});
