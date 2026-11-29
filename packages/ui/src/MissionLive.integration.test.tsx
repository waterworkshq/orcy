import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import App from "./App.js";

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
  act(() => old.emit("error"));
  title = "Retired update";
  const count = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/missions/m1/details")).length;
  act(() => old.message({ type: "task.updated", data: { ...task, title } }));
  await act(async () => { await Promise.resolve(); });
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/missions/m1/details"))).toHaveLength(count);
  expect(screen.queryAllByText("Retired update")).toHaveLength(0);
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
  act(() => { history.pushState({}, "", "/missions/m2"); window.dispatchEvent(new PopStateEvent("popstate")); });
  await screen.findAllByText("Task m2");
  await waitFor(() => expect(Stream.instances).toHaveLength(2));
  expect(first.close).toHaveBeenCalled();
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
  fireEvent.click(screen.getByTestId("user-avatar-btn"));
  fireEvent.click(screen.getByTestId("user-menu-logout"));
  await waitFor(() => expect(old.close).toHaveBeenCalled());
  const count = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/missions/m1/details")).length;
  act(() => old.message({ type: "task.updated", data: task }));
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/missions/m1/details"))).toHaveLength(count);
});

it("keeps the Mission stream through a transient details failure and heals on a later event", async () => {
  let fail = false;
  let title = task.title;
  let failures = 0;
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    if (path === "/api/missions/m1/details" && fail) {
      failures++;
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
  await waitFor(() => expect(failures).toBe(2), { timeout: 4000 });
  await waitFor(() => expect(screen.getAllByText("Before update").length).toBeGreaterThan(0));
  expect(stream.close).not.toHaveBeenCalled();
  fail = false;
  title = "Recovered task";
  act(() => stream.message({ type: "task.updated", data: { ...task, title } }));
  expect(await screen.findAllByText("Recovered task")).not.toHaveLength(0);
});

it.each([403, 404])("retires previously displayed Mission data after a %i response", async (status) => {
  let denied = false;
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const path = new URL(input, "http://localhost").pathname;
    if (path === "/api/missions/m1/details" && denied) {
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
  await screen.findByText(status === 404 ? "Mission not found" : "Failed to load mission", {}, { timeout: 4000 });
  expect(screen.queryAllByText("Before update")).toHaveLength(0);
  await waitFor(() => expect(stream.close).toHaveBeenCalled());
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
  act(() => first.emit("error"));
  title = "Changed during disconnect";
  await waitFor(() => expect(Stream.instances).toHaveLength(2), { timeout: 2500 });
  act(() => Stream.instances[1].emit("open"));
  expect(await screen.findAllByText("Changed during disconnect")).not.toHaveLength(0);
});
