import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { toast as sonnerToast } from "sonner";
import { HabitatPage } from "../HabitatPage.js";
import { SessionStateProvider, useAccountSession } from "../../../lib/sessionState.js";
import type { PublicHabitat } from "../../../types/index.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

// Keep HabitatPage, HabitatSettingsDialog, GeneralTab, WorktreeTab,
// useHabitatSettingsSaver, api.habitats, transport, Dialog, Button, ToggleSwitch,
// and SessionStateProvider real; mock only unrelated sibling panels/tabs.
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

function makeHabitat(overrides: Partial<PublicHabitat> = {}): PublicHabitat {
  return {
    id: "h1",
    name: "Original Habitat",
    description: "Original description",
    columns: [],
    teamId: null,
    retrySettings: null,
    anomalySettings: null,
    autoAssignSettings: null,
    prioritizationSettings: null,
    remoteGovernanceSettings: null,
    automationSettings: null,
    codeReviewSettings: null,
    ciCdSettings: null,
    gitWorktreeSettings: null,
    wikiSettings: null,
    triageSettings: null,
    releaseSettings: null,
    roadmapSettings: null,
    lifecycleSettings: null,
    eventRetentionDays: null,
    createdAt: "2024-01-01",
    updatedAt: "2024-01-01",
    ...overrides,
  };
}

function NavigationControls() {
  const navigate = useNavigate();
  const session = useAccountSession();
  return (
    <>
      <button type="button" onClick={() => navigate("/habitats/h1")}>
        Switch to H1
      </button>
      <button type="button" onClick={() => navigate("/habitats/h2")}>
        Switch to H2
      </button>
      <button
        type="button"
        onClick={() => {
          session.logout();
          session.completeAuthentication(session.beginAuthentication(), "bob-token");
        }}
      >
        Sign in as Bob
      </button>
    </>
  );
}

function renderHabitatPage(initialPath = "/habitats/h1") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <SessionStateProvider>
        <NavigationControls />
        <Routes>
          <Route path="/habitats/:habitatId" element={<HabitatPage />} />
        </Routes>
      </SessionStateProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("orcy_token", "alice-token");
});

afterEach(() => {
  sonnerToast.dismiss();
  cleanup();
  vi.restoreAllMocks();
});

