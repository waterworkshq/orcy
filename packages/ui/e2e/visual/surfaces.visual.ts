import { test, expect, type Page } from "@playwright/test";
import {
  box,
  compositeColor,
  computedStyle,
  contrastRatio,
  expectNoHorizontalOverflow,
  expectReducedMotion,
  expectScreenshot,
  expectWithinViewport,
  openVisualSurface,
  parseColor,
  type ApiRecorder,
  type Surface,
  type Theme,
  type ViewportKind,
} from "./harness.js";

const SURFACES: Surface[] = ["board", "mission", "dashboard", "wiki", "agents"];
const VIEWPORTS: ViewportKind[] = ["desktop", "mobile"];
const THEMES: Theme[] = ["dark", "light"];

const SETTINGS_TABS = [
  "General",
  "Notifications",
  "Chat Integrations",
  "Retry Policy",
  "Anomaly Detection",
  "Auto-Assign",
  "Prioritization",
  "Automation",
  "Scheduled Tasks",
  "Review Rules",
  "Integrations",
  "Worktree",
  "Repository",
  "Plugins",
  "Triage",
  "Roadmap",
  "Learning Loop",
];

function rgb(color: [number, number, number, number]) {
  return `rgb(${Math.round(color[0])}, ${Math.round(color[1])}, ${Math.round(color[2])})`;
}

function blend(foreground: string, background: string) {
  return rgb(compositeColor(parseColor(foreground), parseColor(background)));
}

// Tailwind 4 opacity modifiers serialize through color-mix as oklab(... / alpha)
// instead of Tailwind 3's rgba(...). Normalize to the rendered 8-bit sRGB channels
// plus the exact alpha so the assertion stays exact (no tolerance).
function normalizedSrgb(color: string): [number, number, number, number] {
  if (/^rgba?\(/i.test(color)) return parseColor(color);
  const match = color.match(/^oklab\(([^)]+)\)$/i);
  if (!match) throw new Error(`Unsupported color syntax: ${color}`);
  const [components, alphaToken] = match[1].split("/").map((part) => part.trim());
  const tokens = components.split(/\s+/).map(Number);
  const alpha = alphaToken === undefined ? 1 : alphaToken.endsWith("%") ? Number(alphaToken.slice(0, -1)) / 100 : Number(alphaToken);
  if (tokens.length !== 3 || tokens.some(Number.isNaN) || Number.isNaN(alpha)) {
    throw new Error(`Unsupported color syntax: ${color}`);
  }
  const [l, a, b] = tokens;
  const lms = [
    l + 0.3963377774 * a + 0.2158037573 * b,
    l - 0.1055613458 * a - 0.0638541728 * b,
    l - 0.0894841775 * a - 1.291485548 * b,
  ].map((value) => value ** 3);
  const linear = [
    4.0767416621 * lms[0] - 3.3077115913 * lms[1] + 0.2309699292 * lms[2],
    -1.2684380046 * lms[0] + 2.6097574011 * lms[1] - 0.3413193965 * lms[2],
    -0.0041960863 * lms[0] - 0.7034186147 * lms[1] + 1.707614701 * lms[2],
  ];
  const channels = linear.map((value) => {
    const clamped = Math.max(0, value);
    const encoded = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
    return Math.round(Math.min(1, encoded) * 255);
  });
  return [channels[0], channels[1], channels[2], alpha];
}

function trackPage(page: Page) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  return { pageErrors, consoleErrors };
}

