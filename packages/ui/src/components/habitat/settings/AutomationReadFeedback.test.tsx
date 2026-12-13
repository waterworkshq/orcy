import "@testing-library/jest-dom/vitest";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AutomationTab } from "./AutomationTab.js";

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AutomationTab habitatId="hab-1" boardAutomationSettings={{ executeActions: true }} />
    </QueryClientProvider>,
  );
  return client;
}

const sampleRule = {
  id: "ar-1",
  name: "Notify on Rejection",
  enabled: true,
  priority: 5,
  trigger: { type: "event", eventType: "task.rejected" },
  condition: { type: "always" },
  actions: [],
  cooldownSeconds: 300,
  maxRunsPerHour: 30,
  lastRunAt: null,
};

let releasePending: (() => void) | null = null;

afterEach(() => {
  releasePending?.();
  releasePending = null;
  cleanup();
  vi.unstubAllGlobals();
});

describe("Automation read feedback", () => {
  it("shows unavailable state with Retry and no Create/empty wording on 503, then renders rows on retry", async () => {
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/automation-rules")) {
          return fail
            ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })
            : Response.json([sampleRule]);
        }
        throw new Error(`Unexpected request: ${url}`);
      }),
    );

    mount();

    expect(await screen.findByRole("alert")).toHaveTextContent(/automation rules unavailable/i);
    expect(screen.queryByText("No automation rules yet")).not.toBeInTheDocument();
    expect(screen.queryByTestId("save-rule-btn")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^create$/i })).not.toBeInTheDocument();

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: /retry automation rules/i }));

    expect(await screen.findByText("Notify on Rejection")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByTestId("save-rule-btn")).toBeInTheDocument();
  });

  it("shows genuine empty state after retry succeeds with empty list", async () => {
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/automation-rules")) {
          return fail
            ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })
            : Response.json([]);
        }
        throw new Error(`Unexpected request: ${url}`);
      }),
    );

    mount();

    expect(await screen.findByRole("alert")).toHaveTextContent(/automation rules unavailable/i);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: /retry automation rules/i }));

    expect(await screen.findByText("No automation rules yet")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^create$/i })).toBeInTheDocument();
  });

  it("shows genuine empty state and Create control on a successful empty read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/automation-rules")) return Response.json([]);
        throw new Error(`Unexpected request: ${url}`);
      }),
    );

    mount();

    expect(await screen.findByText("No automation rules yet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^create$/i })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("preserves loading state while read is pending", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            releasePending = () => resolve(Response.json([]));
          }),
      ),
    );

    mount();

    expect(screen.getByText("Loading...")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
