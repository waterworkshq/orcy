import React, { useState } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { AgentPanel } from "./AgentPanel.js";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const sampleAgent = {
  id: "agent-1",
  name: "Agent Alpha",
  type: "claude-code",
  domain: "backend",
  status: "idle",
  capabilities: ["coding"],
  currentTaskId: null,
  lastHeartbeat: new Date().toISOString(),
  createdAt: "",
  updatedAt: "",
  habitatId: "hab-1",
};

function stubAgentPanelFetch(initialAgents: Array<{ agent: typeof sampleAgent; currentTaskTitle: string | null }> = []) {
  let agents = [...initialAgents];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/habitats/hab-1") {
        return json({ habitat: { id: "hab-1", name: "Test Habitat" }, columns: [], missions: [] });
      }
      if (url === "/api/agents?include=currentTask") {
        return json({ agents });
      }
      if (url === "/api/agents" && method === "POST") {
        const created = {
          agent: { ...sampleAgent, id: "agent-new", name: "Created Agent" },
          apiKey: "synthetic-key",
        };
        agents = [{ agent: created.agent, currentTaskTitle: null }];
        return json(created);
      }
      if (url === "/api/daemons") {
        return json({ daemons: [] });
      }
      if (url.includes("/agent-quality")) {
        return json({ signals: [] });
      }
      if (url.includes("/agent-messages")) {
        return json({ messages: [], total: 0 });
      }
      if (url.includes("/stats")) {
        return json({
          tasks: { completed: 2, failed: 0 },
          cycleTime: { count: 1, averageMinutes: 15 },
          quality: { rejectionRate: 0, currentStreak: 2 },
          throughput: { last7d: 2 },
          artifacts: { total: 0 },
        });
      }
      return json({});
    }),
  );
}

function Harness({ habitatId = "hab-1" }: { habitatId?: string }) {
  const [open, setOpen] = useState(false);
  const [qc] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  return (
    <QueryClientProvider client={qc}>
      <button type="button" onClick={() => setOpen(true)}>
        Open Agents
      </button>
      {open && <AgentPanel habitatId={habitatId} onClose={() => setOpen(false)} />}
    </QueryClientProvider>
  );
}

async function openAgentsDrawer() {
  render(<Harness />);
  const opener = screen.getByRole("button", { name: "Open Agents" });
  opener.focus();
  fireEvent.click(opener);
  await screen.findByRole("heading", { name: "Agents" });
  const addButton = screen.getByRole("button", { name: "Add" });
  await waitFor(() => {
    expect(addButton.closest('[role="dialog"]')).toContainElement(
      document.activeElement as HTMLElement,
    );
  });
  return { opener, addButton };
}

