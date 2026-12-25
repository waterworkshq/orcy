/**
 * Habitat settings → General → Templates is the supported entry point of the
 * Mission Template Manager. Everything on that path is real here: the settings
 * dialog, the General tab, the manager, the delete confirmation and the
 * workflow-template editor. Only the network (`api`), the toast, and the
 * sibling settings tabs (not under test; they only add requests) are mocked.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { HabitatSettingsDialog } from "./HabitatSettingsDialog.js";
import { GeneralTab } from "./settings/GeneralTab.js";
import { useTemplates } from "../../lib/useHabitatData.js";
import type { MissionTemplate, PublicHabitat, WorkflowTemplateDefinition } from "../../types/index.js";

const mockMe = vi.fn();
const mockList = vi.fn();
const mockCreate = vi.fn();
const mockUpdate = vi.fn();
const mockDelete = vi.fn();
const mockNotifySuccess = vi.fn();
const mockNotifyError = vi.fn();

vi.mock("../../api/index.js", () => ({
  api: {
    auth: { me: (...args: unknown[]) => mockMe(...args) },
    templates: {
      list: (...args: unknown[]) => mockList(...args),
      create: (...args: unknown[]) => mockCreate(...args),
      update: (...args: unknown[]) => mockUpdate(...args),
      delete: (...args: unknown[]) => mockDelete(...args),
    },
  },
}));

vi.mock("../../lib/toast.js", () => ({
  notify: {
    success: (...args: unknown[]) => mockNotifySuccess(...args),
    error: (...args: unknown[]) => mockNotifyError(...args),
  },
}));

vi.mock("./settings/NotificationsTab.js", () => ({ NotificationsTab: () => null }));
vi.mock("./settings/ChatIntegrationsTab.js", () => ({ ChatIntegrationsTab: () => null }));
vi.mock("./settings/RetryPolicyTab.js", () => ({ RetryPolicyTab: () => null }));
vi.mock("./settings/AnomalyDetectionTab.js", () => ({ AnomalyDetectionTab: () => null }));
vi.mock("./settings/AutoAssignTab.js", () => ({ AutoAssignTab: () => null }));
vi.mock("./settings/PrioritizationTab.js", () => ({ PrioritizationTab: () => null }));
vi.mock("./settings/AutomationTab.js", () => ({ AutomationTab: () => null }));
vi.mock("./settings/ScheduledTasksTab.js", () => ({ ScheduledTasksTab: () => null }));
vi.mock("./settings/ReviewRulesTab.js", () => ({ ReviewRulesTab: () => null }));
vi.mock("./settings/IntegrationsTab.js", () => ({ IntegrationsTab: () => null }));
vi.mock("./settings/WorktreeTab.js", () => ({ WorktreeTab: () => null }));
vi.mock("./settings/RepositoryTab.js", () => ({ RepositoryTab: () => null }));
vi.mock("./settings/PluginsTab.js", () => ({ PluginsTab: () => null }));
vi.mock("./settings/TriageSettingsTab.js", () => ({ TriageSettingsTab: () => null }));
vi.mock("./settings/RoadmapSettingsTab.js", () => ({ RoadmapSettingsTab: () => null }));
vi.mock("./settings/LearningLoopTab.js", () => ({ LearningLoopTab: () => null }));

const T0 = "2026-12-24T00:00:00.000Z";

function habitat(id: string, name: string): PublicHabitat {
  return {
    id, name, description: "", teamId: null, ownerUserId: null, carryOverPolicy: "backlog",
    retrySettings: null, anomalySettings: null, autoAssignSettings: null, prioritizationSettings: null,
    remoteGovernanceSettings: null, automationSettings: null, codeReviewSettings: null, ciCdSettings: null,
    gitWorktreeSettings: null, wikiSettings: null, triageSettings: null, releaseSettings: null,
    roadmapSettings: null, lifecycleSettings: null, eventRetentionDays: null,
    createdAt: T0, updatedAt: T0,
  };
}
const habitats: Record<string, PublicHabitat> = { h1: habitat("h1", "Habitat One"), h2: habitat("h2", "Habitat Two") };

/** A stored template; `titlePattern` defaults from the name. */
function template(tmpl: Partial<MissionTemplate>): MissionTemplate {
  return {
    titlePattern: `${tmpl.name}: `, descriptionPattern: "", priority: "medium", labels: [],
    requiredDomain: null, requiredCapabilities: [], isDefault: false, usageCount: 0,
    createdBy: "u1", createdAt: T0, tasksTemplate: [],
    ...tmpl,
  } as MissionTemplate; // the optional keys may be spread as undefined
}

