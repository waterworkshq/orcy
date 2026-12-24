import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HabitatPulsePanel } from "./HabitatPulsePanel.js";

const listByHabitat = vi.fn();
const postHabitat = vi.fn();
const notifyError = vi.fn();

vi.mock("../../api/index.js", () => ({
  api: {
    pulse: {
      listByHabitat: (...args: unknown[]) => listByHabitat(...args),
      postHabitat: (...args: unknown[]) => postHabitat(...args),
    },
  },
}));

vi.mock("../../lib/toast.js", () => ({
  notify: {
    success: vi.fn(), warning: vi.fn(), info: vi.fn(), promise: vi.fn(),
    error: (...args: unknown[]) => notifyError(...args),
  },
}));

vi.mock("./PulseSignalCard.js", () => ({
  PulseSignalCard: ({ pulse }: { pulse: { id: string } }) => <div data-testid="pulse-signal-card">{pulse.id}</div>,
}));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const EARLIER_TOAST = "An earlier Habitat signal failed to post.";

async function submitPendingPost(subject: string) {
  fireEvent.click(screen.getByRole("button", { name: "Post" }));
  fireEvent.change(screen.getByPlaceholderText("Signal subject..."), { target: { value: subject } });
  fireEvent.click(screen.getByRole("button", { name: "Post Signal" }));
  await screen.findByText("Posting...");
}

let client: QueryClient;
function renderPanel() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <HabitatPulsePanel habitatId="habitat-1" />
    </QueryClientProvider>,
  );
}

