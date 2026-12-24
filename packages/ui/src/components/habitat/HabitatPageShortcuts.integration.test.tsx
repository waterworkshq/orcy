import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import "@testing-library/jest-dom/vitest";
import { HabitatPage } from "./HabitatPage.js";
import { DrawerBridgeProvider, useDrawerBridgeCallbacks } from "../layout/DrawerBridgeContext.js";
import { TaskDetailModal } from "./TaskDetailModal.js";
import { useModalStore } from "../../store/modalStore.js";
import type { Column, MissionWithProgress, PublicHabitat } from "../../types/index.js";

const columns: Column[] = [
  {
    id: "col-todo",
    name: "Todo",
    order: 0,
    habitatId: "board-1",
    wipLimit: null,
    autoAdvance: false,
    requiresClaim: false,
    nextColumnId: null,
    isTerminal: false,
  },
];

const missions: MissionWithProgress[] = [
  {
    id: "m1",
    title: "Alpha Mission",
    description: "First mission",
    acceptanceCriteria: "",
    priority: "high",
    status: "in_progress",
    habitatId: "board-1",
    columnId: "col-todo",
    labels: [],
    dependsOn: [],
    blocks: [],
    displayOrder: 0,
    createdAt: "",
    updatedAt: "",
    dueAt: null,
    slaMinutes: null,
    slaDeadlineAt: null,
    createdBy: "",
    version: 1,
    actualMinutes: null,
    plannedMinutes: null,
    planningAccuracy: null,
    completedAt: null,
    isArchived: false,
    sprintId: null,
    releaseGateType: null,
    releaseGateVersion: null,
    releaseDeadlineType: null,
    releaseDeadlineVersion: null,
    progress: {
      total: 1,
      pending: 1,
      claimed: 0,
      inProgress: 0,
      submitted: 0,
      approved: 0,
      done: 0,
      failed: 0,
      rejected: 0,
      percentage: 0,
    },
  },
];

const habitat: PublicHabitat = {
  id: "board-1",
  name: "Shortcut Context Habitat",
  description: "Test",
  teamId: null,
  ownerUserId: null,
  carryOverPolicy: "backlog",
  retrySettings: null,
  anomalySettings: null,
  autoAssignSettings: null,
  codeReviewSettings: null,
  ciCdSettings: null,
  gitWorktreeSettings: null,
  prioritizationSettings: null,
  remoteGovernanceSettings: null,
  automationSettings: null,
  wikiSettings: null,
  triageSettings: null,
  releaseSettings: null,
  roadmapSettings: null,
  lifecycleSettings: null,
  eventRetentionDays: null,
  createdAt: "",
  updatedAt: "",
};

const fetchMock = vi.fn();