const G1 = template({ id: "g1", name: "Global Bug", habitatId: null });
const D1 = template({ id: "d1", name: "Default Build", habitatId: "h1", isDefault: true });
const T1 = template({ id: "t1", name: "Habitat Task", habitatId: "h1" });
const T2 = template({ id: "t2", name: "Habitat Two Task", habitatId: "h2" });
const T9 = template({ id: "t9", name: "Habitat Chore", habitatId: "h1" });

/** What the server stores, per Habitat. The write mocks keep it in step, like the real routes. */
let store: Record<string, MissionTemplate[]>;
const stored = (id: string) => Object.values(store).flat().find((t) => t.id === id);
/** Deletes the server is still working on, by template id. Cleared for every test in `serve`. */
let heldDeletes: Record<string, { outcome: Promise<void> }> = {};


function serve(byHabitat: Record<string, MissionTemplate[]>) {
  // Copies: a write in one test must not rename the fixtures of the next.
  const fresh = Object.fromEntries(Object.entries(byHabitat).map(([id, list]) => [id, list.map((t) => ({ ...t }))]));
  store = { "h-other": [template({ id: "o1", name: "Other Habitat Task", habitatId: "h-other" })], ...fresh };
  heldDeletes = {};
  mockList.mockImplementation((habitatId: string) => Promise.resolve({ templates: store[habitatId] ?? [] }));
  mockCreate.mockImplementation((habitatId: string, data: Partial<MissionTemplate>) => {
    const created = template({ ...data, id: `created-${store[habitatId].length + 1}`, habitatId });
    store[habitatId].push(created);
    return Promise.resolve({ template: created });
  });
  mockUpdate.mockImplementation((id: string, data: Partial<MissionTemplate>) => {
    Object.assign(stored(id)!, data);
    return Promise.resolve({ template: stored(id) });
  });
  mockDelete.mockImplementation((id: string) => {
    const held = heldDeletes[id];
    if (!held) return Promise.resolve(removeFromStore(id));
    // The server is still working on it: the row goes only if the delete succeeds.
    return held.outcome.then(
      () => removeFromStore(id),
      (reason: Error) => {
        throw reason;
      },
    );
  });
}

function removeFromStore(id: string): void {
  for (const [habitatId, list] of Object.entries(store)) store[habitatId] = list.filter((t) => t.id !== id);
}

/** Make the server hold the delete of `id` until the test ends it. */
function holdDelete(id: string) {
  let succeed!: () => void;
  let fail!: (reason: Error) => void;
  const outcome = new Promise<void>((resolve, reject) => {
    succeed = resolve;
    fail = reject;
  });
  heldDeletes[id] = { outcome };
  return {
    /** The server applies the delete. */
    finish: succeed,
    /** The server refuses the delete; the row stays. */
    refuse: fail,
  };
}

const signIn = (role: string) => mockMe.mockResolvedValue({ user: { id: "u1", username: "u1", role } });

/** A template reader for another Habitat that stays mounted, like a view the user already opened. */
function OtherHabitatTemplates() {
  useTemplates("h-other");
  return null;
}
const listReads = (habitatId: string) => mockList.mock.calls.filter(([id]) => id === habitatId).length;

let queryClient: QueryClient;
const onClose = vi.fn();

/** Habitat settings for `habitatId`; returns a swapper to another Habitat. */
function mount(habitatId: string) {
  const tree = (next: string) => (
    <QueryClientProvider client={queryClient}>
      <OtherHabitatTemplates />
      <HabitatSettingsDialog habitat={habitats[next]} open onClose={onClose} onUpdate={vi.fn()} onDelete={vi.fn()} />
    </QueryClientProvider>
  );
  const view = render(tree(habitatId));
  return (next: string) => view.rerender(tree(next));
}

