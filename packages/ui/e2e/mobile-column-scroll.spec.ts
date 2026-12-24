import { test, expect, type Locator, type Page } from "@playwright/test";
import { build } from "vite";
import path from "node:path";
import { fileURLToPath } from "node:url";

const uiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const viteConfigPath = path.join(uiRoot, "vite.config.ts");

// Real <Habitat> (mobile branch: real ColumnSwiper + real Habitat mobile
// wrapper + real Column), at 390x844. The route handler below answers the
// mission-tasks/agents queries MissionCard fires and Habitat's archived
// missions query; a real click on a card navigates via react-router, so the
// fixture records navigation through a dedicated route.
const entry = `
  import React, { useState } from "react";
  import { createRoot } from "react-dom/client";
  import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
  import { MemoryRouter, Routes, Route, useNavigate } from "react-router-dom";
  import { DndContext, PointerSensor, TouchSensor, useSensor, useSensors } from "@dnd-kit/core";
  import { ColumnSwiper } from "./src/components/habitat/ColumnSwiper.tsx";
  import { Column } from "./src/components/habitat/Column.tsx";
  import { Habitat } from "./src/components/habitat/Habitat.tsx";
  import "./src/index.css";

  const columns = [
    { id: "col-0", habitatId: "hab-1", name: "Backlog", order: 0, wipLimit: null, autoAdvance: false, requiresClaim: false, nextColumnId: null, isTerminal: false },
    { id: "col-1", habitatId: "hab-1", name: "In Progress", order: 1, wipLimit: null, autoAdvance: false, requiresClaim: false, nextColumnId: null, isTerminal: false },
    { id: "col-2", habitatId: "hab-1", name: "Done", order: 2, wipLimit: null, autoAdvance: false, requiresClaim: false, nextColumnId: null, isTerminal: true },
  ];
  function mission(id, columnId, title) {
    return {
      id, habitatId: "hab-1", columnId, title, description: "", acceptanceCriteria: "",
      priority: "medium", status: "not_started", labels: [], dependsOn: [], blocks: [],
      displayOrder: 0, createdAt: "", updatedAt: "", dueAt: null, slaMinutes: null,
      slaDeadlineAt: null, createdBy: "", version: 1, actualMinutes: null,
      plannedMinutes: null, planningAccuracy: null, completedAt: null, isArchived: false,
      sprintId: null, releaseGateType: null, releaseGateVersion: null,
      releaseDeadlineType: null, releaseDeadlineVersion: null,
      progress: { total: 0, pending: 0, claimed: 0, inProgress: 0, submitted: 0, approved: 0, done: 0, failed: 0, percentage: 0 },
    };
  }
  const byColumn = {
    "col-0": Array.from({ length: 30 }, (_, i) => mission("m-last-" + i, "col-0", "Mission " + i)),
    "col-1": [mission("m-mid-0", "col-1", "Middle mission")],
    "col-2": [mission("m-done-0", "col-2", "Done mission")],
  };

  const habitat = {
    id: "hab-1", name: "Habitat One", description: "", teamId: null, retrySettings: null,
    anomalySettings: null, autoAssignSettings: null, codeReviewSettings: null,
    ciCdSettings: null, plannedMinutes: null, planningAccuracy: null, completedAt: null,
    isArchived: false, sprintId: null, releaseGateType: null, releaseGateVersion: null,
    releaseDeadlineType: null, releaseDeadlineVersion: null,
  };
  const allMissions = Object.values(byColumn).flat();

  function Board({ mobile }) {
    const [activeIndex, setActiveIndex] = useState(0);
    if (!mobile) {
      return (
        <div className="flex h-full flex-col overflow-hidden">
          <ColumnSwiper columns={columns} activeIndex={activeIndex} onIndexChange={setActiveIndex}>
            <div />
          </ColumnSwiper>
          <div className="flex min-h-0 flex-1 gap-4 overflow-x-auto pb-4">
            {columns.map((column) => (
              <Column key={column.id} column={column} features={byColumn[column.id]} onSettingsClick={() => {}} />
            ))}
          </div>
        </div>
      );
    }
    // Real Habitat component: at 390px useIsMobile() is true, so this renders
    // the production ColumnSwiper branch with the real Habitat mobile wrapper.
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <Habitat
          habitat={habitat}
          columns={columns}
          missions={allMissions}
          onColumnSettingsClick={() => {}}
          onAddColumnClick={() => {}}
          presence={[]}
        />
      </div>
    );
  }

  function Opened() {
    const navigate = useNavigate();
    return (
      <div>
        <div data-testid="mission-opened">opened</div>
        <button type="button" onClick={() => navigate(-1)}>back to board</button>
      </div>
    );
  }

  // Same sensors as Habitat.tsx: an 8px activation distance keeps a plain
  // click from starting a drag (which would suppress the click).
  function Root() {
    const sensors = useSensors(
      useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
      useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
    );
    const mobile = !new URLSearchParams(location.search).has("desktop");
    return React.createElement(DndContext, { sensors }, React.createElement(Board, { mobile }));
  }
  createRoot(document.getElementById("root")).render(
    <MemoryRouter initialEntries={["/"]}>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <Routes>
          <Route path="/missions/:id" element={<Opened />} />
          <Route path="*" element={<Root />} />
        </Routes>
      </QueryClientProvider>
    </MemoryRouter>,
  );
`;

