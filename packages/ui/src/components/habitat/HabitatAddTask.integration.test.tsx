import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, act, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { HabitatPage } from "./HabitatPage.js";
import { notify } from "../../lib/toast.js";
import { SessionStateProvider, useAccountSession } from "../../lib/sessionState.js";
import { useHabitatStore } from "../../store/habitatStore.js";
import { invalidateHabitatRepresentations } from "../../lib/habitatMutations.js";
import { withFakeTimeouts } from "../../test/sseReconnectStub.js";
import type { MissionWithProgress, Column, PublicHabitat } from "../../types/index.js";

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
  {
    id: "col-done",
    name: "Done",
    order: 1,
    habitatId: "board-1",
    wipLimit: null,
    autoAdvance: false,
    requiresClaim: false,
    nextColumnId: null,
    isTerminal: true,
  },
];

const missions: MissionWithProgress[] = [
  {
    id: "m1",
    title: "Alpha Mission",
    description: "First",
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
      total: 2,
      pending: 1,
      claimed: 0,
      inProgress: 1,
      submitted: 0,
      approved: 0,
      done: 0,
      failed: 0,
      rejected: 0,
      percentage: 0,
    },
  },
  {
    id: "m2",
    title: "Beta Mission",
    description: "Second",
    acceptanceCriteria: "",
    priority: "medium",
    status: "done",
    habitatId: "board-1",
    columnId: "col-done",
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
    version: 3,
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
      pending: 0,
      claimed: 0,
      inProgress: 0,
      submitted: 0,
      approved: 0,
      done: 1,
      failed: 0,
      rejected: 0,
      percentage: 100,
    },
  },
];

/** Another eligible target — where a retry goes after a terminal refusal. */
const eligibleMission: MissionWithProgress = {
  ...missions[0],
  id: "m3",
  title: "Gamma Mission",
  status: "not_started",
  progress: { ...missions[0].progress, total: 0, pending: 0, inProgress: 0 },
};

/** Terminal the other way — `failed` refuses publication exactly like `done`. */
const failedMission: MissionWithProgress = {
  ...missions[1],
  id: "m4",
  title: "Delta Mission",
  status: "failed",
  // First column, so the card is in the DOM on the one-column-at-a-time mobile board too.
  columnId: "col-todo",
  progress: { ...missions[1].progress, done: 0, failed: 1, percentage: 0 },
};