const dialog = (name: string) => screen.getByRole("dialog", { name });
const settings = () => dialog("Habitat Settings");
const manager = () => dialog("Mission Templates");
const deletePrompt = () => dialog("Delete Template");
const row = (name: string) => within(manager()).getByText(name).closest(".justify-between") as HTMLElement;
const deleteButton = (name: string) => within(row(name)).getByRole("button", { name: "Delete" });
const click = (scope: HTMLElement, name: string) => fireEvent.click(within(scope).getByRole("button", { name }));
const change = (testId: string, value: string) =>
  fireEvent.change(screen.getByTestId(testId), { target: { value } });
const jsonText = () => (screen.getByTestId("json-textarea") as HTMLTextAreaElement).value;
const nameInput = () => screen.getByPlaceholderText("Bug Fix");
const titlePatternInput = () => screen.getByPlaceholderText(/^Fix:/); // the placeholder ends with a space

/** Habitat settings → General → Templates. */
async function openManager() {
  click(settings(), "Templates");
  return screen.findByRole("dialog", { name: "Mission Templates" });
}

/** Sign in, open the manager for Habitat One and wait for its list. */
async function openManagerAs(role: string) {
  signIn(role);
  const swapTo = mount("h1");
  const m = await openManager();
  await within(m).findByText(T1.name);
  return { m, swapTo };
}

function startCreate(name: string) {
  click(manager(), "+ New Mission Template");
  fireEvent.change(nameInput(), { target: { value: name } });
  fireEvent.change(titlePatternInput(), { target: { value: `${name}: ` } });
}

function askToDelete(name: string) {
  fireEvent.click(deleteButton(name));
  return deletePrompt();
}
/** Ask and confirm in one step; the request is left to the caller to hold or settle. */
function confirmDelete(name: string) {
  click(askToDelete(name), "Delete");
}
/** Resolves when the delete mutation for `id` has reached `status` in the client's mutation cache. */
function deleteSettled(id: string, status: "success" | "error") {
  return waitFor(() =>
    expect(queryClient.getMutationCache().getAll().find((m) => m.state.variables === id)?.state.status).toBe(status),
  );
}

/** The click handler React currently holds for `element`, to invoke directly without a new event. */
function clickHandlerOf(element: HTMLElement): () => void {
  const propsKey = Object.keys(element).find((key) => key.startsWith("__reactProps"))!;
  const props = (element as unknown as Record<string, { onClick?: () => void }>)[propsKey];
  return props.onClick!;
}

type Op = "create" | "update" | "delete";
const writes = { create: mockCreate, update: mockUpdate, delete: mockDelete };
/** Each submit doubles as the retry of the same write. */
const submit = {
  create: () => {
    startCreate("Retried Template");
    click(manager(), "Create");
  },
  update: () => {
    click(row(T1.name), "Edit");
    fireEvent.change(nameInput(), { target: { value: "Renamed Task" } });
    click(manager(), "Update");
  },
  delete: () => click(askToDelete(T1.name), "Delete"),
};
const applied = {
  create: (m: HTMLElement) => within(m).findByText("Retried Template"),
  update: (m: HTMLElement) => within(m).findByText("Renamed Task"),
  delete: (m: HTMLElement) => waitFor(() => expect(within(m).queryByText(T1.name)).toBeNull()),
};
/** Served status and message as measured against the real routes, plus a dropped connection. */
const REFUSALS = [
  { op: "create", source: "a 422", status: 422, message: "Invalid template definition at workflowTemplate.gates: Invalid input: expected array, received string" },
  { op: "update", source: "a 422", status: 422, message: 'Invalid template definition at workflowTemplate.gates.0.upstreamTaskKey: Gate references unknown Task key "missing-task"' },
  { op: "delete", source: "a 403", status: 403, message: "Cannot delete default template" },
  { op: "create", source: "a network", status: undefined, message: "Failed to fetch" },
] as const;

const TASKS = [
  { key: "build", title: "Build" },
  { key: "test", title: "Test" },
  { key: "deploy", title: "Deploy" },
];
/** Authored in the editor's forms: gates, a join spec, a failure handler and a variable. */
const AUTHORED: WorkflowTemplateDefinition = {
  gates: [
    { upstreamTaskKey: "build", downstreamTaskKey: "deploy", gateType: "on_complete" },
    { upstreamTaskKey: "test", downstreamTaskKey: "deploy", gateType: "on_approve" },
  ],
  joinSpecs: { deploy: { mode: "any_of" } },
  failureHandler: { recoveryTaskTemplate: { title: "Investigate {{failedTaskTitle}} failure", description: "" } },
  variables: [{ key: "feature_name", description: "Feature name", required: false }],
};
/** The exported JSON imported back with one deliberate addition. */
const IMPORTED: WorkflowTemplateDefinition = {
  ...AUTHORED,
  variables: [{ ...AUTHORED.variables![0], default: "optional" }],
};