async function bundleFixture() {
  const result = await build({
    configFile: viteConfigPath,
    root: uiRoot,
    base: "/",
    logLevel: "silent",
    build: {
      write: false,
      emptyOutDir: false,
      rolldownOptions: {
        input: "virtual:mobile-column-scroll",
        output: { codeSplitting: false },
        plugins: [{
          name: "mobile-column-scroll-fixture",
          resolveId(id: string) {
            if (id === "virtual:mobile-column-scroll") return "\0mobile-column-scroll.tsx";
            if (id.startsWith("./src/")) return path.resolve(uiRoot, id);
          },
          load(id: string) {
            if (id === "\0mobile-column-scroll.tsx") return entry;
          },
        }],
      },
    },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      __ORCY_DEV_API_URL__: "undefined",
    },
  });
  if (Array.isArray(result) || !("output" in result)) throw new Error("Expected a single browser bundle");
  const chunks = result.output.filter((item) => item.type === "chunk");
  const scripts = chunks.filter((item) => item.isEntry);
  const cssAssets = result.output.filter((item) => item.type === "asset" && item.fileName.endsWith(".css"));
  if (chunks.length !== 1 || scripts.length !== 1 || cssAssets.length !== 1) {
    throw new Error(`Expected one JS chunk and one CSS asset, got ${chunks.length} chunks / ${cssAssets.length} css`);
  }
  const css = typeof cssAssets[0]!.source === "string"
    ? cssAssets[0]!.source
    : new TextDecoder().decode(cssAssets[0]!.source);
  if (!css.includes("/*! tailwindcss v")) throw new Error("Fixture CSS was not generated by Tailwind");
  return { js: scripts[0]!.code, css };
}

let bundlePromise: ReturnType<typeof bundleFixture> | undefined;

async function mount(page: Page, search = "") {
  if (!bundlePromise) {
    bundlePromise = bundleFixture().catch((err) => {
      bundlePromise = undefined;
      throw err;
    });
  }
  const { js, css } = await bundlePromise;
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const pathname = url.pathname;
    if (req.method().toUpperCase() === "GET" && pathname === "/") {
      return route.fulfill({
        status: 200,
        contentType: "text/html",
        body: '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div></body></html>',
      });
    }
    if (pathname.startsWith("/api/")) {
      if (/\/missions\/[^/]+\/tasks$/.test(pathname)) return route.fulfill({ json: { tasks: [] } });
      if (pathname === "/api/agents" || pathname === "/api/agents/list") return route.fulfill({ json: [] });
      // Habitat's archived-missions infinite query: empty first page.
      if (/\/habitats\/[^/]+\/missions/.test(pathname)) return route.fulfill({ json: { missions: [], total: 0 } });
      return route.fulfill({ json: [] });
    }
    return route.fulfill({ status: 404, json: { error: `Unhandled ${pathname}` } });
  });
  await page.goto(`http://127.0.0.1/${search}`);
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js, type: "module" });
  return pageErrors;
}

const listScroller = (page: Page) =>
  page.locator('[data-testid="column-col-0"] .overflow-y-auto').first();
