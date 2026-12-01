import { test, expect } from "@playwright/test";
import { build } from "vite";
import path from "node:path";
import { fileURLToPath } from "node:url";

const uiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Bundle the real SprintPlanningPanel into an in-memory page, without starting services.
const entry = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
  import { SprintPlanningPanel } from "./src/components/habitat/SprintPlanningPanel.tsx";
  createRoot(document.getElementById("root")).render(
    React.createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
      React.createElement(SprintPlanningPanel, { habitatId: "hab-1", onClose: () => {} })));
`;

test("Sprint card expansion and lifecycle actions work independently with keyboard and pointer", async ({ page }) => {
  const result = await build({
    configFile: false,
    root: uiRoot,
    logLevel: "silent",
    build: {
      write: false,
      rollupOptions: {
        input: "virtual:sprint-card-controls",
        plugins: [{
          name: "sprint-card-controls-fixture",
          resolveId(id) {
            if (id === "virtual:sprint-card-controls") return "\0sprint-card-controls";
            if (id.startsWith("./src/")) return path.resolve(uiRoot, id);
          },
          load(id) {
            if (id === "\0sprint-card-controls") return entry;
          },
        }],
      },
    },
  });
  if (Array.isArray(result)) throw new Error("Expected a single browser bundle");
  if (!("output" in result)) throw new Error("Expected a browser bundle, not a watcher");
  const chunk = result.output.find((item) => item.type === "chunk");
  if (!chunk) throw new Error("Browser bundle was not generated");

  const activeSprint = {
    id: "sprint-active",
    habitatId: "hab-1",
    name: "Active Sprint",
    goal: "Ship active",
    startDate: "2026-06-01",
    endDate: "2026-06-14",
    status: "active",
    committedMissionIds: ["m-1"],
    completedMissionIds: [],
  };
  const planningSprint = {
    id: "sprint-plan",
    habitatId: "hab-1",
    name: "Planned Sprint",
    goal: "Ship planned",
    startDate: "2026-06-15",
    endDate: "2026-06-28",
    status: "planning",
    committedMissionIds: ["m-1"],
    completedMissionIds: [],
  };
  const completedSprint = {
    id: "sprint-done",
    habitatId: "hab-1",
    name: "Done Sprint",
    goal: "Shipped",
    startDate: "2026-05-01",
    endDate: "2026-05-14",
    status: "completed",
    committedMissionIds: [],
    completedMissionIds: [],
  };

  const pageErrors: string[] = [];
  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  const mutations: { method: string; path: string }[] = [];
  const startGate: { release?: () => void; holdNext: boolean } = { holdNext: false };

  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const pathname = url.pathname;
    const method = req.method().toUpperCase();

    if (method === "GET" && pathname === "/") {
      return route.fulfill({
        status: 200,
        contentType: "text/html",
        body: '<!doctype html><html><body><div id="root"></div></body></html>',
      });
    }
    if (method === "GET" && pathname === "/api/habitats/hab-1") {
      return route.fulfill({ json: { missions: [{ id: "m-1", title: "Mission One" }] } });
    }
    if (method === "GET" && pathname === "/api/habitats/hab-1/sprints") {
      return route.fulfill({ json: { sprints: [activeSprint, planningSprint, completedSprint] } });
    }
    if (method === "GET" && pathname === "/api/habitats/hab-1/sprints/active") {
      return route.fulfill({ json: { sprint: activeSprint } });
    }
    if (method === "GET" && pathname === "/api/habitats/hab-1/tasks") {
      return route.fulfill({ json: { tasks: [{ id: "t-1", missionId: "m-1", status: "pending" }] } });
    }
    if (method === "GET" && /^\/api\/sprints\/[^/]+\/metrics$/.test(pathname)) {
      return route.fulfill({
        json: {
          completionPercentage: 0,
          completedTasks: 0,
          totalTasks: 1,
          velocity: 0,
          remainingDays: 7,
          carryOverCount: 0,
          plannedMinutes: null,
          loggedEffortMinutes: 0,
          isOnTrack: true,
          warnings: [],
        },
      });
    }
    if (method === "GET" && /^\/api\/sprints\/[^/]+\/burndown$/.test(pathname)) {
      return route.fulfill({ json: { data: [] } });
    }
    if (method === "GET" && /^\/api\/sprints\/[^/]+\/carry-over$/.test(pathname)) {
      return route.fulfill({ json: { carriedOverMissions: [], warnings: [] } });
    }
    if (method === "POST" && pathname === "/api/sprints/sprint-plan/start") {
      mutations.push({ method, path: pathname });
      if (startGate.holdNext) {
        startGate.holdNext = false;
        await new Promise<void>((resolve) => {
          startGate.release = resolve;
        });
      }
      return route.fulfill({ json: { sprint: { ...planningSprint, status: "active" } } });
    }
    if (method === "POST" && pathname === "/api/sprints/sprint-active/complete") {
      mutations.push({ method, path: pathname });
      return route.fulfill({ json: { sprint: { ...activeSprint, status: "completed" } } });
    }
    if (method === "POST" && pathname === "/api/sprints/sprint-plan/cancel") {
      mutations.push({ method, path: pathname });
      return route.fulfill({ json: { sprint: { ...planningSprint, status: "cancelled" } } });
    }
    return route.fulfill({ status: 404, json: { error: `Unhandled ${method} ${pathname}` } });
  });

  await page.goto("http://127.0.0.1/");
  await page.addScriptTag({ content: chunk.code, type: "module" });

  const newSprintBtn = page.getByRole("button", { name: /New Sprint/i });
  const activeExpand = page.getByRole("button", { name: /^Active Sprint\b/ });
  const completeBtn = page.getByRole("button", { name: "Complete sprint Active Sprint", exact: true });
  const activeCancelBtn = page.getByRole("button", { name: "Cancel sprint Active Sprint", exact: true });
  const planExpand = page.getByRole("button", { name: /^Planned Sprint\b/ });
  const startBtn = page.getByRole("button", { name: "Start sprint Planned Sprint", exact: true });
  const planCancelBtn = page.getByRole("button", { name: "Cancel sprint Planned Sprint", exact: true });
  const doneExpand = page.getByRole("button", { name: /^Done Sprint\b/ });

  await expect(activeExpand).toBeVisible();
  await expect(planExpand).toBeVisible();
  await expect(doneExpand).toBeVisible();
  // React's nested-button warning is dev-only and absent from this production bundle, so nesting is
  // asserted structurally: on the collapsed cards here, and again once a card's details are mounted.
  await expect(page.locator("button button")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Cancel sprint Done Sprint" })).toHaveCount(0);

  // Wait for Drawer's initial requestAnimationFrame focus onto New Sprint, then Tab sequentially across every card control.
  await expect(newSprintBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(activeExpand).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(completeBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(activeCancelBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(planExpand).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(startBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(planCancelBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(doneExpand).toBeFocused();

  // Keyboard activation of expansion (Space then Enter) exposes aria-expanded and toggles details without firing actions.
  await planExpand.focus();
  await expect(planExpand).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Space");
  await expect(planExpand).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText("Committed Missions")).toBeVisible();
  await expect(page.locator("button button")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(planExpand).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText("Committed Missions")).toHaveCount(0);

  // Keyboard activation of Complete on active card preserves mutation without expanding.
  await completeBtn.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => mutations.filter((m) => m.path === "/api/sprints/sprint-active/complete").length).toBe(1);
  await expect(planCancelBtn).toBeEnabled();
  await expect(activeExpand).toHaveAttribute("aria-expanded", "false");

  // Keyboard activation of Cancel on planning card opens confirmation dialog without expanding.
  await planCancelBtn.focus();
  await page.keyboard.press("Space");
  await expect(planExpand).toHaveAttribute("aria-expanded", "false");
  const cancelDismissBtn = page.getByRole("button", { name: "Cancel", exact: true });
  const cancelConfirmBtn = page.getByRole("button", { name: "Cancel Sprint", exact: true });
  await expect(cancelConfirmBtn).toBeVisible();
  await expect(cancelDismissBtn).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(cancelConfirmBtn).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => mutations.filter((m) => m.path === "/api/sprints/sprint-plan/cancel").length).toBe(1);
  await expect(startBtn).toBeEnabled();
  await expect(planExpand).toHaveAttribute("aria-expanded", "false");

  // Busy/disabled controls while Start request is pending stay disabled and re-enable on completion.
  startGate.holdNext = true;
  await startBtn.focus();
  await page.keyboard.press("Enter");
  await expect(startBtn).toBeDisabled();
  await expect(planCancelBtn).toBeDisabled();
  await expect(completeBtn).toBeDisabled();
  await expect(activeCancelBtn).toBeDisabled();

  // `release` is installed only once the intercepted Start request reaches the route handler, which
  // can land after the assertions above; releasing earlier is a silent no-op that strands the request.
  await expect
    .poll(() => Boolean(startGate.release), { message: "the Start request should reach the route handler" })
    .toBe(true);
  startGate.release?.();
  await expect(startBtn).toBeEnabled();
  await expect(planCancelBtn).toBeEnabled();
  await expect.poll(() => mutations.filter((m) => m.path === "/api/sprints/sprint-plan/start").length).toBe(1);
  await expect(planExpand).toHaveAttribute("aria-expanded", "false");

  // Pointer activation of active card expansion and Cancel confirmation remain independent.
  await activeExpand.click();
  await expect(activeExpand).toHaveAttribute("aria-expanded", "true");
  await activeExpand.click();
  await expect(activeExpand).toHaveAttribute("aria-expanded", "false");
  await activeCancelBtn.click();
  await expect(activeExpand).toHaveAttribute("aria-expanded", "false");
  await expect(cancelConfirmBtn).toBeVisible();
  await cancelDismissBtn.click();
  await expect(cancelConfirmBtn).toHaveCount(0);
  await expect(activeExpand).toHaveAttribute("aria-expanded", "false");

  expect(pageErrors).toEqual([]);
});