describe("Habitat settings → Templates", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    serve({ h1: [G1, D1, T1], h2: [T2] });
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  it.each(["editor", "viewer"])(
    "lets a %s create and edit Habitat templates and offers no Delete",
    async (role) => {
      signIn(role);
      mount("h1");
      // Nothing is asked of the server until the manager is opened.
      expect(mockList).not.toHaveBeenCalledWith("h1");
      expect(mockMe).not.toHaveBeenCalled();

      const m = await openManager();
      expect(await within(m).findByText(G1.name)).toBeTruthy(); // global templates stay listed
      expect(within(m).getByText("Global Mission Templates")).toBeTruthy();
      expect(within(m).getByText("Habitat Mission Templates")).toBeTruthy();
      expect(within(m).getByText(D1.name)).toBeTruthy();
      expect(mockList).toHaveBeenCalledWith("h1");
      expect(within(m).queryByRole("button", { name: "Delete" })).toBeNull(); // no Delete on any row

      startCreate("Editor Template");
      click(m, "Create");
      await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
      expect(mockCreate).toHaveBeenCalledWith(
        "h1",
        expect.objectContaining({ name: "Editor Template", titlePattern: "Editor Template:" }), // trimmed
      );
      await within(m).findByText("Editor Template"); // the list refreshed

      click(row(T1.name), "Edit");
      fireEvent.change(nameInput(), { target: { value: "Edited Task" } });
      click(m, "Update");
      await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1));
      expect(mockUpdate).toHaveBeenCalledWith("t1", expect.objectContaining({ name: "Edited Task" }));
      await within(m).findByText("Edited Task"); // the list refreshed

      expect(within(m).queryByRole("button", { name: "Delete" })).toBeNull();
      expect(mockDelete).not.toHaveBeenCalled();
    },
  );

  it("offers a global admin Delete on the eligible Habitat template only", async () => {
    const { m } = await openManagerAs("admin");

    expect(deleteButton(T1.name)).toBeTruthy();
    expect(within(row(G1.name)).queryByRole("button", { name: "Delete" })).toBeNull(); // global
    expect(within(row(D1.name)).queryByRole("button", { name: "Delete" })).toBeNull(); // default
    expect(within(m).getAllByRole("button", { name: "Delete" })).toHaveLength(1);
  });

  it("deletes only after confirmation, then refreshes the list", async () => {
    const { m } = await openManagerAs("admin");

    fireEvent.click(deleteButton(T1.name));
    expect(within(deletePrompt()).getByText(/"Habitat Task"/)).toBeTruthy();
    expect(mockDelete).not.toHaveBeenCalled();

    click(deletePrompt(), "Cancel");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete Template" })).toBeNull());
    expect(mockDelete).not.toHaveBeenCalled();

    const readsBefore = listReads("h1");
    click(askToDelete(T1.name), "Delete");
    await waitFor(() => expect(within(m).queryByText(T1.name)).toBeNull()); // the list refreshed
    expect(mockDelete).toHaveBeenCalledTimes(1);
    expect(mockDelete).toHaveBeenCalledWith("t1");
    expect(mockNotifySuccess).toHaveBeenCalledWith("Template deleted");
    expect(listReads("h1")).toBe(readsBefore + 1);
    expect(screen.queryByRole("dialog", { name: "Delete Template" })).toBeNull();
    expect(within(m).getByText(G1.name)).toBeTruthy();
    expect(within(m).getByText(D1.name)).toBeTruthy();
  });

  it("sends one delete when the prompt's Delete is clicked twice", async () => {
    const { m } = await openManagerAs("admin");
    const held = holdDelete("t1");

    const prompt = askToDelete(T1.name);
    // Taken before the first click, so it keeps the props React had before any confirmation.
    const confirm = clickHandlerOf(within(prompt).getByRole("button", { name: "Delete" }));
    click(prompt, "Delete");
    click(prompt, "Delete");
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1)); // the request starts after a tick

    // Confirming twice more without a render in between must not use what this handler knew.
    confirm();
    confirm();

    held.finish(); // the one request settles and the prompt closes
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete Template" })).toBeNull());
    expect(mockDelete).toHaveBeenCalledTimes(1);
  });

  it("keeps a prompt up only until its own request settles", async () => {
    serve({ h1: [G1, D1, T1, T9], h2: [T2] });
    await openManagerAs("admin");
    const held = { t1: holdDelete("t1"), t9: holdDelete("t9") };
    const settled = (id: string) =>
      waitFor(() =>
        expect(queryClient.getMutationCache().getAll().find((m) => m.state.variables === id)?.state.status).toBe("success"),
      );

    click(askToDelete(T1.name), "Delete");
    fireEvent.keyDown(document, { key: "Escape" }); // leaving a prompt does not cancel its request
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete Template" })).toBeNull());
    expect(screen.getByRole("status").textContent).toBe('Deleting "Habitat Task"…'); // so it never looks aborted

    click(askToDelete(T9.name), "Delete");
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("status").textContent).toBe('Deleting "Habitat Task", "Habitat Chore"…');

    held.t1.finish();
    await settled("t1");
    expect(within(deletePrompt()).getByText(/"Habitat Chore"/)).toBeTruthy(); // the other prompt is untouched
    expect(screen.getByRole("status").textContent).toBe('Deleting "Habitat Chore"…');

    held.t9.finish();
    await settled("t9");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete Template" })).toBeNull());
    expect(screen.queryByRole("status")).toBeNull();
    expect(mockDelete).toHaveBeenCalledTimes(2);
  });

  it("names a running delete and offers no second one for that template", async () => {
    serve({ h1: [G1, D1, T1, T9], h2: [T2] });
    await openManagerAs("admin");
    const held = holdDelete("t1");
    click(askToDelete(T1.name), "Delete");
    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() => expect(screen.getByRole("status").textContent).toBe('Deleting "Habitat Task"…'));
    expect(within(row(T1.name)).queryByRole("button", { name: "Delete" })).toBeNull();
    expect(within(row(T1.name)).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(deleteButton(T9.name)).toBeTruthy(); // other templates are not held up

    held.finish();
    await waitFor(() => expect(within(manager()).queryByText(T1.name)).toBeNull()); // the delete landed
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("keeps tracking a running delete across closing and reopening the manager", async () => {
    serve({ h1: [G1, D1, T1, T9], h2: [T2] });
    await openManagerAs("admin");
    const held = holdDelete("t1");
    confirmDelete(T1.name);
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(document, { key: "Escape" }); // the prompt is the topmost dialog; leaving it keeps the request
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete Template" })).toBeNull());

    click(manager(), "Done"); // closes the manager while its delete request is still running
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Mission Templates" })).toBeNull());
    await openManager();
    await within(manager()).findByText(T1.name); // the list still has the row until the request settles
    expect(screen.getByRole("status").textContent).toBe('Deleting "Habitat Task"…');
    // The reopened manager knows the delete is running, so the row offers no way to ask again or edit it.
    expect(within(row(T1.name)).queryByRole("button", { name: "Delete" })).toBeNull();
    expect(within(row(T1.name)).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Delete Template" })).toBeNull();
    expect(mockDelete).toHaveBeenCalledTimes(1);

    held.finish();
    await deleteSettled("t1", "success");
    await waitFor(() => expect(within(manager()).queryByText(T1.name)).toBeNull()); // the list refreshed
    expect(screen.queryByRole("status")).toBeNull();
    expect(within(manager()).queryByRole("alert")).toBeNull();
    expect(mockDelete).toHaveBeenCalledTimes(1);
  });

  it("offers neither Edit nor Delete on a row whose delete is running, until the request settles", async () => {
    serve({ h1: [G1, D1, T1, T9], h2: [T2] });
    await openManagerAs("admin");
    const held = holdDelete("t1");
    confirmDelete(T1.name);
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1));

    // An edit saved now would race the delete; other rows are not held up.
    expect(within(row(T1.name)).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(within(row(T1.name)).queryByRole("button", { name: "Delete" })).toBeNull();
    expect(within(row(T9.name)).getByRole("button", { name: "Edit" })).toBeTruthy();
    expect(deleteButton(T9.name)).toBeTruthy();

    held.refuse(new Error("Cannot delete default template"));
    await deleteSettled("t1", "error");
    expect((await within(manager()).findByRole("alert")).textContent).toBe("Cannot delete default template");
    expect(within(row(T1.name)).getByRole("button", { name: "Edit" })).toBeTruthy(); // still there, so editable again
    expect(deleteButton(T1.name)).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    expect(mockDelete).toHaveBeenCalledTimes(1);
  });

  it("renders no Templates action on a General tab that cannot open the manager", () => {
    const { queryByRole, queryByText } = render(
      <GeneralTab
        habitatId="h1"
        boardName="Habitat One"
        boardDescription=""
        onUpdate={vi.fn()}
        onClose={vi.fn()}
        onExportOpen={vi.fn()}
        onImportOpen={vi.fn()}
        onDeleteOpen={vi.fn()}
      />,
    );
    expect(queryByRole("button", { name: "Templates" })).toBeNull();
    expect(queryByText("Mission Templates")).toBeNull();
  });

  it.each(REFUSALS)(
    "shows $source refusal of a $op with the server's message and leaves the list as fetched",
    async ({ op, status, message }) => {
      const { m } = await openManagerAs("admin");
      writes[op].mockRejectedValueOnce(Object.assign(new Error(message), { status }));

      submit[op]();

      const alert = await within(m).findByRole("alert");
      expect(alert.textContent).toBe(message);
      expect(mockNotifyError).toHaveBeenCalledWith(message);
      for (const other of ["create", "update", "delete"] as const) {
        expect(writes[other]).toHaveBeenCalledTimes(other === op ? 1 : 0);
      }
      if (op !== "delete") click(m, "Cancel"); // back to the list, still as fetched
      expect(within(m).getByText(T1.name)).toBeTruthy();
      expect(within(m).getByText(D1.name)).toBeTruthy();
      expect(within(m).queryByText("Retried Template")).toBeNull(); // no optimistic add
      expect(within(m).queryByText("Renamed Task")).toBeNull(); // no optimistic edit

      // The refusal is still on screen. The same write then goes through and clears it.
      submit[op]();
      await applied[op](m);
      expect(within(m).queryByRole("alert")).toBeNull();
      expect(writes[op]).toHaveBeenCalledTimes(2);

      // A retry sent from the still-open form clears a refusal too.
      mockCreate.mockRejectedValueOnce(new Error("Refused in form"));
      submit.create();
      await within(m).findByRole("alert");
      click(m, "Create");
      await waitFor(() => expect(within(m).queryByRole("alert")).toBeNull());

      // A refusal left on screen does not outlive a close and reopen.
      mockCreate.mockRejectedValueOnce(new Error("Stale refusal"));
      submit.create();
      await within(m).findByRole("alert");
      fireEvent.keyDown(document, { key: "Escape" });
      const reopened = await openManager();
      expect(within(reopened).queryByRole("alert")).toBeNull();
      expect(within(reopened).queryByRole("button", { name: "Create" })).toBeNull(); // the unsaved form is gone
    },
  );

  it.each([
    { starts: "another create", open: (m: HTMLElement) => click(m, "+ New Mission Template") },
    { starts: "an edit", open: (m: HTMLElement) => click(row(T1.name), "Edit") },
  ])("drops a refusal when $starts is started", async ({ open }) => {
    const { m } = await openManagerAs("admin");
    mockDelete.mockRejectedValueOnce(new Error("Cannot delete default template"));
    click(askToDelete(T1.name), "Delete");
    await within(m).findByRole("alert");

    open(m);
    expect(within(m).queryByRole("alert")).toBeNull();
  });

  it("saves a full workflow template authored in the editor after a JSON export and import", async () => {
    const { m } = await openManagerAs("editor");
    startCreate("Release Pipeline");

    TASKS.forEach((task, index) => {
      fireEvent.click(screen.getByTestId("add-task-template"));
      change(`task-key-${index}`, task.key);
      change(`task-title-${index}`, task.title);
    });
    fireEvent.click(screen.getByTestId("add-workflow"));
    expect(screen.getByTestId("workflow-template-editor")).toBeTruthy();

    // Gate rows
    fireEvent.click(screen.getByTestId("add-gate"));
    change("gate-downstream-0", "deploy");
    fireEvent.click(screen.getByTestId("add-gate"));
    change("gate-upstream-1", "test");
    change("gate-type-1", "on_approve");
    change("gate-downstream-1", "deploy");
    // Join spec, failure handler and variables
    fireEvent.click(screen.getByTestId("section-join-specs"));
    change("join-mode-deploy", "any_of");
    fireEvent.click(screen.getByTestId("section-failure-handler"));
    change("fh-title", AUTHORED.failureHandler!.recoveryTaskTemplate.title);
    fireEvent.click(screen.getByTestId("section-variables"));
    fireEvent.click(screen.getByTestId("variable-add"));
    change("variable-key-0", "feature_name");
    change("variable-description-0", "Feature name");

    // Export → import → export
    fireEvent.click(screen.getByTestId("section-json"));
    fireEvent.click(screen.getByTestId("json-export"));
    expect(JSON.parse(jsonText())).toEqual(AUTHORED);
    change("json-textarea", JSON.stringify(IMPORTED));
    fireEvent.click(screen.getByTestId("json-import"));
    expect(screen.getByTestId("variable-default-0")).toHaveProperty("value", "optional"); // the form took the import
    fireEvent.click(screen.getByTestId("json-export"));
    expect(JSON.parse(jsonText())).toEqual(IMPORTED);

    click(m, "Create");
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    expect(mockCreate).toHaveBeenCalledWith(
      "h1",
      expect.objectContaining({
        name: "Release Pipeline",
        tasksTemplate: TASKS.map((task) => ({ ...task, description: "" })),
        workflowTemplate: IMPORTED,
      }),
    );
  });

  it("refreshes every template reader after create, update and delete", async () => {
    const { m } = await openManagerAs("admin");
    await waitFor(() => expect(listReads("h-other")).toBe(1));

    startCreate("Fresh Template");
    click(m, "Create");
    await waitFor(() => expect(listReads("h-other")).toBe(2));
    await within(m).findByText("Fresh Template");

    click(row("Fresh Template"), "Edit");
    fireEvent.change(nameInput(), { target: { value: "Renewed Template" } });
    click(m, "Update");
    await waitFor(() => expect(listReads("h-other")).toBe(3));
    await within(m).findByText("Renewed Template");

    click(askToDelete("Renewed Template"), "Delete");
    await waitFor(() => expect(listReads("h-other")).toBe(4));
    await waitFor(() => expect(within(m).queryByText("Renewed Template")).toBeNull());
  });

  it("closes only the topmost dialog on Escape and leaves Habitat Settings open", async () => {
    const { m } = await openManagerAs("admin");

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Mission Templates" })).toBeNull());
    expect(settings()).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    // With the delete prompt open, Escape closes the prompt only and deletes nothing.
    await openManager();
    askToDelete(T1.name);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete Template" })).toBeNull());
    expect(within(manager()).getByText(T1.name)).toBeTruthy();
    expect(mockDelete).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    click(manager(), "Done");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Mission Templates" })).toBeNull());
    expect(settings()).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    // Control: with the manager gone, Escape reaches Habitat Settings.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("starts clean for another Habitat and on reopen", async () => {
    const { m, swapTo } = await openManagerAs("admin");
    click(row(T1.name), "Edit");
    expect(within(m).getByRole("button", { name: "Update" })).toBeTruthy(); // an unsaved form for Habitat One
    click(m, "Cancel");
    mockDelete.mockRejectedValueOnce(new Error("Stale refusal"));
    click(askToDelete(T1.name), "Delete");
    await within(m).findByRole("alert");

    swapTo("h2");
    const afterSwap = manager();
    expect(await within(afterSwap).findByText(T2.name)).toBeTruthy();
    expect(mockList).toHaveBeenLastCalledWith("h2");
    expect(within(afterSwap).queryByText(T1.name)).toBeNull();
    expect(within(afterSwap).queryByText("Other Habitat Task")).toBeNull();
    expect(within(afterSwap).queryByRole("button", { name: "Update" })).toBeNull();
    expect(within(afterSwap).queryByRole("alert")).toBeNull();

    click(afterSwap, "Done");
    await openManager();
    expect(within(manager()).getByText(T2.name)).toBeTruthy();
    expect(within(manager()).queryByRole("alert")).toBeNull();
  });
});