const habitat: PublicHabitat = {
  id: "board-1",
  name: "Integration Habitat",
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

const canonicalDetail = { habitat, columns, missions };

const fetchMock = vi.fn();
let recovering = false;
let availableMissions = missions;

vi.mock("../../hooks/useSSE.js", () => ({ useSSE: () => {} }));
vi.mock("../../hooks/useSSENotifications.js", () => ({ useSSENotifications: () => {} }));
vi.mock("../../hooks/usePresence.js", () => ({ usePresence: () => {} }));
let mobile = false;
vi.mock("../../hooks/useMediaQuery.js", () => ({ useIsMobile: () => mobile }));

vi.mock("./HabitatPulsePanel.js", () => ({ HabitatPulsePanel: () => null }));
vi.mock("./InsightsPanel.js", () => ({ InsightsPanel: () => null }));
vi.mock("./SkillPanel.js", () => ({ SkillPanel: () => null }));
vi.mock("./HealthScoreWidget.js", () => ({ HealthScoreWidget: () => null }));
vi.mock("./SprintSelector.js", () => ({ SprintSelector: () => null }));
vi.mock("./SprintPlanningPanel.js", () => ({ SprintPlanningPanel: () => null }));
vi.mock("./FilterBar.js", () => ({ FilterBar: () => null }));
vi.mock("./AgentPanel.js", () => ({ AgentPanel: () => null }));
vi.mock("./BulkActionBar.js", () => ({ BulkActionBar: () => null }));
vi.mock("./StatsModal.js", () => ({ StatsModal: () => null }));
vi.mock("./ColumnSettingsDialog.js", () => ({ ColumnSettingsDialog: () => null }));
vi.mock("./HabitatSettingsDialog.js", () => ({ HabitatSettingsDialog: () => null }));
vi.mock("./CreateColumnDialog.js", () => ({ CreateColumnDialog: () => null }));
vi.mock("./CreateMissionForm.js", () => ({ CreateMissionForm: () => null }));
vi.mock("./DependencyGraphModal.js", () => ({ DependencyGraphModal: () => null }));
vi.mock("./IntakeReviewPanel.js", () => ({ IntakeReviewPanel: () => null }));
vi.mock("./TaskTableView.js", () => ({ TaskTableView: () => null }));
vi.mock("../ui/HelpDrawer.js", () => ({ HelpDrawer: () => null }));
vi.mock("../ui/HelpContent.js", () => ({ HelpContent: () => null }));
vi.mock("../../components/layout/DrawerBridgeContext.js", () => ({
  useRegisterDrawerBridge: () => () => () => undefined,
}));

function setupFetch() {
  fetchMock.mockImplementation((url: string | URL, options?: RequestInit) => {
    const u = url.toString();
    if (options?.method === "POST" && u === "/api/missions/m1/task-publications") {
      availableMissions = availableMissions.map((m) => m.id === "m1" ? { ...m, progress: { ...m.progress, total: 3, pending: 2 } } : m);
      return Promise.resolve(new Response(JSON.stringify({ outcome: "created", attemptId: "a1", taskId: "t1", ...(recovering ? { recovering: true, recoveringState: "published_pending_observation" } : {}) }), { status: recovering ? 202 : 201, headers: { "Content-Type": "application/json" } }));
    }
    if (u === "/api/task-creation-attempts/a1") return Promise.resolve(new Response(JSON.stringify({ state: "created", committedTaskId: "t1" }), { status: 200 }));
    if (u.includes("/templates")) return Promise.resolve(new Response(JSON.stringify({ templates: [] }), { status: 200 }));
    if (u === "/api/habitats/board-2") return Promise.resolve(new Response(JSON.stringify({ habitat: { ...habitat, id: "board-2", name: "Second Habitat" }, columns: [], missions: [{ ...missions[0], id: "m3", habitatId: "board-2", title: "Second Mission" }] }), { status: 200 }));
    if (u === "/api/habitats/board-1") {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: () => Promise.resolve({ ...canonicalDetail, missions: availableMissions }),
      });
    }
    if (u.includes("/missions")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: () => Promise.resolve({ missions: [], total: 0 }),
      });
    }
    if (u.includes("/agents")) {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: () => Promise.resolve({ agents: [] }),
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: () => Promise.resolve({}),
    });
  });
  global.fetch = fetchMock as any;
}

function SwitchHabitat() {
  const navigate = useNavigate();
  return <button onClick={() => navigate("/habitats/board-2")}>Switch Habitat</button>;
}

function SwitchAccount() {
  const session = useAccountSession();
  return <button onClick={() => session.completeAuthentication(session.beginAuthentication(), "other-token")}>
    Switch account
  </button>;
}

function renderPage({ withSession = false } = {}) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  qc.setQueryData(["habitats", "detail", "board-2"], { habitat: { ...habitat, id: "board-2", name: "Second Habitat" }, columns: [], missions: [{ ...missions[0], id: "m3", habitatId: "board-2", title: "Second Mission" }] });
  const routes = (
    <MemoryRouter initialEntries={["/habitats/board-1"]}>
      {withSession && <SwitchAccount />}
      <SwitchHabitat />
      <Routes>
        <Route path="/habitats/:habitatId" element={<HabitatPage />} />
      </Routes>
    </MemoryRouter>
  );
  return Object.assign(render(withSession
    ? <SessionStateProvider>{routes}</SessionStateProvider>
    : <QueryClientProvider client={qc}>{routes}</QueryClientProvider>,
  ), { qc });
}

function openAddTask(isMobile: boolean) {
  if (isMobile) fireEvent.click(screen.getByRole("button", { name: "Add Task" }));
  else fireEvent.keyDown(window, { key: "n" });
  return screen.findByLabelText("Mission *") as Promise<HTMLSelectElement>;
}

