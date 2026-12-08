/**
 * Issue #281 — the Audit Export dialog must save the attachment the server
 * serves, in every format it offers.
 *
 * A CROSSING test, not a mocked one (same technique as
 * `settings/AutomationTab.simulate.test.tsx`). The mounted dialog uses the
 * production API client and transport (`api/transport.ts`), and its request
 * travels over a real HTTP socket to a REAL Fastify instance serving the REAL
 * `auditExportRoutes`: real auth policy, real Habitat authorization, real
 * filters and a real test database, carrying a real human JWT. Only the URL
 * origin is supplied by the test. The attachment the transport hands to the
 * browser is read at the `URL.createObjectURL` boundary and compared, byte for
 * byte, with what the same route served to an independent request.
 *
 * The @orcy/api sources are loaded by runtime-computed dynamic import so the
 * ui tsc program keeps its rootDir fence (TS6059).
 */
import React from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast as sonnerToast } from "sonner";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AuditExportModal } from "./AuditExportModal.js";

type Format = "csv" | "json" | "jsonl";
const FORMATS: Format[] = ["csv", "json", "jsonl"];

const HUMAN_ID = "audit-export-human";

/** Two Task events; the titles around them carry commas, quotes and a non-ASCII character. */
const EVENTS = [
  { id: "export-0001", action: "created", at: "2026-01-02T03:04:05.000Z", metadata: {} },
  { id: "export-0002", action: "updated", at: "2026-01-02T03:04:06.000Z", metadata: { note: "=SUM(A1)" } },
];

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
let getDb: () => any;
let schema: any;
let habitatService: any;
let missionRepo: any;
let taskRepo: any;
let baseUrl = "";
let jwt: any;
let signingKey = "";

interface WireRequest {
  method: string;
  pathname: string;
  search: string;
  authorization: string | null;
}

/** Every request the production transport put on the wire. */
const wire: WireRequest[] = [];

const originalFetch = globalThis.fetch;
const originalJwtSecret = process.env.JWT_SECRET;

beforeAll(async () => {
  signingKey = randomBytes(32).toString("hex");
  process.env.JWT_SECRET = signingKey;

  const Fastify = requireFromApi("fastify");
  jwt = requireFromApi("jsonwebtoken");

  (await apiModule("middleware/jwt-verification.ts")).setJwtSecret(signingKey);
  const { auditExportRoutes } = await apiModule("routes/auditExport.ts");
  const { registerErrorHandler } = await apiModule("errors/plugin.ts");
  const db = await apiModule("db/index.ts");
  initTestDb = db.initTestDb;
  closeDb = db.closeDb;
  getDb = db.getDb;
  schema = await apiModule("db/schema/index.ts");
  habitatService = await apiModule("services/habitatService.ts");
  missionRepo = await apiModule("repositories/mission.ts");
  taskRepo = await apiModule("repositories/task.ts");

  app = Fastify({ logger: false });
  await registerErrorHandler(app);
  await app.register(auditExportRoutes, { prefix: "/api" });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  // The browser's base URL is the only thing the test supplies: the path, the
  // query string and the credential all come from the production transport.
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(typeof input === "string" ? input : input.url, baseUrl);
    wire.push({
      method: init?.method ?? "GET",
      pathname: url.pathname,
      search: url.search,
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return originalFetch(url, init);
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await app?.close();
  closeDb?.();
  if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwtSecret;
});

beforeEach(async () => {
  await initTestDb();
  wire.length = 0;
  const now = new Date().toISOString();
  getDb().insert(schema.users).values({ id: HUMAN_ID, username: HUMAN_ID, passwordHash: "hash", displayName: "Export Human", role: "admin", createdAt: now, updatedAt: now }).run();
  localStorage.clear();
  localStorage.setItem("orcy_token", humanToken());
  vi.spyOn(sonnerToast, "success");
  vi.spyOn(sonnerToast, "error");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  sonnerToast.dismiss();
});

function humanToken(): string {
  return jwt.sign({ sub: HUMAN_ID, username: HUMAN_ID, role: "admin" }, signingKey, { issuer: "orcy" });
}

/** A personal Habitat (no team) holding one Task with the given events — any authenticated human may access it. */
function seedHabitat(name: string, events = EVENTS): string {
  const { habitat, columns } = habitatService.createHabitat({ name, defaultColumns: true });
  const mission = missionRepo.createMission({ habitatId: habitat.id, columnId: columns[0].id, title: 'Mission "one", café', createdBy: HUMAN_ID });
  const task = taskRepo.createTask({ missionId: mission.id, title: 'Task, with "quotes" and café', createdBy: HUMAN_ID });
  for (const event of events) {
    getDb().insert(schema.taskEvents).values({ id: event.id, taskId: task.id, actorType: "human", actorId: HUMAN_ID, action: event.action, metadata: event.metadata, timestamp: event.at }).run();
  }
  return habitat.id;
}

/** What the route serves to a request the test makes itself. */
async function served(habitatId: string, search: string, authenticated = true) {
  const response = await originalFetch(`${baseUrl}/api/habitats/${habitatId}/audit/export${search}`, authenticated ? { headers: { authorization: `Bearer ${humanToken()}` } } : {});
  return {
    status: response.status,
    bytes: Buffer.from(await response.arrayBuffer()),
    contentType: response.headers.get("content-type"),
    dispositionFilename: response.headers.get("content-disposition")?.match(/filename="(.+)"/)?.[1],
  };
}

/** Every event in an attachment, read back with the format's own parser. */
function eventIds(format: Format, bytes: Buffer): string[] {
  const text = bytes.toString("utf8");
  if (format === "json") return (JSON.parse(text) as { id: string }[]).map((event) => event.id);
  const lines = text.split("\n").filter(Boolean);
  if (format === "jsonl") return lines.map((line) => (JSON.parse(line) as { id: string }).id);
  return lines.slice(1).map((line) => line.split(",")[0]);
}

/** Mounts the dialog and captures what it hands to the browser's download plumbing. */
function mountDialog(habitatId: string) {
  const objectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:served");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const filenames: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    filenames.push(this.download);
  });
  const close = vi.fn();
  render(<AuditExportModal habitatId={habitatId} open onClose={close} />);
  return { objectUrl, filenames, close };
}