async function assertBoard(
  page: Page,
  options: { viewport: ViewportKind; theme: Theme },
  recorder: ApiRecorder,
) {
  await expectReducedMotion(page);

  const bodyStyle = await computedStyle(page.locator("body"), [
    "backgroundColor",
    "color",
    "fontFamily",
  ]);
  expect(bodyStyle.backgroundColor).toBe("rgb(12, 14, 16)");
  expect(bodyStyle.color).toBe("rgb(226, 230, 235)");
  expect(bodyStyle.fontFamily).toContain("Manrope");

  // Generated Tailwind utilities from the real Vite plugin must apply to the fixture DOM.
  const surfaceRootStyle = await computedStyle(page.locator(".bg-surface").first(), [
    "backgroundColor",
    "color",
  ]);
  expect(surfaceRootStyle.backgroundColor).toBe("rgb(12, 14, 16)");
  expect(surfaceRootStyle.color).toBe("rgb(226, 230, 235)");

  const card = page.locator('[data-testid="feature-card-m-backlog-01"]');
  await expect(card).toBeVisible();
  const cardStyle = await computedStyle(card, [
    "backgroundColor",
    "borderRadius",
    "borderLeftWidth",
    "borderLeftColor",
    "color",
    "fontFamily",
  ]);
  expect(cardStyle.backgroundColor).toBe("rgba(23, 26, 29, 0.85)");
  expect(cardStyle.borderRadius).toBe("8px");
  expect(cardStyle.borderLeftWidth).toBe("3px");
  expect(cardStyle.borderLeftColor).toBe("rgb(139, 69, 69)");
  expect(cardStyle.color).toBe("rgb(226, 230, 235)");
  expect(cardStyle.fontFamily).toContain("Manrope");

  const title = card
    .locator("span")
    .filter({ hasText: "Extremely long mission title" })
    .first();
  const titleStyle = await computedStyle(title, [
    "overflow",
    "textOverflow",
    "whiteSpace",
    "fontSize",
    "fontFamily",
  ]);
  expect(titleStyle.overflow).toBe("hidden");
  expect(titleStyle.textOverflow).toBe("ellipsis");
  expect(titleStyle.whiteSpace).toBe("nowrap");
  expect(titleStyle.fontSize).toBe("14px");
  expect(titleStyle.fontFamily).toContain("Manrope");
  const truncation = await title.evaluate((element) => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }));
  expect(truncation.scrollWidth).toBeGreaterThan(truncation.clientWidth);

  const priorityBadge = card.locator(".glass-badge").first();
  await expect(priorityBadge).toHaveText("critical");
  const priorityStyle = await computedStyle(priorityBadge, [
    "backgroundColor",
    "color",
    "borderRadius",
    "fontFamily",
  ]);
  expect(priorityStyle.backgroundColor).toBe("rgba(139, 69, 69, 0.2)");
  expect(priorityStyle.color).toBe("rgb(224, 165, 165)");
  expect(priorityStyle.borderRadius).toBe("2px");

  // Tailwind dark: variants on release badges must follow the class-based theme.
  const gateBadge = card.locator("span").filter({ hasText: "waits for v0.52.0" });
  const gateStyle = await computedStyle(gateBadge, ["backgroundColor", "color"]);
  if (options.theme === "dark") {
    expect(gateStyle.backgroundColor).toBe("rgb(120, 53, 15)");
    expect(gateStyle.color).toBe("rgb(252, 211, 77)");
  } else {
    expect(gateStyle.backgroundColor).toBe("rgb(254, 243, 199)");
    expect(gateStyle.color).toBe("rgb(180, 83, 9)");
  }

  await expect(card.getByText("Processing...")).toBeVisible();

  if (options.viewport === "desktop") {
    const columnIds = ["col-backlog", "col-progress", "col-review", "col-done"];
    const columnBoxes = [];
    for (const id of columnIds) {
      const columnBox = await box(page.locator(`[data-testid="column-${id}"]`), id);
      expect(columnBox.width).toBeCloseTo(320, 0);
      columnBoxes.push(columnBox);
    }
    for (let index = 1; index < columnBoxes.length; index++) {
      const gap = columnBoxes[index].x - (columnBoxes[index - 1].x + columnBoxes[index - 1].width);
      expect(gap).toBeGreaterThanOrEqual(15);
      expect(gap).toBeLessThanOrEqual(17);
    }

    const boardScroll = page.locator(".overflow-x-auto").first();
    const boardScrollMetrics = await boardScroll.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      overflowX: getComputedStyle(element).overflowX,
    }));
    expect(boardScrollMetrics.overflowX).toBe("auto");
    expect(boardScrollMetrics.scrollWidth).toBeGreaterThan(boardScrollMetrics.clientWidth);

    const columnScroll = page.locator('[data-testid="column-col-backlog"] .overflow-y-auto');
    const columnScrollMetrics = await columnScroll.evaluate((element) => ({
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      overflowY: getComputedStyle(element).overflowY,
    }));
    expect(columnScrollMetrics.overflowY).toBe("auto");
    expect(columnScrollMetrics.scrollHeight).toBeGreaterThan(columnScrollMetrics.clientHeight);
    await columnScroll.evaluate((element) => {
      element.scrollTop = 160;
    });
    expect(await columnScroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await columnScroll.evaluate((element) => {
      element.scrollTop = 0;
    });
  } else {
    const columnBox = await box(
      page.locator('[data-testid="column-col-backlog"]'),
      "mobile backlog column",
    );
    expect(columnBox.width).toBeGreaterThan(350);
    expect(columnBox.width).toBeLessThanOrEqual(390);
    expect(await page.locator('[data-testid="column-col-progress"]').count()).toBe(0);
    await expect(page.getByRole("button", { name: "Backlog", exact: true })).toHaveClass(
      /bg-primary/,
    );
    // Mobile columns must scroll: exactly one bounded vertical scroller
    // (the Column card list) whose bottom brings the last Mission fully
    // into view. Replaces the old clipping characterization.
    const mobileScroller = page.locator('[data-testid="column-col-backlog"] .overflow-y-auto');
    const mobileMetrics = await mobileScroller.evaluate((element) => ({
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      overflowY: getComputedStyle(element).overflowY,
    }));
    expect(mobileMetrics.overflowY).toBe("auto");
    expect(mobileMetrics.scrollHeight).toBeGreaterThan(mobileMetrics.clientHeight);
    // Exactly one vertical scroller between the last card and the board:
    // the Column card list. A second overflow-y-auto ancestor (the old
    // unbounded Habitat mobile wrapper) would make scrolling ambiguous.
    const mobileScrollerCount = await page
      .locator('[data-testid^="feature-card-m-backlog-"]')
      .last()
      .evaluate((element) => {
        let count = 0;
        let parent = element.parentElement;
        while (parent && !parent.classList.contains("md:hidden")) {
          const overflowY = getComputedStyle(parent).overflowY;
          if (overflowY === "auto" || overflowY === "scroll") count++;
          parent = parent.parentElement;
        }
        return count;
      });
    expect(mobileScrollerCount).toBe(1);
    // Real wheel input must do the reaching: start at the top, wheel in
    // bounded steps until scrollTop stops increasing, then measure.
    await mobileScroller.evaluate((element) => {
      element.scrollTop = 0;
    });
    const top0 = await mobileScroller.evaluate((element) => element.scrollTop);
    expect(top0).toBe(0);
    const mobileBox = await mobileScroller.boundingBox();
    expect(mobileBox).not.toBeNull();
    let finalScrollTop = top0;
    if (mobileBox) {
      await page.mouse.move(mobileBox.x + mobileBox.width / 2, mobileBox.y + mobileBox.height / 2);
      for (let step = 0; step < 10; step++) {
        await page.mouse.wheel(0, 400);
        // Wheel input can resolve before the scroll applies (CI load): poll
        // until scrollTop reaches the bottom or is stable for several polls
        // after at least one increase, rather than breaking on a flat read.
        let next = finalScrollTop;
        let reachedBottom = false;
        let sawIncrease = false;
        let stablePolls = 0;
        for (let poll = 0; poll < 100; poll++) {
          await page.waitForTimeout(50);
          const metrics = await mobileScroller.evaluate((element) => ({
            scrollTop: element.scrollTop,
            maxScrollTop: element.scrollHeight - element.clientHeight,
          }));
          next = metrics.scrollTop;
          if (next >= metrics.maxScrollTop) {
            reachedBottom = true;
            break;
          }
          if (next > finalScrollTop) {
            sawIncrease = true;
            stablePolls = 0;
          } else if (sawIncrease) {
            stablePolls++;
            if (stablePolls >= 4) break;
          }
        }
        if (next <= finalScrollTop) break;
        finalScrollTop = next;
        if (reachedBottom) break;
      }
    }
    expect(finalScrollTop).toBeGreaterThan(top0);
    expect(finalScrollTop).toBeGreaterThan(0);
    const mobileReached = await mobileScroller.evaluate((element) => {
      const cards = element.querySelectorAll('[data-testid^="feature-card-m-backlog-"]');
      const last = cards[cards.length - 1];
      if (!last) return null;
      return {
        cardBottom: last.getBoundingClientRect().bottom,
        scrollerBottom: element.getBoundingClientRect().bottom,
      };
    });
    expect(mobileReached).not.toBeNull();
    expect(mobileReached!.cardBottom).toBeLessThanOrEqual(mobileReached!.scrollerBottom + 1);
    // Restore the top of the backlog so the screenshot below (and any later
    // top-card assertions) compare like-for-like with the desktop branch.
    await mobileScroller.evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect
      .poll(() => mobileScroller.evaluate((element) => element.scrollTop))
      .toBe(0);
    await expectNoHorizontalOverflow(page, "mobile board");
  }

  await expectScreenshot(page, `board-${options.viewport}-${options.theme}`);

  if (options.viewport === "desktop") {
    const targetColumn = page.locator('[data-testid="column-col-progress"]');
    const cardBox = await card.boundingBox();
    const targetBox = await targetColumn.boundingBox();
    expect(cardBox).not.toBeNull();
    expect(targetBox).not.toBeNull();
    if (!cardBox || !targetBox) return;

    await page.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(cardBox.x + cardBox.width / 2 + 24, cardBox.y + cardBox.height / 2, {
      steps: 5,
    });
    await page.mouse.move(targetBox.x + 100, targetBox.y + 220, { steps: 20 });
    await page.waitForTimeout(100);
    await page.mouse.up();

    await expect(
      targetColumn.locator('[data-testid="feature-card-m-backlog-01"]'),
    ).toBeVisible();
    await expect(
      page.locator('[data-testid="column-col-backlog"] [data-testid="feature-card-m-backlog-01"]'),
    ).toHaveCount(0);
    expect(recorder.moves).toEqual([
      { missionId: "m-backlog-01", body: { columnId: "col-progress", expectedVersion: 1 } },
    ]);
    await expectScreenshot(page, `board-${options.viewport}-${options.theme}-after-move`);
  } else {
    await page.getByRole("button", { name: "In Progress", exact: true }).click();
    await expect(page.locator('[data-testid="column-col-progress"]')).toBeVisible();
    await expect(page.locator('[data-testid="feature-card-m-progress-01"]')).toBeVisible();
    await expect(page.locator('[data-testid="column-col-backlog"]')).toHaveCount(0);
    await expect(page.getByRole("button", { name: "In Progress", exact: true })).toHaveClass(
      /bg-primary/,
    );
    const pillBox = await box(
      page.getByRole("button", { name: "In Progress", exact: true }),
      "mobile column pill",
    );
    expect(pillBox.height).toBeGreaterThanOrEqual(24);
  }
}

