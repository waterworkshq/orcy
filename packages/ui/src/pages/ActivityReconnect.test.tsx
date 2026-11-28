import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { ActivityPage } from "./ActivityPage.js";
import { SessionStateProvider, useAccountSession } from "../lib/sessionState.js";

class Stream {
  static instances: Stream[] = [];
  handlers: Record<string, () => void> = {};
  constructor(public url: string) { Stream.instances.push(this); }
  addEventListener(type: string, handler: () => void) { this.handlers[type] = handler; }
  close() {}
  emit(type: string) { this.handlers[type]?.(); }
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); Stream.instances = []; });

it("reconciles a gap event when the replacement stream opens while online", async () => {
  const events: object[] = [];
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const url = new URL(input, "http://localhost");
    const body = url.pathname.endsWith("/events") ? { events: [...events], total: events.length } : { anomalies: [] };
    return { ok: true, status: 200, json: async () => body };
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/habitats/h1/activity"]}>
    <Routes><Route path="/habitats/:habitatId/activity" element={<ActivityPage />} /></Routes>
  </MemoryRouter></QueryClientProvider>);
  await screen.findByText("No activity yet");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  expect(navigator.onLine).toBe(true);
  const fetchMock = vi.mocked(fetch);
  const initialRequests = fetchMock.mock.calls.length;
  act(() => Stream.instances[0].emit("open"));
  expect(fetchMock).toHaveBeenCalledTimes(initialRequests);
  act(() => { Stream.instances[0].emit("error"); Stream.instances[0].emit("open"); });
  expect(fetchMock).toHaveBeenCalledTimes(initialRequests);
  events.unshift({ id: "gap", taskId: "t1", taskTitle: "Gap task", habitatId: "h1", actorType: "human", actorId: "h", action: "claimed", timestamp: new Date().toISOString(), metadata: {} });
  await waitFor(() => expect(Stream.instances).toHaveLength(2), { timeout: 2500 });
  act(() => Stream.instances[1].emit("open"));
  expect(await screen.findByTestId("event-row-gap")).toBeTruthy();
  expect(screen.getAllByTestId("event-row-gap")).toHaveLength(1);
});

it("reconciles the selected filter across loaded pages without duplicate rows", async () => {
  const makeEvent = (id: string, action = "claimed") => ({ id, taskId: id, taskTitle: id, habitatId: "h1", actorType: "human", actorId: "h", action, timestamp: new Date().toISOString(), metadata: {} });
  const events = Array.from({ length: 55 }, (_, i) => makeEvent(`old-${i}`));
  const requests: string[] = [];
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const url = new URL(input, "http://localhost");
    if (!url.pathname.endsWith("/events")) return { ok: true, status: 200, json: async () => ({ anomalies: [] }) };
    requests.push(url.search);
    const filtered = events.filter((event) => !url.searchParams.has("action") || event.action === url.searchParams.get("action"));
    const offset = Number(url.searchParams.get("offset") ?? 0);
    return { ok: true, status: 200, json: async () => ({ events: filtered.slice(offset, offset + 50), total: filtered.length }) };
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/habitats/h1/activity"]}><Routes><Route path="/habitats/:habitatId/activity" element={<ActivityPage />} /></Routes></MemoryRouter></QueryClientProvider>);
  await screen.findByTestId("event-row-old-0");
  fireEvent.click(screen.getByTestId("filter-claims"));
  await waitFor(() => expect(requests.some((request) => request.includes("action=claimed"))).toBe(true));
  await screen.findByTestId("load-more");
  fireEvent.click(screen.getByTestId("load-more"));
  await screen.findByTestId("event-row-old-54");
  act(() => { Stream.instances[0].emit("open"); Stream.instances[0].emit("error"); });
  events.unshift(makeEvent("gap"), makeEvent("other", "submitted"));
  await waitFor(() => expect(Stream.instances).toHaveLength(2), { timeout: 2500 });
  const before = requests.length;
  act(() => Stream.instances[1].emit("open"));
  await screen.findByTestId("event-row-gap");
  await waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(before + 2));
  expect(requests.slice(before).every((request) => request.includes("action=claimed"))).toBe(true);
  expect(screen.queryByTestId("event-row-other")).toBeNull();
  expect(screen.getAllByTestId("event-row-old-49")).toHaveLength(1);
  expect(screen.getByTestId("event-row-old-54")).toBeTruthy();
});

it("ignores a retired stream after account replacement and after unmount", async () => {
  const requests: string[] = [];
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    requests.push(input);
    return { ok: true, status: 200, json: async () => input.includes("events") ? { events: [], total: 0 } : { anomalies: [] } };
  }));
  function Logout() { const session = useAccountSession(); return <button onClick={session.logout}>Logout</button>; }
  const view = render(<SessionStateProvider><MemoryRouter initialEntries={["/habitats/h1/activity"]}><Logout /><Routes><Route path="/habitats/:habitatId/activity" element={<ActivityPage />} /></Routes></MemoryRouter></SessionStateProvider>);
  await screen.findByText("No activity yet");
  await waitFor(() => expect(Stream.instances).toHaveLength(1));
  const old = Stream.instances[0];
  act(() => { old.emit("open"); old.emit("error"); });
  fireEvent.click(screen.getByText("Logout"));
  await waitFor(() => expect(Stream.instances).toHaveLength(2));
  await waitFor(() => expect(requests.filter((url) => url.includes("/events")).length).toBe(2));
  const count = requests.length;
  act(() => old.emit("open"));
  expect(requests).toHaveLength(count);
  const current = Stream.instances[1];
  act(() => { current.emit("open"); current.emit("error"); });
  view.unmount();
  act(() => current.emit("open"));
  expect(requests).toHaveLength(count);
});

