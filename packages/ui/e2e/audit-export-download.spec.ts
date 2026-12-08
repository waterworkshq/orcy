/**
 * Issue #281 — the Audit Export dialog must save the attachment the server
 * serves, in every format it offers.
 *
 * The routed Activity page, real dialog, session provider and toaster are bundled around the
 * production API client and transport (no services started) and clicked in
 * Chrome; the saved file is read back from disk. The attachments it receives
 * are byte recordings of the served audit export route (see the fixture's
 * `$recorded`); `AuditExportModal.served.test.tsx` drives the same transport
 * against the live route.
 */
import { test, expect, type Page, type Download } from "@playwright/test";
import { build } from "vite";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const uiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type Format = "csv" | "json" | "jsonl";
interface Served {
  status: number;
  headers: Record<string, string>;
  body: string;
}
interface ServedAttachments {
  twoEvents: Record<Format, Served>;
  noEvents: Record<Format, Served>;
  unauthenticated: Served;
}
/** One request the page sent, as it went on the wire. */
interface WireRequest {
  method: string;
  pathname: string;
  search: string;
  authorization: string | null;
}
interface Observed {
  /** Every Blob the production code handed to the browser. */
  objectUrls: { type: string; size: number }[];
  /** Turns true one task after the transport finished reading a response body. */
  settled: boolean;
}

/** Byte recordings of what the served audit export route returns. */
const attachments = JSON.parse(
  readFileSync(path.join(uiRoot, "e2e/audit-export-download.fixture.json"), "utf8"),
) as ServedAttachments;
/** The Habitat the recordings were made for; the dialog derives the filename from its id. */
const HABITAT_ID = "551f9550-3216-4d42-a5c1-72444a211d9a";
/** Frozen in the page so the date-stamped filename is deterministic. */
const NOW = new Date("2026-12-09T10:00:00Z");
const REFUSAL = (JSON.parse(attachments.unauthenticated.body) as { error: string }).error;

const entry = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { SessionStateProvider, useAccountSession } from "./src/lib/sessionState.tsx";
  import { ActivityPage } from "./src/pages/ActivityPage.tsx";
  import { MemoryRouter, Route, Routes } from "react-router-dom";
  import { GlassToaster } from "./src/components/ui/Toast.tsx";
  function Workspace() {
    const session = useAccountSession();

    return React.createElement(React.Fragment, null,
      React.createElement("button", { id: "switch-account", onClick: () => {
        session.logout();
        session.completeAuthentication(session.beginAuthentication(), "bob-token");
      } }, "Sign in as Bob"),
      React.createElement(MemoryRouter, { initialEntries: ["/habitats/${HABITAT_ID}/activity"] },
        React.createElement(Routes, null, React.createElement(Route, { path: "/habitats/:habitatId/activity", element: React.createElement(ActivityPage) }))),
      React.createElement(GlassToaster));
  }
  createRoot(document.getElementById("root")).render(
    React.createElement(SessionStateProvider, null, React.createElement(Workspace)));
