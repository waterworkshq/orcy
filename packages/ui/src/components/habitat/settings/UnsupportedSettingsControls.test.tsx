/**
 * Habitat Settings must not report success for a setting write the served
 * route discards.
 *
 * `gitWorktreeSettings` (Worktree tab) and `automationSettings` (Automation
 * tab) are readable on a Habitat, but the generic `PATCH /habitats/:id` schema
 * omits both keys: Zod strips them and the route answers 200 with the
 * unchanged Habitat. A mounted Save or toggle therefore toasted success for a
 * value the server never stored. Both tabs now show the saved state and mount
 * no control for it.
 *
 * The real dialog runs over the production transport; `fetch` is answered by a
 * control of the served contract that the real route proves in
 * `packages/api/src/test/habitatUnsupportedSettingsPatch.test.ts`: both keys
 * are dropped, other keys persist, and the request answers 200 with the stored
 * Habitat. Each case still performs the old control's write wherever that
 * control is mounted, so a tree that mounts it reproduces the false success.
 */
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { toast as sonnerToast } from "sonner";
import { api } from "../../../api/index.js";
import { SessionStateProvider } from "../../../lib/sessionState.js";
import { GlassToaster } from "../../ui/Toast.js";
import { HabitatSettingsDialog } from "../HabitatSettingsDialog.js";
import type { PublicHabitat } from "../../../types/index.js";

// Keep the dialog, GeneralTab, AutomationTab and WorktreeTab real; the sibling
// tabs are not under test and only add requests.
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

const SAVED_WORKTREE = { repoPath: "/srv/orcy/repo", branchPrefix: "orcy/", autoCleanup: true };
// Scoped to the Habitat: the executor also has a global env layer the UI cannot see.
const EXECUTION_ON =
  "Action execution is on for this Habitat. It can’t be changed from this screen.";
const EXECUTION_OFF =
  "Action execution is off for this Habitat — rules will match but not fire actions. It can’t be changed from this screen.";

let stored: Record<string, unknown>;
const patches: Array<Record<string, unknown>> = [];
let inFlight = 0;

/** The served `PATCH /habitats/:id` contract: both keys dropped, other keys persisted, 200 with the stored Habitat. */
function serveHabitat(settings: { gitWorktreeSettings?: object | null; automationSettings?: object | null }) {
  stored = {
    id: "h1",
    name: "Original Habitat",
    description: "Original description",
    gitWorktreeSettings: null,
    automationSettings: null,
    ...settings,
  };
  patches.length = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.endsWith("/automation-rules")) return json([]);
    if (url !== "/api/habitats/h1") throw new Error(`Unexpected request ${init?.method ?? "GET"} ${url}`);
    if (init?.method !== "PATCH") return json({ habitat: stored, columns: [], missions: [] });
    inFlight += 1;
    try {
      const { gitWorktreeSettings, automationSettings, ...accepted } = JSON.parse(String(init.body));
      patches.push({ gitWorktreeSettings, automationSettings });
      stored = { ...stored, ...accepted };
      return json({ habitat: stored });
    } finally {
      inFlight -= 1;
    }
  });
}

afterEach(() => {
  cleanup();
  sonnerToast.dismiss();
  vi.restoreAllMocks();
});

function mountSettings() {
  function Fixture() {
    const [habitat, setHabitat] = useState<PublicHabitat | null>(null);
    return (
      <>
        <button onClick={async () => setHabitat((await api.habitats.get("h1")).habitat)}>
          Open Habitat Settings
        </button>
        {habitat && (
          <HabitatSettingsDialog
            habitat={habitat}
            open
            onClose={() => setHabitat(null)}
            onUpdate={() => setHabitat(null)}
            onDelete={() => {}}
          />
        )}
      </>
    );
  }
  render(
    <MemoryRouter>
      <SessionStateProvider>
        <GlassToaster />
        <Fixture />
      </SessionStateProvider>
    </MemoryRouter>,
  );
}

async function openSettings(tab: "Worktree" | "Automation") {
  mountSettings();
  fireEvent.click(screen.getByRole("button", { name: "Open Habitat Settings" }));
  fireEvent.click(await screen.findByRole("button", { name: tab }));
}

const toastTitles = () =>
  [...document.querySelectorAll("[data-sonner-toast] [data-title]")].map((node) => node.textContent);
const input = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const executionSwitch = () =>
  screen.queryByRole("switch", { name: "Toggle automation action execution" });
const executionNotice = () => screen.getByTestId("automation-execution-unavailable").textContent;

