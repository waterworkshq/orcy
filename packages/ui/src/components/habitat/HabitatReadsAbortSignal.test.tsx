import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { pulseApi } from "../../api/domains/pulse.js";
import { insightsApi } from "../../api/domains/insights.js";
import { healthApi } from "../../api/domains/health.js";
import { HabitatPulsePanel } from "./HabitatPulsePanel.js";
import { InsightsPanel } from "./InsightsPanel.js";
import { HealthScoreWidget } from "./HealthScoreWidget.js";
import { queryKeys } from "../../lib/queryKeys.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("pulse, insights and health reads pass the exact supplied AbortSignal to fetch, or none when omitted", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
  vi.stubGlobal("fetch", fetchMock);
  const signal = new AbortController().signal;
  await pulseApi.listByHabitat("h1", undefined, signal);
  await insightsApi.list("h1", undefined, signal);
  await healthApi.get("h1", signal);
  await pulseApi.listByHabitat("h1");
  await insightsApi.list("h1");
  await healthApi.get("h1");
  const signals = fetchMock.mock.calls.map((c) => c[1]?.signal);
  expect(signals.slice(0, 3).every((s) => s === signal)).toBe(true);
  expect(signals.slice(3)).toEqual([undefined, undefined, undefined]);
});

async function expectCancellationAborts(path: string, queryKey: readonly unknown[]) {
  const flights: { url: string; signal?: AbortSignal | null }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      flights.push({ url: String(input), signal: init?.signal });
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("Aborted", "AbortError")),
        );
      });
    }),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  render(
    <>
      <HabitatPulsePanel habitatId="h1" />
      <InsightsPanel habitatId="h1" />
      <HealthScoreWidget habitatId="h1" />
    </>,
    { wrapper },
  );
  const paths = ["/habitats/h1/pulse", "/habitats/h1/insights", "/habitats/h1/health"];
  await waitFor(() => expect(paths.every((p) => flights.some((f) => f.url.includes(p)))).toBe(true));
  await qc.cancelQueries({ queryKey });
  const flight = flights.find((f) => f.url.includes(path));
  expect(flight?.signal).toBeInstanceOf(AbortSignal);
  await waitFor(() => expect(flight?.signal?.aborted).toBe(true));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText(/unavailable/i)).toBeNull();
  expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
}

it("aborts the Habitat Pulse read when its query is cancelled", async () => {
  await expectCancellationAborts("/habitats/h1/pulse", queryKeys.pulse.byHabitat("h1"));
});

it("aborts the Insights read when its query is cancelled", async () => {
  await expectCancellationAborts("/habitats/h1/insights", queryKeys.insights.byHabitat("h1"));
});

it("aborts the habitat health read when its query is cancelled", async () => {
  await expectCancellationAborts("/habitats/h1/health", queryKeys.health.current("h1"));
});
