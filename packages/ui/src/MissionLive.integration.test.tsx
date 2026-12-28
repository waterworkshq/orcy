import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import App from "./App.js";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { MissionDetailPage } from "./pages/MissionDetailPage.js";
import { useMissionDetails } from "./lib/useHabitatData.js";
import { queryKeys } from "./lib/queryKeys.js";
import { SessionStateProvider, useAccountSession } from "./lib/sessionState.js";
import { captureQueryRetryTimers } from "./test/queryRetryTimers.js";
import { reconnectControlledStream } from "./test/sseReconnectStub.js";

class Stream {
  static instances: Stream[] = [];
  handlers: Record<string, (event: any) => void> = {};
  close = vi.fn();
  constructor(public url: string) { Stream.instances.push(this); }
  addEventListener(type: string, handler: (event: any) => void) { this.handlers[type] = handler; }
  emit(type: string) { this.handlers[type]?.({}); }
  message(event: object) { this.handlers.message?.({ data: JSON.stringify(event) }); }
}

const progress = { total: 1, pending: 1, claimed: 0, inProgress: 0, submitted: 0, approved: 0, done: 0, failed: 0, rejected: 0, percentage: 0 };
const mission = { id: "m1", habitatId: "h1", title: "Mission One", description: "", acceptanceCriteria: "", priority: "medium", status: "in_progress", labels: [], dependsOn: [], blocks: [], progress, createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z" };
const task = { id: "t1", missionId: "m1", title: "Before update", status: "pending", priority: "medium", labels: [], artifacts: [], requiredCapabilities: [] };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); Stream.instances = []; });

it("refreshes a Mission task after a delivered task update", async () => {
  let title = task.title;
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : path === "/api/missions/m1/details" ? { mission, tasks: [{ ...task, title }], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: { pending: 1 } }, dependencies: { dependsOn: [], blocks: [] } }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/missions/m1");
  render(<App />);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  title = "After update";
  const detailsCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/missions/m1/details")).length;
  const before = detailsCalls();
  act(() => Stream.instances[0].message({ type: "task.updated", data: { ...task, id: "other", missionId: "m2" } }));
  act(() => Stream.instances[0].message({ type: "mission.moved", data: { missionId: "m2", fromColumnId: "a", toColumnId: "b" } }));
  act(() => Stream.instances[0].message({ type: "habitat.updated", data: { id: "h2" } }));
  expect(detailsCalls()).toBe(before);
  act(() => Stream.instances[0].message({ type: "task.updated", data: { ...task, title } }));
  expect(await screen.findAllByText("After update")).toBeTruthy();
});


