import { expect, type Locator, type Page } from "@playwright/test";
import { build } from "vite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENTS,
  ARCHIVED_MISSIONS,
  COLUMNS,
  DASHBOARD_THROUGHPUT,
  FIXED_NOW,
  HABITAT,
  HABITAT_ID,
  MISSION,
  MISSION_EVENTS,
  MISSION_ID,
  NOTIFICATION_PREFS,
  TASKS,
  TASK_ID,
  WIKI_PAGE,
  WORKFLOW_RESPONSE,
  makeBoardMissions,
  makeTaskDetails,
} from "./fixtures/synthetic-data.js";

export type Surface = "board" | "mission" | "dashboard" | "wiki" | "agents";
export type Theme = "dark" | "light";
export type ViewportKind = "desktop" | "mobile";

export const UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const FONTS_DIR = path.join(UI_ROOT, "public", "fonts");
export const TEST_ORIGIN = "https://orcy.test";
export const FIXED_TIME = FIXED_NOW;

export const VIEWPORTS: Record<ViewportKind, { width: number; height: number }> = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
};

export interface ApiRecorder {
  requests: Array<{ method: string; path: string; body?: unknown }>;
  moves: Array<{ missionId: string; body: Record<string, unknown> }>;
  agentCreates: Array<Record<string, unknown>>;
  unhandled: string[];
  fonts: string[];
}

interface Bundle {
  js: string;
  css: string;
}

let bundlePromise: Promise<Bundle> | undefined;

export function buildVisualBundle(): Promise<Bundle> {
  if (!bundlePromise) {
    bundlePromise = (async () => {
      const result = await build({
        configFile: false,
        root: UI_ROOT,
        logLevel: "silent",
        build: {
          write: false,
          rolldownOptions: { input: "e2e/visual/fixtures/visual-app.tsx" },
        },
        define: {
          "process.env.NODE_ENV": JSON.stringify("production"),
          __ORCY_DEV_API_URL__: "undefined",
        },
      });
      if (Array.isArray(result) || !("output" in result)) {
        throw new Error("Expected one Vite browser bundle");
      }
      const script = result.output.find((item) => item.type === "chunk" && item.isEntry);
      const css = result.output.find((item) => item.type === "asset" && item.fileName.endsWith(".css"));
      if (script?.type !== "chunk" || css?.type !== "asset") {
        throw new Error("Missing JS entry or CSS asset in visual fixture bundle");
      }
      const cssText = typeof css.source === "string" ? css.source : new TextDecoder().decode(css.source);
      return { js: script.code, css: cssText };
    })();
  }
  return bundlePromise;
}

