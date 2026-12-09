/**
 * Habitat Settings must not report success for a setting write the served
 * route discards.
 *
 * `gitWorktreeSettings` (Worktree tab) and `automationSettings.executeActions`
 * (Automation tab) are readable on a Habitat, but no served write accepts
 * either: the generic `PATCH /habitats/:id` schema omits both keys, Zod strips
 * them, and the route answers 200 with the unchanged Habitat. A mounted Save or
 * toggle used to toast success for a value the server never stored. The served
 * half of that contract is pinned by
 * `packages/api/src/test/habitatUnsupportedSettingsPatch.test.ts`; this file
 * pins the mounted half: the tabs show the saved state, say it can't be
 * changed there, mount no control for it, and send nothing.
 *
 * CROSSING, not mocked (same technique as `AutomationTab.simulate.test.tsx`):
 * the real `HabitatPage` → `HabitatSettingsDialog` → tabs, the production
 * transport and API client, and a REAL Fastify instance serving the real
 * habitat and automation routes — real Zod boundary, real auth policy, real
 * (sql.js test) database — over a real HTTP socket with a real human JWT. Only
 * the URL origin is supplied by the test.
 *
 * The @orcy/api sources load through a RUNTIME-COMPUTED dynamic import: a
 * static import would pull api sources into the ui tsc program and trip the
 * package's rootDir fence (TS6059).
 *
 * Each set / clear / toggle case still performs the write the way the old
 * control did whenever that control is mounted. On a tree where it is, the
 * case reproduces the false success from the real served response (a 200
 * whose stored value did not change, then a success toast). The structural
 * pins after the combined expectation keep the conditional from ever hiding a
 * reintroduced control: the control is clicked when present and then pinned
 * absent.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { toast as sonnerToast } from "sonner";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GlassToaster } from "../../ui/Toast.js";
import { HabitatPage } from "../HabitatPage.js";
import { SessionStateProvider } from "../../../lib/sessionState.js";

// Keep HabitatPage, HabitatSettingsDialog, GeneralTab, AutomationTab,
// WorktreeTab, the api client + transport, Dialog, Button, GlassToaster and
// SessionStateProvider real; mock only unrelated sibling panels/tabs.
vi.mock("../../../hooks/useSSE.js", () => ({ useSSE: () => {} }));
vi.mock("../../../hooks/useSSENotifications.js", () => ({ useSSENotifications: () => {} }));
vi.mock("../../../hooks/usePresence.js", () => ({ usePresence: () => {} }));
vi.mock("../../../hooks/useMediaQuery.js", () => ({ useIsMobile: () => false }));
vi.mock("../../layout/DrawerBridgeContext.js", () => ({
  useRegisterDrawerBridge: () => () => () => undefined,
}));

vi.mock("../Habitat.js", () => ({ Habitat: () => null }));
vi.mock("../AgentPanel.js", () => ({ AgentPanel: () => null }));
vi.mock("../FilterBar.js", () => ({ FilterBar: () => null }));
vi.mock("../StatsModal.js", () => ({ StatsModal: () => null }));
vi.mock("../ColumnSettingsDialog.js", () => ({ ColumnSettingsDialog: () => null }));
vi.mock("../CreateColumnDialog.js", () => ({ CreateColumnDialog: () => null }));
vi.mock("../CreateTaskForm.js", () => ({ CreateTaskForm: () => null }));
vi.mock("../CreateMissionForm.js", () => ({ CreateMissionForm: () => null }));
vi.mock("../DependencyGraphModal.js", () => ({ DependencyGraphModal: () => null }));
vi.mock("../HabitatPulsePanel.js", () => ({ HabitatPulsePanel: () => null }));
vi.mock("../InsightsPanel.js", () => ({ InsightsPanel: () => null }));
vi.mock("../SkillPanel.js", () => ({ SkillPanel: () => null }));
vi.mock("../HealthScoreWidget.js", () => ({ HealthScoreWidget: () => null }));
vi.mock("../SprintSelector.js", () => ({ SprintSelector: () => null }));
vi.mock("../SprintPlanningPanel.js", () => ({ SprintPlanningPanel: () => null }));
vi.mock("../IntakeReviewPanel.js", () => ({ IntakeReviewPanel: () => null }));
vi.mock("../TaskTableView.js", () => ({ TaskTableView: () => null }));
vi.mock("../MobileNav.js", () => ({ MobileNav: () => null }));
vi.mock("../HabitatPresence.js", () => ({ HabitatPresence: () => null }));
vi.mock("../BulkActionBar.js", () => ({ BulkActionBar: () => null }));
vi.mock("../../ui/HelpDrawer.js", () => ({ HelpDrawer: () => null }));
vi.mock("../../ui/HelpContent.js", () => ({ HelpContent: () => null }));
vi.mock("../ExportHabitatDialog.js", () => ({ ExportHabitatDialog: () => null }));
vi.mock("../ImportHabitatManifestDialog.js", () => ({ ImportHabitatManifestDialog: () => null }));

vi.mock("./NotificationsTab.js", () => ({ NotificationsTab: () => null }));
vi.mock("./ChatIntegrationsTab.js", () => ({ ChatIntegrationsTab: () => null }));
vi.mock("./RetryPolicyTab.js", () => ({ RetryPolicyTab: () => null }));
vi.mock("./AnomalyDetectionTab.js", () => ({ AnomalyDetectionTab: () => null }));
vi.mock("./AutoAssignTab.js", () => ({ AutoAssignTab: () => null }));
vi.mock("./PrioritizationTab.js", () => ({ PrioritizationTab: () => null }));
vi.mock("./ScheduledTasksTab.js", () => ({ ScheduledTasksTab: () => null }));
vi.mock("./ReviewRulesTab.js", () => ({ ReviewRulesTab: () => null }));
vi.mock("./IntegrationsTab.js", () => ({ IntegrationsTab: () => null }));
vi.mock("./RepositoryTab.js", () => ({ RepositoryTab: () => null }));
vi.mock("./PluginsTab.js", () => ({ PluginsTab: () => null }));
vi.mock("./LearningLoopTab.js", () => ({ LearningLoopTab: () => null }));
vi.mock("./TriageSettingsTab.js", () => ({ TriageSettingsTab: () => null }));
vi.mock("./RoadmapSettingsTab.js", () => ({ RoadmapSettingsTab: () => null }));

const HUMAN_ID = "unsupported-settings-human";

/** The workspace root — the directory that owns pnpm-workspace.yaml. */
function findWorkspaceRoot(start: string): string {
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error("workspace root not found");
    dir = parent;
  }
}

