import { test, expect, type Page } from "@playwright/test";
import { build } from "vite";
import path from "node:path";
import { fileURLToPath } from "node:url";

const uiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const entry = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
  import { MemoryRouter } from "react-router-dom";
  import { WorkflowPreviewSvg } from "./src/components/workflow/WorkflowPreviewSvg.tsx";
  import { WorkflowDagView } from "./src/components/workflow/WorkflowDagView.tsx";

  const cfg = window.__WORKFLOW_HARNESS__;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  createRoot(document.getElementById("root")).render(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(
          "div",
          { style: { padding: "16px", display: "grid", gap: "24px" } },
          cfg.preview
            ? React.createElement(WorkflowPreviewSvg, {
                tasks: cfg.preview.tasks,
                gates: cfg.preview.gates,
              })
            : null,
          cfg.live
            ? React.createElement(WorkflowDagView, {
                missionId: cfg.live.missionId,
                tasks: cfg.live.tasks,
                isAdmin: cfg.live.isAdmin,
              })
            : null,
        ),
      ),
    ),
  );
`;

let cachedBundleCode: string | null = null;

async function getBundleCode(): Promise<string> {
  if (cachedBundleCode) return cachedBundleCode;
  const result = await build({
    configFile: false,
    root: uiRoot,
    logLevel: "silent",
    build: {
      write: false,
      rollupOptions: {
        input: "virtual:workflow-parallel-gates",
        plugins: [
          {
            name: "workflow-parallel-gates-fixture",
            resolveId(id) {
              if (id === "virtual:workflow-parallel-gates") return "\0workflow-parallel-gates";
              if (id.startsWith("./src/")) return path.resolve(uiRoot, id);
            },
            load(id) {
              if (id === "\0workflow-parallel-gates") return entry;
            },
          },
        ],
      },
    },
  });
  if (Array.isArray(result) || !("output" in result)) {
    throw new Error("Expected a single browser bundle");
  }
  const chunk = result.output.find((item) => item.type === "chunk");
  if (!chunk) throw new Error("Browser bundle was not generated");
  cachedBundleCode = chunk.code;
  return chunk.code;
}

async function getSvgPathMidpointClientCoords(
  page: Page,
  gateId: string,
  options?: { lengthFraction?: number; normalOffsetPx?: number },
) {
  const lengthFraction = options?.lengthFraction ?? 0.5;
  const normalOffsetPx = options?.normalOffsetPx ?? 0;
  return page.evaluate(
    ({ id, fraction, offset }) => {
      const group = document.querySelector(`[data-testid="dag-gate-${id}"]`);
      if (!group) throw new Error(`Missing gate group for ${id}`);
      const visiblePath = group.querySelector("path");
      if (!(visiblePath instanceof SVGPathElement)) {
        throw new Error(`Missing SVGPathElement for ${id}`);
      }
      const ctm = visiblePath.getScreenCTM();
      if (!ctm) throw new Error(`Missing CTM for ${id}`);
      const len = visiblePath.getTotalLength();
      const targetLen = len * fraction;
      const svgPt = visiblePath.getPointAtLength(targetLen);
      let clientPt = new DOMPoint(svgPt.x, svgPt.y).matrixTransform(ctm);
      if (offset !== 0 && len > 2) {
        const prev = visiblePath.getPointAtLength(Math.max(0, targetLen - 1));
        const next = visiblePath.getPointAtLength(Math.min(len, targetLen + 1));
        const prevClient = new DOMPoint(prev.x, prev.y).matrixTransform(ctm);
        const nextClient = new DOMPoint(next.x, next.y).matrixTransform(ctm);
        const dx = nextClient.x - prevClient.x;
        const dy = nextClient.y - prevClient.y;
        const mag = Math.hypot(dx, dy) || 1;
        clientPt = new DOMPoint(
          clientPt.x + (-dy / mag) * offset,
          clientPt.y + (dx / mag) * offset,
        );
      }
      const hit = document.elementFromPoint(clientPt.x, clientPt.y);
      const hitGate =
        hit?.closest('[data-testid^="dag-gate-"]')?.getAttribute("data-testid") ?? null;
      const hitIsTransparentStrip =
        hit instanceof SVGPathElement &&
        (() => {
          const style = getComputedStyle(hit);
          return (
            style.pointerEvents === "stroke" &&
            style.strokeWidth === "12px" &&
            (style.stroke === "rgba(0, 0, 0, 0)" || style.stroke === "transparent")
          );
        })();
      return { x: clientPt.x, y: clientPt.y, hitGate, hitIsTransparentStrip };
    },
    { id: gateId, fraction: lengthFraction, offset: normalOffsetPx },
  );
}

test("parallel and unrelated gates render accurately in preview and are pointer- and keyboard-selectable in live DAG", async ({
  page,
}) => {
  const code = await getBundleCode();
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  const gatesState = [
    {
      id: "gate-manual",
      workflowId: "wf-1",
      upstreamTaskId: "task-a",
      downstreamTaskId: "task-b",
      gateType: "on_manual",
      satisfied: false,
      satisfiedAt: null as string | null,
      satisfiedByEventId: null as string | null,
      matchConfig: null,
      condition: null,
      recoveryTaskId: null,
      recoveryDepth: null,
    },
    {
      id: "gate-complete",
      workflowId: "wf-1",
      upstreamTaskId: "task-a",
      downstreamTaskId: "task-b",
      gateType: "on_complete",
      satisfied: true,
      satisfiedAt: "2026-06-21T11:00:00Z",
      satisfiedByEventId: "evt-1",
      matchConfig: null,
      condition: null,
      recoveryTaskId: null,
      recoveryDepth: null,
    },
    {
      id: "gate-approve",
      workflowId: "wf-1",
      upstreamTaskId: "task-b",
      downstreamTaskId: "task-c",
      gateType: "on_approve",
      satisfied: false,
      satisfiedAt: null,
      satisfiedByEventId: null,
      matchConfig: null,
      condition: null,
      recoveryTaskId: null,
      recoveryDepth: null,
    },
  ];
  const unblockCalls: string[] = [];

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
    if (method === "GET" && pathname === "/api/missions/m-1/workflow") {
      return route.fulfill({
        json: {
          workflow: {
            id: "wf-1",
            missionId: "m-1",
            habitatId: "hab-1",
            status: "active",
            version: 1,
            failureHandler: null,
            joinSpecs: null,
            createdAt: "2026-06-21T10:00:00Z",
          },
          gates: gatesState,
        },
      });
    }
    const unblockMatch = /^\/api\/workflows\/wf-1\/gates\/([^/]+)\/unblock$/.exec(pathname);
    if (method === "POST" && unblockMatch) {
      const gateId = unblockMatch[1];
      unblockCalls.push(gateId);
      const target = gatesState.find((g) => g.id === gateId);
      if (target) {
        target.satisfied = true;
        target.satisfiedAt = "2026-06-21T11:05:00Z";
        target.satisfiedByEventId = "evt-manual";
      }
      return route.fulfill({ json: { satisfied: true } });
    }
    return route.fulfill({ status: 404, json: { error: `Unhandled ${method} ${pathname}` } });
  });

  await page.goto("http://127.0.0.1/");
  await page.evaluate(() => {
    (window as unknown as { __WORKFLOW_HARNESS__: unknown }).__WORKFLOW_HARNESS__ = {
      preview: {
        tasks: [
          { key: "build", title: "Build" },
          { key: "test", title: "Test" },
          { key: "deploy", title: "Deploy" },
        ],
        gates: [
          { upstreamTaskKey: "build", downstreamTaskKey: "test", gateType: "on_complete" },
          { upstreamTaskKey: "build", downstreamTaskKey: "test", gateType: "on_manual" },
          { upstreamTaskKey: "test", downstreamTaskKey: "deploy", gateType: "on_approve" },
        ],
      },
      live: {
        missionId: "m-1",
        isAdmin: true,
        tasks: [
          { id: "task-a", title: "Build", status: "done", missionId: "m-1", habitatId: "hab-1" },
          { id: "task-b", title: "Test", status: "pending", missionId: "m-1", habitatId: "hab-1" },
          { id: "task-c", title: "Deploy", status: "pending", missionId: "m-1", habitatId: "hab-1" },
        ],
      },
    };
  });
  await page.addScriptTag({ content: code, type: "module" });

  await expect(page.getByTestId("preview-gate-2")).toBeVisible();
  await expect(page.getByTestId("dag-gate-gate-manual")).toBeVisible();

  // Verify preview renders all 3 gates with distinct paths and exact types/endpoints
  const previewEdges = await page.evaluate(() => {
    const els = [...document.querySelectorAll('[data-testid^="preview-gate-"]')];
    return els.map((el) => ({
      testId: el.getAttribute("data-testid"),
      upstream: el.getAttribute("data-upstream"),
      downstream: el.getAttribute("data-downstream"),
      gateType: el.getAttribute("data-gate-type"),
      label: el.querySelector("text")?.textContent,
      d: el.querySelector("path")?.getAttribute("d"),
    }));
  });
  expect(previewEdges).toHaveLength(3);
  expect(new Set(previewEdges.map((e) => e.d)).size).toBe(3);
  expect(previewEdges.map((e) => [e.upstream, e.downstream, e.gateType, e.label])).toEqual([
    ["build", "test", "on_complete", "On Complete"],
    ["build", "test", "on_manual", "On Manual"],
    ["test", "deploy", "on_approve", "On Approve"],
  ]);

  // Real pointer hit testing on each distinct live SVG path, including a 4px normal offset
  // outside the 2px visible stroke (verifies the 12px transparent hit target without label overlap)
  const completePt = await getSvgPathMidpointClientCoords(page, "gate-complete", {
    lengthFraction: 0.25,
    normalOffsetPx: 4,
  });
  expect(completePt.hitGate).toBe("dag-gate-gate-complete");
  expect(completePt.hitIsTransparentStrip).toBe(true);
  await page.mouse.click(completePt.x, completePt.y);
  await expect(page.getByTestId("workflow-gate-panel")).toHaveAttribute(
    "data-gate-id",
    "gate-complete",
  );
  await expect(page.getByTestId("gate-state")).toHaveText("Satisfied");
  await expect(page.getByTestId("gate-unblock-btn")).toHaveCount(0);

  const manualPt = await getSvgPathMidpointClientCoords(page, "gate-manual", {
    lengthFraction: 0.25,
    normalOffsetPx: 4,
  });
  expect(manualPt.hitGate).toBe("dag-gate-gate-manual");
  expect(manualPt.hitIsTransparentStrip).toBe(true);
  await page.mouse.click(manualPt.x, manualPt.y);
  await expect(page.getByTestId("workflow-gate-panel")).toHaveAttribute(
    "data-gate-id",
    "gate-manual",
  );
  await expect(page.getByTestId("gate-state")).toHaveText("Waiting");
  await expect(page.getByTestId("gate-unblock-btn")).toBeVisible();

  await page.getByTestId("gate-unblock-btn").click();
  await expect.poll(() => unblockCalls).toEqual(["gate-manual"]);
  await expect(page.getByTestId("gate-state")).toHaveText("Satisfied");
  await expect(page.getByTestId("gate-unblock-btn")).toHaveCount(0);

  // Unrelated gate remains intact and independently selectable
  const approvePt = await getSvgPathMidpointClientCoords(page, "gate-approve");
  expect(approvePt.hitGate).toBe("dag-gate-gate-approve");
  await page.mouse.click(approvePt.x, approvePt.y);
  await expect(page.getByTestId("workflow-gate-panel")).toHaveAttribute(
    "data-gate-id",
    "gate-approve",
  );
  await expect(page.getByTestId("gate-state")).toHaveText("Waiting");

  // Keyboard selection semantics across parallel gates
  await page.getByTestId("dag-gate-gate-complete").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("workflow-gate-panel")).toHaveAttribute(
    "data-gate-id",
    "gate-complete",
  );
  await expect(page.getByTestId("dag-gate-gate-complete")).toHaveAttribute("aria-pressed", "true");

  await page.getByTestId("dag-gate-gate-manual").focus();
  await page.keyboard.press("Space");
  await expect(page.getByTestId("workflow-gate-panel")).toHaveAttribute(
    "data-gate-id",
    "gate-manual",
  );
  await expect(page.getByTestId("dag-gate-gate-manual")).toHaveAttribute("aria-pressed", "true");

  expect(pageErrors).toEqual([]);
});

test("dense, parallel, and reverse-direction layouts keep every gate pointer-selectable and preserve non-admin guard", async ({
  page,
}) => {
  const code = await getBundleCode();
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  const denseGates = [
    { id: "g-ab-1", upstreamTaskId: "a", downstreamTaskId: "b", gateType: "on_complete", satisfied: true },
    { id: "g-ab-2", upstreamTaskId: "a", downstreamTaskId: "b", gateType: "on_manual", satisfied: false },
    { id: "g-ab-3", upstreamTaskId: "a", downstreamTaskId: "b", gateType: "on_signal", satisfied: false },
    { id: "g-ba-rev", upstreamTaskId: "b", downstreamTaskId: "a", gateType: "on_fail", satisfied: false },
    { id: "g-ac", upstreamTaskId: "a", downstreamTaskId: "c", gateType: "on_complete", satisfied: true },
    { id: "g-bd-1", upstreamTaskId: "b", downstreamTaskId: "d", gateType: "on_approve", satisfied: false },
    { id: "g-bd-2", upstreamTaskId: "b", downstreamTaskId: "d", gateType: "on_automation", satisfied: false },
    { id: "g-cd", upstreamTaskId: "c", downstreamTaskId: "d", gateType: "on_complete", satisfied: false },
  ].map((g) => ({
    ...g,
    workflowId: "wf-dense",
    satisfiedAt: g.satisfied ? "2026-06-21T10:00:00Z" : null,
    satisfiedByEventId: g.satisfied ? "evt-ok" : null,
    matchConfig: null,
    condition: null,
    recoveryTaskId: null,
    recoveryDepth: null,
  }));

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
    if (method === "GET" && pathname === "/api/missions/m-dense/workflow") {
      return route.fulfill({
        json: {
          workflow: {
            id: "wf-dense",
            missionId: "m-dense",
            habitatId: "hab-1",
            status: "active",
            version: 1,
            failureHandler: null,
            joinSpecs: null,
            createdAt: "2026-06-21T10:00:00Z",
          },
          gates: denseGates,
        },
      });
    }
    return route.fulfill({ status: 404, json: { error: `Unhandled ${method} ${pathname}` } });
  });

  await page.goto("http://127.0.0.1/");
  await page.evaluate(() => {
    (window as unknown as { __WORKFLOW_HARNESS__: unknown }).__WORKFLOW_HARNESS__ = {
      preview: {
        tasks: [
          { key: "a", title: "Step A" },
          { key: "b", title: "Step B" },
          { key: "c", title: "Step C" },
          { key: "d", title: "Step D" },
        ],
        gates: [
          { upstreamTaskKey: "a", downstreamTaskKey: "b", gateType: "on_complete" },
          { upstreamTaskKey: "a", downstreamTaskKey: "b", gateType: "on_manual" },
          { upstreamTaskKey: "b", downstreamTaskKey: "a", gateType: "on_fail" },
          { upstreamTaskKey: "b", downstreamTaskKey: "d", gateType: "on_approve" },
          { upstreamTaskKey: "c", downstreamTaskKey: "d", gateType: "on_signal" },
        ],
      },
      live: {
        missionId: "m-dense",
        isAdmin: false,
        tasks: [
          { id: "a", title: "Step A", status: "done", missionId: "m-dense", habitatId: "hab-1" },
          { id: "b", title: "Step B", status: "failed", missionId: "m-dense", habitatId: "hab-1" },
          { id: "c", title: "Step C", status: "done", missionId: "m-dense", habitatId: "hab-1" },
          { id: "d", title: "Step D", status: "pending", missionId: "m-dense", habitatId: "hab-1" },
        ],
      },
    };
  });
  await page.addScriptTag({ content: code, type: "module" });

  await expect(page.getByTestId("dag-gate-g-cd")).toBeVisible();

  // Verify no preview or live edge is clipped outside its SVG viewport
  const clippingCheck = await page.evaluate(() => {
    const svgs = [...document.querySelectorAll("svg")];
    return svgs.map((svg) => {
      const svgRect = svg.getBoundingClientRect();
      const labels = [...svg.querySelectorAll("text")].map((t) => {
        const r = t.getBoundingClientRect();
        return {
          text: t.textContent,
          inside:
            r.left >= svgRect.left - 1 &&
            r.right <= svgRect.right + 1 &&
            r.top >= svgRect.top - 1 &&
            r.bottom <= svgRect.bottom + 1,
        };
      });
      return { clipped: labels.filter((l) => !l.inside) };
    });
  });
  expect(clippingCheck.every((s) => s.clipped.length === 0)).toBe(true);

  // Every single gate in the dense + parallel + reverse layout must be pointer-selectable at its path midpoint
  for (const gate of denseGates) {
    const pt = await getSvgPathMidpointClientCoords(page, gate.id);
    expect(pt.hitGate).toBe(`dag-gate-${gate.id}`);
    await page.mouse.click(pt.x, pt.y);
    await expect(page.getByTestId("workflow-gate-panel")).toHaveAttribute("data-gate-id", gate.id);
  }

  // Non-admin selecting pending manual gate cannot unblock
  const manualPt = await getSvgPathMidpointClientCoords(page, "g-ab-2");
  await page.mouse.click(manualPt.x, manualPt.y);
  await expect(page.getByTestId("workflow-gate-panel")).toHaveAttribute("data-gate-id", "g-ab-2");
  await expect(page.getByTestId("gate-unblock-btn")).toHaveCount(0);
  await expect(page.getByText(/Admin access required to manually unblock gates\./)).toBeVisible();

  expect(pageErrors).toEqual([]);
});