it("ignores a failed stream before its replacement connects", async () => {
  let title = task.title;
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : path === "/api/missions/m1/details" ? { mission, tasks: [{ ...task, title }], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/missions/m1");
  render(<App />);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  const old = Stream.instances[0];
  const onMessage = old.handlers.message;
  const detailsCalls = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/missions/m1/details")).length;
  vi.useFakeTimers();
  try {
    act(() => old.emit("error"));
    expect(old.close).toHaveBeenCalledOnce();
    title = "Retired update";
    const count = detailsCalls();
    await act(async () => {
      onMessage({ data: JSON.stringify({ type: "task.updated", data: { ...task, title } }) });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(Stream.instances).toHaveLength(1);
    expect(detailsCalls()).toBe(count);
    expect(screen.queryAllByText("Retired update")).toHaveLength(0);
  } finally {
    vi.useRealTimers();
  }
});


it("replaces the Habitat stream after navigating through a Mission card", async () => {
  let title = task.title;
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  const column = { id: "c1", habitatId: "h1", name: "Todo", order: 0, isTerminal: false };
  const boardMission = { ...mission, columnId: "c1" };
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : path === "/api/habitats/h1" ? { habitat: { id: "h1", name: "Habitat One", columns: [column] }, columns: [column], missions: [boardMission] }
      : path === "/api/missions/m1/details" ? { mission: boardMission, tasks: [{ ...task, title }], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
      : path === "/api/agents" ? { agents: [] } : path.endsWith("/tasks") ? { tasks: [] } : { missions: [], total: 0, savedFilters: [] };
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/habitats/h1");
  render(<App />);
  const card = await screen.findByTestId("feature-card-m1");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  const old = Stream.instances[0];
  fireEvent.click(card);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(2));
  expect(old.close).toHaveBeenCalled();
  title = "Card navigation update";
  act(() => Stream.instances[1].message({ type: "task.updated", data: { ...task, title } }));
  expect(await screen.findAllByText("Card navigation update")).not.toHaveLength(0);
});

it("retires the stream on Mission switches within and across Habitats", async () => {
  const calls: string[] = [];
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    calls.push(path);
    const match = path.match(/^\/api\/missions\/(m[123])\/details$/);
    const id = match?.[1];
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : id ? { mission: { ...mission, id, habitatId: id === "m3" ? "h2" : "h1", title: `Mission ${id}` }, tasks: [{ ...task, id: `t-${id}`, missionId: id, title: `Task ${id}` }], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/missions/m1");
  const view = render(<App />);
  await screen.findAllByText("Task m1");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  const first = Stream.instances[0];
  const m1Reads = calls.filter((path) => path === "/api/missions/m1/details").length;
  act(() => first.message({ type: "task.updated", data: { ...task, id: "t-m1", missionId: "m1" } }));
  act(() => { history.pushState({}, "", "/missions/m2"); window.dispatchEvent(new PopStateEvent("popstate")); });
  await screen.findAllByText("Task m2");
  await waitFor(() => expect(Stream.instances).toHaveLength(2));
  expect(first.close).toHaveBeenCalled();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
  expect(calls.filter((path) => path === "/api/missions/m1/details")).toHaveLength(m1Reads);
  const second = Stream.instances[1];
  let count = calls.filter((path) => path.endsWith("/details")).length;
  act(() => first.message({ type: "task.updated", data: { ...task, missionId: "m2" } }));
  expect(calls.filter((path) => path.endsWith("/details"))).toHaveLength(count);
  act(() => { history.pushState({}, "", "/missions/m3"); window.dispatchEvent(new PopStateEvent("popstate")); });
  await screen.findAllByText("Task m3");
  await waitFor(() => expect(Stream.instances).toHaveLength(3));
  expect(second.close).toHaveBeenCalled();
  expect(Stream.instances[2].url).toContain("/habitats/h2/");
  count = calls.filter((path) => path.endsWith("/details")).length;
  act(() => second.message({ type: "task.deleted", data: { taskId: "t-m3" } }));
  expect(calls.filter((path) => path.endsWith("/details"))).toHaveLength(count);
  const last = Stream.instances[2];
  view.unmount();
  expect(last.close).toHaveBeenCalled();
  act(() => last.message({ type: "task.deleted", data: { taskId: "t-m3" } }));
  expect(calls.filter((path) => path.endsWith("/details"))).toHaveLength(count);
});

it("does not install a delayed token for a retired Mission", async () => {
  let release!: (value: any) => void;
  let tokenCalls = 0;
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    if (path === "/api/auth/stream-token" && ++tokenCalls === 1) return new Promise((resolve) => { release = resolve; });
    const id = path.includes("/m2/") ? "m2" : "m1";
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : path.endsWith("/details") ? { mission: { ...mission, id, habitatId: id === "m1" ? "h1" : "h2" }, tasks: [{ ...task, title: `Task ${id}`, missionId: id }], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/missions/m1");
  render(<App />);
  await screen.findAllByText("Task m1");
  await waitFor(() => expect(tokenCalls).toBe(1));
  act(() => { history.pushState({}, "", "/missions/m2"); window.dispatchEvent(new PopStateEvent("popstate")); });
  await screen.findAllByText("Task m2");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  await act(async () => release({ ok: true, json: async () => ({ token: "late" }) }));
  expect(Stream.instances).toHaveLength(1);
  expect(Stream.instances[0].url).toContain("/habitats/h2/");
});

it("reconciles the initial connection gap and handles Task identity-only events", async () => {
  let tasks = [{ ...task }];
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : path === "/api/missions/m1/details" ? { mission, tasks: [...tasks], events: [], progress: { completed: 0, total: tasks.length, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/missions/m1");
  render(<App />);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  tasks = [{ ...task, title: "During connection" }];
  act(() => Stream.instances[0].emit("open"));
  await screen.findAllByText("During connection");
  tasks = [{ ...task, title: "Moved task" }];
  act(() => Stream.instances[0].message({ type: "task.moved", data: { taskId: "t1", fromColumn: "a", toColumn: "b" } }));
  await screen.findAllByText("Moved task");
  tasks = [];
  act(() => Stream.instances[0].message({ type: "task.deleted", data: { taskId: "t1" } }));
  await waitFor(() => expect(screen.queryAllByText("Moved task")).toHaveLength(0));
  tasks = [{ ...task, id: "t2", title: "Created task" }];
  act(() => Stream.instances[0].message({ type: "task.created", data: tasks[0] }));
  await screen.findAllByText("Created task");
});

it("ignores an old stream after the account is replaced", async () => {
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : path === "/api/missions/m1/details" ? { mission, tasks: [task], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/missions/m1");
  render(<App />);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  const old = Stream.instances[0];
  const beforeLogout = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/missions/m1/details")).length;
  act(() => old.message({ type: "task.updated", data: task }));
  fireEvent.click(screen.getByTestId("user-avatar-btn"));
  fireEvent.click(screen.getByTestId("user-menu-logout"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/missions/m1/details"))).toHaveLength(beforeLogout);
  await waitFor(() => expect(old.close).toHaveBeenCalled());
  const count = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/missions/m1/details")).length;
  act(() => old.message({ type: "task.updated", data: task }));
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/missions/m1/details"))).toHaveLength(count);
});

it("keeps the Mission stream through a transient details failure and heals on a later event", async () => {
  let fail = false;
  let title = task.title;
  let failures = 0;
  const retries = captureQueryRetryTimers();
  let completed = false;
  try {
    vi.stubGlobal("EventSource", Stream);
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const path = new URL(input, "http://localhost").pathname;
      if (path === "/api/missions/m1/details" && fail) {
        failures++;
        if (failures === 1) retries.arm();
        return { ok: false, status: 503, headers: new Headers(), json: async () => ({ error: "Unavailable" }) };
      }
      const body = path === "/api/auth/stream-token" ? { token: "stream" }
        : path === "/api/missions/m1/details" ? { mission, tasks: [{ ...task, title }], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
        : path === "/api/agents" ? { agents: [] } : {};
      return { ok: true, status: 200, headers: new Headers(), json: async () => body };
    }));
    localStorage.setItem("orcy_token", "synthetic");
    history.replaceState({}, "", "/missions/m1");
    render(<App />);
    await screen.findAllByText("Before update");
    await waitFor(() => expect(Stream.instances).toHaveLength(1));
    const stream = Stream.instances[0];
    fail = true;
    act(() => stream.message({ type: "task.updated", data: task }));
    await retries.releaseNext(() => {
      expect(failures).toBe(1);
      expect(screen.getAllByText("Before update").length).toBeGreaterThan(0);
      expect(stream.close).not.toHaveBeenCalled();
    });
    await waitFor(() => expect(failures).toBe(2), { timeout: 4000 });
    await waitFor(() => expect(screen.getAllByText("Before update").length).toBeGreaterThan(0));
    expect(stream.close).not.toHaveBeenCalled();
    fail = false;
    title = "Recovered task";
    act(() => stream.message({ type: "task.updated", data: { ...task, title } }));
    expect(await screen.findAllByText("Recovered task")).not.toHaveLength(0);
    completed = true;
  } finally {
    retries.restore(completed);
  }
});

it.each([401, 403, 404])("retires previously displayed Mission data after a %i response", async (status) => {
  let denied = false;
  let deniedAttempts = 0;
  const retries = captureQueryRetryTimers();
  let completed = false;
  try {
    vi.stubGlobal("EventSource", Stream);
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const path = new URL(input, "http://localhost").pathname;
      if (path === "/api/missions/m1/details" && denied) {
        deniedAttempts++;
        if (deniedAttempts === 1) retries.arm();
        return { ok: false, status, headers: new Headers(), json: async () => ({ error: "Denied" }) };
      }
      const body = path === "/api/auth/stream-token" ? { token: "stream" }
        : path === "/api/missions/m1/details" ? { mission, tasks: [task], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
        : path === "/api/agents" ? { agents: [] } : {};
      return { ok: true, status: 200, headers: new Headers(), json: async () => body };
    }));
    localStorage.setItem("orcy_token", "synthetic");
    history.replaceState({}, "", "/missions/m1");
    render(<App />);
    await screen.findAllByText("Before update");
    await waitFor(() => expect(Stream.instances).toHaveLength(1));
    const stream = Stream.instances[0];
    denied = true;
    act(() => stream.message({ type: "task.updated", data: task }));
    await retries.releaseNext(() => {
      expect(deniedAttempts).toBe(1);
      expect(screen.getAllByText("Before update").length).toBeGreaterThan(0);
      expect(stream.close).not.toHaveBeenCalled();
    });
    await screen.findByText(status === 404 ? "Mission not found" : "Failed to load mission", {}, { timeout: 4000 });
    expect(screen.queryAllByText("Before update")).toHaveLength(0);
    await waitFor(() => expect(stream.close).toHaveBeenCalled());
    completed = true;
  } finally {
    retries.restore(completed);
  }
});

it("reconciles Mission changes made while its stream is disconnected", async () => {
  let title = task.title;
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : path === "/api/missions/m1/details" ? { mission, tasks: [{ ...task, title }], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/missions/m1");
  render(<App />);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  const first = Stream.instances[0];
  act(() => first.emit("open"));
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/missions/m1/details")).length).toBe(2));
  await reconnectControlledStream(Stream.instances, {
    duringGap: () => {
      title = "Changed during disconnect";
    },
  });
  expect(await screen.findAllByText("Changed during disconnect")).not.toHaveLength(0);
});

it("reloads authoritative Task data for priority and scheduled retry events only when the Task belongs to this Mission", async () => {
  let current = { ...task, nextRetryAt: null as string | null };
  const reads: typeof current[] = [];
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    if (path === "/api/missions/m1/details") reads.push({ ...current });
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : path === "/api/missions/m1/details" ? { mission, tasks: [{ ...current }], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/missions/m1");
  render(<App />);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  const stream = Stream.instances[0];
  const initial = reads.length;
  act(() => {
    stream.message({ type: "task.priority_changed", data: { taskId: "other", oldPriority: "low", newPriority: "high", ruleName: "rule", score: 1 } });
    stream.message({ type: "task.retry_scheduled", data: { taskId: "other", retryCount: 1, nextRetryAt: "2030-01-01T00:00:00Z" } });
    stream.message({ type: "task.watcher_notify", data: { taskId: "t1" } });
    stream.message({ type: "mission.moved", data: { missionId: "other", fromColumnId: "a", toColumnId: "b" } });
    stream.message({ type: "habitat.updated", data: { id: "h2" } });
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
  expect(reads).toHaveLength(initial);
  current = { ...current, priority: "high", title: "Priority changed" };
  act(() => stream.message({ type: "task.priority_changed", data: { taskId: "t1", oldPriority: "medium", newPriority: "high", ruleName: "rule", score: 1 } }));
  await screen.findAllByText("Priority changed");
  expect(reads.at(-1)?.priority).toBe("high");
  expect(screen.getAllByText("high").length).toBeGreaterThan(0);
  current = { ...current, title: "Retry scheduled", nextRetryAt: "2030-01-01T00:00:00Z" };
  act(() => stream.message({ type: "task.retry_scheduled", data: { taskId: "t1", retryCount: 1, nextRetryAt: current.nextRetryAt } }));
  await screen.findAllByText("Retry scheduled");
  expect(reads.at(-1)?.nextRetryAt).toBe("2030-01-01T00:00:00Z");
});

it("bounds a burst of Mission reads and refreshes again after a later event during a held read", async () => {
  let title = task.title;
  let hold = false;
  const starts: Array<{ signal?: AbortSignal; release: () => void; aborted: boolean }> = [];
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string, options: RequestInit = {}) => {
    const path = new URL(input, "http://localhost").pathname;
    const snapshot = title;
    if (path === "/api/missions/m1/details" && hold) {
      await new Promise<void>((resolve, reject) => {
        const entry = { signal: options.signal ?? undefined, release: resolve, aborted: false };
        starts.push(entry);
        options.signal?.addEventListener("abort", () => { entry.aborted = true; reject(new DOMException("Aborted", "AbortError")); });
      });
    }
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : path === "/api/missions/m1/details" ? { mission, tasks: [{ ...task, title: snapshot }], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/missions/m1");
  const view = render(<App />);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  const stream = Stream.instances[0];
  hold = true;
  title = "First burst";
  act(() => {
    for (let i = 0; i < 3; i++) stream.message({ type: "task.updated", data: task });
  });
  await waitFor(() => expect(starts.length).toBeGreaterThan(0));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
  expect(starts).toHaveLength(1);
  expect(starts[0].signal).toBeDefined();
  for (let i = 0; i < 3; i++) {
    title = `During held read ${i}`;
    act(() => stream.message({ type: "task.updated", data: task }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 70)); });
    expect(starts).toHaveLength(1);
    expect(starts[0].aborted).toBe(false);
  }
  title = "Final authoritative";
  act(() => stream.message({ type: "task.updated", data: task }));
  await act(async () => starts[0].release());
  await screen.findAllByText("First burst");
  await waitFor(() => expect(starts).toHaveLength(2));
  title = "Last event during traffic";
  act(() => stream.message({ type: "task.updated", data: task }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 70)); });
  expect(starts).toHaveLength(2);
  expect(starts[1].aborted).toBe(false);
  await act(async () => starts[1].release());
  await screen.findAllByText("Final authoritative");
  await waitFor(() => expect(starts).toHaveLength(3));
  await act(async () => starts[2].release());
  await screen.findAllByText("Last event during traffic");
  view.unmount();
});

it("refreshes during a sustained event burst and catches its final change", async () => {
  let title = task.title;
  let reads = 0;
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    if (path === "/api/missions/m1/details") reads++;
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : path === "/api/missions/m1/details" ? { mission, tasks: [{ ...task, title }], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/missions/m1");
  render(<App />);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  const before = reads;
  for (let i = 0; i < 6; i++) {
    title = `Burst revision ${i}`;
    act(() => Stream.instances[0].message({ type: "task.updated", data: task }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
    if (i === 3) expect(reads).toBeGreaterThan(before);
  }
  await screen.findAllByText("Burst revision 5");
});

it.each(["route", "account"])("does not start a trailing read after %s retirement during a held read", async (retirement) => {
  let hold = false;
  let heldStarts = 0;
  let aborted = false;
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string, options: RequestInit = {}) => {
    const path = new URL(input, "http://localhost").pathname;
    if (hold && path === "/api/missions/m1/details") {
      heldStarts++;
      await new Promise<void>((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => { aborted = true; reject(new DOMException("Aborted", "AbortError")); });
      });
    }
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : path === "/api/missions/m1/details" ? { mission, tasks: [task], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/missions/m1");
  render(<App />);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  hold = true;
  act(() => Stream.instances[0].message({ type: "task.updated", data: task }));
  await waitFor(() => expect(heldStarts).toBe(1));
  act(() => Stream.instances[0].message({ type: "task.updated", data: task }));
  if (retirement === "route") {
    act(() => { history.pushState({}, "", "/"); window.dispatchEvent(new PopStateEvent("popstate")); });
  } else {
    fireEvent.click(screen.getByTestId("user-avatar-btn"));
    fireEvent.click(screen.getByTestId("user-menu-logout"));
  }
  await waitFor(() => expect(aborted).toBe(true));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 150)); });
  expect(heldStarts).toBe(1);
});

it("retains staleness when leaving before a dirty trailing read", async () => {
  let title = "Before update";
  let hold = false;
  let release!: () => void;
  let m1Reads = 0;
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    const snapshot = title;
    if (path === "/api/missions/m1/details") {
      m1Reads++;
      if (hold) { hold = false; await new Promise<void>((resolve) => { release = resolve; }); }
    }
    const id = path.includes("/m2/") ? "m2" : "m1";
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : path.endsWith("/details") ? { mission: { ...mission, id }, tasks: [{ ...task, missionId: id, title: id === "m1" ? snapshot : "Other Mission task" }], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/missions/m1");
  render(<App />);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  hold = true;
  title = "Intermediate task";
  act(() => Stream.instances[0].message({ type: "task.updated", data: task }));
  await waitFor(() => expect(m1Reads).toBe(2));
  title = "Latest task";
  act(() => Stream.instances[0].message({ type: "task.updated", data: task }));
  const departingStream = Stream.instances[0];
  // Releasing the dirty read arms the 50 ms trailing timer. Control that
  // clock so the intermediate result can render before we retire the route.
  vi.useFakeTimers();
  try {
    await act(async () => release());
    // Flush React Query's deferred observer notification.
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.getAllByText("Intermediate task").length).toBeGreaterThan(0);
    act(() => { history.pushState({}, "", "/missions/m2"); window.dispatchEvent(new PopStateEvent("popstate")); });
    expect(departingStream.close).toHaveBeenCalledOnce();
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  } finally {
    vi.useRealTimers();
  }
  await screen.findAllByText("Other Mission task");
  expect(m1Reads).toBe(2);
  act(() => { history.pushState({}, "", "/missions/m1"); window.dispatchEvent(new PopStateEvent("popstate")); });
  await screen.findAllByText("Latest task");
  expect(m1Reads).toBe(3);
});


it.each([false, true])("preserves an event across navigation during an independently started read (persistent observer: %s)", async (persistent) => {
  let title = "Before update";
  let hold = false;
  let release!: () => void;
  let starts = 0;
  let aborted = false;
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string, options: RequestInit = {}) => {
    const path = new URL(input, "http://localhost").pathname;
    const snapshot = title;
    if (path === "/api/missions/m1/details") {
      starts++;
      if (hold) {
        hold = false;
        await new Promise<void>((resolve, reject) => {
          release = resolve;
          options.signal?.addEventListener("abort", () => { aborted = true; reject(new DOMException("Aborted", "AbortError")); });
        });
      }
    }
    const body = path === "/api/missions/m1/details" ? { mission, tasks: [{ ...task, title: snapshot }], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  function Observer() { useMissionDetails("m1"); return null; }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/missions/m1"]}>
    {persistent && <Observer />}
    <Link to="/other">Leave</Link><Link to="/missions/m1">Return</Link>
    <Routes><Route path="/missions/:id" element={<MissionDetailPage />} /><Route path="/other" element={<div>Other route</div>} /></Routes>
  </MemoryRouter></QueryClientProvider>);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  hold = true;
  act(() => { void client.refetchQueries({ queryKey: queryKeys.missions.details("m1"), exact: true }); });
  await waitFor(() => expect(starts).toBe(2));
  title = "Latest after navigation";
  act(() => Stream.instances[0].message({ type: "task.updated", data: task }));
  fireEvent.click(screen.getByText("Leave"));
  await screen.findByText("Other route");
  if (persistent) await act(async () => release());
  else await waitFor(() => expect(aborted).toBe(true));
  await waitFor(() => expect(client.isFetching({ queryKey: queryKeys.missions.details("m1") })).toBe(0));
  await waitFor(() => expect(client.getQueryState(queryKeys.missions.details("m1"))?.isInvalidated).toBe(true));
  fireEvent.click(screen.getByText("Return"));
  await screen.findAllByText("Latest after navigation");
});


it("does not restore an old session invalidation after account replacement", async () => {
  let hold = false;
  let starts = 0;
  let oldClient!: QueryClient;
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string, options: RequestInit = {}) => {
    const path = new URL(input, "http://localhost").pathname;
    if (path === "/api/missions/m1/details") {
      starts++;
      if (hold) await new Promise<void>((_resolve, reject) => options.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))));
    }
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : path === "/api/missions/m1/details" ? { mission, tasks: [task], events: [], progress: { completed: 0, total: 1, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  function Controls() {
    const client = useQueryClient();
    const session = useAccountSession();
    if (!oldClient) oldClient = client;
    return <button onClick={session.logout}>Replace account</button>;
  }
  function Observer() { useMissionDetails("m1"); return null; }
  localStorage.setItem("orcy_token", "synthetic");
  render(<SessionStateProvider><MemoryRouter initialEntries={["/missions/m1"]}><Controls /><Observer /><Routes><Route path="/missions/:id" element={<MissionDetailPage />} /></Routes></MemoryRouter></SessionStateProvider>);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  hold = true;
  act(() => { void oldClient.refetchQueries({ queryKey: queryKeys.missions.details("m1"), exact: true }); });
  await waitFor(() => expect(starts).toBe(2));
  const invalidate = vi.spyOn(oldClient, "invalidateQueries");
  act(() => Stream.instances[0].message({ type: "task.updated", data: task }));
  const count = invalidate.mock.calls.length;
  hold = false;
  fireEvent.click(screen.getByText("Replace account"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
  expect(invalidate).toHaveBeenCalledTimes(count);
});

const comment = (id: string, taskId: string, content: string, authorType: "agent" | "human" = "agent") => ({
  id, taskId, parentId: null, authorType, authorId: authorType === "agent" ? "a1" : "u1", content,
  createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z", mentions: [],
});
const commentListPath = /^\/api\/tasks\/([^/]+)\/comments$/;
const missionDetails = (tasks: object[]) => ({ mission, tasks, events: [], progress: { completed: 0, total: tasks.length, percentage: 0, byStatus: {} }, dependencies: { dependsOn: [], blocks: [] } });
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });

it("refreshes both Task comment panels on delivered comment events for the affected Task only", async () => {
  const reads: string[] = [];
  const lists: Record<string, ReturnType<typeof comment>[]> = {
    t1: [comment("c1", "t1", "Initial agent note")],
    t2: [comment("c2", "t2", "Other task note", "human")],
  };
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    const list = path.match(commentListPath)?.[1];
    if (list) reads.push(list);
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : path === "/api/missions/m1/details" ? missionDetails([{ ...task }, { ...task, id: "t2" }])
      : list ? { comments: lists[list], total: lists[list].length }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/missions/m1");
  render(<App />);
  const readsFor = (taskId: string) => reads.filter((read) => read === taskId).length;
  // Initial load: one shared read per Task serves both panels.
  await waitFor(() => expect(screen.getAllByText("Initial agent note")).toHaveLength(2));
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  expect(screen.getAllByText("Other task note")).toHaveLength(1);
  expect(readsFor("t1")).toBe(1);
  expect(readsFor("t2")).toBe(1);
  lists.t1 = [...lists.t1, comment("c3", "t1", "Live agent note")];
  act(() => Stream.instances[0].message({ type: "task.commented", data: { taskId: "t1", comment: lists.t1[1] } }));
  await waitFor(() => expect(screen.getAllByText("Live agent note")).toHaveLength(2));
  expect(readsFor("t1")).toBe(2);
  // A mention adds no comment read, and another Task's comment leaves both panels alone.
  act(() => Stream.instances[0].message({ type: "task.mentioned", data: { taskId: "t1", commentId: "c3", authorType: "agent", authorId: "a1", mentionedType: "human", mentionedId: "u1", mentionedName: "Ada", habitatId: "h1", commentContent: "Live agent note" } }));
  act(() => Stream.instances[0].message({ type: "task.commented", data: { taskId: "t9", comment: comment("c9", "t9", "Unrelated task note") } }));
  await settle();
  expect(readsFor("t1")).toBe(2);
  expect(readsFor("t2")).toBe(1);
  expect(reads).not.toContain("t9");
  lists.t1 = [lists.t1[0]];
  act(() => Stream.instances[0].message({ type: "task.comment_deleted", data: { taskId: "t1", commentId: "c3" } }));
  await waitFor(() => expect(screen.queryAllByText("Live agent note")).toHaveLength(0));
  expect(screen.getAllByText("Initial agent note")).toHaveLength(2);
  expect(screen.getAllByText("Other task note")).toHaveLength(1);
  expect(readsFor("t1")).toBe(3);
  expect(readsFor("t2")).toBe(1);
});

it.each([
  {
    type: "task.commented",
    data: { taskId: "t1", comment: comment("c3", "t1", "Live agent note") },
    held: [comment("c1", "t1", "Initial agent note")],
    live: [comment("c1", "t1", "Initial agent note"), comment("c3", "t1", "Live agent note")],
  },
  {
    type: "task.comment_deleted",
    data: { taskId: "t1", commentId: "c3" },
    held: [comment("c1", "t1", "Initial agent note"), comment("c3", "t1", "Removed agent note")],
    live: [comment("c1", "t1", "Initial agent note")],
  },
])("shows the live Task comments when a $type event lands during the list's first read", async ({ type, data, held, live }) => {
  let starts = 0;
  let release!: () => void;
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    let list: { comments: ReturnType<typeof comment>[]; total: number } | undefined;
    if (commentListPath.test(path)) {
      // The first read predates the event: hold it, then answer with the pre-event page.
      list = ++starts === 1
        ? await new Promise((resolve) => { release = () => resolve({ comments: held, total: held.length }); })
        : { comments: live, total: live.length };
    }
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : path === "/api/missions/m1/details" ? missionDetails([{ ...task }])
      : (list ?? (path === "/api/agents" ? { agents: [] } : {}));
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/missions/m1");
  render(<App />);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  await waitFor(() => expect(starts).toBe(1));
  act(() => Stream.instances[0].message({ type, data }));
  await act(async () => release());
  await waitFor(() => expect(screen.getAllByText("Initial agent note")).toHaveLength(2));
  await settle();
  expect(starts).toBe(2);
  for (const { content } of live) expect(screen.getAllByText(content)).toHaveLength(2);
  for (const { id, content } of held) {
    if (live.some((kept) => kept.id === id)) continue;
    expect(screen.queryAllByText(content)).toHaveLength(0);
  }
});

it("offers no Task comment write on the Tasks tab and posts human comments through Communication", async () => {
  const posted: unknown[] = [];
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string, options: RequestInit = {}) => {
    const path = new URL(input, "http://localhost").pathname;
    const post = path === "/api/missions/m1/comments" && options.method === "POST";
    if (post) posted.push(JSON.parse(String(options.body)));
    const body = path === "/api/auth/stream-token" ? { token: "stream" }
      : post ? { comment: { id: "mc1", missionId: "m1", authorType: "human", authorId: "u1", parentId: null, content: "Human note", createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-01T00:00:00Z" } }
      : path === "/api/missions/m1/details" ? missionDetails([{ ...task, title: "First task" }, { ...task, id: "t2", title: "Second task" }])
      : commentListPath.test(path) ? { comments: [], total: 0 }
      : path === "/api/missions/m1/comments" ? { comments: [], total: 0 }
      : path === "/api/missions/m1/pulse" ? { items: [], total: 0 }
      : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: post ? 201 : 200, headers: new Headers(), json: async () => body };
  }));
  localStorage.setItem("orcy_token", "synthetic");
  history.replaceState({}, "", "/missions/m1");
  render(<App />);
  await screen.findAllByText("First task");
  expect(screen.queryByPlaceholderText("Add a review comment...")).toBeNull();
  expect(screen.getByText(/use the Communication tab/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /communication/i }));
  fireEvent.change(await screen.findByPlaceholderText("Add a comment about this mission..."), { target: { value: "Human note" } });
  fireEvent.click(screen.getByRole("button", { name: /post comment/i }));
  await waitFor(() => expect(posted).toEqual([{ content: "Human note" }]));
  // No Task comment write was attempted, on the first Task or any other.
  const taskCommentWrites = vi.mocked(fetch).mock.calls.filter(([url, options]) =>
    commentListPath.test(new URL(String(url), "http://localhost").pathname) && (options?.method ?? "GET") !== "GET");
  expect(taskCommentWrites).toEqual([]);
});

function Watch({ queryKey, fn }: { queryKey: readonly string[]; fn: () => Promise<unknown> }) {
  useQuery({ queryKey, queryFn: fn, staleTime: 60_000 });
  return null;
}
const pageTree = (watches: React.ReactNode) => (
  <MemoryRouter initialEntries={["/missions/m1"]}>{watches}<Routes><Route path="/missions/:id" element={<MissionDetailPage />} /></Routes></MemoryRouter>);
function stubApi(taskReads: string[]) {
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    const list = path.match(commentListPath)?.[1];
    if (list) taskReads.push(list);
    const body = path === "/api/auth/stream-token" ? { token: "stream" } : path === "/api/missions/m1/details" ? missionDetails([{ ...task }])
      : list ? { comments: [], total: 0 } : path === "/api/agents" ? { agents: [] } : {};
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  }));
}
const t1Reads = (reads: string[]) => reads.filter((read) => read === "t1").length;
const freshClient = () => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });

