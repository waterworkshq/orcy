import { afterEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { SprintPlanningPanel } from "./SprintPlanningPanel.js";
import { SprintSelector, useActiveSprint } from "./SprintSelector.js";
import { projectSSEServerEvent } from "../../sse/registry.js";
import { queryKeys } from "../../lib/queryKeys.js";
import type { SSEEvent } from "../../types/index.js";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("aborts superseded Sprint reads on a delivered event or cancel+invalidate, keeps fresh state, and leaves uncancelled reads alone", async () => {
  const flights: { url: string; signal?: AbortSignal | null; aborted: boolean; settle: (b: unknown) => void }[] = [];
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const f = { url: String(input), signal: init?.signal, aborted: false, settle: (b: unknown) => resolve({ ok: true, status: 200, json: async () => b } as Response) };
    init?.signal?.addEventListener("abort", () => { f.aborted = true; reject(new DOMException("Aborted", "AbortError")); });
    flights.push(f);
  })));
  const forPath = (p: string) => flights.filter((f) => f.url.endsWith(p));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  render(<><SprintPlanningPanel habitatId="h1" onClose={vi.fn()} /><SprintSelector habitatId="h1" onOpenPlanning={vi.fn()} /></>, { wrapper });
  await waitFor(() => expect(forPath("/habitats/h1/sprints").length + forPath("/habitats/h1/sprints/active").length).toBe(2));
  const event = { type: "sprint.completed", data: { sprintId: "s1", habitatId: "h1" } } as unknown as SSEEvent;
  projectSSEServerEvent(event, { event, queryClient: qc, subscriptionHabitatId: "h1", routeHabitatId: "h1", isActive: () => true, navigateHome: vi.fn() });
  await waitFor(() => expect(forPath("/habitats/h1/sprints").length + forPath("/habitats/h1/sprints/active").length).toBe(4));
  for (const p of ["/habitats/h1/sprints", "/habitats/h1/sprints/active"]) {
    expect(forPath(p)[0].signal).toBeInstanceOf(AbortSignal);
    await waitFor(() => expect(forPath(p)[0].aborted).toBe(true)); // waitFor, not a fixed delay: sprintServerHandler does not await cancelQueries
    forPath(p)[1].settle(p.endsWith("active") ? { sprint: null } : { sprints: [] });
    forPath(p)[0].settle(p.endsWith("active") ? { sprint: { id: "stale", name: "Stale", status: "active", committedMissionIds: [] } } : { sprints: [] });
  }
  await screen.findByLabelText("Open sprint management — no active sprint");
  expect(forPath("/api/habitats/h1")[0].aborted).toBe(false);
  cleanup();
  render(<SprintSelector habitatId="h3" onOpenPlanning={vi.fn()} />, { wrapper });
  renderHook(() => useActiveSprint("h2"), { wrapper });
  for (const h of ["h2", "h3"]) {
    await waitFor(() => expect(forPath(`/habitats/${h}/sprints/active`)).toHaveLength(1));
    await qc.cancelQueries({ queryKey: queryKeys.sprints.active(h) });
    void qc.invalidateQueries({ queryKey: queryKeys.sprints.active(h) });
    await waitFor(() => expect(forPath(`/habitats/${h}/sprints/active`)[0]?.aborted).toBe(true));
    expect(forPath(`/habitats/${h}/sprints/active`)).toHaveLength(2);
  }
});