const WORKSPACE_ROOT = findWorkspaceRoot(dirname(fileURLToPath(import.meta.url)));
const API_SRC = join(WORKSPACE_ROOT, "packages", "api", "src");
const requireFromApi = createRequire(join(WORKSPACE_ROOT, "packages", "api", "package.json"));

const apiModule = async <T = any>(rel: string): Promise<T> =>
  (await import(/* @vite-ignore */ pathToFileURL(join(API_SRC, rel)).href)) as T;

type FastifyInstance = any;

let app: FastifyInstance;
let closeDb: () => void;
let initTestDb: () => Promise<unknown>;
let habitatRepo: any;
let ruleRepo: any;
let jwt: any;
let baseUrl = "";
let signingKey = "";
const previousJwtSecret = process.env.JWT_SECRET;

/** Every request the production transport put on the wire, with the served status. */
interface WireRequest {
  method: string;
  path: string;
  body: unknown;
  status: number;
}
const wire: WireRequest[] = [];
let inFlight = 0;

const originalFetch = globalThis.fetch;

beforeAll(async () => {
  signingKey = randomBytes(32).toString("hex");
  process.env.JWT_SECRET = signingKey;

  const Fastify = requireFromApi("fastify");
  const { validatorCompiler, serializerCompiler } = requireFromApi("fastify-type-provider-zod");
  jwt = requireFromApi("jsonwebtoken");

  const { setJwtSecret } = await apiModule("middleware/jwt-verification.ts");
  setJwtSecret(signingKey);
  const { registerErrorHandler } = await apiModule("errors/plugin.ts");
  const { habitatRoutes } = await apiModule("routes/habitats.ts");
  const { automationRoutes } = await apiModule("routes/automationRules.ts");
  const db = await apiModule("db/index.ts");
  initTestDb = db.initTestDb;
  closeDb = db.closeDb;
  habitatRepo = await apiModule("repositories/habitat.ts");
  ruleRepo = await apiModule("repositories/automationRule.ts");

  app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await registerErrorHandler(app);
  await app.register(habitatRoutes, { prefix: "/api" });
  await app.register(automationRoutes, { prefix: "/api" });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  // The browser's base URL is the only thing the test supplies: the request
  // body, headers and auth token all come from the production transport.
  globalThis.fetch = (async (input: any, init: any) => {
    const url = new URL(typeof input === "string" ? input : input.url, baseUrl);
    const entry: WireRequest = {
      method: init?.method ?? "GET",
      path: url.pathname,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      status: 0,
    };
    wire.push(entry);
    inFlight += 1;
    try {
      const response = await originalFetch(url, init);
      entry.status = response.status;
      return response;
    } finally {
      inFlight -= 1;
    }
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await app?.close();
  closeDb?.();
  if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousJwtSecret;
});

beforeEach(async () => {
  await initTestDb();
  wire.length = 0;
  localStorage.clear();
  localStorage.setItem(
    "orcy_token",
    jwt.sign({ sub: HUMAN_ID, username: HUMAN_ID, role: "admin" }, signingKey, {
      issuer: "orcy",
    }),
  );
});

afterEach(() => {
  cleanup();
  sonnerToast.dismiss();
});

const SAVED_WORKTREE = { repoPath: "/srv/orcy/repo", branchPrefix: "orcy/", autoCleanup: true };

/** A personal habitat (no team) — any authenticated human may access it — with pre-existing stored settings. */
function seedHabitat(
  stored: { gitWorktreeSettings?: object | null; automationSettings?: object | null } = {},
): string {
  const habitat = habitatRepo.createHabitat({ name: "Original Habitat" });
  habitatRepo.updateHabitat(habitat.id, { description: "Original description", ...stored });
  return habitat.id;
}

const storedHabitat = (habitatId: string) => habitatRepo.getHabitatById(habitatId);
const patches = () => wire.filter((request) => request.method === "PATCH");
const toastTitles = () =>
  [...document.querySelectorAll("[data-sonner-toast] [data-title]")].map(
    (node) => node.textContent,
  );

/** Let served round trips and their continuations (toast, refetch) land before reading. */
async function settle() {
  for (let quiet = 0; quiet < 5; quiet++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    if (inFlight > 0) quiet = -1;
  }
}

async function openSettings(habitatId: string, tab: "General" | "Worktree" | "Automation") {
  render(
    <MemoryRouter initialEntries={[`/habitats/${habitatId}`]}>
      <SessionStateProvider>
        <GlassToaster />
        <Routes>
          <Route path="/habitats/:habitatId" element={<HabitatPage />} />
        </Routes>
      </SessionStateProvider>
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByTitle("Habitat settings"));
  fireEvent.click(screen.getByRole("button", { name: tab }));
}

const input = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const executionSwitch = () =>
  screen.queryByRole("switch", { name: "Toggle automation action execution" });
const executionNotice = () => screen.getByTestId("automation-execution-unavailable").textContent;
// Scoped to the Habitat: the executor also has a global env layer the UI cannot see.
const EXECUTION_ON = "Action execution is on for this Habitat. It can’t be changed from this screen.";
const EXECUTION_OFF =
  "Action execution is off for this Habitat — rules will match but not fire actions. It can’t be changed from this screen.";

describe("mounted Habitat Settings for writes the served route discards", () => {
  it("Worktree set: writes nothing and reports nothing while no worktree settings are saved", async () => {
    const habitatId = seedHabitat();
    await openSettings(habitatId, "Worktree");

    // The write the old Save control performed, on a tree that still mounts it.
    const repoPath = screen.queryByLabelText("Repository Path");
    if (repoPath) fireEvent.change(repoPath, { target: { value: "/tmp/orcy-repo" } });
    const save = screen.queryByRole("button", { name: "Save Worktree Settings" });
    if (save) {
      save.click();
      await waitFor(() => expect(patches().at(-1)?.status).toBe(200));
    }
    await settle();

    // Fails on a tree that still mounts the control: the served 200, the
    // "Worktree settings saved" toast, and the still-unsaved value.
    expect({
      writes: patches(),
      toasts: toastTitles(),
      stored: storedHabitat(habitatId).gitWorktreeSettings,
    }).toEqual({ writes: [], toasts: [], stored: null });

    expect(screen.queryByRole("button", { name: "Save Worktree Settings" })).toBeNull();
    expect(screen.queryByLabelText("Repository Path")).toBeNull();
    expect(screen.getByText("No worktree settings are saved for this Habitat.")).toBeTruthy();
    expect(screen.getByTestId("worktree-settings-unavailable").textContent).toContain(
      "can’t be changed from this screen",
    );

    // Reload: a fresh page read still shows nothing saved.
    cleanup();
    await openSettings(habitatId, "Worktree");
    expect(screen.getByText("No worktree settings are saved for this Habitat.")).toBeTruthy();
    expect(storedHabitat(habitatId).gitWorktreeSettings).toBeNull();
  });

  it("Worktree clear: writes nothing, reports nothing, and keeps the saved settings", async () => {
    const habitatId = seedHabitat({ gitWorktreeSettings: SAVED_WORKTREE });
    await openSettings(habitatId, "Worktree");

    fireEvent.change(input("Repository Path"), { target: { value: "" } });
    const save = screen.queryByRole("button", { name: "Save Worktree Settings" });
    if (save) {
      save.click();
      await waitFor(() => expect(patches().at(-1)?.status).toBe(200));
    }
    await settle();

    expect({
      writes: patches(),
      toasts: toastTitles(),
      stored: storedHabitat(habitatId).gitWorktreeSettings,
    }).toEqual({ writes: [], toasts: [], stored: SAVED_WORKTREE });

    expect(screen.queryByRole("button", { name: "Save Worktree Settings" })).toBeNull();
    expect(input("Repository Path")).toHaveProperty("readOnly", true);
    expect(input("Repository Path").value).toBe("/srv/orcy/repo");
    expect(input("Branch Prefix")).toHaveProperty("readOnly", true);
    expect(input("Branch Prefix").value).toBe("orcy/");
    expect(screen.getByText("Auto Cleanup: On")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByTestId("worktree-settings-unavailable").textContent).toContain(
      "can’t be changed from this screen",
    );

    // Reload: a fresh page read shows the saved settings.
    cleanup();
    await openSettings(habitatId, "Worktree");
    expect(input("Repository Path").value).toBe("/srv/orcy/repo");
    expect(input("Branch Prefix").value).toBe("orcy/");
  });

  // `autoCleanup` has no reader in the API or the daemon, so the tab states
  // the stored value and nothing about what it does.
  it.each([
    { stored: "true", settings: SAVED_WORKTREE, shown: "On" },
    { stored: "false", settings: { ...SAVED_WORKTREE, autoCleanup: false }, shown: "Off" },
    {
      stored: "omitted",
      settings: { repoPath: SAVED_WORKTREE.repoPath, branchPrefix: SAVED_WORKTREE.branchPrefix },
      shown: "Not set",
    },
  ])(
    "shows a saved autoCleanup of $stored exactly as stored and promises nothing for it",
    async ({ settings, shown }) => {
      const habitatId = seedHabitat({ gitWorktreeSettings: settings });
      await openSettings(habitatId, "Worktree");

      expect(screen.getByText(`Auto Cleanup: ${shown}`)).toBeTruthy();
      expect(screen.getByText("Saved preference only. Nothing in orcy reads it.")).toBeTruthy();
      expect(patches()).toEqual([]);
    },
  );

  it("Automation execution off: writes nothing and reports nothing while the saved state is enabled", async () => {
    // No stored automationSettings: action execution is enabled by default.
    const habitatId = seedHabitat();
    await openSettings(habitatId, "Automation");

    // The write the old toggle performed, on a tree that still mounts it.
    const toggle = executionSwitch();
    if (toggle) {
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      fireEvent.click(toggle);
      await waitFor(() => expect(patches().at(-1)?.status).toBe(200));
    }
    await settle();

    // Fails on a tree that still mounts the control: the served 200, the
    // "Automation execution disabled" toast, and the still-enabled state.
    expect({
      writes: patches(),
      toasts: toastTitles(),
      stored: storedHabitat(habitatId).automationSettings,
    }).toEqual({ writes: [], toasts: [], stored: null });

    expect(executionSwitch()).toBeNull();
    expect(executionNotice()).toBe(EXECUTION_ON);

    // Reload: a fresh page read still shows execution on.
    cleanup();
    await openSettings(habitatId, "Automation");
    expect(executionNotice()).toBe(EXECUTION_ON);
  });

  it("Automation execution on: writes nothing and reports nothing while the saved state is disabled", async () => {
    const habitatId = seedHabitat({ automationSettings: { executeActions: false } });
    await openSettings(habitatId, "Automation");

    const toggle = executionSwitch();
    if (toggle) {
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      fireEvent.click(toggle);
      await waitFor(() => expect(patches().at(-1)?.status).toBe(200));
    }
    await settle();

    // Fails on a tree that still mounts the control: the served 200, the
    // "Automation execution enabled" toast, and the still-disabled state.
    expect({
      writes: patches(),
      toasts: toastTitles(),
      stored: storedHabitat(habitatId).automationSettings,
    }).toEqual({ writes: [], toasts: [], stored: { executeActions: false } });

    expect(executionSwitch()).toBeNull();
    expect(executionNotice()).toBe(EXECUTION_OFF);

    // Reload: a fresh page read still shows execution off.
    cleanup();
    await openSettings(habitatId, "Automation");
    expect(executionNotice()).toBe(EXECUTION_OFF);
  });

  it("still saves the fields the route accepts and leaves the two it drops untouched", async () => {
    const habitatId = seedHabitat({
      gitWorktreeSettings: SAVED_WORKTREE,
      automationSettings: { executeActions: false },
    });
    await openSettings(habitatId, "General");

    fireEvent.change(screen.getByDisplayValue("Original Habitat"), {
      target: { value: "Renamed Habitat" },
    });
    fireEvent.change(screen.getByDisplayValue("Original description"), {
      target: { value: "Renamed description" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    expect(patches()).toEqual([
      {
        method: "PATCH",
        path: `/api/habitats/${habitatId}`,
        body: { name: "Renamed Habitat", description: "Renamed description" },
        status: 200,
      },
    ]);
    expect(storedHabitat(habitatId)).toMatchObject({
      name: "Renamed Habitat",
      description: "Renamed description",
      gitWorktreeSettings: SAVED_WORKTREE,
      automationSettings: { executeActions: false },
    });
    await screen.findByText("Renamed Habitat");
  });

  it("still creates, disables, re-enables and simulates automation rules", async () => {
    const habitatId = seedHabitat({ automationSettings: { executeActions: false } });
    await openSettings(habitatId, "Automation");

    fireEvent.change(await screen.findByPlaceholderText("Rule name"), {
      target: { value: "Notify on rejection" },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.change(screen.getByPlaceholderText(/"type":"notify"/), {
      target: { value: '[{"type":"create_signal","content":"synthetic pulse"}]' },
    });
    fireEvent.click(screen.getByTestId("save-rule-btn"));
    await screen.findByText("Notify on rejection");
    const ruleId = ruleRepo.listAutomationRulesByHabitat(habitatId)[0].id;

    fireEvent.click(screen.getByRole("button", { name: "Disable" }));
    const enable = await screen.findByRole("button", { name: "Enable" });
    expect(ruleRepo.listAutomationRulesByHabitat(habitatId)[0].enabled).toBe(false);

    fireEvent.click(enable);
    await waitFor(() =>
      expect(ruleRepo.listAutomationRulesByHabitat(habitatId)[0].enabled).toBe(true),
    );

    fireEvent.click(screen.getByTitle("Simulate"));
    const simulation = await screen.findByTestId("automation-simulation-result");
    expect(simulation.textContent).toContain('"ruleName": "Notify on rejection"');

    const ruleWrites = wire.filter((request) =>
      request.path.startsWith("/api/automation-rules/"),
    );
    expect(ruleWrites.map((request) => [request.method, request.path, request.body])).toEqual([
      ["POST", `/api/automation-rules/${ruleId}/disable`, undefined],
      ["POST", `/api/automation-rules/${ruleId}/enable`, undefined],
      ["POST", `/api/automation-rules/${ruleId}/simulate`, {}],
    ]);
    expect(ruleWrites.every((request) => request.status === 200)).toBe(true);
    expect(storedHabitat(habitatId).automationSettings).toEqual({ executeActions: false });
    expect(patches()).toEqual([]);
  });
});