function json(route: Parameters<Parameters<Page["route"]>[1]>[0], body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function createApiHandler(surface: Surface, recorder: ApiRecorder) {
  const boardState = {
    missions: makeBoardMissions().map((mission) => ({ ...mission })),
  };

  return async (route: Parameters<Parameters<Page["route"]>[1]>[0]) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    const method = request.method().toUpperCase();

    if (method === "GET" && pathname === "/") {
      return route.fulfill({
        status: 200,
        contentType: "text/html",
        body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div></body></html>',
      });
    }

    if (method === "GET" && pathname.startsWith("/fonts/")) {
      const file = pathname.slice("/fonts/".length);
      if (!/^[a-z0-9.-]+$/.test(file)) return route.abort();
      const fontPath = path.join(FONTS_DIR, file);
      if (!fs.existsSync(fontPath)) return route.fulfill({ status: 404, body: "" });
      recorder.fonts.push(pathname);
      return route.fulfill({
        status: 200,
        contentType: "font/woff2",
        body: fs.readFileSync(fontPath),
      });
    }

    if (!pathname.startsWith("/api/")) return route.abort();

    let body: unknown;
    const rawBody = request.postData();
    if (rawBody) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = rawBody;
      }
    }
    recorder.requests.push({
      method,
      path: `${pathname}${url.search}`,
      ...(body !== undefined ? { body } : {}),
    });

    if (method === "GET" && pathname === "/api/agents") {
      return json(route, { agents: AGENTS });
    }
    if (method === "POST" && pathname === "/api/agents") {
      const input = (body ?? {}) as Record<string, unknown>;
      recorder.agentCreates.push(input);
      const name = typeof input.name === "string" ? input.name.trim() : "agent";
      return json(route, {
        agent: {
          ...AGENTS[0],
          id: "ag-visual-created",
          name,
          type: typeof input.type === "string" ? input.type : "opencode",
          domain: typeof input.domain === "string" ? input.domain : "backend",
          capabilities: Array.isArray(input.capabilities) ? input.capabilities : [],
          status: "idle",
          currentTaskId: null,
        },
        apiKey: "orcy_visual_key",
        apiUrl: TEST_ORIGIN,
      });
    }

    if (method === "GET" && pathname === `/api/habitats/${HABITAT_ID}`) {
      if (surface === "mission") {
        return json(route, {
          habitat: { ...HABITAT, columns: COLUMNS },
          columns: COLUMNS,
          missions: [MISSION],
        });
      }
      return json(route, {
        habitat: { ...HABITAT, columns: COLUMNS },
        columns: COLUMNS,
        missions: boardState.missions,
      });
    }

    if (method === "POST" && pathname.startsWith("/api/missions/") && pathname.endsWith("/move")) {
      const missionId = pathname.split("/")[3];
      const input = (body ?? {}) as { columnId?: string; expectedVersion?: number };
      const mission = boardState.missions.find((item) => item.id === missionId);
      if (!mission || !input.columnId) {
        return json(route, { error: "Unknown mission or column" }, 404);
      }
      recorder.moves.push({ missionId, body: input as Record<string, unknown> });
      mission.columnId = input.columnId;
      mission.version += 1;
      mission.status = input.columnId === "col-progress" ? "in_progress" : mission.status;
      return json(route, { mission });
    }

    if (method === "GET" && pathname === `/api/habitats/${HABITAT_ID}/missions`) {
      if (url.searchParams.get("isArchived") === "true") {
        return json(route, { missions: ARCHIVED_MISSIONS, total: ARCHIVED_MISSIONS.length });
      }
      return json(route, { missions: boardState.missions, total: boardState.missions.length });
    }

    if (method === "GET" && pathname.startsWith("/api/missions/") && pathname.endsWith("/tasks")) {
      const missionId = pathname.split("/")[3];
      if (missionId === "m-backlog-01") {
        return json(route, { tasks: [{ ...TASKS[0], missionId }], total: 1 });
      }
      return json(route, { tasks: [], total: 0 });
    }

    if (method === "GET" && pathname.startsWith("/api/tasks/") && pathname.endsWith("/details")) {
      const taskId = pathname.split("/")[3];
      const base = makeTaskDetails();
      const task = TASKS.find((candidate) => candidate.id === taskId) ?? base.task;
      return json(route, {
        ...base,
        task,
        mission: base.mission ? { ...base.mission, id: task.missionId } : null,
      });
    }

    if (method === "GET" && /^\/api\/tasks\/[^/]+\/dependencies$/.test(pathname)) {
      return json(route, { dependsOn: [], blocking: [] });
    }

    if (method === "GET" && /^\/api\/tasks\/[^/]+$/.test(pathname)) {
      const taskId = pathname.split("/")[3];
      const task = TASKS.find((candidate) => candidate.id === taskId) ?? TASKS[0];
      return json(route, {
        task,
        dependencies: [],
        blockedBy: [],
        blocking: [],
        habitatContext: {
          name: HABITAT.name,
          columns: COLUMNS.map((column) => ({ name: column.name, missionCount: 1 })),
        },
      });
    }

    if (method === "GET" && pathname === `/api/missions/${MISSION_ID}/workflow`) {
      return json(route, WORKFLOW_RESPONSE);
    }

    if (method === "GET" && pathname === `/api/habitats/${HABITAT_ID}/wiki/pages/${WIKI_PAGE.id}`) {
      return json(route, { page: WIKI_PAGE });
    }

    if (method === "PATCH" && pathname === `/api/habitats/${HABITAT_ID}`) {
      const input = (body ?? {}) as Record<string, unknown>;
      return json(route, { habitat: { ...HABITAT, ...input } });
    }

    const settingsMocks: Record<string, unknown> = {
      "/api/users/me/notification-preferences": {
        preferences: NOTIFICATION_PREFS,
        email: "visual@example.test",
      },
      [`/api/habitats/${HABITAT_ID}/notification-preferences`]: { preferences: null },
      [`/api/habitats/${HABITAT_ID}/automation-rules`]: [],
      [`/api/habitats/${HABITAT_ID}/scheduled-tasks`]: { scheduledTasks: [] },
      [`/api/habitats/${HABITAT_ID}/templates`]: { templates: [] },
      [`/api/habitats/${HABITAT_ID}/plugins/enrollments`]: [],
      [`/api/habitats/${HABITAT_ID}/plugins/runs`]: [],
      "/api/plugins": { plugins: [] },
      [`/api/habitats/${HABITAT_ID}/rules`]: {
        rules: {
          enabled: false,
          evaluateIntervalMinutes: 15,
          rules: [],
          fallbackToManual: true,
        },
      },
      [`/api/habitats/${HABITAT_ID}/repository`]: { repository: null },
      [`/api/habitats/${HABITAT_ID}/review-rules`]: { reviewRules: [] },
      [`/api/habitats/${HABITAT_ID}/extraction/policies`]: { policies: [] },
      [`/api/habitats/${HABITAT_ID}/extraction/runs`]: { runs: [] },
      [`/api/habitats/${HABITAT_ID}/integrations`]: { integrations: [] },
      [`/api/habitats/${HABITAT_ID}/chat-integrations`]: [],
    };
    if (method === "GET" && pathname in settingsMocks) {
      return json(route, settingsMocks[pathname]);
    }

    recorder.unhandled.push(`${method} ${pathname}${url.search}`);
    return json(route, { error: `Unhandled visual fixture route: ${method} ${pathname}` }, 404);
  };
}