describe("AgentPanel mounted overlay Escape & focus handling", () => {
  beforeEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("closes only AgentRegistrationDialog on Escape, keeps focus in the drawer, then closes the drawer and restores opener focus on the next Escape", async () => {
    stubAgentPanelFetch();
    const { opener, addButton } = await openAgentsDrawer();

    addButton.focus();
    fireEvent.click(addButton);
    const nameInput = await screen.findByLabelText("Agent Name");
    await waitFor(() => expect(document.activeElement).toBe(nameInput));

    fireEvent.keyDown(nameInput, { key: "Escape" });

    expect(screen.queryByLabelText("Agent Name")).toBeNull();
    expect(screen.getByRole("heading", { name: "Agents" })).toBeInTheDocument();
    expect(document.activeElement).toBe(addButton);

    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("heading", { name: "Agents" })).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("closes only DaemonSetupDialog on Escape, returns focus to Setup button in the drawer, then closes drawer on next Escape", async () => {
    stubAgentPanelFetch();
    const { opener } = await openAgentsDrawer();

    const setupButton = await screen.findByRole("button", { name: "Set Up Autonomous Mode" });
    setupButton.focus();
    fireEvent.click(setupButton);

    const detectButton = await screen.findByRole("button", { name: "Detect CLIs" });
    await waitFor(() => expect(document.activeElement).toBe(detectButton));

    fireEvent.keyDown(detectButton, { key: "Escape" });

    expect(screen.queryByRole("button", { name: "Detect CLIs" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Agents" })).toBeInTheDocument();
    expect(document.activeElement).toBe(setupButton);

    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("heading", { name: "Agents" })).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("closes only ConfirmDialog (deregister) on Escape, returns focus to the drawer, then closes drawer on next Escape", async () => {
    stubAgentPanelFetch([{ agent: sampleAgent, currentTaskTitle: null }]);
    const { opener } = await openAgentsDrawer();

    const deregisterButton = await screen.findByRole("button", { name: "Deregister" });
    deregisterButton.focus();
    fireEvent.click(deregisterButton);

    const cancelButton = await screen.findByRole("button", { name: "Cancel" });
    await waitFor(() => expect(document.activeElement).toBe(cancelButton));

    fireEvent.keyDown(cancelButton, { key: "Escape" });

    expect(screen.queryByRole("heading", { name: "Deregister Agent" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Agents" })).toBeInTheDocument();
    expect(document.activeElement).toBe(deregisterButton);

    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("heading", { name: "Agents" })).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("keeps focus inside the drawer when Escape closes AgentRegistrationDialog after the empty-state Register Agent trigger unmounts", async () => {
    stubAgentPanelFetch([]);
    const { opener } = await openAgentsDrawer();

    const registerTrigger = await screen.findByRole("button", { name: "Register Agent" });
    registerTrigger.focus();
    fireEvent.click(registerTrigger);

    const nameInput = await screen.findByLabelText("Agent Name");
    const modalDialog = nameInput.closest('[role="dialog"]') as HTMLElement;
    fireEvent.change(nameInput, { target: { value: "Created Agent" } });
    fireEvent.click(within(modalDialog).getByRole("button", { name: "Register Agent" }));

    await screen.findByText(/synthetic-key/);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Register Agent" })).toBeNull();
    });
    const doneButton = screen.getByRole("button", { name: "Done" });
    doneButton.focus();

    fireEvent.keyDown(doneButton, { key: "Escape" });

    expect(screen.queryByText(/synthetic-key/)).toBeNull();
    expect(screen.getByRole("heading", { name: "Agents" })).toBeInTheDocument();

    const drawerPanel = screen.getByRole("dialog");
    expect(drawerPanel).toContainElement(document.activeElement as HTMLElement);

    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("heading", { name: "Agents" })).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("stops Escape propagation from nested dialog so a window-level listener (e.g. HabitatPage) does not close the drawer", async () => {
    stubAgentPanelFetch();
    const { addButton } = await openAgentsDrawer();
    const windowEscapeSpy = vi.fn();
    const onWindowKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") windowEscapeSpy();
    };
    window.addEventListener("keydown", onWindowKey);

    try {
      addButton.focus();
      fireEvent.click(addButton);
      const cancelBtn = await screen.findByRole("button", { name: "Cancel" });
      cancelBtn.focus();

      fireEvent.keyDown(cancelBtn, { key: "Escape" });
      expect(screen.queryByLabelText("Agent Name")).toBeNull();
      expect(screen.getByRole("heading", { name: "Agents" })).toBeInTheDocument();
      expect(windowEscapeSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", onWindowKey);
    }
  });

  it("preserves explicit Cancel dismissal in nested dialog and explicit close button on drawer", async () => {
    stubAgentPanelFetch();
    const { opener, addButton } = await openAgentsDrawer();

    addButton.focus();
    fireEvent.click(addButton);
    const cancelBtn = await screen.findByRole("button", { name: "Cancel" });
    fireEvent.click(cancelBtn);

    expect(screen.queryByLabelText("Agent Name")).toBeNull();
    expect(screen.getByRole("heading", { name: "Agents" })).toBeInTheDocument();
    expect(document.activeElement).toBe(addButton);

    fireEvent.click(screen.getByRole("button", { name: "Close agents panel" }));
    expect(screen.queryByRole("heading", { name: "Agents" })).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("traps Tab and Shift+Tab inside the nested ConfirmDialog without leaking to the underlying drawer", async () => {
    stubAgentPanelFetch([{ agent: sampleAgent, currentTaskTitle: null }]);
    await openAgentsDrawer();

    const deregisterButton = await screen.findByRole("button", { name: "Deregister" });
    deregisterButton.focus();
    fireEvent.click(deregisterButton);

    const cancelButton = await screen.findByRole("button", { name: "Cancel" });
    const confirmDialog = cancelButton.closest('[role="dialog"]') as HTMLElement;
    const confirmButton = within(confirmDialog).getByRole("button", { name: "Deregister" });
    await waitFor(() => expect(document.activeElement).toBe(cancelButton));

    fireEvent.keyDown(cancelButton, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(confirmButton);

    fireEvent.keyDown(confirmButton, { key: "Tab" });
    expect(document.activeElement).toBe(cancelButton);
  });
});