vi.mock("../../hooks/useSSE.js", () => ({ useSSE: () => {} }));
vi.mock("../../hooks/useSSENotifications.js", () => ({ useSSENotifications: () => {} }));
vi.mock("../../hooks/usePresence.js", () => ({ usePresence: () => {} }));
vi.mock("../../hooks/useMediaQuery.js", () => ({ useIsMobile: () => false }));

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setupFetch(override?: (url: string, options?: RequestInit) => Promise<Response> | null) {
  fetchMock.mockImplementation((input: string | URL, options?: RequestInit) => {
    const url = input.toString();
    if (override) {
      const custom = override(url, options);
      if (custom) return custom;
    }
    if (url === "/api/habitats/board-1") {
      return Promise.resolve(jsonResponse({ habitat, columns, missions }));
    }
    if (url === "/api/habitats/board-1/stats") {
      return Promise.resolve(
        jsonResponse({
          cycleTime: { averageMinutes: 30, medianMinutes: 25, count: 1 },
          throughput: { today: 1, thisWeek: 2, thisMonth: 4 },
          wipHealth: [{ columnId: "col-todo", columnName: "Todo", current: 1, limit: null, health: "ok" }],
          missionSummary: {
            total: 1,
            completed: 0,
            blocked: 0,
            byStatus: { not_started: 0, in_progress: 1, review: 0, done: 0, failed: 0 },
          },
        }),
      );
    }
    if (url === "/api/habitats/board-1/time-metrics") {
      return Promise.resolve(
        jsonResponse({
          averageCycleTime: 30,
          averageLeadTime: 45,
          averageEstimationAccuracy: 0.9,
          totalPlannedMinutes: 60,
          totalActualMinutes: 55,
          overdueTasks: 0,
          onTimeCompletionRate: 1,
          agentMetrics: [],
        }),
      );
    }
    if (url.includes("/templates")) {
      return Promise.resolve(jsonResponse({ templates: [] }));
    }
    if (url.includes("/saved-filters")) {
      return Promise.resolve(jsonResponse({ savedFilters: [] }));
    }
    if (url.includes("/agent-messages")) {
      return Promise.resolve(jsonResponse({ messages: [], total: 0 }));
    }
    if (url.includes("/sprints")) {
      return Promise.resolve(jsonResponse({ sprints: [], sprint: null }));
    }
    if (url.includes("/agents")) {
      return Promise.resolve(jsonResponse({ agents: [] }));
    }
    if (url.includes("/daemons")) {
      return Promise.resolve(jsonResponse({ daemons: [] }));
    }
    if (url.includes("/pulses") || url.includes("/insights") || url.includes("/skills")) {
      return Promise.resolve(jsonResponse({ pulses: [], insights: [], skills: [], total: 0 }));
    }
    if (url.includes("/missions")) {
      return Promise.resolve(jsonResponse({ missions, total: missions.length }));
    }
    if (url.includes("/dependencies")) {
      return Promise.resolve(jsonResponse({ dependsOn: [], blocking: [] }));
    }
    if (url === "/api/tasks/t1/details") {
      return Promise.resolve(
        jsonResponse({
          task: {
            id: "t1",
            title: "Existing Task",
            description: "Task body",
            priority: "medium",
            status: "todo",
            columnId: "col-todo",
            missionId: "m1",
            habitatId: "board-1",
            assignedAgentId: null,
            delegatedToAgentId: null,
            requiredDomain: null,
            requiredCapabilities: [],
            claimedAt: null,
            startedAt: null,
            submittedAt: null,
            completedAt: null,
            rejectedCount: 0,
            rejectionReason: null,
            result: null,
            artifacts: [],
            labels: [],
            order: 0,
            version: 1,
            createdBy: "user-1",
            createdAt: "",
            updatedAt: "",
            lastActivityAt: null,
            estimatedMinutes: null,
            actualMinutes: null,
            cycleTimeMinutes: null,
            leadTimeMinutes: null,
            estimationAccuracy: null,
            retryPolicy: null,
            retryCount: 0,
            nextRetryAt: null,
          },
          mission: missions[0],
          subtasks: [],
          pullRequests: [],
          pipelineEvents: [],
          events: [],
          comments: [],
          totalComments: 0,
          attachments: [],
          watchers: [],
          isWatching: false,
          dependencies: [],
          crossHabitatDependsOn: [],
          blockedBy: [],
          blocking: [],
          habitatContext: { name: "Shortcut Context Habitat", columns },
          metadataEditIdentity: "user-1",
        }),
      );
    }
    if (url.includes("/tasks")) {
      return Promise.resolve(jsonResponse({ tasks: [] }));
    }
    return Promise.resolve(jsonResponse({}));
  });
  global.fetch = fetchMock as unknown as typeof fetch;
}

function DrawerBridgeTriggers() {
  const callbacks = useDrawerBridgeCallbacks();
  return (
    <div>
      <button type="button" onClick={() => callbacks.onOpenStats?.()}>
        Bridge Stats
      </button>
      <button type="button" onClick={() => callbacks.onOpenDependencies?.()}>
        Bridge Dependencies
      </button>
    </div>
  );
}

function renderMountedHabitatPage(extra?: React.ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <DrawerBridgeProvider>
        <MemoryRouter initialEntries={["/habitats/board-1"]}>
          <Routes>
            <Route
              path="/habitats/:habitatId"
              element={
                <>
                  <HabitatPage />
                  <DrawerBridgeTriggers />
                  {extra}
                </>
              }
            />
          </Routes>
        </MemoryRouter>
      </DrawerBridgeProvider>
    </QueryClientProvider>,
  );
}