async function assertMission(
  page: Page,
  options: { viewport: ViewportKind; theme: Theme },
  recorder: ApiRecorder,
) {
  await expectReducedMotion(page);

  const header = page.locator("h1").first();
  const headerStyle = await computedStyle(header, [
    "fontFamily",
    "fontSize",
    "fontWeight",
    "color",
  ]);
  expect(headerStyle.fontFamily).toContain("Space Grotesk");
  expect(headerStyle.fontSize).toBe("20px");
  expect(headerStyle.fontWeight).toBe("700");
  expect(headerStyle.color).toBe("rgb(226, 230, 235)");

  const cardStyle = await computedStyle(page.locator(".glass-card").first(), [
    "backgroundColor",
    "borderRadius",
  ]);
  expect(cardStyle.backgroundColor).toBe("rgba(23, 26, 29, 0.85)");
  expect(cardStyle.borderRadius).toBe("8px");

  for (const status of ["In Progress", "Submitted", "Approved", "Rejected"]) {
    await expect(page.getByText(status, { exact: true }).first()).toBeVisible();
  }

  await expectScreenshot(page, `mission-${options.viewport}-${options.theme}`);

  // Task status: open the task detail modal from the Kanban card.
  await page.getByText("Review dialog stacking").click();
  const taskDialog = page.locator('[role="dialog"][aria-label="Review dialog stacking"]');
  await expect(taskDialog).toBeVisible();
  const submittedLabel = taskDialog.getByText("Submitted", { exact: true }).first();
  await expect(submittedLabel).toBeVisible();
  const statusBadge = submittedLabel.locator("..");
  const statusStyle = await computedStyle(statusBadge, ["backgroundColor", "color", "borderRadius"]);
  expect(statusStyle.backgroundColor).toBe("rgba(123, 108, 69, 0.2)");
  expect(statusStyle.color).toBe("rgb(210, 196, 156)");
  expect(statusStyle.borderRadius).toBe("2px");
  const modalStyle = await computedStyle(taskDialog.locator(".glass-modal"), [
    "backgroundColor",
    "borderRadius",
  ]);
  expect(modalStyle.borderRadius).toBe("8px");
  await expectWithinViewport(taskDialog.locator(".glass-modal"), page, "task detail modal");

  await page.keyboard.press("Escape");
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  expect(await page.evaluate(() => document.body.style.overflow)).toBe("");

  // Keyboard focus visibility and edit-form validation.
  const editButton = page.getByRole("button", { name: "Edit", exact: true });
  await editButton.focus();
  expect(await editButton.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
  const editFocusStyle = await computedStyle(editButton, ["boxShadow", "outlineStyle"]);
  expect(editFocusStyle.boxShadow).toContain("2px");
  expect(editFocusStyle.boxShadow).not.toBe("none");
  await page.keyboard.press("Enter");

  const editDialog = page.locator('[role="dialog"]', { hasText: "Edit mission" });
  await expect(editDialog).toBeVisible();
  const titleInput = page.locator('input[id^="edit-mission-title-"]');
  await expect(titleInput).toBeFocused();
  await expect(titleInput).toHaveAttribute("required", "");
  const saveButton = page.getByRole("button", { name: "Save Changes" });
  await titleInput.fill("");
  await expect(saveButton).toBeDisabled();
  await titleInput.fill("Visual regression coverage on Tailwind 3");
  await expect(saveButton).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(editDialog).toHaveCount(0);
  await expect(editButton).toBeFocused();

  // Settings: tab reachability, stacking, focus restoration.
  await page.evaluate(() =>
    (window as unknown as { __visual: { openSettings: () => void } }).__visual.openSettings(),
  );
  const settingsDialog = page.locator('[role="dialog"]', { hasText: "Habitat Settings" });
  await expect(settingsDialog).toBeVisible();
  await expect(settingsDialog.getByRole("button", { name: "General", exact: true })).toBeFocused();
  await expectScreenshot(page, `mission-${options.viewport}-${options.theme}-settings`);

  for (let index = 1; index < SETTINGS_TABS.length; index++) {
    await page.keyboard.press("Tab");
    await expect(
      settingsDialog.getByRole("button", { name: SETTINGS_TABS[index], exact: true }),
    ).toBeFocused();
  }
  const learningLoopTab = settingsDialog.getByRole("button", {
    name: "Learning Loop",
    exact: true,
  });
  await expect(learningLoopTab).toBeFocused();
  const learningFocusStyle = await computedStyle(learningLoopTab, ["outlineStyle"]);
  expect(learningFocusStyle.outlineStyle).not.toBe("none");
  expect(await learningLoopTab.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
  await page.keyboard.press("Enter");
  await expect(settingsDialog.locator('[data-testid="learning-loop-tab"]')).toBeVisible();

  await settingsDialog.getByRole("button", { name: "General", exact: true }).click();
  const deleteButton = settingsDialog.getByRole("button", { name: "Delete Habitat", exact: true });
  await deleteButton.click();
  const confirmDialog = page.getByRole("dialog", { name: "Delete Habitat", exact: true });
  await expect(page.locator('[role="dialog"]')).toHaveCount(2);
  await expect(confirmDialog).toBeVisible();
  const dialogTitles = await page.locator('[role="dialog"] h2').allInnerTexts();
  expect(dialogTitles).toEqual(["Habitat Settings", "Delete Habitat"]);
  const cancelButton = confirmDialog.getByRole("button", { name: "Cancel", exact: true });
  const confirmDeleteButton = confirmDialog.getByRole("button", { name: "Delete", exact: true });
  await expect(cancelButton).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(confirmDeleteButton).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(cancelButton).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(confirmDialog).toHaveCount(0);
  await expect(settingsDialog).toBeVisible();
  await expect(deleteButton).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(settingsDialog).toHaveCount(0);
  expect(recorder.unhandled).toEqual([]);
}

async function assertDashboard(
  page: Page,
  options: { viewport: ViewportKind; theme: Theme },
  recorder: ApiRecorder,
) {
  await expectReducedMotion(page);
  await expectNoHorizontalOverflow(page, `dashboard ${options.viewport}`);

  const bodyBackground = (await computedStyle(page.locator("body"), ["backgroundColor"]))
    .backgroundColor;
  const cardStyle = await computedStyle(page.locator(".glass-card").first(), [
    "backgroundColor",
    "borderRadius",
  ]);
  expect(cardStyle.backgroundColor).toBe("rgba(23, 26, 29, 0.85)");
  expect(cardStyle.borderRadius).toBe("8px");
  const cardBackground = blend(cardStyle.backgroundColor, bodyBackground);

  const line = page.locator(".recharts-line-curve").first();
  const lineStroke = (
    await computedStyle(line, ["stroke"])
  ).stroke;
  expect(lineStroke).toBe("rgb(177, 202, 215)");
  expect(contrastRatio(lineStroke, cardBackground)).toBeGreaterThanOrEqual(4.5);

  const sectors = page.locator(".recharts-sector");
  const sectorFills = await sectors.evaluateAll((elements) =>
    elements.map((element) => getComputedStyle(element).fill),
  );
  expect(sectorFills.length).toBe(9);
  for (const fill of sectorFills) {
    expect(fill).not.toBe("none");
    expect(fill).not.toBe("rgba(0, 0, 0, 0)");
    expect(contrastRatio(fill, cardBackground)).toBeGreaterThanOrEqual(2);
  }
  for (let index = 1; index < sectorFills.length; index++) {
    expect(sectorFills[index]).not.toBe(sectorFills[index - 1]);
  }

  // Node geometry and connector alignment in the React workflow DAG.
  const nodes = await page.locator('[data-testid^="dag-task-"]').evaluateAll((elements) =>
    elements.map((element) => {
      const rect = element.querySelector("rect")!;
      return {
        id: element.getAttribute("data-testid")!.replace("dag-task-", ""),
        x: Number(rect.getAttribute("x")),
        y: Number(rect.getAttribute("y")),
        width: Number(rect.getAttribute("width")),
        height: Number(rect.getAttribute("height")),
        rx: Number(rect.getAttribute("rx")),
      };
    }),
  );
  expect(nodes.map((node) => node.id).sort()).toEqual(["t-wf-1", "t-wf-2", "t-wf-3"]);
  for (const node of nodes) {
    expect(node.width).toBe(160);
    expect(node.height).toBe(48);
    expect(node.rx).toBe(6);
  }
  for (let first = 0; first < nodes.length; first++) {
    for (let second = first + 1; second < nodes.length; second++) {
      const a = nodes[first];
      const b = nodes[second];
      const overlaps =
        a.x < b.x + b.width &&
        a.x + a.width > b.x &&
        a.y < b.y + b.height &&
        a.y + a.height > b.y;
      expect(overlaps, `${a.id} overlaps ${b.id}`).toBe(false);
    }
  }

  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const edges = await page.locator('[data-testid^="dag-gate-"]').evaluateAll((elements) =>
    elements.map((element) => {
      const firstPath = element.querySelector("path")!;
      const length = (firstPath as SVGPathElement).getTotalLength();
      const start = (firstPath as SVGPathElement).getPointAtLength(0);
      const end = (firstPath as SVGPathElement).getPointAtLength(length);
      return {
        id: element.getAttribute("data-testid")!.replace("dag-gate-", ""),
        upstream: element.getAttribute("data-upstream")!,
        downstream: element.getAttribute("data-downstream")!,
        start: { x: start.x, y: start.y },
        end: { x: end.x, y: end.y },
        pathLength: length,
      };
    }),
  );
  expect(edges).toHaveLength(3);
  for (const edge of edges) {
    const upstream = nodeById.get(edge.upstream)!;
    const downstream = nodeById.get(edge.downstream)!;
    expect(edge.pathLength).toBeGreaterThan(10);
    expect(edge.start.x).toBeGreaterThanOrEqual(upstream.x + upstream.width - 1);
    expect(edge.start.x).toBeLessThanOrEqual(upstream.x + upstream.width + 1);
    expect(edge.start.y).toBeGreaterThanOrEqual(upstream.y - 1);
    expect(edge.start.y).toBeLessThanOrEqual(upstream.y + upstream.height + 1);
    expect(edge.end.x).toBeGreaterThanOrEqual(downstream.x - 1);
    expect(edge.end.x).toBeLessThanOrEqual(downstream.x + 1);
    expect(edge.end.y).toBeGreaterThanOrEqual(downstream.y - 1);
    expect(edge.end.y).toBeLessThanOrEqual(downstream.y + downstream.height + 1);
  }

  const satisfiedGate = page.locator('[data-testid="dag-gate-gate-visual-1"]');
  const satisfiedStroke = (await computedStyle(satisfiedGate.locator("path").first(), ["stroke"]))
    .stroke;
  expect(satisfiedStroke).toBe("rgb(34, 197, 94)");
  expect(contrastRatio(satisfiedStroke, cardBackground)).toBeGreaterThanOrEqual(3);

  const dagScroll = page.locator('[data-testid="workflow-dag-view"] .overflow-auto');
  const dagMetrics = await dagScroll.evaluate((element) => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
    overflowX: getComputedStyle(element).overflowX,
  }));
  expect(dagMetrics.overflowX).toBe("auto");
  if (options.viewport === "mobile") {
    expect(dagMetrics.scrollWidth).toBeGreaterThan(dagMetrics.clientWidth);
    await dagScroll.evaluate((element) => {
      element.scrollLeft = 120;
    });
    expect(await dagScroll.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    await dagScroll.evaluate((element) => {
      element.scrollLeft = 0;
    });
  }

  if (options.viewport === "mobile") {
    const chartWidths = await page.locator(".recharts-wrapper").evaluateAll((elements) =>
      elements.map((element) => element.getBoundingClientRect().width),
    );
    for (const width of chartWidths) {
      expect(width).toBeGreaterThan(140);
      expect(width).toBeLessThanOrEqual(390);
    }
  }

  await expectScreenshot(page, `dashboard-${options.viewport}-${options.theme}`);

  // Tooltip contrast and content from a deterministic hover point.
  const firstChart = page.locator(".recharts-wrapper").first();
  const chartBox = await firstChart.boundingBox();
  expect(chartBox).not.toBeNull();
  if (chartBox) {
    await page.mouse.move(
      chartBox.x + chartBox.width * 0.5,
      chartBox.y + chartBox.height * 0.5,
    );
  }
  const tooltip = page.locator(".recharts-tooltip-wrapper").first();
  await expect(tooltip).toBeVisible();
  const tooltipBox = tooltip.locator(".recharts-default-tooltip");
  const tooltipStyle = await computedStyle(tooltipBox, [
    "backgroundColor",
    "color",
    "borderRadius",
  ]);
  expect(tooltipStyle.backgroundColor).toBe("rgb(23, 26, 29)");
  expect(tooltipStyle.color).toBe("rgb(226, 230, 235)");
  expect(tooltipStyle.borderRadius).toBe("6px");
  expect(contrastRatio(tooltipStyle.color, tooltipStyle.backgroundColor)).toBeGreaterThanOrEqual(
    4.5,
  );
  const tooltipText = await tooltip.innerText();
  expect(tooltipText).toContain("Tasks Completed");
  expect(tooltipText).toContain("6/11/2026");
  expect(tooltipText).toContain("3");

  // Gate keyboard focus and detail panel.
  const manualGate = page.locator('[data-testid="dag-gate-gate-visual-2"]');
  await manualGate.focus();
  expect(await manualGate.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
  const gateFocusStyle = await computedStyle(manualGate, ["outlineStyle", "outlineWidth", "outlineColor"]);
  expect(gateFocusStyle.outlineStyle).toBe("solid");
  expect(gateFocusStyle.outlineWidth).toBe("2px");
  expect(gateFocusStyle.outlineColor).toBe("rgb(177, 202, 215)");
  await page.keyboard.press("Enter");
  const gatePanel = page.locator('[data-testid="workflow-gate-panel"]');
  await expect(gatePanel).toBeVisible();
  await expect(gatePanel).toContainText("Gate Detail");
  await expect(gatePanel.locator('[data-testid="gate-state"]')).toHaveText("Waiting");
  await expect(gatePanel.locator('[data-testid="gate-unblock-btn"]')).toBeVisible();
  const panelBox = await box(gatePanel, "gate panel");
  expect(panelBox.width).toBe(320);
  await gatePanel.locator('[data-testid="gate-panel-close"]').click();
  await expect(gatePanel).toHaveCount(0);
  expect(recorder.unhandled).toEqual([]);
}

async function assertWiki(
  page: Page,
  options: { viewport: ViewportKind; theme: Theme },
) {
  await expectReducedMotion(page);
  await expectNoHorizontalOverflow(page, `wiki ${options.viewport}`);

  const h1Style = await computedStyle(page.locator(".prose h1").first(), [
    "fontSize",
    "fontWeight",
    "color",
    "fontFamily",
  ]);
  expect(h1Style.fontSize).toBe("16px");
  expect(h1Style.fontWeight).toBe("600");
  expect(h1Style.color).toBe("rgb(226, 230, 235)");
  expect(h1Style.fontFamily).toContain("Manrope");

  const h2Style = await computedStyle(page.locator(".prose h2").first(), [
    "fontSize",
    "fontWeight",
    "color",
  ]);
  expect(h2Style.fontSize).toBe("14px");
  expect(h2Style.fontWeight).toBe("600");

  const ulStyle = await computedStyle(page.locator(".prose ul").first(), [
    "listStyleType",
    "paddingLeft",
  ]);
  expect(ulStyle.listStyleType).toBe("disc");
  expect(ulStyle.paddingLeft).toBe("24px");
  const olStyle = await computedStyle(page.locator(".prose ol").first(), [
    "listStyleType",
    "paddingLeft",
  ]);
  expect(olStyle.listStyleType).toBe("decimal");
  expect(olStyle.paddingLeft).toBe("24px");
  expect(await page.locator(".prose ul li").count()).toBe(3);
  expect(await page.locator(".prose ol li").count()).toBe(3);
  const strongStyle = await computedStyle(page.locator(".prose strong").first(), ["fontWeight"]);
  expect(strongStyle.fontWeight).toBe("700");

  const link = page.locator(".prose a").first();
  await expect(link).toContainText("runbook link");
  const linkStyle = await computedStyle(link, ["color", "textDecorationLine"]);
  expect(linkStyle.textDecorationLine).toContain("underline");
  if (options.theme === "dark") {
    expect(linkStyle.color).toBe("rgb(96, 165, 250)");
  } else {
    expect(linkStyle.color).toBe("rgb(177, 202, 215)");
  }
  expect(contrastRatio(linkStyle.color, "rgb(12, 14, 16)")).toBeGreaterThanOrEqual(4.5);

  const inlineCode = await computedStyle(page.locator(".prose code").first(), [
    "backgroundColor",
    "fontFamily",
  ]);
  expect(inlineCode.backgroundColor).toBe("rgb(28, 32, 35)");
  expect(inlineCode.fontFamily).toContain("ui-monospace");

  const pre = page.locator(".prose pre").first();
  const preStyle = await computedStyle(pre, [
    "backgroundColor",
    "borderRadius",
    "overflowX",
  ]);
  expect(preStyle.backgroundColor).toBe("rgb(28, 32, 35)");
  expect(preStyle.borderRadius).toBe("6px");
  expect(preStyle.overflowX).toBe("auto");
  await expect(pre.locator("code")).toContainText("export function answer");

  const rteLink = page.locator(".rte-editor a").first();
  const rteLinkStyle = await computedStyle(rteLink, ["color", "textDecorationLine"]);
  expect(rteLinkStyle.textDecorationLine).toContain("underline");
  if (options.theme === "dark") {
    expect(rteLinkStyle.color).toBe("rgb(102, 179, 255)");
  } else {
    expect(rteLinkStyle.color).toBe("rgb(37, 106, 244)");
  }
  const rteH1 = await computedStyle(page.locator(".rte-editor h1").first(), [
    "fontSize",
    "fontWeight",
  ]);
  expect(rteH1.fontSize).toBe("20px");
  expect(rteH1.fontWeight).toBe("700");
  const rteUlStyle = await computedStyle(page.locator(".rte-editor ul").first(), [
    "listStyleType",
    "paddingLeft",
  ]);
  expect(rteUlStyle.listStyleType).toBe("disc");
  expect(rteUlStyle.paddingLeft).toBe("24px");
  await expect(page.locator(".rte-editor pre code")).toContainText("const answer = 42");
  const toolbarButtonStyle = await computedStyle(
    page.locator(".rte-toolbar button").first(),
    ["width", "height", "color"],
  );
  expect(toolbarButtonStyle.width).toBe("28px");
  expect(toolbarButtonStyle.height).toBe("28px");

  await expectScreenshot(page, `wiki-${options.viewport}-${options.theme}`);

  // Editor focus and toolbar behavior.
  const editor = page.locator(".rte-editor");
  await editor.click();
  await expect(editor).toBeFocused();
  expect(await editor.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
  expect(await page.evaluate(() => document.activeElement?.className)).toContain(
    "ProseMirror-focused",
  );
  const editorStyle = await computedStyle(editor, ["fontSize", "lineHeight", "color", "caretColor"]);
  expect(editorStyle.fontSize).toBe("14px");
  expect(editorStyle.lineHeight).toBe("21px");
  expect(editorStyle.color).toBe("rgb(226, 230, 235)");
  expect(editorStyle.caretColor).toBe("rgb(226, 230, 235)");
  await page.keyboard.type(" Focused edit");
  await expect(editor).toContainText("Focused edit");

  const heading2 = page.locator('.rte-toolbar button[title="Heading 2"]');
  await heading2.click();
  await expect(heading2).toHaveClass(/is-active/);
  await expect(editor).toBeFocused();
  const bulletList = page.locator('.rte-toolbar button[title="Bullet List"]');
  await bulletList.click();
  await expect(bulletList).toHaveClass(/is-active/);
  await expect(editor).toBeFocused();
  const codeBlock = page.locator('.rte-toolbar button[title="Code Block"]');
  await codeBlock.click();
  await expect(editor).toBeFocused();

  await expect(page.locator(".rte-wrapper")).toHaveCount(1);
}

async function assertAgents(
  page: Page,
  options: { viewport: ViewportKind; theme: Theme },
  recorder: ApiRecorder,
) {
  await expectReducedMotion(page);
  await expectNoHorizontalOverflow(page, `agents ${options.viewport}`);

  const nav = page.locator(".fixed.bottom-0");
  const trigger = page.getByRole("button", { name: "Register Agent" }).first();
  await expect(trigger).toBeVisible();
  const triggerBox = await expectWithinViewport(trigger, page, "register trigger");
  expect(triggerBox!.height).toBeGreaterThanOrEqual(32);

  if (options.viewport === "desktop") {
    const navStyle = await computedStyle(nav, ["display"]);
    expect(navStyle.display).toBe("none");
  } else {
    const navStyle = await computedStyle(nav, ["display", "position", "paddingBottom"]);
    expect(navStyle.display).toBe("block");
    expect(navStyle.position).toBe("fixed");
    expect(navStyle.paddingBottom).toBe("8px");
    const navControls = nav.locator("a, button");
    const count = await navControls.count();
    expect(count).toBe(5);
    await expect(nav.getByRole("link", { name: "Activity" })).toHaveAttribute(
      "href",
      "/habitats/hab-visual/activity",
    );
    for (let index = 0; index < count; index++) {
      const control = navControls.nth(index);
      const controlBox = await expectWithinViewport(control, page, `mobile nav ${index}`);
      expect(controlBox!.height).toBeGreaterThanOrEqual(44);
      expect(controlBox!.width).toBeGreaterThanOrEqual(44);
    }
    const addTask = nav.getByRole("button", { name: "Add Task" });
    expect((await box(addTask, "add task")).width).toBeGreaterThanOrEqual(44);
  }

  await expectScreenshot(page, `agents-${options.viewport}-${options.theme}`);

  await trigger.click();
  const dialog = page.locator('[role="dialog"][aria-labelledby]', { hasText: "Register Agent" });
  await expect(dialog).toBeVisible();
  await expect(page.locator("#agent-name")).toBeFocused();
  const dialogStyle = await computedStyle(dialog, [
    "width",
    "height",
    "maxHeight",
    "borderRadius",
    "backgroundColor",
  ]);
  if (options.viewport === "desktop") {
    expect(dialogStyle.width).toBe("512px");
    expect(dialogStyle.borderRadius).toBe("8px");
    expect(dialogStyle.backgroundColor).toBe("rgb(12, 14, 16)");
  } else {
    expect(dialogStyle.width).toBe("390px");
    expect(dialogStyle.height).toBe("844px");
    expect(dialogStyle.maxHeight).toBe("100%");
    expect(dialogStyle.borderRadius).toBe("0px");
  }
  await expectWithinViewport(dialog, page, "registration dialog");

  const controls = dialog.locator("input, select, button");
  const controlCount = await controls.count();
  expect(controlCount).toBe(6);
  for (let index = 0; index < controlCount; index++) {
    const controlBox = await expectWithinViewport(controls.nth(index), page, `dialog control ${index}`);
    if (options.viewport === "mobile") {
      expect(controlBox!.height).toBeGreaterThanOrEqual(36);
      expect(controlBox!.width).toBeGreaterThanOrEqual(44);
    }
  }

  await expectScreenshot(page, `agents-${options.viewport}-${options.theme}-dialog`);

  // Validation: empty name blocks submission and surfaces inline error.
  const submit = dialog.getByRole("button", { name: "Register Agent" });
  await submit.click();
  await expect(dialog.getByText("Agent name is required")).toBeVisible();
  await expect(dialog).toBeVisible();
  expect(recorder.agentCreates).toHaveLength(0);

  await dialog.locator("#agent-name").fill("Visual Agent");
  await dialog.locator("#agent-type").selectOption("codex");
  await dialog.locator("#agent-domain").selectOption("frontend");
  await dialog.locator("#agent-capabilities").fill("typescript, playwright");
  await submit.click();

  const registered = page.locator('[role="dialog"][aria-labelledby]', { hasText: "Agent Registered" });
  await expect(registered).toBeVisible();
  expect(recorder.agentCreates).toEqual([
    {
      name: "Visual Agent",
      type: "codex",
      domain: "frontend",
      capabilities: ["typescript", "playwright"],
    },
  ]);
  await expect(registered.locator("pre")).toContainText("ORCY_AGENT_ID=ag-visual-created");
  await expect(registered.locator("pre")).toContainText("ORCY_API_KEY=orcy_visual_key");
  const nextSteps = registered.locator(".rounded.bg-blue-50");
  const nextStepsStyle = await computedStyle(nextSteps, ["backgroundColor", "color"]);
  if (options.theme === "dark") {
    expect(normalizedSrgb(nextStepsStyle.backgroundColor)).toEqual([30, 58, 138, 0.3]);
    expect(nextStepsStyle.color).toBe("rgb(147, 197, 253)");
  } else {
    expect(nextStepsStyle.backgroundColor).toBe("rgb(239, 246, 255)");
    expect(nextStepsStyle.color).toBe("rgb(30, 64, 175)");
  }
  await expectWithinViewport(
    registered.getByRole("button", { name: "Done", exact: true }),
    page,
    "done button",
  );
  await page.keyboard.press("Escape");
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(recorder.unhandled).toEqual([]);
}

for (const surface of SURFACES) {
  for (const viewport of VIEWPORTS) {
    for (const theme of THEMES) {
      test(`${surface} · ${viewport} · ${theme}`, async ({ page }) => {
        const tracked = trackPage(page);
        const recorder = await openVisualSurface(page, { surface, viewport, theme });
        if (surface === "board") await assertBoard(page, { viewport, theme }, recorder);
        if (surface === "mission") await assertMission(page, { viewport, theme }, recorder);
        if (surface === "dashboard") await assertDashboard(page, { viewport, theme }, recorder);
        if (surface === "wiki") await assertWiki(page, { viewport, theme });
        if (surface === "agents") await assertAgents(page, { viewport, theme }, recorder);
        expect(tracked.pageErrors).toEqual([]);
        expect(tracked.consoleErrors).toEqual([]);
        expect(recorder.unhandled).toEqual([]);
      });
    }
  }
}