it("does not refresh a retired Habitat when its closed stream opens late", async () => {
  const requests: string[] = [];
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    requests.push(input);
    return { ok: true, status: 200, json: async () => input.includes("events") ? { events: [], total: 0 } : { anomalies: [] } };
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/habitats/h1/activity"]}><Link to="/habitats/h2/activity">Switch</Link><Routes><Route path="/habitats/:habitatId/activity" element={<ActivityPage />} /></Routes></MemoryRouter></QueryClientProvider>);
  await screen.findByText("No activity yet");
  const old = Stream.instances[0];
  act(() => { old.emit("open"); old.emit("error"); });
  fireEvent.click(screen.getByText("Switch"));
  await waitFor(() => expect(Stream.instances).toHaveLength(2));
  await waitFor(() => expect(requests.some((url) => url.includes("/h2/events"))).toBe(true));
  const count = requests.length;
  act(() => old.emit("open"));
  expect(requests).toHaveLength(count);
});

it("refreshes a previously cached filter when it is selected after reconnect", async () => {
  const events: Array<{ id: string; action: string }> = [];
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const url = new URL(input, "http://localhost");
    const filtered = events.filter((event) => !url.searchParams.has("action") || event.action === url.searchParams.get("action"));
    return { ok: true, status: 200, json: async () => url.pathname.endsWith("/events") ? { events: filtered, total: filtered.length } : { anomalies: [] } };
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  client.setQueryData(["habitats", "eventsInfinite", "h2", { action: "claimed" }, 50], { pages: [{ events: [], total: 0 }], pageParams: [0] });
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/habitats/h1/activity"]}><Routes><Route path="/habitats/:habitatId/activity" element={<ActivityPage />} /></Routes></MemoryRouter></QueryClientProvider>);
  await screen.findByText("No activity yet");
  fireEvent.click(screen.getByTestId("filter-claims"));
  await waitFor(() => expect(client.getQueryCache().findAll({ queryKey: ["habitats", "eventsInfinite", "h1"] })).toHaveLength(2));
  await waitFor(() => expect(client.isFetching()).toBe(0));
  fireEvent.click(screen.getByTestId("filter-all"));
  act(() => { Stream.instances[0].emit("open"); Stream.instances[0].emit("error"); });
  events.push({ id: "gap-filter", taskId: "t", taskTitle: "Gap", habitatId: "h1", actorType: "human", actorId: "h", action: "claimed", timestamp: new Date().toISOString(), metadata: {} } as any);
  await waitFor(() => expect(Stream.instances).toHaveLength(2), { timeout: 2500 });
  act(() => Stream.instances[1].emit("open"));
  await screen.findByTestId("event-row-gap-filter");
  fireEvent.click(screen.getByTestId("filter-claims"));
  expect(await screen.findByTestId("event-row-gap-filter")).toBeTruthy();
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(client.getQueryData<any>(["habitats", "eventsInfinite", "h1", { action: "claimed" }, 50]).pages[0].events).toHaveLength(1);
  expect(client.getQueryState(["habitats", "eventsInfinite", "h2", { action: "claimed" }, 50])?.isInvalidated).toBe(false);
});

it("starts a post-gap request when the initial events request is still in flight", async () => {
  let releaseInitial!: () => void;
  let eventRequests = 0;
  const event = { id: "late-gap", taskId: "t", taskTitle: "Gap", habitatId: "h1", actorType: "human", actorId: "h", action: "claimed", timestamp: new Date().toISOString(), metadata: {} };
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    if (!input.includes("/events")) return { ok: true, status: 200, json: async () => ({ anomalies: [] }) };
    eventRequests++;
    if (eventRequests === 1) {
      await new Promise<void>((resolve) => { releaseInitial = resolve; });
      return { ok: true, status: 200, json: async () => ({ events: [], total: 0 }) };
    }
    return { ok: true, status: 200, json: async () => ({ events: [event], total: 1 }) };
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/habitats/h1/activity"]}><Routes><Route path="/habitats/:habitatId/activity" element={<ActivityPage />} /></Routes></MemoryRouter></QueryClientProvider>);
  await waitFor(() => expect(eventRequests).toBe(1));
  act(() => { Stream.instances[0].emit("open"); Stream.instances[0].emit("error"); });
  await waitFor(() => expect(Stream.instances).toHaveLength(2), { timeout: 2500 });
  act(() => Stream.instances[1].emit("open"));
  expect(await screen.findByTestId("event-row-late-gap")).toBeTruthy();
  await act(async () => { releaseInitial(); });
  expect(screen.getByTestId("event-row-late-gap")).toBeTruthy();
});