`;

const bundle = build({
  configFile: false,
  root: uiRoot,
  logLevel: "silent",
  build: {
    write: false,
    rollupOptions: {
      input: "virtual:audit-export-download",
      plugins: [{
        name: "audit-export-download-fixture",
        resolveId(id) {
          if (id === "virtual:audit-export-download") return "\0audit-export-download";
          if (id.startsWith("./src/")) return path.resolve(uiRoot, id);
        },
        load(id) { if (id === "\0audit-export-download") return entry; },
      }],
    },
  },
}).then((result) => {
  if (Array.isArray(result) || !("output" in result)) throw new Error("Expected a single browser bundle");
  const chunk = result.output.find((item) => item.type === "chunk");
  if (!chunk) throw new Error("Browser bundle was not generated");
  return chunk.code;
});

/**
 * Loads the bundled dialog with an account token in its store. Every request
 * is answered by `respond`; a returned promise holds the response, which is how
 * an in-flight export is outrun. Returns the requests the page sent, the files
 * the browser saved, and `saved()`, which resolves with the next file.
 */
async function openWorkspace(page: Page, respond: () => Served | Promise<Served>) {
  const requests: WireRequest[] = [];
  const downloads: Download[] = [];
  const waiting: Array<(download: Download) => void> = [];
  page.on("download", (download) => { downloads.push(download); waiting.shift()?.(download); });
  await page.clock.setFixedTime(NOW);
  await page.addInitScript(() => {
    localStorage.setItem("orcy_token", "alice-token");
    // Observation only: every wrapper calls straight through to the browser.
    const observed = window as unknown as Observed;
    observed.objectUrls = [];
    const createObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (object: Blob | MediaSource) => {
      observed.objectUrls.push({ type: (object as Blob).type, size: (object as Blob).size });
      return createObjectURL(object);
    };
    for (const read of ["blob", "json"] as const) {
      const original = Response.prototype[read];
      Response.prototype[read] = async function (this: Response) {
        const value = await original.call(this);
        setTimeout(() => { observed.settled = true; }, 0);
        return value;
      } as typeof Response.prototype[typeof read];
    }
  });
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/") {
      return route.fulfill({ status: 200, contentType: "text/html", body: '<div id="root"></div>' });
    }
    if (!url.pathname.endsWith("/audit/export")) {
      return route.fulfill({ json: url.pathname.endsWith("/anomalies") ? { anomalies: [] } : { events: [], total: 0 } });
    }
    requests.push({ method: request.method(), pathname: url.pathname, search: url.search, authorization: request.headers().authorization ?? null });
    const served = await respond();
    await route.fulfill({ status: served.status, headers: served.headers, body: served.body });
  });
  await page.goto("http://127.0.0.1/");
  await page.addScriptTag({ content: await bundle, type: "module" });
  await page.getByRole("button", { name: "Export Audit Log" }).click();
  const dialog = page.getByRole("dialog", { name: "Export Audit Log" });
  await expect(dialog).toBeVisible();
  return {
    requests,
    downloads,
    dialog,
    saved: () => new Promise<Download>((resolve) => { waiting.push(resolve); }),
  };
}

/** What the observation wrappers in the page recorded. */
const observed = (page: Page) => page.evaluate(() => {
  const { objectUrls, settled } = window as unknown as Observed;
  return { objectUrls, settled };
});

/** Selects the format and clicks Export. */
async function exportAs(page: Page, format: Format): Promise<void> {
  const dialog = page.getByRole("dialog", { name: "Export Audit Log" });
  await dialog.getByLabel("Format").selectOption(format);
  await dialog.getByRole("button", { name: "Export", exact: true }).click();
}

/** The bytes the browser wrote to disk for a download. */
async function savedBytes(download: Download): Promise<Buffer> {
  return readFileSync((await download.path())!);
}

/** Every event in a saved file, read back with the format's own parser. */
function eventIds(format: Format, bytes: Buffer): string[] {
  const text = bytes.toString("utf8");
  if (format === "json") return (JSON.parse(text) as { id: string }[]).map((event) => event.id);
  const lines = text.split("\n").filter(Boolean);
  if (format === "jsonl") return lines.map((line) => (JSON.parse(line) as { id: string }).id);
  return lines.slice(1).map((line) => line.split(",")[0]);
}

for (const population of ["twoEvents", "noEvents"] as const) {
  for (const format of ["csv", "json", "jsonl"] as const) {
    test(`the dialog saves the served ${population} ${format} attachment verbatim`, async ({ page }) => {
      const served = attachments[population][format];
      const workspace = await openWorkspace(page, () => served);
      const next = workspace.saved();
      await exportAs(page, format);
      const download = await next;

      // The request the dialog sent: authenticated, on the served route, for the selected format.
      expect(workspace.requests).toEqual([{
        method: "GET",
        pathname: `/api/habitats/${HABITAT_ID}/audit/export`,
        search: `?format=${format}`,
        authorization: "Bearer alice-token",
      }]);

      // The saved file is the served attachment: its bytes, its MIME, a dated name.
      const bytes = await savedBytes(download);
      expect(bytes).toEqual(Buffer.from(served.body, "utf8"));
      expect((await observed(page)).objectUrls).toEqual([
        { type: served.headers["content-type"], size: Buffer.byteLength(served.body) },
      ]);
      expect(download.suggestedFilename()).toBe(`audit-${HABITAT_ID.slice(0, 8)}-2026-12-09.${format}`);
      expect(eventIds(format, bytes)).toEqual(
        population === "twoEvents" ? ["task_event:export-0001", "task_event:export-0002"] : [],
      );
      await expect(page.getByText("Audit log exported")).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(workspace.downloads).toEqual([download]);
    });
  }
}

test("a refused export reports the server's reason and saves nothing", async ({ page }) => {
  let refused = true;
  const workspace = await openWorkspace(page, () => (refused ? attachments.unauthenticated : attachments.twoEvents.jsonl));
  await exportAs(page, "jsonl");
  await expect(page.getByText(REFUSAL, { exact: true })).toBeVisible();
  await expect(workspace.dialog.getByRole("button", { name: "Export", exact: true })).toBeEnabled();
  await expect(workspace.dialog).toBeVisible();
  expect((await observed(page)).objectUrls).toEqual([]);
  expect(workspace.downloads).toEqual([]);

  // The refusal left the dialog usable: the next attempt saves its attachment.
  refused = false;
  const retried = workspace.saved();
  await exportAs(page, "jsonl");
  expect(await savedBytes(await retried)).toEqual(Buffer.from(attachments.twoEvents.jsonl.body, "utf8"));
});

test("an export that arrives after the account changed saves nothing and says nothing", async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let arrive!: () => void;
  const arrived = new Promise<void>((resolve) => { arrive = resolve; });
  const workspace = await openWorkspace(page, async () => {
    arrive();
    await gate;
    return attachments.twoEvents.csv;
  });
  await exportAs(page, "csv");
  await arrived;
  await page.getByRole("button", { name: "Sign in as Bob" }).click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("orcy_token"))).toBe("bob-token");
  release();
  await expect.poll(() => observed(page).then((state) => state.settled)).toBe(true);
  expect((await observed(page)).objectUrls).toEqual([]);
  expect(workspace.downloads).toEqual([]);
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
});
