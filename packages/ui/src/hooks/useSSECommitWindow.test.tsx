import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import React from "react";
import type { Mock } from "vitest";
import { useSSE } from "./useSSE.js";
import { queryKeys } from "../lib/queryKeys.js";
import type { SSEEvent } from "../types/index.js";

const { storeState, mockHandleSSEEvent } = vi.hoisted(() => ({
  storeState: { handleSSEEvent: vi.fn(), recentSSEEvents: [] as unknown[] },
  mockHandleSSEEvent: vi.fn(),
}));
storeState.handleSSEEvent = mockHandleSSEEvent;

vi.mock("../store/habitatStore.js", () => ({
  useHabitatStore: Object.assign(() => storeState, { getState: () => storeState }),
}));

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

function makeQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function wrapperWith(client: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return React.createElement(QueryClientProvider, { client }, children);
  };
}

function captureMessageHandler(inst: MockEventSource) {
  const calls = (inst.addEventListener as Mock).mock.calls;
  const pair = calls.find((c) => c[0] === "message");
  return pair![1] as (e: { data: string }) => void;
}

describe("useSSE — M10 commit-to-cleanup window (real QueryClient)", () => {
  let instances: MockEventSource[];

  beforeEach(() => {
    vi.clearAllMocks();
    mockHandleSSEEvent.mockReset();
    instances = installMockEventSource();
    vi.stubGlobal("localStorage", { getItem: vi.fn(() => null) });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fences queued archive and deletion callbacks during the commit-to-cleanup window", async () => {
    const client = makeQueryClient();
    const cancelQueries = vi.spyOn(client, "cancelQueries");
    const aKey = queryKeys.habitats.detail("A");
    const bKey = queryKeys.habitats.detail("B");
    const aMission = { id: "m1", habitatId: "A", version: 5 };
    const bMission = { id: "m2", habitatId: "B", version: 5 };
    const aDetail = { habitat: { id: "A" }, columns: [], missions: [aMission] };
    const bDetail = { habitat: { id: "B" }, columns: [], missions: [bMission] };
    client.setQueryData(aKey, aDetail);
    client.setQueryData(bKey, bDetail);

    const staleArchive = {
      type: "mission.updated",
      data: { ...aMission, version: 6, isArchived: true },
    };
    const currentArchive = {
      type: "mission.updated",
      data: { ...bMission, version: 6, isArchived: true },
    };
    // Target the newly committed route so the projector's route comparison
    // cannot mask admission of the retired listener.
    const deletion: SSEEvent = { type: "habitat.deleted", data: { habitatId: "B" } };
    const switchRef: { current: ((id: string) => void) | null } = { current: null };
    const deliverBeforeCleanup = vi.fn((stream: MockEventSource) => {
      const listener = captureMessageHandler(stream);
      listener({ data: JSON.stringify(staleArchive) });
      listener({ data: JSON.stringify(deletion) });
    });
    let closesAtDelivery: number | undefined;

    function useHarness() {
      const [id, setId] = React.useState("A");
      switchRef.current = setId;
      useSSE(id);
      // The hook has published B in layout, while A's passive cleanup is pending.
      React.useLayoutEffect(() => {
        if (id === "B") {
          closesAtDelivery = instances[0].close.mock.calls.length;
          deliverBeforeCleanup(instances[0]);
        }
      }, [id]);
    }

    const originalUrl = window.location.href;
    const route = "#/habitats/B";
    try {
      renderHook(() => useHarness(), { wrapper: wrapperWith(client) });
      await waitFor(() => expect(instances).toHaveLength(1));
      window.history.replaceState(null, "", route);

      act(() => {
        flushSync(() => switchRef.current!("B"));
      });

      expect(deliverBeforeCleanup).toHaveBeenCalledExactlyOnceWith(instances[0]);
      expect(closesAtDelivery).toBe(0);
      expect.soft(mockHandleSSEEvent).not.toHaveBeenCalled();
      expect.soft(cancelQueries).not.toHaveBeenCalled();
      expect.soft(client.getQueryData(aKey)).toEqual(aDetail);
      expect.soft(client.getQueryData(bKey)).toEqual(bDetail);
      expect.soft(window.location.hash).toBe(route);

      await waitFor(() => expect(instances).toHaveLength(2));
      expect(instances[1].url).toBe("/sse/habitats/B/stream");
      await act(async () => instances[1].deliver(JSON.stringify(currentArchive)));
      expect(mockHandleSSEEvent).toHaveBeenCalledWith(currentArchive);
      expect(cancelQueries).toHaveBeenCalledWith(expect.objectContaining({ queryKey: bKey }));
      expect(client.getQueryData(bKey)).toEqual({ ...bDetail, missions: [] });

      act(() => instances[1].deliver(JSON.stringify(deletion)));
      expect(mockHandleSSEEvent).toHaveBeenCalledWith(deletion);
      expect(client.getQueryData(bKey)).toBeUndefined();
      expect(window.location.hash).toBe("#/");
    } finally {
      window.history.replaceState(null, "", originalUrl);
    }
  });
});