export async function openVisualSurface(
  page: Page,
  options: { surface: Surface; theme: Theme; viewport: ViewportKind },
): Promise<ApiRecorder> {
  const recorder: ApiRecorder = {
    requests: [],
    moves: [],
    agentCreates: [],
    unhandled: [],
    fonts: [],
  };
  await page.setViewportSize(VIEWPORTS[options.viewport]);
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: options.theme });
  await page.clock.setFixedTime(new Date(FIXED_TIME));
  await page.route(`${TEST_ORIGIN}/**`, createApiHandler(options.surface, recorder));
  const bundle = await buildVisualBundle();
  await page.goto(`${TEST_ORIGIN}/?surface=${options.surface}&theme=${options.theme}`);
  await page.addStyleTag({ content: bundle.css });
  await page.addScriptTag({ type: "module", content: bundle.js });

  await waitForSurfaceReady(page, options.surface);
  await assertFontsLoaded(page, recorder);

  const hasDark = await page.locator("html").evaluate((el) => el.classList.contains("dark"));
  expect(hasDark, `html.dark should reflect ${options.theme} theme`).toBe(options.theme === "dark");
  expect(await page.evaluate(() => localStorage.getItem("orcy_theme"))).toBe(options.theme);
  return recorder;
}

async function waitForSurfaceReady(page: Page, surface: Surface) {
  if (surface === "board") {
    await expect(page.locator('[data-testid="column-col-backlog"]')).toBeVisible();
    await expect(page.locator('[data-testid="feature-card-m-backlog-01"]')).toBeVisible();
    if (await page.evaluate(() => window.matchMedia("(min-width: 768px)").matches)) {
      await expect(page.locator('[data-testid="archived-toggle"]')).toContainText("1");
    } else {
      await expect(page.locator('[data-testid="column-col-progress"]')).toHaveCount(0);
      await expect(page.getByRole("button", { name: "In Progress", exact: true })).toBeVisible();
    }
    return;
  }
  if (surface === "mission") {
    await expect(page.getByRole("heading", { name: /Visual regression coverage on Tailwind 3/ })).toBeVisible();
    await expect(page.getByText("Task Kanban")).toBeVisible();
    await expect(page.locator('[data-testid="feature-card-m-backlog-01"]')).toHaveCount(0);
    return;
  }
  if (surface === "dashboard") {
    await expect(page.locator('[data-testid="workflow-dag-view"]')).toBeVisible();
    await expect(page.locator('[data-testid="dag-task-t-wf-1"]')).toBeVisible();
    await expect(page.locator(".recharts-line-curve").first()).toBeVisible();
    await expect(page.locator(".recharts-sector").first()).toBeVisible();
    // Recharts animates lines/bars with requestAnimationFrame; let the fixed-data animation settle.
    await page.waitForTimeout(1300);
    return;
  }
  if (surface === "wiki") {
    await expect(page.locator("h2", { hasText: "Visual baseline notes" })).toBeVisible();
    await expect(page.locator(".rte-editor")).toBeVisible();
    return;
  }
  if (surface === "agents") {
    await expect(page.getByRole("button", { name: "Register Agent" })).toBeVisible();
    await expect(page.getByText("Deterministic fixture for agent registration and mobile navigation.")).toBeVisible();
  }
}