const swiperWrapper = (page: Page) =>
  page.locator('[data-testid="column-col-0"]').locator("xpath=../..");
const pill = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });

async function swipe(page: Page, target: Locator, dx: number, dy: number) {
  const box = await target.boundingBox();
  if (!box) throw new Error("swipe target has no bounding box");
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  // Real Touch objects created in-page; events bubble to ColumnSwiper's
  // React handlers, which read touches[0]/changedTouches[0].
  await target.evaluate((el, { sx, sy, dx, dy }) => {
    const touch = (x: number, y: number) =>
      new Touch({ identifier: 1, target: el, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y });
    const fire = (type: string, init: TouchInit) =>
      el.dispatchEvent(new TouchEvent(type, { ...init, bubbles: true, cancelable: true }));
    fire("touchstart", { touches: [touch(sx, sy)], changedTouches: [touch(sx, sy)] });
    fire("touchmove", { touches: [touch(sx + dx, sy + dy)], changedTouches: [touch(sx + dx, sy + dy)] });
    fire("touchend", { touches: [], changedTouches: [touch(sx + dx, sy + dy)] });
  }, { sx: startX, sy: startY, dx, dy });
}

test("mobile column scrolls to the last Mission and it opens without switching columns", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const pageErrors = await mount(page);
  const scroller = listScroller(page);
  await expect(scroller).toBeVisible();

  // Tailwind must actually be compiled in, otherwise geometry proves nothing.
  expect(await swiperWrapper(page).evaluate((el) => getComputedStyle(el).display)).toBe("flex");
  // min-h-0 lets the flex wrapper shrink below content height so the inner
  // list (not the wrapper) owns the overflow — pin it in computed style.
  expect(await swiperWrapper(page).evaluate((el) => getComputedStyle(el).minHeight)).toBe("0px");
  expect(await scroller.evaluate((el) => getComputedStyle(el).overflowY)).toBe("auto");

  const metrics = await scroller.evaluate((el) => ({ clientHeight: el.clientHeight, scrollHeight: el.scrollHeight }));
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);

  // Exactly one vertical scroller in the chain: the Column card list. The
  // real Habitat mobile wrapper must not itself be an overflow-y-auto
  // scroller (that was the old double-scroller shape) — reverting
  // Habitat.tsx's wrapper classes makes this count 2 and fails here.
  const scrollerCount = await page
    .locator('[data-testid^="feature-card-m-last-"]')
    .last()
    .evaluate((el) => {
      let count = 0;
      let parent = el.parentElement;
      while (parent && !parent.classList.contains("md:hidden")) {
        const overflowY = getComputedStyle(parent).overflowY;
        if (overflowY === "auto" || overflowY === "scroll") count++;
        parent = parent.parentElement;
      }
      return count;
    });
  expect(scrollerCount).toBe(1);

  const box = await scroller.boundingBox();
  if (!box) throw new Error("list scroller has no bounding box");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // Column paginates (10 visible, "Load more" +10): wheel to the bottom,
  // expand, repeat — scrollTop must climb monotonically throughout.
  let lastTop = -1;
  for (let round = 0; round < 6; round++) {
    for (let step = 0; step < 8; step++) {
      await page.mouse.wheel(0, 600);
      await page.waitForTimeout(50);
      const top = await scroller.evaluate((el) => el.scrollTop);
      expect(top).toBeGreaterThanOrEqual(lastTop);
      lastTop = top;
    }
    const loadMore = scroller.getByRole("button", { name: /Load more/ });
    if ((await loadMore.count()) === 0) break;
    await loadMore.click();
    await page.waitForTimeout(50);
  }
  expect(lastTop).toBeGreaterThan(0);
  const grown = await scroller.evaluate((el) => ({ clientHeight: el.clientHeight, scrollHeight: el.scrollHeight }));
  expect(grown.scrollHeight).toBeGreaterThan(grown.clientHeight * 1.5);

  const lastCard = page.locator('[data-testid="feature-card-m-last-29"]');
  const rects = await scroller.evaluate((el) => {
    const card = el.querySelector('[data-testid="feature-card-m-last-29"]');
    if (!card) return null;
    const cardRect = card.getBoundingClientRect();
    const scrollerRect = el.getBoundingClientRect();
    return { cardBottom: cardRect.bottom, scrollerBottom: scrollerRect.bottom, viewportHeight: window.innerHeight };
  });
  expect(rects).not.toBeNull();
  expect(rects!.cardBottom).toBeLessThanOrEqual(rects!.scrollerBottom + 1);
  expect(rects!.cardBottom).toBeLessThanOrEqual(rects!.viewportHeight + 1);

  // Real click proves hit-testability (not clipped under an overlay); the
  // router records the open, and the active pill must stay on column 0.
  await lastCard.getByText("Mission 29", { exact: true }).click();
  await expect(page.locator('[data-testid="mission-opened"]')).toBeVisible();
  await page.getByRole("button", { name: "back to board" }).click();
  await expect(page.locator('[data-testid="column-col-0"]')).toBeVisible();
  await expect(pill(page, "Backlog")).toHaveClass(/bg-primary/);

  // Selector switching still works after scrolling.
  await pill(page, "Done").click();
  await expect(page.locator('[data-testid="column-col-2"]')).toBeVisible();
  await pill(page, "Backlog").click();
  await expect(page.locator('[data-testid="column-col-0"]')).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test("vertical gesture never switches columns; horizontal swipe and pills do", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const pageErrors = await mount(page);
  await expect(listScroller(page)).toBeVisible();
  const header = page.locator('[data-testid="column-header-col-0"]');

  // BASE-GREEN CONTROL: vertical-dominant gesture (dx=-60, dy=300) must not
  // switch. |dx| clears the 50px swipe threshold and points at the next
  // column, so a handler that ignores direction (mutant: drop the
  // |dx|>|dy| guard in handleTouchMove) WOULD switch here and be caught.
  await swipe(page, header, -60, 300);
  await expect(page.locator('[data-testid="column-col-0"]')).toBeVisible();
  await expect(pill(page, "Backlog")).toHaveClass(/bg-primary/);

  // Horizontal swipe left -> next column; right -> previous. Also base-green
  // controls, but dispatched here against the onscreen header.
  await swipe(page, header, -120, 10);
  await expect(page.locator('[data-testid="column-col-1"]')).toBeVisible();
  await swipe(page, page.locator('[data-testid="column-header-col-1"]'), 120, 10);
  await expect(page.locator('[data-testid="column-col-0"]')).toBeVisible();

  // Pill + prev/next chevrons, disabled ends.
  await pill(page, "Done").click();
  await expect(page.locator('[data-testid="column-col-2"]')).toBeVisible();
  // Prev chevron is the first button before the pills; next is after them.
  await page.locator("button").filter({ hasNotText: /Backlog|In Progress|Done/ }).first().click();
  await expect(page.locator('[data-testid="column-col-1"]')).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test("desktop board control: list scrolls to last card and ColumnSwiper stays hidden", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const pageErrors = await mount(page, "?desktop=1");
  await expect(page.locator('[data-testid="column-col-0"]')).toBeVisible();

  // ColumnSwiper root is md:hidden -> display:none at desktop width.
  const swiperDisplay = await page.locator(".md\\:hidden").first().evaluate((el) => getComputedStyle(el).display).catch(() => "absent");
  expect(swiperDisplay).toBe("none");

  const scroller = page.locator('[data-testid="column-col-0"] .overflow-y-auto').first();
  await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  // Desktop Column also paginates at 10 visible: expand to the last card.
  for (let round = 0; round < 4; round++) {
    const loadMore = scroller.getByRole("button", { name: /Load more/ });
    if ((await loadMore.count()) === 0) break;
    await loadMore.scrollIntoViewIfNeeded();
    await loadMore.click();
  }
  await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const rects = await scroller.evaluate((el) => {
    const card = el.querySelector('[data-testid="feature-card-m-last-29"]');
    if (!card) return null;
    return { cardBottom: card.getBoundingClientRect().bottom, scrollerBottom: el.getBoundingClientRect().bottom };
  });
  expect(rects).not.toBeNull();
  expect(rects!.cardBottom).toBeLessThanOrEqual(rects!.scrollerBottom + 1);
  expect(pageErrors).toEqual([]);
});
