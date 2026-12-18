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
    expect(screen.queryByText(/Showing the /)).not.toBeInTheDocument();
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
    expect(screen.queryByText(/Showing the /)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the server total and discloses rows omitted by the recent preview", async () => {
    const items = Array.from({ length: 50 }, (_, i) => ({ id: `insight-${i}` }));
    listInsights.mockResolvedValueOnce({ items, total: 120 });
    renderPanel();
    expect(await screen.findAllByTestId("insight-card")).toHaveLength(50);
    expect(screen.getByText("120 insights")).toBeInTheDocument();
    expect(screen.getByText("Showing the 50 most recent of 120 insights.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Insights/ }));
    expect(screen.queryByText("Showing the 50 most recent of 120 insights.")).not.toBeInTheDocument();
  });

  it("omits the Insights preview note when every insight is shown", async () => {
    const items = Array.from({ length: 50 }, (_, i) => ({ id: `insight-${i}` }));
    listInsights.mockResolvedValueOnce({ items, total: 50 });
    renderPanel();
    expect(await screen.findAllByTestId("insight-card")).toHaveLength(50);
    expect(screen.getByText("50 insights")).toBeInTheDocument();
    expect(screen.queryByText(/Showing the /)).not.toBeInTheDocument();
  });
});
