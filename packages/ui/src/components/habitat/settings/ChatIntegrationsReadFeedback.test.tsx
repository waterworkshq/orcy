import "@testing-library/jest-dom/vitest";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ChatIntegrationsTab } from "./ChatIntegrationsTab.js";

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ChatIntegrationsTab habitatId="hab-1" />
    </QueryClientProvider>,
  );
  return client;
}

const sampleIntegration = {
  id: "ci-1",
  habitatId: "hab-1",
  provider: "slack",
  webhookUrl: "https://hooks.slack.com/services/test",
  channelId: null,
  botToken: null,
  enabled: 1,
  events: ["task_created"],
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

let releasePending: (() => void) | null = null;

afterEach(() => {
  releasePending?.();
  releasePending = null;
  cleanup();
  vi.unstubAllGlobals();
});

describe("Chat Integrations read feedback", () => {
  it("shows unavailable state with Retry and no Add/empty wording on 503, then renders rows on retry", async () => {
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/chat-integrations")) {
          return fail
            ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })
            : Response.json([sampleIntegration]);
        }
        throw new Error(`Unexpected request: ${url}`);
      }),
    );

    mount();

    expect(await screen.findByRole("alert")).toHaveTextContent(/chat integrations unavailable/i);
    expect(screen.queryByText(/No chat integrations configured/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /add integration/i })).not.toBeInTheDocument();

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: /retry chat integrations/i }));

    expect(
      await screen.findByText("https://hooks.slack.com/services/test"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /add integration/i })).toBeInTheDocument();
  });

  it("shows genuine empty state after retry succeeds with empty list", async () => {
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/chat-integrations")) {
          return fail
            ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })
            : Response.json([]);
        }
        throw new Error(`Unexpected request: ${url}`);
      }),
    );

    mount();

    expect(await screen.findByRole("alert")).toHaveTextContent(/chat integrations unavailable/i);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: /retry chat integrations/i }));

    expect(
      await screen.findByText(
        "No chat integrations configured. Add one to push task events to Slack or Discord.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /add integration/i })).toBeInTheDocument();
  });

  it("shows genuine empty state and Add Integration on a successful empty read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/chat-integrations")) return Response.json([]);
        throw new Error(`Unexpected request: ${url}`);
      }),
    );

    mount();

    expect(
      await screen.findByText(
        "No chat integrations configured. Add one to push task events to Slack or Discord.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /add integration/i })).toBeInTheDocument();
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