const optionLabels = (selector: HTMLSelectElement) => [...selector.options].map((option) => option.textContent);
const posts = () => fetchMock.mock.calls.filter(([, options]) => options?.method === "POST");
const attemptReads = () => fetchMock.mock.calls.filter(([url]) => url === "/api/task-creation-attempts/a1");
const respond = (body: unknown, status: number) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

/** The server's 422 body once the target Mission is terminal (`rejected_validation`). */
const missionInactive = {
  outcome: "rejected_validation",
  attemptId: "a-refused",
  errors: [{
    field: "targetMissionId",
    code: "mission_inactive",
    message: 'Mission "m1" has terminal status "done"; only not_started|in_progress|review accept new Tasks.',
  }],
};

/** The server holds m1 terminal from now on; the board only learns it on its next read. */
function markM1Done() {
  availableMissions = availableMissions.map((m) => (m.id === "m1" ? { ...m, status: "done" as const } : m));
}

describe("Habitat Add Task publication", () => {
  beforeEach(() => { cleanup(); vi.clearAllMocks(); recovering = false; availableMissions = missions; localStorage.setItem("orcy_token", "fixture-token"); setupFetch(); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.removeItem("orcy_token"); });
  it.each([["desktop", false], ["mobile", true]] as const)("publishes through the mounted %s entry", async (_entry, isMobile) => {
    mobile = isMobile;
    renderPage();
    await screen.findByText("Integration Habitat");
    expect(screen.getByText("0/2 tasks")).toBeTruthy();
    if (mobile) fireEvent.click(screen.getByRole("button", { name: "Add Task" }));
    else fireEvent.keyDown(window, { key: "n" });
    const selector = await screen.findByLabelText("Mission *");
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "New Task" } });
    const submit = screen.getByRole("button", { name: "Create Task" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(fetchMock.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(0);
    fireEvent.change(selector, { target: { value: "m1" } });
    fireEvent.click(submit);
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1));
    const [url, options] = fetchMock.mock.calls.find(([, options]) => options?.method === "POST")!;
    expect(url).toBe("/api/missions/m1/task-publications");
    expect(options.headers.Authorization).toBe("Bearer fixture-token");
    expect(JSON.parse(options.body)).toMatchObject({ title: "New Task", priority: "medium", attemptKey: expect.any(String) });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await screen.findByText("0/3 tasks");
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/habitats/board-1").length).toBeGreaterThanOrEqual(2);
  });
  it("explains an empty Mission list and makes no write", async () => {
    mobile = false;
    availableMissions = [];
    renderPage();
    await screen.findByText("Integration Habitat");
    fireEvent.keyDown(window, { key: "n" });
    await screen.findByText("Create a Mission in this Habitat before adding a task.");
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "New Task" } });
    expect((screen.getByRole("button", { name: "Create Task" }) as HTMLButtonElement).disabled).toBe(true);
    expect(fetchMock.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(0);
  });
  it.each([["desktop", false], ["mobile", true]] as const)("offers only Missions that accept a Task from the mounted %s entry", async (_entry, isMobile) => {
    mobile = isMobile;
    // Every status at once: in_progress and review accept, done and failed refuse.
    availableMissions = [...missions, failedMission, { ...eligibleMission, title: "Review Mission", status: "review" }];
    renderPage();
    await screen.findByText("Integration Habitat");
    const selector = await openAddTask(isMobile);
    expect(optionLabels(selector)).toEqual(["Choose a Mission", "Alpha Mission", "Review Mission"]);
    // Picker-only: the board still lists the failed Mission ("0/1 tasks").
    expect(screen.getByText("0/1 tasks")).toBeTruthy();
  });
  it("explains why a Task cannot be created when no Mission can accept one", async () => {
    mobile = false;
    availableMissions = [missions[1], failedMission];
    renderPage();
    await screen.findByText("Integration Habitat");
    const selector = await openAddTask(false);
    expect(optionLabels(selector)).toEqual(["No eligible Missions"]);
    await screen.findByText("No Mission can accept a Task: every Mission in this Habitat is completed or failed. Create a new Mission before adding a task.");
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "New Task" } });
    expect((screen.getByRole("button", { name: "Create Task" }) as HTMLButtonElement).disabled).toBe(true);
    expect(posts()).toHaveLength(0);
  });
  it("re-reads the Habitat inventory when the picker opens", async () => {
    mobile = false;
    // The board's cached copy predates a reopen whose event never arrived.
    const original = fetchMock.getMockImplementation()!;
    let reads = 0;
    fetchMock.mockImplementation((url: string | URL, options?: RequestInit) => {
      if (url.toString() === "/api/habitats/board-1" && reads++ === 0) {
        const json = () => Promise.resolve({ ...canonicalDetail, missions: [{ ...missions[0], status: "done" }] });
        return Promise.resolve({ ok: true, status: 200, headers: new Headers(), json });
      }
      return original(url, options);
    });
    renderPage();
    await screen.findByText("Integration Habitat");
    const selector = await openAddTask(false);
    await waitFor(() => expect(optionLabels(selector)).toEqual(["Choose a Mission", "Alpha Mission"]));
    fireEvent.change(selector, { target: { value: "m1" } });
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "New Task" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(posts().map(([url]) => url)).toEqual(["/api/missions/m1/task-publications"]);
  });
  it("keeps the draft and shows the server refusal when the chosen Mission went terminal", async () => {
    mobile = false;
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string | URL, options?: RequestInit) => {
      if (options?.method === "POST" && url.toString() === "/api/missions/m1/task-publications") { markM1Done(); return respond(missionInactive, 422); }
      return original(url, options);
    });
    renderPage();
    await screen.findByText("Integration Habitat");
    fireEvent.change(await openAddTask(false), { target: { value: "m1" } });
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "New Task" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    expect((await screen.findByTestId("validation-errors")).textContent).toContain("mission_inactive");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect((screen.getByPlaceholderText("Task title") as HTMLInputElement).value).toBe("New Task");
    expect(posts().map(([url]) => url)).toEqual(["/api/missions/m1/task-publications"]);
  });
  it("retries an eligible Mission under a fresh key after a terminal refusal", async () => {
    mobile = false;
    availableMissions = [...missions, eligibleMission];
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string | URL, options?: RequestInit) => {
      if (options?.method === "POST" && url.toString() === "/api/missions/m1/task-publications") { markM1Done(); return respond(missionInactive, 422); }
      if (options?.method === "POST") return respond({ outcome: "created", attemptId: "a3", taskId: "t3" }, 201);
      return original(url, options);
    });
    const { qc } = renderPage();
    await screen.findByText("Integration Habitat");
    const selector = await openAddTask(false);
    fireEvent.change(selector, { target: { value: "m1" } });
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "New Task" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    await screen.findByTestId("validation-errors");
    // The board catches up with the server, as it would on a Mission status event.
    await act(async () => { await invalidateHabitatRepresentations(qc, "board-1"); });
    await waitFor(() => expect(optionLabels(selector)).toEqual(["Choose a Mission", "Gamma Mission"]));
    expect(selector.disabled).toBe(false);
    // The refused Mission is no longer a known-eligible target, so the draft cannot resubmit to it.
    expect((screen.getByRole("button", { name: "Create Task" }) as HTMLButtonElement).disabled).toBe(true);
    expect(posts()).toHaveLength(1);
    expect((screen.getByPlaceholderText("Task title") as HTMLInputElement).value).toBe("New Task");
    fireEvent.change(selector, { target: { value: "m3" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const writes = posts();
    expect(writes.map(([url]) => url)).toEqual(["/api/missions/m1/task-publications", "/api/missions/m3/task-publications"]);
    expect(JSON.parse(writes[0][1].body).attemptKey).not.toBe(JSON.parse(writes[1][1].body).attemptKey);
  });
  it("keeps an unresolved attempt bound to its Mission and key when that Mission goes terminal", async () => {
    mobile = false;
    // Another eligible Mission exists, yet the unresolved attempt cannot move to it.
    availableMissions = [...missions, eligibleMission];
    const original = fetchMock.getMockImplementation()!;
    let first = true;
    fetchMock.mockImplementation((url: string | URL, options?: RequestInit) => {
      if (options?.method === "POST" && first) { first = false; markM1Done(); return Promise.reject(new Error("Connection lost")); }
      return original(url, options);
    });
    const { qc } = renderPage();
    await screen.findByText("Integration Habitat");
    const selector = await openAddTask(false);
    fireEvent.change(selector, { target: { value: "m1" } });
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "New Task" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    await screen.findByText("Connection lost");
    await act(async () => { await invalidateHabitatRepresentations(qc, "board-1"); });
    await waitFor(() => expect(optionLabels(selector)).toEqual(["Choose a Mission", "Gamma Mission", "Selected Mission (no longer available)"]));
    expect(selector.disabled).toBe(true);
    expect(screen.getByText("The Mission is locked while this publication attempt is unresolved.")).toBeTruthy();
    expect(selector.value).toBe("m1");
    fireEvent.click(screen.getByRole("button", { name: "Retry publication" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const writes = posts();
    expect(writes).toHaveLength(2);
    expect(writes[0][0]).toBe(writes[1][0]);
    expect(writes[0][1].body).toBe(writes[1][1].body);
  });

  it("locks the chosen Mission while a 202 attempt settles and closes only after readback", async () => {
    mobile = true;
    recovering = true;
    renderPage();
    await screen.findByText("Integration Habitat");
    fireEvent.click(screen.getByRole("button", { name: "Add Task" }));
    const selector = await screen.findByLabelText("Mission *") as HTMLSelectElement;
    fireEvent.change(selector, { target: { value: "m1" } });
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "New Task" } });
    await withFakeTimeouts(async (advance) => {
      fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
      await advance(0);
      expect(screen.getByText("Checking publication status…")).toBeTruthy();
      expect(selector.disabled).toBe(true);
      const dialog = screen.getByRole("dialog");
      expect(dialog.querySelector(".tiptap")?.getAttribute("contenteditable")).toBe("false");
      expect(screen.getByPlaceholderText<HTMLInputElement>("Task title").disabled).toBe(true);
      fireEvent.submit(dialog.querySelector("form")!);
      expect(posts()).toHaveLength(1);
      expect(attemptReads()).toHaveLength(0);
      await advance(1499);
      expect(attemptReads()).toHaveLength(0);
      expect(screen.getByRole("dialog")).toBeTruthy();
      await advance(1);
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
    expect(fetchMock.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/task-creation-attempts/a1")).toBe(true);
  });

  it("rechecks the receipt by GET after a status read fails", async () => {
    mobile = false;
    recovering = true;
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string | URL, options?: RequestInit) =>
      url === "/api/task-creation-attempts/a1" ? respond({ error: "Status unavailable" }, 503) : original(url, options),
    );
    renderPage();
    await screen.findByText("Integration Habitat");
    const selector = await openAddTask(false);
    const title = screen.getByPlaceholderText<HTMLInputElement>("Task title");
    fireEvent.change(selector, { target: { value: "m1" } });
    fireEvent.change(title, { target: { value: "New Task" } });
    await withFakeTimeouts(async (advance) => {
      fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
      await advance(0);
      expect(screen.getByText("Checking publication status…")).toBeTruthy();
      expect(attemptReads()).toHaveLength(0);
      await advance(1499);
      expect(attemptReads()).toHaveLength(0);
      await advance(1);
      await advance(0);
      expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
      expect(attemptReads()).toHaveLength(1);
      expect(posts()).toHaveLength(1);
      await advance(1500);
      expect(attemptReads()).toHaveLength(1);
      expect(posts()).toHaveLength(1);
    });
    await screen.findByRole("button", { name: "Check again" }, { timeout: 4000 });
    expect(title.disabled).toBe(true);
    fireEvent.submit(screen.getByRole("dialog").querySelector("form")!);
    expect(posts()).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Close for now" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(posts()).toHaveLength(1);
    expect(attemptReads()).toHaveLength(1);
    const reopenedSelector = await openAddTask(false);
    expect(reopenedSelector.value).toBe("m1");
    expect(screen.queryByRole("button", { name: "Retry publication" })).toBeNull();
    expect(attemptReads()).toHaveLength(1);

    fetchMock.mockImplementation(original);
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(posts()).toHaveLength(1);
    const reads = attemptReads();
    expect(reads).toHaveLength(2);
    expect(reads.every(([, options]) => (options?.method ?? "GET") === "GET")).toBe(true);
  });

  it("keeps the Mission and attempt key after an uncertain transport failure", async () => {
    mobile = false;
    const original = fetchMock.getMockImplementation()!;
    let first = true;
    fetchMock.mockImplementation((url: string | URL, options?: RequestInit) => {
      if (options?.method === "POST" && first) { first = false; return Promise.reject(new Error("Connection lost")); }
      return original(url, options);
    });
    renderPage();
    await screen.findByText("Integration Habitat");
    fireEvent.keyDown(window, { key: "n" });
    const selector = await screen.findByLabelText("Mission *") as HTMLSelectElement;
    fireEvent.change(selector, { target: { value: "m1" } });
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "New Task" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    await screen.findByText("Connection lost");
    expect(selector.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry publication" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const writes = fetchMock.mock.calls.filter(([, options]) => options?.method === "POST");
    expect(writes).toHaveLength(2);
    expect(writes[0][0]).toBe(writes[1][0]);
    expect(JSON.parse(writes[0][1].body).attemptKey).toBe(JSON.parse(writes[1][1].body).attemptKey);
  });

  it("keeps the draft editable after a fresh missing-Mission rejection", async () => {
    mobile = false;
    availableMissions = [...missions, eligibleMission];
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string | URL, options?: RequestInit) =>
      options?.method === "POST" ? respond({ error: "Mission not found", code: "NOT_FOUND" }, 404) : original(url, options),
    );
    renderPage();
    await screen.findByText("Integration Habitat");
    const selector = await openAddTask(false);
    const title = screen.getByPlaceholderText<HTMLInputElement>("Task title");
    fireEvent.change(selector, { target: { value: "m1" } });
    fireEvent.change(title, { target: { value: "Draft to keep" } });
    fireEvent.click(screen.getByTitle("Horizontal Rule"));
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));

    await screen.findByText(/Mission not found.*Select another Mission/);
    expect(posts().map(([url]) => url)).toEqual(["/api/missions/m1/task-publications"]);
    expect(selector.disabled).toBe(false);
    expect(title.disabled).toBe(false);
    expect(title.value).toBe("Draft to keep");
    expect(screen.getByRole("dialog").querySelector(".tiptap")?.getAttribute("contenteditable")).toBe("true");
    expect(screen.getByRole("dialog").querySelector(".tiptap hr")).toBeTruthy();
    fireEvent.change(selector, { target: { value: "m3" } });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Create Task" }).disabled).toBe(false);
  });

  it.each([
    [403, "BOARD_ACCESS_DENIED", "You do not have access to this habitat"],
    [404, "NOT_FOUND", "Habitat not found"],
    [401, "TOKEN_EXPIRED", "Token expired"],
  ] as const)("keeps the draft editable after fresh pre-publication refusal %s %s", async (status, code, error) => {
    mobile = false;
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string | URL, options?: RequestInit) =>
      options?.method === "POST" ? respond({ error, code }, status) : original(url, options),
    );
    renderPage();
    await screen.findByText("Integration Habitat");
    const selector = await openAddTask(false);
    const title = screen.getByPlaceholderText<HTMLInputElement>("Task title");
    fireEvent.change(selector, { target: { value: "m1" } });
    fireEvent.change(title, { target: { value: "Draft to keep" } });
    fireEvent.click(screen.getByTitle("Horizontal Rule"));
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));

    await screen.findByText(error);
    expect(posts().map(([url]) => url)).toEqual(["/api/missions/m1/task-publications"]);
    expect(selector.disabled).toBe(false);
    expect(title.disabled).toBe(false);
    expect(title.value).toBe("Draft to keep");
    expect(screen.getByRole("dialog").querySelector(".tiptap")?.getAttribute("contenteditable")).toBe("true");
    expect(screen.getByRole("dialog").querySelector(".tiptap hr")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry publication" })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Cancel" }).disabled).toBe(false);
  });

  it.each([
    [404, "NOT_FOUND", "Mission not found"],
    [403, "BOARD_ACCESS_DENIED", "You do not have access to this habitat"],
  ] as const)("preserves the unresolved intent when a retry returns %s %s", async (status, code, error) => {
    mobile = false;
    const original = fetchMock.getMockImplementation()!;
    let sends = 0;
    fetchMock.mockImplementation((url: string | URL, options?: RequestInit) => {
      if (options?.method !== "POST") return original(url, options);
      sends++;
      if (sends === 1) return Promise.reject(new Error("Connection lost"));
      if (sends === 2) return respond({ error, code }, status);
      return respond({ outcome: "replayed", attemptId: "a1", taskId: "t1" }, 200);
    });
    renderPage();
    await screen.findByText("Integration Habitat");
    const selector = await openAddTask(false);
    const title = screen.getByPlaceholderText<HTMLInputElement>("Task title");
    fireEvent.change(selector, { target: { value: "m1" } });
    fireEvent.change(title, { target: { value: "Original intent" } });
    fireEvent.click(screen.getByTitle("Horizontal Rule"));
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    const retry = await screen.findByRole("button", { name: "Retry publication" });
    fireEvent.click(retry);
    await screen.findByText(new RegExp(`${error}.*earlier publication is still unresolved`));

    expect(title.value).toBe("Original intent");
    expect(title.disabled).toBe(true);
    expect(selector.disabled).toBe(true);
    expect(screen.getByRole("dialog").querySelector(".tiptap")?.getAttribute("contenteditable")).toBe("false");

    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("dialog").previousElementSibling!);
    expect(screen.getByRole("dialog")).toBeTruthy();
    const callsAtClose = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Close for now" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fetchMock.mock.calls).toHaveLength(callsAtClose);
    const reopenedSelector = await openAddTask(false);
    expect(reopenedSelector.value).toBe("m1");
    expect(reopenedSelector.disabled).toBe(true);
    expect(screen.getByPlaceholderText<HTMLInputElement>("Task title").value).toBe("Original intent");
    expect(screen.getByRole("dialog").querySelector(".tiptap hr")).toBeTruthy();
    expect(posts()).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Retry publication" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(posts().map(([url]) => url)).toEqual(Array(3).fill("/api/missions/m1/task-publications"));
    const bodies = posts().map(([, options]) => options.body);
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0])).toMatchObject({ title: "Original intent", description: expect.stringContaining("<hr>"), attemptKey: expect.any(String) });
  });

  it.each([false, true])("retires an ambiguous draft on a cached Habitat switch (closed=%s)", async (closed) => {
    mobile = false;
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string | URL, options?: RequestInit) => {
      if (options?.method === "POST") return Promise.reject(new Error("Connection lost"));
      return original(url, options);
    });
    renderPage();
    await screen.findByText("Integration Habitat");
    fireEvent.keyDown(window, { key: "n" });
    fireEvent.change(await screen.findByLabelText("Mission *"), { target: { value: "m1" } });
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "New Task" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    await screen.findByText("Connection lost");
    if (closed) fireEvent.click(screen.getByRole("button", { name: "Close for now" }));
    fireEvent.click(screen.getByRole("button", { name: "Switch Habitat" }));
    await screen.findByText("Second Habitat");
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(window, { key: "n" });
    const selector = await screen.findByLabelText("Mission *") as HTMLSelectElement;
    expect(selector.value).toBe("");
    expect(screen.getByRole("option", { name: "Second Mission" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Alpha Mission" })).toBeNull();
    expect(fetchMock.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
  });

  it("retires a hidden draft when the account changes on the same Habitat", async () => {
    mobile = false;
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string | URL, options?: RequestInit) =>
      options?.method === "POST" ? Promise.reject(new Error("Connection lost")) : original(url, options),
    );
    renderPage({ withSession: true });
    await screen.findByText("Integration Habitat");
    fireEvent.change(await openAddTask(false), { target: { value: "m1" } });
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "Old account draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    fireEvent.click(await screen.findByRole("button", { name: "Close for now" }));

    fireEvent.click(screen.getByRole("button", { name: "Switch account" }));
    await screen.findByText("Integration Habitat");
    const selector = await openAddTask(false);
    expect(selector.value).toBe("");
    expect(screen.getByPlaceholderText<HTMLInputElement>("Task title").value).toBe("");
    expect(screen.queryByRole("button", { name: "Retry publication" })).toBeNull();
    expect(posts()).toHaveLength(1);
    expect(new Headers(posts()[0][1].headers).get("Authorization")).toBe("Bearer fixture-token");
  });

  it("does not let a late A response close a newly opened B dialog", async () => {
    const success = vi.spyOn(notify, "success").mockReturnValue(1);
    mobile = false;
    const original = fetchMock.getMockImplementation()!;
    let settle!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { settle = resolve; });
    fetchMock.mockImplementation((url: string | URL, options?: RequestInit) => options?.method === "POST" ? pending : original(url, options));
    renderPage();
    await screen.findByText("Integration Habitat");
    fireEvent.keyDown(window, { key: "n" });
    fireEvent.change(await screen.findByLabelText("Mission *"), { target: { value: "m1" } });
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "Old Task" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Switch Habitat" }));
    await screen.findByText("Second Habitat");
    fireEvent.keyDown(window, { key: "n" });
    await screen.findByRole("option", { name: "Second Mission" });
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "New draft" } });
    await act(async () => settle(new Response(JSON.stringify({ outcome: "created", attemptId: "a1", taskId: "t1" }), { status: 201 })));
    await waitFor(() => expect(success).toHaveBeenCalledWith('Task "Old Task" created'));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect((screen.getByPlaceholderText("Task title") as HTMLInputElement).value).toBe("New draft");
  });

  it.each([["desktop", false], ["mobile", true]] as const)("keeps the %s dialog identity while publication is in flight", async (_entry, isMobile) => {
    mobile = isMobile;
    const original = fetchMock.getMockImplementation()!;
    let settle!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { settle = resolve; });
    fetchMock.mockImplementation((url: string | URL, options?: RequestInit) => {
      if (options?.method === "POST") return pending;
      if (url.toString().includes("/templates")) {
        return respond({ templates: [{ id: "template", name: "Sample", titlePattern: "Draft", descriptionPattern: "" }] }, 200);
      }
      return original(url, options);
    });
    renderPage();
    await screen.findByText("Integration Habitat");
    if (mobile) fireEvent.click(screen.getByRole("button", { name: "Add Task" }));
    else fireEvent.keyDown(window, { key: "n" });
    fireEvent.change(await screen.findByLabelText("Mission *"), { target: { value: "m1" } });
    fireEvent.change(screen.getByPlaceholderText("Task title"), { target: { value: "New Task" } });
    await screen.findByRole("option", { name: "Sample (global)" });
    const capability = screen.getByPlaceholderText<HTMLInputElement>("e.g., typescript, react, python, node.js");
    fireEvent.change(capability, { target: { value: "typescript" } });
    fireEvent.keyDown(capability, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Create Task" }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1));
    const dialog = screen.getByRole("dialog");
    const fields = within(dialog);
    expect(fields.getAllByRole<HTMLSelectElement>("combobox")).toHaveLength(4);
    expect(fields.getAllByRole<HTMLSelectElement>("combobox").every((field) => field.disabled)).toBe(true);
    expect(fields.getByPlaceholderText<HTMLInputElement>("Task title").disabled).toBe(true);
    expect(capability.disabled).toBe(true);
    expect(fields.getByRole<HTMLInputElement>("spinbutton").disabled).toBe(true);
    expect(fields.getByRole<HTMLButtonElement>("button", { name: "Remove typescript" }).disabled).toBe(true);
    expect(dialog.querySelector(".tiptap")?.getAttribute("contenteditable")).toBe("false");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Cancel" }).disabled).toBe(true);
    fireEvent.submit(dialog.querySelector("form")!);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(dialog.previousElementSibling!);
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(posts()).toHaveLength(1);
    if (mobile) fireEvent.click(screen.getByRole("button", { name: "Add Task" }));
    else fireEvent.keyDown(window, { key: "n" });
    await act(async () => settle(new Response(JSON.stringify({ outcome: "created", attemptId: "a1", taskId: "t1" }), { status: 201 })));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fetchMock.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
  });

});
