import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HabitatPulsePanel } from "./HabitatPulsePanel.js";

const listByHabitat = vi.fn();
const postHabitat = vi.fn();

vi.mock("../../api/index.js", () => ({
  api: {
    pulse: {
      listByHabitat: (...args: unknown[]) => listByHabitat(...args),
      postHabitat: (...args: unknown[]) => postHabitat(...args),
    },
  },
}));

vi.mock("./PulseSignalCard.js", () => ({
  PulseSignalCard: () => <div data-testid="pulse-signal-card" />,
}));

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

  it("closes the composer via Cancel and backdrop click without submitting", async () => {
    renderPanel();
    const post = screen.getByRole("button", { name: "Post" });
    fireEvent.click(post);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Post Habitat Signal")).not.toBeInTheDocument();
    fireEvent.click(post);
    const dialog = screen.getByRole("dialog", { name: "Post Habitat Signal" });
    const backdrop = dialog.previousElementSibling as HTMLElement;
    expect(backdrop).toHaveAttribute("aria-hidden", "true");
    fireEvent.click(backdrop);
    expect(screen.queryByText("Post Habitat Signal")).not.toBeInTheDocument();
    expect(postHabitat).not.toHaveBeenCalled();
    postHabitat.mockReturnValue(new Promise(() => {}));
    fireEvent.click(post);
    fireEvent.change(screen.getByPlaceholderText("Signal subject..."), { target: { value: "Pending" } });
    fireEvent.click(screen.getByRole("button", { name: "Post Signal" }));
    await screen.findByText("Posting...");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Post Habitat Signal" })).toBeInTheDocument();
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
});