export async function assertFontsLoaded(page: Page, recorder?: ApiRecorder) {
  const status = await page.evaluate(async () => {
    const loaded = await Promise.all([
      document.fonts.load('16px "Manrope"'),
      document.fonts.load('16px "Space Grotesk"'),
    ]);
    await document.fonts.ready;
    return {
      manrope: document.fonts.check('16px "Manrope"'),
      spaceGrotesk: document.fonts.check('16px "Space Grotesk"'),
      status: document.fonts.status,
      loadedFaces: loaded.map((faces) => faces.length),
    };
  });
  expect(status.status).toBe("loaded");
  expect(status.manrope).toBe(true);
  expect(status.spaceGrotesk).toBe(true);
  expect(status.loadedFaces.every((count) => count > 0)).toBe(true);
  if (recorder) {
    expect(recorder.fonts).toEqual(
      expect.arrayContaining(["/fonts/manrope-latin.woff2", "/fonts/space-grotesk-latin.woff2"]),
    );
  }
  return status;
}

export async function expectReducedMotion(page: Page) {
  const reduced = await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  expect(reduced).toBe(true);
}

export async function computedStyle(locator: Locator, props: readonly string[]) {
  return locator.evaluate((element, propertyNames) => {
    const style = getComputedStyle(element);
    const record = style as unknown as Record<string, string>;
    return Object.fromEntries(propertyNames.map((name) => [name, record[name] ?? style.getPropertyValue(name)]));
  }, props as string[]);
}

export function parseColor(color: string): [number, number, number, number] {
  const match = color.match(/rgba?\(([^)]+)\)/i);
  if (!match) throw new Error(`Unsupported color syntax: ${color}`);
  const parts = match[1].split(/[,\s/]+/).filter(Boolean).map(Number);
  if (parts.length < 3 || parts.some(Number.isNaN)) {
    throw new Error(`Unsupported color syntax: ${color}`);
  }
  return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
}

export function compositeColor(fg: [number, number, number, number], bg: [number, number, number, number]) {
  const alpha = fg[3];
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
    1,
  ] as [number, number, number, number];
}

function channelLuminance(channel: number) {
  const normalized = channel / 255;
  return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

export function contrastRatio(foreground: string, background: string) {
  const bg = parseColor(background);
  const fg = compositeColor(parseColor(foreground), bg);
  const fgLum =
    0.2126 * channelLuminance(fg[0]) +
    0.7152 * channelLuminance(fg[1]) +
    0.0722 * channelLuminance(fg[2]);
  const bgLum =
    0.2126 * channelLuminance(bg[0]) +
    0.7152 * channelLuminance(bg[1]) +
    0.0722 * channelLuminance(bg[2]);
  const lighter = Math.max(fgLum, bgLum);
  const darker = Math.min(fgLum, bgLum);
  return (lighter + 0.05) / (darker + 0.05);
}

export async function expectWithinViewport(locator: Locator, page: Page, label: string) {
  const box = await locator.boundingBox();
  expect(box, `${label} should have a layout box`).not.toBeNull();
  const viewport = page.viewportSize();
  expect(viewport).not.toBeNull();
  if (!box || !viewport) return;
  expect(box.x, `${label} should not clip left`).toBeGreaterThanOrEqual(-0.5);
  expect(box.y, `${label} should not clip top`).toBeGreaterThanOrEqual(-0.5);
  expect(box.x + box.width, `${label} should not clip right`).toBeLessThanOrEqual(viewport.width + 0.5);
  expect(box.y + box.height, `${label} should not clip bottom`).toBeLessThanOrEqual(viewport.height + 0.5);
  return box;
}

export async function expectNoHorizontalOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(() => ({
    documentWidth: document.documentElement.scrollWidth,
    viewportWidth: window.innerWidth,
    bodyWidth: document.body.scrollWidth,
  }));
  expect(
    overflow.documentWidth,
    `${label}: document scrollWidth ${overflow.documentWidth} vs viewport ${overflow.viewportWidth}`,
  ).toBeLessThanOrEqual(overflow.viewportWidth + 1);
  return overflow;
}

export async function box(locator: Locator, label: string) {
  const value = await locator.boundingBox();
  expect(value, `${label} bounding box`).not.toBeNull();
  return value!;
}

export async function expectScreenshot(page: Page, name: string, options?: { fullPage?: boolean; locator?: Locator }) {
  const target = options?.locator ?? page;
  await expect(target).toHaveScreenshot(`${name}.png`, {
    fullPage: options?.fullPage ?? false,
    animations: "disabled",
    caret: "hide",
    scale: "css",
  });
}

export function lastRequest(recorder: ApiRecorder, method: string, predicate: (path: string) => boolean) {
  return [...recorder.requests].reverse().find((entry) => entry.method === method && predicate(entry.path));
}

export { DASHBOARD_THROUGHPUT, TASKS, MISSION_EVENTS };
