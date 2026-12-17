import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { projectSSEServerEvent } from "../sse/registry.js";
import { registerSessionExpirationRecovery } from "../api/transport.js";
import { useSSE } from "./useSSE.js";

vi.mock("../sse/registry.js", { spy: true });

const { storeState, mockHandleSSEEvent } = vi.hoisted(() => ({
  storeState: { handleSSEEvent: vi.fn(), recentSSEEvents: [] as unknown[] },
  mockHandleSSEEvent: vi.fn(),
}));
storeState.handleSSEEvent = mockHandleSSEEvent;

vi.mock("../store/habitatStore.js", () => ({
  useHabitatStore: Object.assign(() => storeState, { getState: () => storeState }),
}));

vi.mock("@tanstack/react-query", async () => {
  const actual = await vi.importActual<any>("@tanstack/react-query");
  return {
    ...actual,
    useQueryClient: () => ({
      invalidateQueries: vi.fn(),
      removeQueries: vi.fn(),
      cancelQueries: vi.fn().mockResolvedValue(undefined),
      getQueryData: vi.fn(),
      setQueryData: vi.fn(),
      resetQueries: vi.fn(),
    }),
  };
});

interface MockEventSource {
  url: string;
  close: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  deliver: (data: string) => void;
  fireError: () => void;
}

function installMockEventSource() {
  const instances: MockEventSource[] = [];
  vi.stubGlobal("EventSource", function (url: string) {
    const handlers: Record<string, ((...args: any[]) => void) | undefined> = {};
    const inst: MockEventSource = {
      url,
      close: vi.fn(() => {
        handlers["message"] = undefined;
        handlers["error"] = undefined;
      }),
      addEventListener: vi.fn((type: string, fn: any) => {
        handlers[type] = fn;
      }),
      deliver: (data: string) => handlers["message"]?.({ data }),
      fireError: () => handlers["error"]?.(),
    };
    instances.push(inst);
    return inst;
  });
  return instances;
}