/** Let an answered write and its continuation (toast, dialog update) land before reading. */
async function settle() {
  for (let quiet = 0; quiet < 5; quiet++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    if (inFlight > 0) quiet = -1;
  }
}

// The old controls' writes, performed only where the control is still mounted.
async function saveWorktree(repoPath: string) {
  const save = screen.queryByRole("button", { name: "Save Worktree Settings" });
  if (!save) return;
  fireEvent.change(input("Repository Path"), { target: { value: repoPath } });
  save.click();
  await settle();
}
async function toggleExecution() {
  const toggle = executionSwitch();
  if (!toggle) return;
  fireEvent.click(toggle);
  await settle();
}

interface DiscardedWrite {
  name: string;
  tab: "Worktree" | "Automation";
  stored: { gitWorktreeSettings?: object | null; automationSettings?: object | null };
  key: "gitWorktreeSettings" | "automationSettings";
  /** Stored before the request — and still there afterwards. */
  saved: unknown;
  write: () => Promise<void>;
  shows: () => void;
}

const DISCARDED_WRITES: DiscardedWrite[] = [
  {
    name: "Worktree set",
    tab: "Worktree",
    stored: {},
    key: "gitWorktreeSettings",
    saved: null,
    write: () => saveWorktree("/tmp/orcy-repo"),
    shows: () => {
      expect(screen.queryByLabelText("Repository Path")).toBeNull();
      expect(screen.getByText("No worktree settings are saved for this Habitat.")).toBeTruthy();
      expect(screen.getByTestId("worktree-settings-unavailable").textContent).toContain(
        "can’t be changed from this screen",
      );
    },
  },
  {
    name: "Worktree clear",
    tab: "Worktree",
    stored: { gitWorktreeSettings: SAVED_WORKTREE },
    key: "gitWorktreeSettings",
    saved: SAVED_WORKTREE,
    write: () => saveWorktree(""),
    shows: () => {
      expect(input("Repository Path")).toHaveProperty("readOnly", true);
      expect(input("Repository Path").value).toBe("/srv/orcy/repo");
      expect(input("Branch Prefix").value).toBe("orcy/");
    },
  },
  {
    name: "Automation execution off",
    tab: "Automation",
    stored: {},
    key: "automationSettings",
    saved: null,
    write: toggleExecution,
    shows: () => expect(executionNotice()).toBe(EXECUTION_ON),
  },
  {
    name: "Automation execution on",
    tab: "Automation",
    stored: { automationSettings: { executeActions: false } },
    key: "automationSettings",
    saved: { executeActions: false },
    write: toggleExecution,
    shows: () => expect(executionNotice()).toBe(EXECUTION_OFF),
  },
];

describe("mounted Habitat Settings for writes the served route discards", () => {
  it.each(DISCARDED_WRITES)(
    "$name: writes nothing, reports nothing, and shows the saved state",
    async ({ tab, stored: settings, key, saved, write, shows }) => {
      serveHabitat(settings);
      await openSettings(tab);

      await write();

      // Fails on a tree that still mounts the control: the answered write, the
      // success toast, and the unchanged stored value.
      expect({
        writes: patches,
        toasts: toastTitles(),
        stored: stored[key],
      }).toEqual({ writes: [], toasts: [], stored: saved });

      expect(screen.queryByRole("button", { name: "Save Worktree Settings" })).toBeNull();
      expect(executionSwitch()).toBeNull();
      shows();

      // Reload: a fresh Habitat read shows the same saved state.
      cleanup();
      await openSettings(tab);
      shows();
    },
  );

  // `autoCleanup` has no reader in the API or the daemon, so the tab states
  // the stored value and nothing about what it does.
  it.each([
    { stored: "true", settings: SAVED_WORKTREE, shown: "On" },
    { stored: "false", settings: { ...SAVED_WORKTREE, autoCleanup: false }, shown: "Off" },
    {
      stored: "omitted",
      settings: { repoPath: "/srv/orcy/repo", branchPrefix: "orcy/" },
      shown: "Not set",
    },
  ])(
    "shows a saved autoCleanup of $stored as stored and promises nothing for it",
    async ({ settings, shown }) => {
      serveHabitat({ gitWorktreeSettings: settings });
      await openSettings("Worktree");

      expect(screen.getByText(`Auto Cleanup: ${shown}`)).toBeTruthy();
      expect(screen.getByText("Saved preference only. Nothing in orcy reads it.")).toBeTruthy();
    },
  );
});