describe("General Habitat settings cross-tab persistence via HabitatPage", () => {
  it("preserves failed General draft across a successful other-tab save, refreshes Habitat data, and retries with retained values", async () => {
    const habitats: Record<string, PublicHabitat> = {
      h1: makeHabitat({ id: "h1", name: "Original Habitat", description: "Original description" }),
    };
    const patchBodies: Array<Record<string, unknown>> = [];
    let getCount = 0;
    let failFirstGeneralPatch = true;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/automation-rules")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/habitats/h1" && (!init?.method || init.method === "GET")) {
        getCount += 1;
        return new Response(
          JSON.stringify({ habitat: habitats.h1, columns: [], missions: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/habitats/h1" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patchBodies.push(body);
        if ("name" in body && failFirstGeneralPatch) {
          failFirstGeneralPatch = false;
          return new Response(JSON.stringify({ error: "Database write failed" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        habitats.h1 = {
          ...habitats.h1,
          ...body,
        } as PublicHabitat;
        return new Response(JSON.stringify({ habitat: habitats.h1 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected request ${init?.method ?? "GET"} ${url}`);
    });

    renderHabitatPage();

    await screen.findByText("Original Habitat");
    const initialGets = getCount;

    fireEvent.click(screen.getByTitle("Habitat settings"));
    expect(screen.getByRole("dialog")).toBeTruthy();

    fireEvent.change(screen.getByDisplayValue("Original Habitat"), {
      target: { value: "  Retained Name  " },
    });
    fireEvent.change(screen.getByDisplayValue("Original description"), {
      target: { value: "  Retained Description  " },
    });

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Database write failed");
    });

    // Switch to another tab (Worktree) and save successfully.
    fireEvent.click(screen.getByRole("button", { name: "Worktree" }));
    fireEvent.change(screen.getByLabelText("Repository Path"), {
      target: { value: "/tmp/orcy-repo" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Worktree Settings" }));

    await waitFor(() => {
      expect(patchBodies).toHaveLength(2);
    });
    // Habitat query invalidated/refreshed by HabitatPage.onUpdate while dialog remains open.
    await waitFor(() => {
      expect(getCount).toBeGreaterThan(initialGets);
    });
    expect(screen.getByRole("dialog")).toBeTruthy();

    // Return to General tab: failed draft and error/retry affordance must still be present.
    fireEvent.click(screen.getByRole("button", { name: "General" }));
    expect(
      (
        screen.getByDisplayValue("  Retained Name  ", {
          normalizer: (text) => text,
        }) as HTMLInputElement
      ).value,
    ).toBe("  Retained Name  ");
    expect(
      (
        screen.getByDisplayValue("  Retained Description  ", {
          normalizer: (text) => text,
        }) as HTMLTextAreaElement
      ).value,
    ).toBe("  Retained Description  ");
    expect(screen.getByRole("alert").textContent).toContain("Database write failed");

    // Retry General with exact retained values -> persists and closes dialog.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    expect(patchBodies).toEqual([
      { name: "Retained Name", description: "Retained Description" },
      {
        gitWorktreeSettings: {
          repoPath: "/tmp/orcy-repo",
          branchPrefix: "orcy/",
          autoCleanup: true,
        },
      },
      { name: "Retained Name", description: "Retained Description" },
    ]);

    // HabitatPage displays refreshed Habitat name; reopening shows both persisted updates.
    await screen.findByText("Retained Name");
    fireEvent.click(screen.getByTitle("Habitat settings"));
    expect(screen.getByDisplayValue("Retained Name")).toBeTruthy();
    expect(screen.getByDisplayValue("Retained Description")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Worktree" }));
    expect((screen.getByLabelText("Repository Path") as HTMLInputElement).value).toBe(
      "/tmp/orcy-repo",
    );
  });

  it("closes the dialog on other-tab save success when no failed General draft exists", async () => {
    let serverHabitat = makeHabitat({ id: "h1" });
    let getCount = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/automation-rules")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/habitats/h1" && (!init?.method || init.method === "GET")) {
        getCount += 1;
        return new Response(
          JSON.stringify({ habitat: serverHabitat, columns: [], missions: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/habitats/h1" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Partial<PublicHabitat>;
        serverHabitat = { ...serverHabitat, ...body };
        return new Response(JSON.stringify({ habitat: serverHabitat }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected request ${init?.method ?? "GET"} ${url}`);
    });

    renderHabitatPage();
    await screen.findByText("Original Habitat");
    const initialGets = getCount;

    fireEvent.click(screen.getByTitle("Habitat settings"));
    fireEvent.click(screen.getByRole("button", { name: "Worktree" }));
    fireEvent.change(screen.getByLabelText("Repository Path"), {
      target: { value: "/tmp/control-repo" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Worktree Settings" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await waitFor(() => {
      expect(getCount).toBeGreaterThan(initialGets);
    });

    fireEvent.click(screen.getByTitle("Habitat settings"));
    fireEvent.click(screen.getByRole("button", { name: "Worktree" }));
    expect((screen.getByLabelText("Repository Path") as HTMLInputElement).value).toBe(
      "/tmp/control-repo",
    );
  });

  it.each(["cancel", "escape"] as const)(
    "discards failed General draft on deliberate %s after an other-tab save",
    async (dismissKind) => {
      let serverHabitat = makeHabitat({ id: "h1" });

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/automation-rules")) {
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url === "/api/habitats/h1" && (!init?.method || init.method === "GET")) {
          return new Response(
            JSON.stringify({ habitat: serverHabitat, columns: [], missions: [] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url === "/api/habitats/h1" && init?.method === "PATCH") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          if ("name" in body) {
            return new Response(JSON.stringify({ error: "Save rejected" }), {
              status: 400,
              headers: { "Content-Type": "application/json" },
            });
          }
          serverHabitat = { ...serverHabitat, ...(body as Partial<PublicHabitat>) };
          return new Response(JSON.stringify({ habitat: serverHabitat }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        throw new Error(`Unexpected request ${init?.method ?? "GET"} ${url}`);
      });

      renderHabitatPage();
      await screen.findByText("Original Habitat");

      fireEvent.click(screen.getByTitle("Habitat settings"));
      fireEvent.change(screen.getByDisplayValue("Original Habitat"), {
        target: { value: "Abandoned Draft" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain("Save rejected");
      });

      fireEvent.click(screen.getByRole("button", { name: "Worktree" }));
      fireEvent.change(screen.getByLabelText("Repository Path"), {
        target: { value: "/tmp/kept-worktree" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save Worktree Settings" }));
      await waitFor(() => {
        expect(serverHabitat.gitWorktreeSettings?.repoPath).toBe("/tmp/kept-worktree");
      });
      expect(screen.getByRole("dialog")).toBeTruthy();

      if (dismissKind === "cancel") {
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      } else {
        fireEvent.keyDown(document, { key: "Escape" });
      }
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).toBeNull();
      });

      fireEvent.click(screen.getByTitle("Habitat settings"));
      expect(screen.getByDisplayValue("Original Habitat")).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Worktree" }));
      expect((screen.getByLabelText("Repository Path") as HTMLInputElement).value).toBe(
        "/tmp/kept-worktree",
      );
    },
  );

  it("discards scoped General draft state when changing Habitat or switching account", async () => {
    const habitats: Record<string, PublicHabitat> = {
      h1: makeHabitat({ id: "h1", name: "Habitat One", description: "Desc One" }),
      h2: makeHabitat({ id: "h2", name: "Habitat Two", description: "Desc Two" }),
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/automation-rules")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/habitats/h1" && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({ habitat: habitats.h1, columns: [], missions: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/habitats/h2" && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({ habitat: habitats.h2, columns: [], missions: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/habitats/h1" && init?.method === "PATCH") {
        return new Response(JSON.stringify({ error: "Save rejected" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/habitats/h2" && init?.method === "PATCH") {
        return new Response(JSON.stringify({ error: "H2 save rejected" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected request ${init?.method ?? "GET"} ${url}`);
    });

    renderHabitatPage();
    await screen.findByText("Habitat One");

    fireEvent.click(screen.getByTitle("Habitat settings"));
    fireEvent.change(screen.getByDisplayValue("Habitat One"), {
      target: { value: "Stale H1 Draft" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Save rejected");
    });

    // Switch to another Habitat -> dialog closes and h2 starts clean.
    fireEvent.click(screen.getByRole("button", { name: "Switch to H2" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await screen.findByText("Habitat Two");
    fireEvent.click(screen.getByTitle("Habitat settings"));
    expect(screen.getByDisplayValue("Habitat Two")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    // Fail on h2, then switch account -> session resets and opens clean.
    fireEvent.change(screen.getByDisplayValue("Habitat Two"), {
      target: { value: "Stale Alice Draft" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("H2 save rejected");
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in as Bob" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await screen.findByTitle("Habitat settings");
    fireEvent.click(screen.getByTitle("Habitat settings"));
    expect(screen.getByDisplayValue("Habitat Two")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps a new Habitat's open General draft when the prior Habitat saves late", async () => {
    const firstPatch = deferred<Response>();
    let firstHabitat = makeHabitat({ id: "h1", name: "Habitat One", description: "Desc One" });
    let secondHabitat = makeHabitat({ id: "h2", name: "Habitat Two", description: "Desc Two" });
    let h1Gets = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/automation-rules")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/habitats/h1" && (!init?.method || init.method === "GET")) {
        h1Gets += 1;
        return new Response(
          JSON.stringify({ habitat: firstHabitat, columns: [], missions: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/habitats/h2" && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({ habitat: secondHabitat, columns: [], missions: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/habitats/h1" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Partial<PublicHabitat>;
        firstHabitat = { ...firstHabitat, ...body };
        return firstPatch.promise;
      }
      if (url === "/api/habitats/h2" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Partial<PublicHabitat>;
        secondHabitat = { ...secondHabitat, ...body };
        return new Response(JSON.stringify({ habitat: secondHabitat }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected request ${init?.method ?? "GET"} ${url}`);
    });

    renderHabitatPage();
    await screen.findByText("Habitat One");

    fireEvent.click(screen.getByTitle("Habitat settings"));
    fireEvent.change(screen.getByDisplayValue("Habitat One"), {
      target: { value: "Saved H1 Late" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const getsBeforeLateReply = h1Gets;

    // Navigate to H2 while H1 PATCH is still in flight.
    fireEvent.click(screen.getByRole("button", { name: "Switch to H2" }));
    await screen.findByText("Habitat Two");

    fireEvent.click(screen.getByTitle("Habitat settings"));
    fireEvent.change(screen.getByDisplayValue("Habitat Two"), {
      target: { value: "New second draft" },
    });

    // Release the prior H1 PATCH response.
    await act(async () => {
      firstPatch.resolve(
        new Response(JSON.stringify({ habitat: firstHabitat }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });

    expect(screen.queryByRole("dialog")).not.toBeNull();
    expect(screen.getByDisplayValue("New second draft")).toBeTruthy();

    // Normal current-dialog save on H2 still closes and persists.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await screen.findByText("New second draft");

    // Navigating back to H1 refetches the invalidated H1 query instead of serving stale 5m cache.
    fireEvent.click(screen.getByRole("button", { name: "Switch to H1" }));
    await waitFor(() => {
      expect(h1Gets).toBeGreaterThan(getsBeforeLateReply);
    });
    await screen.findByText("Saved H1 Late");
  });

  it("keeps a reopened same-Habitat General draft when an earlier closed dialog save resolves late", async () => {
    const firstPatch = deferred<Response>();
    let habitat = makeHabitat({ id: "h1", name: "Original Habitat", description: "Desc" });
    let patchCount = 0;
    let getCount = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/automation-rules")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/habitats/h1" && (!init?.method || init.method === "GET")) {
        getCount += 1;
        return new Response(
          JSON.stringify({ habitat, columns: [], missions: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/habitats/h1" && init?.method === "PATCH") {
        patchCount += 1;
        const body = JSON.parse(String(init.body)) as Partial<PublicHabitat>;
        habitat = { ...habitat, ...body };
        if (patchCount === 1) {
          return firstPatch.promise;
        }
        return new Response(JSON.stringify({ habitat }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected request ${init?.method ?? "GET"} ${url}`);
    });

    renderHabitatPage();
    await screen.findByText("Original Habitat");

    fireEvent.click(screen.getByTitle("Habitat settings"));
    fireEvent.change(screen.getByDisplayValue("Original Habitat"), {
      target: { value: "Stale first edit" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const getsBeforeClose = getCount;

    // Close deliberately while first PATCH is in flight, then reopen and edit.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    fireEvent.click(screen.getByTitle("Habitat settings"));
    fireEvent.change(screen.getByDisplayValue("Original Habitat"), {
      target: { value: "Fresh reopen draft" },
    });

    await act(async () => {
      firstPatch.resolve(
        new Response(JSON.stringify({ habitat }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });

    expect(screen.queryByRole("dialog")).not.toBeNull();
    expect(screen.getByDisplayValue("Fresh reopen draft")).toBeTruthy();
    await waitFor(() => {
      expect(getCount).toBeGreaterThan(getsBeforeClose);
    });

    // Saving the reopened dialog still closes and persists the new draft.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await screen.findByText("Fresh reopen draft");
  });

  it("keeps the failed General draft protected while its retry is pending when Automation action execution succeeds first", async () => {
    const retryPatch = deferred<Response>();
    let serverHabitat = makeHabitat({ id: "h1", name: "Original Habitat", description: "Original desc" });
    let generalAttempt = 0;
    let getCount = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/automation-rules")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/habitats/h1" && (!init?.method || init.method === "GET")) {
        getCount += 1;
        return new Response(
          JSON.stringify({ habitat: serverHabitat, columns: [], missions: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/habitats/h1" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Partial<PublicHabitat>;
        if ("name" in body) {
          generalAttempt += 1;
          if (generalAttempt === 1) {
            return new Response(JSON.stringify({ error: "Initial failure" }), {
              status: 500,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (generalAttempt === 2) {
            return retryPatch.promise;
          }
        }
        serverHabitat = { ...serverHabitat, ...body };
        return new Response(JSON.stringify({ habitat: serverHabitat }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected request ${init?.method ?? "GET"} ${url}`);
    });

    renderHabitatPage();
    await screen.findByText("Original Habitat");

    fireEvent.click(screen.getByTitle("Habitat settings"));
    fireEvent.change(screen.getByDisplayValue("Original Habitat"), {
      target: { value: "Pending Retry Name" },
    });
    fireEvent.change(screen.getByDisplayValue("Original desc"), {
      target: { value: "Pending Retry Desc" },
    });

    // Fail the first General save.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Initial failure");
    });

    // Start a retry and hold its PATCH while toggling Automation action execution.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(generalAttempt).toBe(2);
    });
    const getsBeforeAutomation = getCount;

    fireEvent.click(screen.getByRole("button", { name: "Automation" }));
    fireEvent.click(screen.getByRole("switch", { name: "Toggle automation action execution" }));

    await waitFor(() => {
      expect(serverHabitat.automationSettings).toEqual({ executeActions: false });
      expect(getCount).toBeGreaterThan(getsBeforeAutomation);
    });

    // Dialog must remain open while General retry is still pending.
    expect(screen.getByRole("dialog")).toBeTruthy();

    // Return to General and fail the held retry PATCH.
    fireEvent.click(screen.getByRole("button", { name: "General" }));
    await act(async () => {
      retryPatch.resolve(
        new Response(JSON.stringify({ error: "Retry failure" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });

    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByDisplayValue("Pending Retry Name")).toBeTruthy();
    expect(screen.getByDisplayValue("Pending Retry Desc")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Retry failure");

    // A subsequent retry that succeeds persists and closes normally.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await screen.findByText("Pending Retry Name");
  });

  it("reads current failed General draft state when an earlier Automation operation completes afterward", async () => {
    const automationPatch = deferred<Response>();
    let serverHabitat = makeHabitat({ id: "h1", name: "Original Habitat", description: "Original desc" });
    let failGeneral = true;
    let getCount = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/automation-rules")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/api/habitats/h1" && (!init?.method || init.method === "GET")) {
        getCount += 1;
        return new Response(
          JSON.stringify({ habitat: serverHabitat, columns: [], missions: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/habitats/h1" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Partial<PublicHabitat>;
        if ("automationSettings" in body) {
          serverHabitat = { ...serverHabitat, ...body };
          return automationPatch.promise;
        }
        if ("name" in body && failGeneral) {
          failGeneral = false;
          return new Response(JSON.stringify({ error: "General failed while automation pending" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        serverHabitat = { ...serverHabitat, ...body };
        return new Response(JSON.stringify({ habitat: serverHabitat }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected request ${init?.method ?? "GET"} ${url}`);
    });

    renderHabitatPage();
    await screen.findByText("Original Habitat");

    // Start an Automation toggle PATCH first and hold it in flight.
    fireEvent.click(screen.getByTitle("Habitat settings"));
    fireEvent.click(screen.getByRole("button", { name: "Automation" }));
    fireEvent.click(screen.getByRole("switch", { name: "Toggle automation action execution" }));

    // Switch to General, edit draft, and fail General save before Automation resolves.
    fireEvent.click(screen.getByRole("button", { name: "General" }));
    fireEvent.change(screen.getByDisplayValue("Original Habitat"), {
      target: { value: "Concurrent Name" },
    });
    fireEvent.change(screen.getByDisplayValue("Original desc"), {
      target: { value: "Concurrent Desc" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "General failed while automation pending",
      );
    });
    const getsBeforeAutomationComplete = getCount;

    // Complete the earlier Automation operation now.
    await act(async () => {
      automationPatch.resolve(
        new Response(JSON.stringify({ habitat: serverHabitat }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });

    await waitFor(() => {
      expect(getCount).toBeGreaterThan(getsBeforeAutomationComplete);
    });
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByDisplayValue("Concurrent Name")).toBeTruthy();
    expect(screen.getByDisplayValue("Concurrent Desc")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(
      "General failed while automation pending",
    );

    // Retrying General now succeeds, persists, and closes the dialog.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await screen.findByText("Concurrent Name");
  });
});
