import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InsightsPanel } from "./InsightsPanel.js";

const listInsights = vi.fn();

vi.mock("../../api/index.js", () => ({
  api: {
    insights: {
      list: (...args: unknown[]) => listInsights(...args),
    },
  },
}));

vi.mock("./InsightCard.js", () => ({
  InsightCard: () => <div data-testid="insight-card" />,
}));

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <InsightsPanel habitatId="habitat-1" />
    </QueryClientProvider>,
  );
}

describe("InsightsPanel", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("shows an unavailable alert instead of the empty state when the first read fails, and retries", async () => {
    listInsights.mockRejectedValueOnce(new Error("network down"));
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Insights unavailable.");
    expect(screen.queryByText("No insights yet. Promote signals from the Pulse tab.")).not.toBeInTheDocument();
    listInsights.mockResolvedValueOnce({ items: [{ id: "insight-1" }], total: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Retry insights" }));
    expect(await screen.findByTestId("insight-card")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the empty state on a successful empty read", async () => {
    listInsights.mockResolvedValueOnce({ items: [], total: 0 });
    renderPanel();
    expect(await screen.findByText("No insights yet. Promote signals from the Pulse tab.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
