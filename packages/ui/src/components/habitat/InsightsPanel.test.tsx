import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

let client: QueryClient;
function renderPanel() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

  it("disables the first-read Retry while its retry fetch is pending (no duplicate request) and re-enables after it fails", async () => {
    listInsights.mockRejectedValueOnce(new Error("network down"));
    renderPanel();
    expect(await screen.findByRole("alert")).toHaveTextContent("Insights unavailable.");
    const retry = screen.getByRole("button", { name: "Retry insights" });
    let rejectRetry!: (e: unknown) => void;
    listInsights.mockReturnValueOnce(new Promise((_, rej) => { rejectRetry = rej; }));
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry insights" })).toBeDisabled());
    (screen.getByRole("button", { name: "Retry insights" }) as HTMLButtonElement).click();
    expect(listInsights).toHaveBeenCalledTimes(2);
    rejectRetry(new Error("retry failed"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry insights" })).not.toBeDisabled());
    expect(screen.getByRole("alert")).toHaveTextContent("Insights unavailable.");
  });

  it("resets the latched unavailable alert when habitatId changes instead of showing it during the next first load", async () => {
    listInsights.mockRejectedValueOnce(new Error("network down"));
    const { rerender } = renderPanel();
    expect(await screen.findByRole("alert")).toHaveTextContent("Insights unavailable.");
    listInsights.mockReturnValue(new Promise(() => {}));
    rerender(<QueryClientProvider client={client}><InsightsPanel habitatId="habitat-2" /></QueryClientProvider>);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry insights" })).not.toBeInTheDocument();
  });

  it("does not leak an in-flight first-read retry into the next habitat after a habitatId change", async () => {
    listInsights.mockRejectedValueOnce(new Error("network down"));
    const { rerender } = renderPanel();
    expect(await screen.findByRole("alert")).toHaveTextContent("Insights unavailable.");
    listInsights.mockReturnValue(new Promise(() => {}));
    fireEvent.click(screen.getByRole("button", { name: "Retry insights" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry insights" })).toBeDisabled());
    rerender(<QueryClientProvider client={client}><InsightsPanel habitatId="habitat-2" /></QueryClientProvider>);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry insights" })).not.toBeInTheDocument();
  });

  it("does not let a stale retry settle clear a newer habitat's in-flight retry flag", async () => {
    listInsights.mockRejectedValueOnce(new Error("network down"));
    const { rerender } = renderPanel();
    expect(await screen.findByRole("alert")).toHaveTextContent("Insights unavailable.");
    const first = deferred<unknown>();
    listInsights.mockReturnValueOnce(first.promise);
    fireEvent.click(screen.getByRole("button", { name: "Retry insights" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry insights" })).toBeDisabled());
    listInsights.mockRejectedValueOnce(new Error("network down"));
    rerender(<QueryClientProvider client={client}><InsightsPanel habitatId="habitat-2" /></QueryClientProvider>);
    expect(await screen.findByRole("alert")).toHaveTextContent("Insights unavailable.");
    const second = deferred<unknown>();
    listInsights.mockReturnValueOnce(second.promise);
    fireEvent.click(screen.getByRole("button", { name: "Retry insights" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry insights" })).toBeDisabled());
    first.reject(new Error("stale retry settled"));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Retry insights" })).toBeDisabled();
    second.reject(new Error("retry failed"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry insights" })).not.toBeDisabled());
  });

  it("keeps the empty state on a successful empty read", async () => {
    listInsights.mockResolvedValueOnce({ items: [], total: 0 });
    renderPanel();
    expect(await screen.findByText("No insights yet. Promote signals from the Pulse tab.")).toBeInTheDocument();
    expect(screen.queryByText(/Showing the /)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a stale-refresh alert beside retained rows when a later refresh fails, Retry disabled while fetching and cleared on successful retry", async () => {
    listInsights.mockResolvedValueOnce({ items: [{ id: "insight-1" }], total: 1 });
    renderPanel();
    expect(await screen.findByTestId("insight-card")).toBeInTheDocument();
    listInsights.mockRejectedValueOnce(new Error("refresh failed"));
    await client.invalidateQueries();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not refresh insights. Showing last loaded insights; they may be out of date.");
    expect(screen.getByTestId("insight-card")).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: "Retry insights" });
    let resolveRetry!: (v: unknown) => void;
    listInsights.mockReturnValueOnce(new Promise((res) => { resolveRetry = res; }));
    fireEvent.click(retry);
    await waitFor(() => expect(retry).toBeDisabled());
    (retry as HTMLButtonElement).click();
    expect(listInsights).toHaveBeenCalledTimes(3);
    resolveRetry({ items: [{ id: "insight-2" }], total: 1 });
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("shows the stale alert alongside the genuine empty state after a successful empty read, cleared by an empty retry", async () => {
    listInsights.mockResolvedValueOnce({ items: [], total: 0 });
    renderPanel();
    expect(await screen.findByText("No insights yet. Promote signals from the Pulse tab.")).toBeInTheDocument();
    listInsights.mockRejectedValueOnce(new Error("refresh failed"));
    await client.invalidateQueries();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not refresh insights. Showing last loaded insights; they may be out of date.");
    expect(screen.getByText("No insights yet. Promote signals from the Pulse tab.")).toBeInTheDocument();
    listInsights.mockResolvedValueOnce({ items: [], total: 0 });
    fireEvent.click(screen.getByRole("button", { name: "Retry insights" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByText("No insights yet. Promote signals from the Pulse tab.")).toBeInTheDocument();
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