function wrapper({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return React.createElement(QueryClientProvider, { client: qc }, children);
}

describe("useSSE", () => {
  let instances: MockEventSource[];

  beforeEach(() => {
    vi.clearAllMocks();
    mockHandleSSEEvent.mockReset();
    instances = installMockEventSource();
    vi.stubGlobal("localStorage", { getItem: vi.fn(() => null) });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
  });

  afterEach(() => {
    vi.useRealTimers();
    registerSessionExpirationRecovery(null);
    vi.unstubAllGlobals();
  });

  async function waitForConnect() {
    await waitFor(() => expect(instances.length).toBeGreaterThan(0));
  }

  it("connects to the habitat SSE stream (unauthenticated path)", async () => {
    renderHook(() => useSSE("b1"), { wrapper });
    await waitForConnect();
    expect(instances[0].url).toBe("/sse/habitats/b1/stream");
  });

  it.each([
    { message: "valid", delay: 1000 },
    { message: "malformed", delay: 2000 },
  ])("reconnects after $delay ms following a $message message", ({ message, delay }) => {
    vi.useFakeTimers();
    try {
      const { unmount } = renderHook(() => useSSE("b1"), { wrapper });
      try {
        expect(instances).toHaveLength(1);
        act(() => instances[0].fireError());
        act(() => vi.advanceTimersByTime(999));
        expect(instances).toHaveLength(1);
        act(() => vi.advanceTimersByTime(1));
        expect(instances).toHaveLength(2);

        const event = { type: "mission.progress", data: { missionId: "m1", completed: 1, total: 2 } };
        act(() => instances[1].deliver(message === "valid" ? JSON.stringify(event) : "{"));
        if (message === "valid") {
          expect(mockHandleSSEEvent).toHaveBeenCalledExactlyOnceWith(event);
        } else {
          expect(mockHandleSSEEvent).not.toHaveBeenCalled();
        }
        act(() => instances[1].fireError());

        act(() => vi.advanceTimersByTime(delay - 1));
        expect(instances).toHaveLength(2);
        act(() => vi.advanceTimersByTime(1));
        expect(instances).toHaveLength(3);
      } finally {
        unmount();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("projects fresh-generation events through the server projector", async () => {
    renderHook(() => useSSE("b1"), { wrapper });
    await waitForConnect();

    const event = { type: "mission.progress", data: { missionId: "m1", completed: 1, total: 2 } };
    act(() => instances[0].deliver(JSON.stringify(event)));

    expect(mockHandleSSEEvent).toHaveBeenCalledTimes(1);
    expect(mockHandleSSEEvent).toHaveBeenCalledWith(event);
    expect(projectSSEServerEvent).toHaveBeenCalledExactlyOnceWith(
      event,
      expect.objectContaining({ event, subscriptionHabitatId: "b1", routeHabitatId: "b1" }),
    );
  });

  it("blocks a queued message from the retired stream and delivers the current stream's message", async () => {
    const { rerender } = renderHook(({ id }) => useSSE(id), {
      wrapper,
      initialProps: { id: "A" },
    });
    await waitForConnect();
    const staleListener = instances[0].addEventListener.mock.calls.find(
      ([type]) => type === "message",
    )?.[1];
    expect(staleListener).toBeTypeOf("function");

    rerender({ id: "B" });
    await waitFor(() => expect(instances).toHaveLength(2));
    expect(instances[0].close).toHaveBeenCalled();

    const event = { type: "mission.progress", data: { missionId: "m1", completed: 1, total: 2 } };
    const data = JSON.stringify(event);
    act(() => staleListener({ data }));
    expect(mockHandleSSEEvent).not.toHaveBeenCalled();
    expect(projectSSEServerEvent).not.toHaveBeenCalled();

    act(() => instances[1].deliver(data));
    expect(mockHandleSSEEvent).toHaveBeenCalledExactlyOnceWith(event);
    expect(projectSSEServerEvent).toHaveBeenCalledExactlyOnceWith(
      event,
      expect.objectContaining({ subscriptionHabitatId: "B" }),
    );
  });

  it("aborts a pending stream-token request on habitat switch and never installs the stale stream", async () => {
    const tokenRequests: {
      signal: AbortSignal;
      resolve: (v: unknown) => void;
    }[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string, opts?: { signal?: AbortSignal }) => {
      if (String(url).includes("/api/auth/stream-token")) {
        return new Promise((resolve) => {
          tokenRequests.push({ signal: opts!.signal as AbortSignal, resolve });
          opts?.signal?.addEventListener("abort", () => resolve({ ok: false }));
        });
      }
      return Promise.resolve({ ok: false });
    }));
    vi.stubGlobal("localStorage", { getItem: vi.fn(() => "token") });

    const { rerender } = renderHook(({ id }) => useSSE(id), {
      wrapper,
      initialProps: { id: "A" },
    });
    await waitFor(() => expect(tokenRequests.length).toBe(1));
    const aRequest = tokenRequests[0];

    rerender({ id: "B" });
    await waitFor(() => expect(tokenRequests.length).toBe(2));
    tokenRequests[1].resolve({ ok: false });
    await waitForConnect();

    expect(aRequest.signal.aborted).toBe(true);
    const streamUrls = instances.map((i) => i.url);
    expect(streamUrls.every((u) => !u.includes("/habitats/A/"))).toBe(true);
    expect(streamUrls.some((u) => u.includes("/habitats/B/"))).toBe(true);
  });

  function stubRecovery(isActive: () => boolean = () => true) {
    const retireSession = vi.fn();
    registerSessionExpirationRecovery({ captureSession: () => isActive, retireSession });
    return retireSession;
  }

  const expired401 = () =>
    Promise.resolve({ ok: false, status: 401, json: async () => ({ code: "TOKEN_EXPIRED" }) });

  it("retires the active session on stream-token TOKEN_EXPIRED without installing a stream or reconnecting", async () => {
    vi.useFakeTimers();
    const retireSession = stubRecovery();
    vi.stubGlobal("localStorage", { getItem: vi.fn(() => "expired") });
    vi.stubGlobal("fetch", vi.fn().mockImplementation(expired401));
    renderHook(() => useSSE("b1"), { wrapper });
    await act(() => vi.advanceTimersByTimeAsync(60000));
    expect({
      retired: retireSession.mock.calls.length,
      streams: instances.map((i) => i.url),
      tokenRequests: vi.mocked(fetch).mock.calls.length,
    }).toEqual({ retired: 1, streams: [], tokenRequests: 1 });
  });

  it("does not retire a newer session when a replaced session's token request answers TOKEN_EXPIRED", async () => {
    let active = true;
    const retireSession = stubRecovery(() => active);
    vi.stubGlobal("localStorage", { getItem: vi.fn(() => "old") });
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => {
      active = false;
      return expired401();
    }));
    renderHook(() => useSSE("b1"), { wrapper });
    await act(async () => { await Promise.resolve(); });
    expect(retireSession).not.toHaveBeenCalled();
  });

  it.each([
    ["another 401 code", () => Promise.resolve({ ok: false, status: 401, json: async () => ({ code: "UNAUTHORIZED" }) })],
    ["a network failure", () => Promise.reject(new TypeError("offline"))],
  ])("keeps today's unauthenticated stream and reconnect for %s", async (_label, respond) => {
    vi.useFakeTimers();
    const retireSession = stubRecovery();
    vi.stubGlobal("localStorage", { getItem: vi.fn(() => "token") });
    vi.stubGlobal("fetch", vi.fn().mockImplementation(respond));
    renderHook(() => useSSE("b1"), { wrapper });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(instances.map((i) => i.url)).toEqual(["/sse/habitats/b1/stream"]);
    act(() => instances[0].fireError());
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(instances).toHaveLength(2);
    expect(retireSession).not.toHaveBeenCalled();
  });

  it("keeps the route for a queued retired-stream deletion and navigates for a current deletion", async () => {
    const { rerender } = renderHook(({ id }) => useSSE(id), {
      wrapper,
      initialProps: { id: "A" },
    });
    await waitForConnect();
    const staleListener = instances[0].addEventListener.mock.calls.find(
      ([type]) => type === "message",
    )?.[1];
    expect(staleListener).toBeTypeOf("function");

    rerender({ id: "B" });
    await waitFor(() => expect(instances).toHaveLength(2));
    expect(instances[0].close).toHaveBeenCalled();

    const originalUrl = window.location.href;
    const route = "#/habitats/B";
    window.history.replaceState(null, "", route);
    try {
      // A queued deletion for A would also be rejected by the route guard.
      // Observe projector ingress to verify the retired listener was fenced.
      act(() => staleListener({
        data: JSON.stringify({ type: "habitat.deleted", data: { habitatId: "A" } }),
      }));
      expect(window.location.hash).toBe(route);
      expect(projectSSEServerEvent).not.toHaveBeenCalled();

      act(() => instances[1].deliver(
        JSON.stringify({ type: "habitat.deleted", data: { habitatId: "B" } }),
      ));
      expect(window.location.hash).toBe("#/");
    } finally {
      window.history.replaceState(null, "", originalUrl);
    }
  });

  it("navigates home on an active-subscription habitat.deleted", async () => {
    renderHook(() => useSSE("A"), { wrapper });
    await waitForConnect();

    act(() => {
      instances[0].deliver(JSON.stringify({ type: "habitat.deleted", data: { habitatId: "A" } }));
    });

    expect(window.location.hash).toBe("#/");
  });

  it("parses bad payloads without throwing", async () => {
    renderHook(() => useSSE("b1"), { wrapper });
    await waitForConnect();

    expect(() => {
      act(() => instances[0].deliver("not-json"));
    }).not.toThrow();
    expect(mockHandleSSEEvent).not.toHaveBeenCalled();
  });

  it("closes a connected stream on unmount", async () => {
    const { unmount } = renderHook(() => useSSE("b1"), { wrapper });
    await waitForConnect();
    const stream = instances[0];

    unmount();

    expect(stream.close).toHaveBeenCalled();
  });

  it("aborts a pending stream-token request on unmount and ignores its late response", async () => {
    const { promise, resolve } = Promise.withResolvers<{ ok: true; json: () => Promise<{ token: string }> }>();
    const fetchToken = vi.fn((_url: string, _options: RequestInit) => promise);
    vi.stubGlobal("fetch", fetchToken);
    vi.stubGlobal("localStorage", { getItem: vi.fn(() => "auth-token") });

    const { unmount } = renderHook(() => useSSE("A"), { wrapper });
    expect(fetchToken).toHaveBeenCalledExactlyOnceWith(
      "/api/auth/stream-token",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    const signal = fetchToken.mock.calls[0][1].signal!;
    expect(signal.aborted).toBe(false);
    expect(instances).toHaveLength(0);

    unmount();
    expect(signal.aborted).toBe(true);

    await act(async () => {
      resolve({ ok: true, json: async () => ({ token: "late-token" }) });
      await promise;
    });
    expect(instances).toHaveLength(0);
  });

  it("does not open a stream or fetch stream-token when habitatId is empty", async () => {
    vi.stubGlobal("localStorage", { getItem: vi.fn(() => "token") });
    renderHook(() => useSSE(""), { wrapper });

    await act(async () => {
      await Promise.resolve();
    });

    expect(instances).toHaveLength(0);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("closes the active stream without opening a new one when habitatId becomes empty", async () => {
    const { rerender } = renderHook(({ id }) => useSSE(id), {
      wrapper,
      initialProps: { id: "b1" },
    });
    await waitForConnect();
    const stream = instances[0];

    rerender({ id: "" });
    await act(async () => {
      await Promise.resolve();
    });

    expect(stream.close).toHaveBeenCalled();
    expect(instances).toHaveLength(1);
  });

  it.each([".", ".."])("rejects dot-segment habitatId %s without opening a stream", async (dotId) => {
    vi.stubGlobal("localStorage", { getItem: vi.fn(() => "token") });
    renderHook(() => useSSE(dotId), { wrapper });

    await act(async () => {
      await Promise.resolve();
    });

    expect(instances).toHaveLength(0);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("encodes habitatId as a single path segment in both unauthenticated and authenticated SSE URLs", async () => {
    renderHook(() => useSSE("hab/1?x=2#frag"), { wrapper });
    await waitForConnect();
    expect(instances[0].url).toBe("/sse/habitats/hab%2F1%3Fx%3D2%23frag/stream");

    vi.stubGlobal("localStorage", { getItem: vi.fn(() => "auth-token") });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ token: "stream+1" }),
    }));

    renderHook(() => useSSE("hab/2?y=3"), { wrapper });
    await waitFor(() => expect(instances).toHaveLength(2));
    expect(instances[1].url).toBe("/sse/habitats/hab%2F2%3Fy%3D3/stream?token=stream%2B1");
  });
});