it("reconciles Mission and Task comment lists on stream open, for this Mission only", async () => {
  const taskReads: string[] = []; stubApi(taskReads);
  const counts = new Map<string, number>();
  const fn = (name: string) => async () => { counts.set(name, (counts.get(name) ?? 0) + 1); return { comments: [], total: 0 }; };
  const qc = freshClient();
  render(<QueryClientProvider client={qc}>{pageTree(<>
    <Watch queryKey={queryKeys.missionComments.list("m1")} fn={fn("mc1")} />
    <Watch queryKey={queryKeys.missionComments.list("m2")} fn={fn("mc2")} />
    <Watch queryKey={queryKeys.tasks.comments("t1")} fn={fn("tc1")} />
    <Watch queryKey={queryKeys.tasks.comments("t9")} fn={fn("tc9")} />
    <Watch queryKey={queryKeys.comments.list("t1")} fn={fn("lc1")} />
    <Watch queryKey={queryKeys.comments.list("t9")} fn={fn("lc9")} />
  </>)}</QueryClientProvider>);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  // comments.list(t1) is shared with the page panels: one fetch runs one
  // observer's queryFn, so the watcher counter and panel reads sum to its fetches.
  await waitFor(() => expect([counts.get("mc1"), counts.get("tc1"), (counts.get("lc1") ?? 0) + t1Reads(taskReads)]).toEqual([1, 1, 1]));
  act(() => Stream.instances[0].emit("open"));
  await waitFor(() => expect([counts.get("mc1"), counts.get("tc1"), (counts.get("lc1") ?? 0) + t1Reads(taskReads)]).toEqual([2, 2, 2]));
  expect([counts.get("mc2"), counts.get("tc9"), counts.get("lc9")]).toEqual([1, 1, 1]);
  expect(qc.getQueryState(queryKeys.missionComments.list("m2"))?.isInvalidated).toBe(false);
  expect(qc.getQueryState(queryKeys.tasks.comments("t9"))?.isInvalidated).toBe(false);
});
it("refreshes only that Mission's comment list on delivered Mission comment events", async () => {
  stubApi([]);
  const counts = new Map<string, number>();
  const fn = (name: string) => async () => { counts.set(name, (counts.get(name) ?? 0) + 1); return { comments: [], total: 0 }; };
  render(<QueryClientProvider client={freshClient()}>{pageTree(<>
    <Watch queryKey={queryKeys.missionComments.list("m1")} fn={fn("mc1")} />
    <Watch queryKey={queryKeys.missionComments.list("m2")} fn={fn("mc2")} />
  </>)}</QueryClientProvider>);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  await waitFor(() => expect(counts.get("mc1")).toBe(1));
  act(() => Stream.instances[0].message({ type: "mission.commented", data: { missionId: "m1", comment: { id: "c9" } } }));
  await waitFor(() => expect(counts.get("mc1")).toBe(2));
  expect(counts.get("mc2")).toBe(1);
  act(() => Stream.instances[0].message({ type: "mission.comment_deleted", data: { missionId: "m1", commentId: "c9" } }));
  await waitFor(() => expect(counts.get("mc1")).toBe(3));
  expect(counts.get("mc2")).toBe(1);
});
it("does not let a pre-open Mission comment read replace the reconciled list", async () => {
  stubApi([]);
  let calls = 0; let release!: () => void;
  const fn = async () => ++calls === 1
    ? await new Promise<unknown>((resolve) => { release = () => resolve({ tag: "stale" }); })
    : { tag: "fresh" };
  const qc = freshClient();
  render(<QueryClientProvider client={qc}>{pageTree(<Watch queryKey={queryKeys.missionComments.list("m1")} fn={fn} />)}</QueryClientProvider>);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  await waitFor(() => expect(calls).toBe(1));
  act(() => Stream.instances[0].emit("open"));
  await waitFor(() => expect(calls).toBe(2));
  await act(async () => release());
  await settle();
  expect(qc.getQueryData(queryKeys.missionComments.list("m1"))).toEqual({ tag: "fresh" });
});
it("issues no request when the stream opens with an inactive session", async () => {
  stubApi([]);
  let reads = 0;
  const fn = async () => { reads++; return { comments: [], total: 0 }; };
  function Controls() { const session = useAccountSession(); return <button onClick={session.logout}>Replace account</button>; }
  render(<SessionStateProvider>{pageTree(<><Controls /><Watch queryKey={queryKeys.missionComments.list("m1")} fn={fn} /></>)}</SessionStateProvider>);
  await screen.findAllByText("Before update");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  await waitFor(() => expect(reads).toBe(1));
  fireEvent.click(screen.getByText("Replace account"));
  await settle();
  const before = reads;
  act(() => Stream.instances[0].emit("open"));
  await settle();
  expect(reads).toBe(before);
});