function selectFormat(format: Format) {
  fireEvent.change(screen.getByDisplayValue("CSV (spreadsheets)"), { target: { value: format } });
}

function clickExport() {
  fireEvent.click(screen.getByRole("button", { name: "Export" }));
}

/** The text of every toast shown (sonner also receives duration options). */
const messages = (toast: typeof sonnerToast.success) => vi.mocked(toast).mock.calls.map(([message]) => message);

/** The date stamp is taken separately by the route and by the dialog. */
const undated = (filename: string) => filename.replace(/-\d{4}-\d{2}-\d{2}\./, "-<date>.");

describe("AuditExportModal against the served audit export route", () => {
  it("compares names across UTC midnight without hiding a format mismatch", () => {
    expect(undated("audit-hab-2026-12-08.json")).toBe(undated("audit-hab-2026-12-09.json"));
    expect(undated("audit-hab-2026-12-08.json")).not.toBe(undated("audit-hab-2026-12-09.csv"));
  });

  it.each(FORMATS)("saves the served %s attachment for two events, byte for byte", async (format) => {
    const habitatId = seedHabitat("Audit export café");
    const { objectUrl, filenames, close } = mountDialog(habitatId);

    selectFormat(format);
    clickExport();
    await waitFor(() => expect(close).toHaveBeenCalled());

    // The request: authenticated, on the served route, for the selected format.
    expect(wire).toEqual([
      { method: "GET", pathname: `/api/habitats/${habitatId}/audit/export`, search: `?format=${format}`, authorization: `Bearer ${localStorage.getItem("orcy_token")}` },
    ]);
    const route = await served(habitatId, `?format=${format}`);
    expect(route.status).toBe(200);

    // The attachment the transport handed to the browser is the one the route served.
    expect(objectUrl).toHaveBeenCalledTimes(1);
    const blob = objectUrl.mock.calls[0][0] as Blob;
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(route.bytes);
    expect(blob.type).toBe(route.contentType?.replace("; ", ";"));

    // It is saved once, under the name the route gives the same attachment.
    expect(filenames).toHaveLength(1);
    expect(undated(filenames[0])).toBe(undated(route.dispositionFilename ?? ""));
    expect(undated(filenames[0])).toBe(`audit-${habitatId.slice(0, 8)}-<date>.${format}`);
    expect(eventIds(format, route.bytes)).toEqual(["task_event:export-0001", "task_event:export-0002"]);
    expect(messages(sonnerToast.success)).toEqual(["Audit log exported"]);
  });

  it.each(FORMATS)("still saves an empty %s attachment", async (format) => {
    const habitatId = seedHabitat("No events", []);
    const { objectUrl, filenames, close } = mountDialog(habitatId);

    selectFormat(format);
    clickExport();
    await waitFor(() => expect(close).toHaveBeenCalled());

    const route = await served(habitatId, `?format=${format}`);
    const blob = objectUrl.mock.calls[0][0] as Blob;
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(route.bytes);
    expect(eventIds(format, route.bytes)).toEqual([]);
    expect(filenames).toHaveLength(1);
    expect(undated(filenames[0])).toBe(undated(route.dispositionFilename ?? ""));
    expect(messages(sonnerToast.success)).toEqual(["Audit log exported"]);
  });

  it("lets the route apply the filters the dialog sends", async () => {
    const habitatId = seedHabitat("Filtered audit");
    const { objectUrl, close } = mountDialog(habitatId);

    selectFormat("jsonl");
    fireEvent.change(screen.getByPlaceholderText("claimed, submitted, approved"), { target: { value: "updated" } });
    // The dialog's second select is Actor Type.
    fireEvent.change(screen.getAllByRole("combobox")[1], { target: { value: "human" } });
    clickExport();
    await waitFor(() => expect(close).toHaveBeenCalled());

    const [request] = wire;
    expect(request.search).toBe("?format=jsonl&actions=updated&actorType=human");
    const route = await served(habitatId, request.search);
    const blob = objectUrl.mock.calls[0][0] as Blob;
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(route.bytes);
    expect(eventIds("jsonl", route.bytes)).toEqual(["task_event:export-0002"]);
  });

  it.each([
    ["without a credential", 401, "Missing authentication token"],
    ["for an unknown Habitat", 404, "Habitat not found"],
  ])("reports the route's refusal %s and saves nothing", async (_case, status, reason) => {
    seedHabitat("Refused audit");
    const target = status === 404 ? "unknown-habitat" : "audit-export-refused";
    const { objectUrl, filenames, close } = mountDialog(target);
    if (status === 401) localStorage.removeItem("orcy_token");
    const credential = status === 401 ? null : `Bearer ${localStorage.getItem("orcy_token")}`;

    clickExport();
    await waitFor(() => expect(messages(sonnerToast.error)).toEqual([reason]));

    expect(wire).toEqual([
      { method: "GET", pathname: `/api/habitats/${target}/audit/export`, search: "?format=csv", authorization: credential },
    ]);
    expect(objectUrl).not.toHaveBeenCalled();
    expect(filenames).toEqual([]);
    expect(sonnerToast.success).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "Export" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
