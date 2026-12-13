import "@testing-library/jest-dom/vitest";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReviewRulesTab } from "./ReviewRulesTab.js";

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ReviewRulesTab habitatId="hab-1" />
    </QueryClientProvider>,
  );
  return client;
}

const sampleRule = {
  id: "rr-1",
  habitatId: "hab-1",
  name: "Backend Security Review",
  enabled: 1,
  priority: 10,
  matchDomain: "backend",
  matchLabels: ["security"],
  matchPriority: "high",
  assignmentStrategy: "domain_expert",
  requiredReviews: 2,
  antiSelfReview: 1,
  fixedReviewerIds: [],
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

describe("Review Rules read feedback", () => {
  it("shows unavailable state with Retry and no Add/empty wording on 503, then renders rows on retry", async () => {
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/review-rules")) {
          return fail
            ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })
            : Response.json({ reviewRules: [sampleRule] });
        }
        throw new Error(`Unexpected request: ${url}`);
      }),
    );

    mount();

    expect(await screen.findByRole("alert")).toHaveTextContent(/review rules unavailable/i);
    expect(
      screen.queryByText("No review rules configured. Tasks will be approved without review."),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /add rule/i })).not.toBeInTheDocument();

    fail = false;
    fireEvent.click(screen.getByRole("button", { name: /retry review rules/i }));

    expect(await screen.findByText("Backend Security Review")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /add rule/i })).toBeInTheDocument();
  });

  it("shows genuine empty state after retry succeeds with empty list", async () => {
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/review-rules")) {
          return fail
            ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })
            : Response.json({ reviewRules: [] });
        }
        throw new Error(`Unexpected request: ${url}`);
      }),
    );

    mount();

    expect(await screen.findByRole("alert")).toHaveTextContent(/review rules unavailable/i);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: /retry review rules/i }));

    expect(
      await screen.findByText("No review rules configured. Tasks will be approved without review."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /add rule/i })).toBeInTheDocument();
  });

  it("shows genuine empty state and Add Rule on a successful empty read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/review-rules")) return Response.json({ reviewRules: [] });
        throw new Error(`Unexpected request: ${url}`);
      }),
    );

    mount();

    expect(
      await screen.findByText("No review rules configured. Tasks will be approved without review."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /add rule/i })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("preserves loading state while read is pending", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            releasePending = () => resolve(Response.json({ reviewRules: [] }));
          }),
      ),
    );

    mount();

    expect(screen.getByText("Loading review rules...")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