describe("HabitatPulsePanel", () => {
  beforeEach(() => {
    listByHabitat.mockResolvedValue({ items: [], total: 0 });
    postHabitat.mockResolvedValue({});
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("keeps Habitat Signals and states the board is shared by humans and agents", async () => {
    renderPanel();

    await waitFor(() => {
      expect(listByHabitat).toHaveBeenCalled();
    });

    expect(screen.getByText("Habitat Signals")).toBeInTheDocument();
    expect(screen.getByText(/shared by humans and agents/i)).toBeInTheDocument();
    expect(screen.queryByText(/chat/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/channel/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/notification/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/toast/i)).not.toBeInTheDocument();
  });

  it("renders separate disclosure and Post buttons", () => {
    const { container } = renderPanel();

    expect(screen.getByRole("button", { name: /Habitat Signals/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Post" })).toBeInTheDocument();
    expect(container.querySelector("button button")).toBeNull();
  });

  it("keeps disclosure and composer activation independent", () => {
    renderPanel();
    const disclosure = screen.getByRole("button", { name: /Habitat Signals/i });
    const post = screen.getByRole("button", { name: "Post" });

    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    disclosure.focus();
    expect(disclosure).toHaveFocus();
    post.focus();
    expect(post).toHaveFocus();
    fireEvent.click(post);
    expect(screen.getByText("Post Habitat Signal")).toBeInTheDocument();
    expect(disclosure).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "Post" })).not.toBeInTheDocument();
    fireEvent.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Post" })).toBeInTheDocument();
  });

  it("exposes the composer as a named modal dialog, traps focus, and closes on Escape", async () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    const dialog = screen.getByRole("dialog", { name: "Post Habitat Signal" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(within(dialog).getByText("Broadcast a signal to the entire habitat")).toBeInTheDocument();
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    within(dialog).getByRole("button", { name: "Cancel" }).focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Finding" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("closes the composer via Cancel, backdrop click, and Escape while a post is pending", async () => {
    renderPanel();
    const post = screen.getByRole("button", { name: "Post" });
    postHabitat.mockReturnValue(new Promise(() => {}));
    fireEvent.click(post);
    fireEvent.change(screen.getByPlaceholderText("Signal subject..."), { target: { value: "Pending" } });
    fireEvent.click(screen.getByRole("button", { name: "Post Signal" }));
    await screen.findByText("Posting...");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Post Habitat Signal")).not.toBeInTheDocument();
    fireEvent.click(post);
    const backdrop = screen.getByRole("dialog", { name: "Post Habitat Signal" }).previousElementSibling as HTMLElement;
    expect(backdrop).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(backdrop);
    expect(screen.queryByText("Post Habitat Signal")).not.toBeInTheDocument();
    fireEvent.click(post);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByText("Post Habitat Signal")).not.toBeInTheDocument();
    expect(postHabitat).toHaveBeenCalledTimes(1);
  });

  it("posts a signal and invalidates the habitat pulse list", async () => {
    renderPanel();
    await waitFor(() => expect(listByHabitat).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    fireEvent.change(screen.getByPlaceholderText("Signal subject..."), { target: { value: "Deploy done" } });
    fireEvent.click(screen.getByRole("button", { name: "Post Signal" }));
    await waitFor(() =>
      expect(postHabitat).toHaveBeenCalledWith("habitat-1", { signalType: "finding", subject: "Deploy done", body: undefined }),
    );
    await waitFor(() => expect(screen.queryByText("Post Habitat Signal")).not.toBeInTheDocument());
    await waitFor(() => expect(listByHabitat).toHaveBeenCalledTimes(2));
  });

  it("keeps the reopened composer and its draft when an earlier post succeeds, and refreshes the list", async () => {
    renderPanel();
    await waitFor(() => expect(listByHabitat).toHaveBeenCalledTimes(1));
    const old = deferred<Record<string, unknown>>();
    postHabitat.mockReturnValue(old.promise);
    const post = screen.getByRole("button", { name: "Post" });
    fireEvent.click(post);
    fireEvent.change(screen.getByPlaceholderText("Signal subject..."), { target: { value: "Old subject" } });
    fireEvent.click(screen.getByRole("button", { name: "Post Signal" }));
    await screen.findByText("Posting...");
    expect(screen.queryByText("Posting an earlier signal...")).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Signal subject..."), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(post);
    expect(screen.getByRole("button", { name: "Post Signal" })).toBeDisabled();
    expect(screen.queryByText("Posting...")).not.toBeInTheDocument();
    expect(screen.getByText("Posting an earlier signal...")).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Signal subject..."), { target: { value: "New draft" } });
    expect(screen.getByRole("button", { name: "Post Signal" })).toBeDisabled();
    old.resolve({});
    await waitFor(() => expect(listByHabitat).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("dialog", { name: "Post Habitat Signal" })).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Signal subject...")).toHaveValue("New draft");
    expect(screen.queryByText("Posting an earlier signal...")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Post Signal" })).toBeEnabled();
    expect(notifyError).not.toHaveBeenCalled();
    postHabitat.mockResolvedValue({});
    fireEvent.click(screen.getByRole("button", { name: "Post Signal" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Post Habitat Signal" })).not.toBeInTheDocument());
  });

  it("shows no error in the reopened composer when an earlier post fails", async () => {
    renderPanel();
    await waitFor(() => expect(listByHabitat).toHaveBeenCalledTimes(1));
    const old = deferred<Record<string, unknown>>();
    postHabitat.mockReturnValue(old.promise);
    const post = screen.getByRole("button", { name: "Post" });
    fireEvent.click(post);
    fireEvent.change(screen.getByPlaceholderText("Signal subject..."), { target: { value: "Old subject" } });
    fireEvent.click(screen.getByRole("button", { name: "Post Signal" }));
    await screen.findByText("Posting...");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(post);
    fireEvent.change(screen.getByPlaceholderText("Signal subject..."), { target: { value: "New draft" } });
    old.reject(new Error("boom from earlier post"));
    await waitFor(() => expect(screen.queryByText("Posting an earlier signal...")).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "Post Habitat Signal" })).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Signal subject...")).toHaveValue("New draft");
    expect(screen.queryByText(/boom from earlier post/)).not.toBeInTheDocument();
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(notifyError).toHaveBeenCalledWith(EARLIER_TOAST);
    expect(screen.getByRole("button", { name: "Post Signal" })).toBeEnabled();
  });

  it("keeps the composer open with its draft and message when its own post fails", async () => {
    renderPanel();
    await waitFor(() => expect(listByHabitat).toHaveBeenCalledTimes(1));
    postHabitat.mockRejectedValue(new Error("could not post"));
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    fireEvent.change(screen.getByPlaceholderText("Signal subject..."), { target: { value: "Keep me" } });
    fireEvent.click(screen.getByRole("button", { name: "Post Signal" }));
    expect(await screen.findByText("could not post")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Post Signal" })).toBeEnabled();
    expect(screen.getByPlaceholderText("Signal subject...")).toHaveValue("Keep me");
    expect(notifyError).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Post Habitat Signal" })).toBeInTheDocument();
  });

  it("toasts exactly once when a post fails after the composer closes without reopening", async () => {
    renderPanel();
    await waitFor(() => expect(listByHabitat).toHaveBeenCalledTimes(1));
    const pending = deferred<Record<string, unknown>>();
    postHabitat.mockReturnValue(pending.promise);
    await submitPendingPost("Old subject");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    pending.reject(new Error("boom after close"));
    await waitFor(() => expect(notifyError).toHaveBeenCalledTimes(1));
    expect(notifyError).toHaveBeenCalledWith(EARLIER_TOAST);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("toasts exactly once when a post fails after unmounting with the composer open", async () => {
    const { unmount } = renderPanel();
    await waitFor(() => expect(listByHabitat).toHaveBeenCalledTimes(1));
    const pending = deferred<Record<string, unknown>>();
    postHabitat.mockReturnValue(pending.promise);
    await submitPendingPost("Old subject");
    unmount();
    pending.reject(new Error("boom after unmount"));
    await waitFor(() => expect(notifyError).toHaveBeenCalledTimes(1));
    expect(notifyError).toHaveBeenCalledWith(EARLIER_TOAST);
  });

  it("toasts exactly once when a post fails after unmounting with the composer closed", async () => {
    const { unmount } = renderPanel();
    await waitFor(() => expect(listByHabitat).toHaveBeenCalledTimes(1));
    const pending = deferred<Record<string, unknown>>();
    postHabitat.mockReturnValue(pending.promise);
    await submitPendingPost("Old subject");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    unmount();
    pending.reject(new Error("boom after unmount"));
    await waitFor(() => expect(notifyError).toHaveBeenCalledTimes(1));
    expect(notifyError).toHaveBeenCalledWith(EARLIER_TOAST);
  });

  it("toasts once per failure across two sequential failures after close", async () => {
    renderPanel();
    await waitFor(() => expect(listByHabitat).toHaveBeenCalledTimes(1));
    const first = deferred<Record<string, unknown>>();
    postHabitat.mockReturnValueOnce(first.promise);
    await submitPendingPost("First");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    first.reject(new Error("first failed"));
    await waitFor(() => expect(notifyError).toHaveBeenCalledTimes(1));
    const second = deferred<Record<string, unknown>>();
    postHabitat.mockReturnValueOnce(second.promise);
    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    fireEvent.change(screen.getByPlaceholderText("Signal subject..."), { target: { value: "Second" } });
    fireEvent.click(screen.getByRole("button", { name: "Post Signal" }));
    await screen.findByText("Posting...");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    second.reject(new Error("second failed"));
    await waitFor(() => expect(notifyError).toHaveBeenCalledTimes(2));
    expect(notifyError).toHaveBeenNthCalledWith(1, EARLIER_TOAST);
    expect(notifyError).toHaveBeenNthCalledWith(2, EARLIER_TOAST);
  });

  it("shows an unavailable alert instead of the empty state when the first read fails, and retries", async () => {
    listByHabitat.mockRejectedValueOnce(new Error("network down"));
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Habitat signals unavailable.");
    expect(screen.queryByText(/Showing top-level signals/)).not.toBeInTheDocument();
    expect(screen.queryByText("No habitat signals yet")).not.toBeInTheDocument();
    listByHabitat.mockResolvedValueOnce({ items: [{ id: "pulse-1" }], total: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Retry habitat signals" }));
    expect(await screen.findByTestId("pulse-signal-card")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("disables the first-read Retry while its retry fetch is pending (no duplicate request) and re-enables after it fails", async () => {
    listByHabitat.mockRejectedValueOnce(new Error("network down"));
    renderPanel();
    expect(await screen.findByRole("alert")).toHaveTextContent("Habitat signals unavailable.");
    const retry = screen.getByRole("button", { name: "Retry habitat signals" });
    const pending = deferred<{ items: { id: string }[]; total: number }>();
    listByHabitat.mockReturnValueOnce(pending.promise);
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry habitat signals" })).toBeDisabled());
    (screen.getByRole("button", { name: "Retry habitat signals" }) as HTMLButtonElement).click();
    expect(listByHabitat).toHaveBeenCalledTimes(2);
    pending.reject(new Error("retry failed"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry habitat signals" })).not.toBeDisabled());
    expect(screen.getByRole("alert")).toHaveTextContent("Habitat signals unavailable.");
  });

  it("resets the latched unavailable alert when habitatId changes instead of showing it during the next first load", async () => {
    listByHabitat.mockRejectedValueOnce(new Error("network down"));
    const { rerender } = renderPanel();
    expect(await screen.findByRole("alert")).toHaveTextContent("Habitat signals unavailable.");
    listByHabitat.mockReturnValue(new Promise(() => {}));
    rerender(<QueryClientProvider client={client}><HabitatPulsePanel habitatId="habitat-2" /></QueryClientProvider>);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry habitat signals" })).not.toBeInTheDocument();
    expect(screen.getByText("0 signals, including replies")).toBeInTheDocument();
  });

  it("does not leak an in-flight first-read retry into the next habitat after a habitatId change", async () => {
    listByHabitat.mockRejectedValueOnce(new Error("network down"));
    const { rerender } = renderPanel();
    expect(await screen.findByRole("alert")).toHaveTextContent("Habitat signals unavailable.");
    listByHabitat.mockReturnValue(new Promise(() => {}));
    fireEvent.click(screen.getByRole("button", { name: "Retry habitat signals" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry habitat signals" })).toBeDisabled());
    rerender(<QueryClientProvider client={client}><HabitatPulsePanel habitatId="habitat-2" /></QueryClientProvider>);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry habitat signals" })).not.toBeInTheDocument();
  });

  it("keeps the empty state on a successful empty read", async () => {
    renderPanel();
    expect(await screen.findByText("No habitat signals yet")).toBeInTheDocument();
    expect(screen.queryByText(/Showing top-level signals/)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // Replaces the former "keeps loaded rows with no alert" control per the #977 brief: a failed refresh now MUST surface the stale alert.
  it("shows a stale-refresh alert beside retained rows when a later refresh fails, with Retry disabled while fetching", async () => {
    listByHabitat.mockResolvedValueOnce({ items: [{ id: "pulse-1" }], total: 1 });
    renderPanel();
    expect(await screen.findByTestId("pulse-signal-card")).toBeInTheDocument();
    listByHabitat.mockRejectedValueOnce(new Error("refresh failed"));
    await client.invalidateQueries();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not refresh habitat signals. Showing last loaded signals; they may be out of date.");
    expect(screen.getByTestId("pulse-signal-card")).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: "Retry habitat signals" });
    const pending = deferred<{ items: { id: string }[]; total: number }>();
    listByHabitat.mockReturnValueOnce(pending.promise);
    fireEvent.click(retry);
    await waitFor(() => expect(retry).toBeDisabled());
    (retry as HTMLButtonElement).click();
    expect(listByHabitat).toHaveBeenCalledTimes(3);
    pending.reject(new Error("retry failed"));
    await waitFor(() => expect(retry).not.toBeDisabled());
    expect(screen.getByRole("alert")).toHaveTextContent(/Could not refresh habitat signals/);
    listByHabitat.mockResolvedValueOnce({ items: [{ id: "pulse-2" }], total: 1 });
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("shows the stale alert alongside the genuine empty state after a successful empty read, cleared by an empty retry", async () => {
    listByHabitat.mockResolvedValueOnce({ items: [], total: 0 });
    renderPanel();
    expect(await screen.findByText("No habitat signals yet")).toBeInTheDocument();
    listByHabitat.mockRejectedValueOnce(new Error("refresh failed"));
    await client.invalidateQueries();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not refresh habitat signals. Showing last loaded signals; they may be out of date.");
    expect(screen.getByText("No habitat signals yet")).toBeInTheDocument();
    listByHabitat.mockResolvedValueOnce({ items: [], total: 0 });
    fireEvent.click(screen.getByRole("button", { name: "Retry habitat signals" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByText("No habitat signals yet")).toBeInTheDocument();
  });

  it("keeps the header count with no new badge when collapsed during a failed refresh, revealing the alert on expand", async () => {
    listByHabitat.mockResolvedValueOnce({ items: [{ id: "pulse-1" }], total: 1 });
    renderPanel();
    expect(await screen.findByTestId("pulse-signal-card")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Habitat Signals/ }));
    listByHabitat.mockRejectedValueOnce(new Error("refresh failed"));
    await client.invalidateQueries();
    await waitFor(() => expect(client.getQueryCache().findAll()[0]?.state.status).toBe("error"));
    expect(screen.getByText("1 signal, including replies")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Habitat Signals/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Could not refresh habitat signals/);
  });

  it("shows the reply-inclusive total and discloses rows omitted by the recent preview", async () => {
    const items = Array.from({ length: 50 }, (_, i) => ({ id: `pulse-${i}`, replyToId: i === 0 ? "pulse-root" : undefined }));
    listByHabitat.mockResolvedValueOnce({ items, total: 120 });
    renderPanel();
    expect(await screen.findByText("pulse-1")).toBeInTheDocument();
    expect(screen.getByText("120 signals, including replies")).toBeInTheDocument();
    expect(
      screen.getByText("Showing top-level signals from the 50 most recent of 120 Pulse rows; 70 older rows not shown."),
    ).toBeInTheDocument();
    expect(screen.getAllByTestId("pulse-signal-card")).toHaveLength(49);
    expect(screen.queryByText("pulse-0")).not.toBeInTheDocument();
  });

  it("omits the Pulse preview note when every row is shown", async () => {
    const items = Array.from({ length: 50 }, (_, i) => ({ id: `pulse-${i}` }));
    listByHabitat.mockResolvedValueOnce({ items, total: 50 });
    renderPanel();
    expect(await screen.findByText("50 signals, including replies")).toBeInTheDocument();
    expect(screen.queryByText(/Showing top-level signals/)).not.toBeInTheDocument();
  });

  it("pluralizes the omitted-row note for a single older Pulse row", async () => {
    const items = Array.from({ length: 50 }, (_, i) => ({ id: `pulse-${i}` }));
    listByHabitat.mockResolvedValueOnce({ items, total: 51 });
    renderPanel();
    expect(await screen.findByText("Showing top-level signals from the 50 most recent of 51 Pulse rows; 1 older row not shown.")).toBeInTheDocument();
  });

  it("reports no top-level signal when the recent page contains only replies", async () => {
    const items = Array.from({ length: 50 }, (_, i) => ({ id: `pulse-${i}`, replyToId: "pulse-root" }));
    listByHabitat.mockResolvedValueOnce({ items, total: 120 });
    renderPanel();
    expect(await screen.findByText("No top-level signal among the 50 most recent of 120 Pulse rows; 70 older rows not shown.")).toBeInTheDocument();
    expect(screen.getByText("No habitat signals yet")).toBeInTheDocument();
    expect(screen.queryByTestId("pulse-signal-card")).not.toBeInTheDocument();
  });

  it("sends isAuto=false only while Hide Auto is on", async () => {
    renderPanel();
    await waitFor(() => expect(listByHabitat).toHaveBeenCalledTimes(1));
    expect(listByHabitat.mock.calls[0][1]).not.toHaveProperty("isAuto");
    const hideAuto = screen.getByRole("button", { name: "Hide Auto" });
    fireEvent.click(hideAuto);
    await waitFor(() => expect(listByHabitat).toHaveBeenCalledTimes(2));
    expect(listByHabitat.mock.calls[1].slice(0, 2)).toEqual(["habitat-1", { isAuto: "false" }]);
    fireEvent.click(hideAuto);
    await client.invalidateQueries();
    await waitFor(() => expect(listByHabitat).toHaveBeenCalledTimes(3));
    expect(listByHabitat.mock.calls[2][1]).not.toHaveProperty("isAuto");
  });
});