function dispatchKeyDown(
  target: EventTarget,
  key: string,
  init: KeyboardEventInit = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

describe("HabitatPage shortcut context and overlay integration", () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    useModalStore.setState({ isOpen: false, selectedTaskId: null });
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    localStorage.setItem("orcy_token", "fixture-token");
    setupFetch();
  });

  afterEach(() => {
    useModalStore.setState({ isOpen: false, selectedTaskId: null });
    cleanup();
    vi.restoreAllMocks();
    localStorage.removeItem("orcy_token");
  });

  it("does not intercept bare shortcut letters in the mounted Tiptap Mission editor, native input, or other contenteditable elements", async () => {
    renderMountedHabitatPage(
      <div data-testid="extra-editables">
        <div
          data-testid="plain-contenteditable"
          contentEditable="true"
          tabIndex={0}
          suppressContentEditableWarning
          dangerouslySetInnerHTML={{
            __html: '<p data-testid="nested-editable-child">Editable paragraph</p>',
          }}
        />
        <div
          data-testid="plaintext-contenteditable"
          contentEditable="plaintext-only"
          tabIndex={0}
          suppressContentEditableWarning
        />
        <div data-testid="disabled-contenteditable" contentEditable="false" tabIndex={0}>
          Non-editable region
        </div>
      </div>,
    );

    await screen.findByText("Shortcut Context Habitat");

    // 1) Native board search input: typing bare shortcut keys must not cancel or trigger shortcuts.
    const searchInput = screen.getByPlaceholderText("Search missions...");
    searchInput.focus();
    for (const key of ["d", "n", "/", "?"]) {
      const ev = dispatchKeyDown(searchInput, key);
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(screen.queryByTestId("dependency-graph-modal")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();

    // 2) Non-Tiptap contenteditable and nested element inside contenteditable.
    const nestedChild = screen.getByTestId("nested-editable-child");
    const plainEditable = screen.getByTestId("plain-contenteditable");
    plainEditable.focus();
    for (const key of ["d", "n", "/", "?"]) {
      const ev = dispatchKeyDown(nestedChild, key);
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(screen.queryByTestId("dependency-graph-modal")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();

    // 3) contenteditable="plaintext-only"
    const plaintextEditable = screen.getByTestId("plaintext-contenteditable");
    plaintextEditable.focus();
    const ptEv = dispatchKeyDown(plaintextEditable, "d");
    expect(ptEv.defaultPrevented).toBe(false);
    expect(screen.queryByTestId("dependency-graph-modal")).toBeNull();

    // 4) contenteditable="false" on the board still permits ordinary board shortcut.
    const nonEditable = screen.getByTestId("disabled-contenteditable");
    nonEditable.focus();
    expect(document.activeElement).toBe(nonEditable);
    const nonEditableEv = dispatchKeyDown(nonEditable, "d");
    expect(nonEditableEv.defaultPrevented).toBe(true);
    expect(await screen.findByTestId("dependency-graph-modal")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("dependency-graph-modal")).toBeNull());
    nonEditable.blur();

    // 5) Real mounted CreateMissionForm Tiptap editors + native Title input.
    fireEvent.click(screen.getByRole("button", { name: "Add Mission" }));
    const missionDialog = await screen.findByRole("dialog");
    expect(within(missionDialog).getByRole("heading", { name: "Create Mission" })).toBeInTheDocument();

    const titleInput = within(missionDialog).getByPlaceholderText("Mission title");
    titleInput.focus();
    expect(dispatchKeyDown(titleInput, "d").defaultPrevented).toBe(false);
    expect(screen.queryByTestId("dependency-graph-modal")).toBeNull();

    await waitFor(() => {
      expect(missionDialog.querySelectorAll('.tiptap[contenteditable="true"]').length).toBeGreaterThanOrEqual(2);
    });
    const tiptapEditors = missionDialog.querySelectorAll<HTMLElement>('.tiptap[contenteditable="true"]');
    const descriptionEditor = tiptapEditors[0];
    const acceptanceEditor = tiptapEditors[1];

    descriptionEditor.focus();
    const descTarget = descriptionEditor.querySelector("p") ?? descriptionEditor;
    for (const key of ["d", "D", "n", "N", "/", "?"]) {
      const ev = dispatchKeyDown(descTarget, key);
      expect(ev.defaultPrevented).toBe(false);
    }

    acceptanceEditor.focus();
    const accEv = dispatchKeyDown(acceptanceEditor, "d");
    expect(accEv.defaultPrevented).toBe(false);

    expect(screen.queryByTestId("dependency-graph-modal")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Create Task" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Help" })).toBeNull();
  });

  it("ignores bare shortcuts from focused dialog buttons and routes Escape to the active dialog", async () => {
    renderMountedHabitatPage();
    await screen.findByText("Shortcut Context Habitat");

    // CreateMissionForm focused button
    const addMissionBtn = screen.getByRole("button", { name: "Add Mission" });
    addMissionBtn.focus();
    fireEvent.click(addMissionBtn);

    const missionDialog = await screen.findByRole("dialog");
    const cancelMissionBtn = within(missionDialog).getByRole("button", { name: "Cancel" });
    cancelMissionBtn.focus();

    for (const key of ["d", "n", "/", "?"]) {
      const ev = dispatchKeyDown(cancelMissionBtn, key);
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(screen.queryByTestId("dependency-graph-modal")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Create Task" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Help" })).toBeNull();

    fireEvent.keyDown(cancelMissionBtn, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(addMissionBtn);

    // StatsModal focused button
    const statsBtn = screen.getByRole("button", { name: "Stats" });
    statsBtn.focus();
    fireEvent.click(statsBtn);

    const statsDialog = await screen.findByRole("dialog");
    expect(within(statsDialog).getByText("Habitat Statistics")).toBeInTheDocument();
    const closeStatsBtn = within(statsDialog).getByRole("button", { name: "Close statistics" });
    closeStatsBtn.focus();

    for (const key of ["d", "n", "/", "?"]) {
      const ev = dispatchKeyDown(closeStatsBtn, key);
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(screen.queryByTestId("dependency-graph-modal")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Create Task" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Help" })).toBeNull();

    fireEvent.keyDown(closeStatsBtn, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(statsBtn);
  });

  it("ignores Ctrl/Meta/Alt combinations while preserving ordinary board shortcuts, Shift+?, and Help toggle", async () => {
    renderMountedHabitatPage();
    await screen.findByText("Shortcut Context Habitat");

    // Modifier combinations must not activate bare-key Habitat shortcuts.
    for (const mod of [
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
    ] as const) {
      for (const key of ["n", "d", "/", "?"]) {
        const ev = dispatchKeyDown(window, key, mod);
        expect(ev.defaultPrevented).toBe(false);
      }
    }
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByTestId("dependency-graph-modal")).toBeNull();

    // "/" focuses FilterBar search input.
    const searchInput = screen.getByPlaceholderText("Search missions...");
    expect(document.activeElement).not.toBe(searchInput);
    const slashEv = dispatchKeyDown(document.body, "/");
    expect(slashEv.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(searchInput);
    searchInput.blur();

    // Shift + ? opens HelpDrawer; board shortcuts inside HelpDrawer are blocked; Shift + ? toggles it closed.
    const helpOpenEv = dispatchKeyDown(document.body, "?", { shiftKey: true });
    expect(helpOpenEv.defaultPrevented).toBe(true);
    const helpDialog = await screen.findByRole("dialog");
    expect(within(helpDialog).getByRole("heading", { name: "Help" })).toBeInTheDocument();

    const closeHelpBtn = within(helpDialog).getByRole("button", { name: "Close help" });
    closeHelpBtn.focus();
    expect(dispatchKeyDown(closeHelpBtn, "d").defaultPrevented).toBe(false);
    expect(dispatchKeyDown(closeHelpBtn, "n").defaultPrevented).toBe(false);
    expect(screen.queryByTestId("dependency-graph-modal")).toBeNull();

    const helpToggleOffEv = dispatchKeyDown(closeHelpBtn, "?", { shiftKey: true });
    expect(helpToggleOffEv.defaultPrevented).toBe(true);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Shift + ? opens again and Escape closes it.
    dispatchKeyDown(document.body, "?", { shiftKey: true });
    await screen.findByRole("dialog");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Bare "d" opens DependencyGraphModal and Escape closes it.
    const depEv = dispatchKeyDown(document.body, "d");
    expect(depEv.defaultPrevented).toBe(true);
    expect(await screen.findByTestId("dependency-graph-modal")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("dependency-graph-modal")).toBeNull());

    // Bare "n" opens CreateTaskForm and Escape closes it.
    const newTaskEv = dispatchKeyDown(document.body, "n");
    expect(newTaskEv.defaultPrevented).toBe(true);
    const taskDialog = await screen.findByRole("dialog");
    expect(within(taskDialog).getByRole("heading", { name: "Create Task" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Intentional Shift+D and Shift+N uppercase board shortcuts also work in ordinary context.
    const shiftDepEv = dispatchKeyDown(document.body, "D", { shiftKey: true });
    expect(shiftDepEv.defaultPrevented).toBe(true);
    expect(await screen.findByTestId("dependency-graph-modal")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("dependency-graph-modal")).toBeNull());

    const shiftTaskEv = dispatchKeyDown(document.body, "N", { shiftKey: true });
    expect(shiftTaskEv.defaultPrevented).toBe(true);
    expect(within(await screen.findByRole("dialog")).getByRole("heading", { name: "Create Task" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("preserves nested shared overlay topmost Escape/focus and guarded Task-draft dismissal/restore", async () => {
    setupFetch((url, options) => {
      if (options?.method === "POST" && url === "/api/missions/m1/task-publications") {
        return Promise.reject(new Error("Connection lost"));
      }
      return null;
    });

    renderMountedHabitatPage();
    await screen.findByText("Shortcut Context Habitat");

    // Nested shared overlays: AgentPanel Drawer -> AgentRegistrationDialog
    const agentsBtn = screen.getByRole("button", { name: "Agents" });
    agentsBtn.focus();
    fireEvent.click(agentsBtn);
    await screen.findByRole("heading", { name: "Agents" });

    const addAgentBtn = screen.getByRole("button", { name: "Add" });
    addAgentBtn.focus();
    fireEvent.click(addAgentBtn);

    const agentNameInput = await screen.findByLabelText("Agent Name");
    expect(dispatchKeyDown(agentNameInput, "d").defaultPrevented).toBe(false);
    expect(screen.queryByTestId("dependency-graph-modal")).toBeNull();

    // First Escape closes only the nested dialog and keeps the drawer open with focus restored.
    fireEvent.keyDown(agentNameInput, { key: "Escape" });
    expect(screen.queryByLabelText("Agent Name")).toBeNull();
    expect(screen.getByRole("heading", { name: "Agents" })).toBeInTheDocument();
    expect(document.activeElement).toBe(addAgentBtn);

    // Second Escape closes the drawer and restores focus to the Agents button.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Agents" })).toBeNull());
    expect(document.activeElement).toBe(agentsBtn);

    // Guarded Task-draft dismissal/restore:
    dispatchKeyDown(document.body, "n");
    const missionSelect = await screen.findByLabelText("Mission *");
    fireEvent.change(missionSelect, { target: { value: "m1" } });
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "Guarded Draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));

    await screen.findByRole("button", { name: "Retry publication" });

    // Escape must NOT dismiss an unresolved guarded publication draft.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // Focused "Close for now" button must not trigger background "d" shortcut.
    const closeForNowBtn = screen.getByRole("button", { name: "Close for now" });
    closeForNowBtn.focus();
    expect(dispatchKeyDown(closeForNowBtn, "d").defaultPrevented).toBe(false);
    expect(screen.queryByTestId("dependency-graph-modal")).toBeNull();

    // Clicking "Close for now" hides the dialog; Ctrl+N stays closed; bare "n" restores draft.
    fireEvent.click(closeForNowBtn);
    expect(screen.queryByRole("dialog")).toBeNull();

    expect(dispatchKeyDown(document.body, "n", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();

    dispatchKeyDown(document.body, "n");
    await screen.findByRole("dialog");
    expect((screen.getByPlaceholderText("Task title") as HTMLInputElement).value).toBe("Guarded Draft");
    expect(screen.getByRole("button", { name: "Retry publication" })).toBeInTheDocument();
  });

  it("dismisses only the topmost custom overlay on Escape when StatsModal and DependencyGraphModal are stacked", async () => {
    renderMountedHabitatPage();
    await screen.findByText("Shortcut Context Habitat");

    fireEvent.click(screen.getByRole("button", { name: "Stats" }));
    expect(await screen.findByText("Habitat Statistics")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Bridge Dependencies" }));
    expect(await screen.findByTestId("dependency-graph-modal")).toBeInTheDocument();

    // First Escape closes DependencyGraphModal (topmost), leaving StatsModal open.
    // A composing Escape during IME composition must not dismiss either overlay.
    expect(dispatchKeyDown(document, "Escape", { isComposing: true }).defaultPrevented).toBe(false);
    expect(screen.getByTestId("dependency-graph-modal")).toBeInTheDocument();
    expect(screen.getByText("Habitat Statistics")).toBeInTheDocument();

    // Legacy IME Escape (keyCode 229 with isComposing false) likewise must not
    // dismiss either overlay via the shared guard or the HabitatPage listener.
    fireEvent.keyDown(document, { key: "Escape", isComposing: false, keyCode: 229 });
    expect(screen.getByTestId("dependency-graph-modal")).toBeInTheDocument();
    expect(screen.getByText("Habitat Statistics")).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("dependency-graph-modal")).toBeNull());
    expect(screen.getByText("Habitat Statistics")).toBeInTheDocument();

    // Second Escape closes StatsModal.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByText("Habitat Statistics")).toBeNull());
  });

  it("ignores Escape during IME composition in the mounted Tiptap Mission editor while preserving ordinary Escape and TaskDetailModal isolation", async () => {
    renderMountedHabitatPage(<TaskDetailModal />);
    await screen.findByText("Shortcut Context Habitat");

    // 1) Open CreateMissionForm and focus the real mounted Tiptap editor.
    const addMissionBtn = screen.getByRole("button", { name: "Add Mission" });
    addMissionBtn.focus();
    fireEvent.click(addMissionBtn);

    const missionDialog = await screen.findByRole("dialog", { name: "Create Mission" });
    await waitFor(() => {
      expect(missionDialog.querySelectorAll('.tiptap[contenteditable="true"]').length).toBeGreaterThanOrEqual(1);
    });
    const editor = missionDialog.querySelector<HTMLElement>('.tiptap[contenteditable="true"]')!;
    editor.focus();
    const editorTarget = editor.querySelector("p") ?? editor;

    // Composing Escape (e.g. canceling an IME candidate) must not close the active dialog.
    dispatchKeyDown(editorTarget, "Escape", { isComposing: true });
    expect(screen.getByRole("dialog", { name: "Create Mission" })).toBeInTheDocument();

    // Legacy IME Escape (keyCode 229 with isComposing false) likewise keeps it open.
    fireEvent.keyDown(editorTarget, { key: "Escape", isComposing: false, keyCode: 229 });
    expect(screen.getByRole("dialog", { name: "Create Mission" })).toBeInTheDocument();

    // Ordinary Escape closes the active dialog and restores focus to the trigger.
    dispatchKeyDown(editorTarget, "Escape", { isComposing: false });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Create Mission" })).toBeNull());
    expect(document.activeElement).toBe(addMissionBtn);

    // 2) When TaskDetailModal is open over HabitatPage, bare shortcuts stay suppressed and ordinary Escape closes TaskDetailModal.
    useModalStore.getState().openModal("t1");
    const taskDetailDialog = await screen.findByRole("dialog", { name: "Existing Task" });
    expect(taskDetailDialog).toBeInTheDocument();

    expect(dispatchKeyDown(taskDetailDialog, "d").defaultPrevented).toBe(false);
    expect(dispatchKeyDown(taskDetailDialog, "n").defaultPrevented).toBe(false);
    expect(screen.queryByTestId("dependency-graph-modal")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Create Task" })).toBeNull();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Existing Task" })).toBeNull());
  });

  it("blocks bare board shortcuts while the Habitat Pulse composer is open", async () => {
    renderMountedHabitatPage();
    await screen.findByText("Shortcut Context Habitat");

    fireEvent.click(screen.getByRole("button", { name: "Post" }));
    const composer = await screen.findByRole("dialog", { name: "Post Habitat Signal" });
    await waitFor(() => expect(composer.contains(document.activeElement)).toBe(true));
    expect(dispatchKeyDown(document.activeElement!, "n").defaultPrevented).toBe(false);
    expect(screen.queryByRole("dialog", { name: "Create Task" })).toBeNull();

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Post Habitat Signal" })).toBeNull());

    expect(dispatchKeyDown(document.body, "n").defaultPrevented).toBe(true);
    expect(await screen.findByRole("dialog", { name: "Create Task" })).toBeInTheDocument();
  });
});
