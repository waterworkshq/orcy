/**
 * Page-capped provider pulls — REAL assembled HTTP on the production sync
 * route, the REAL Jira and Linear adapters, and a disposable SQL.js database.
 *
 * Jira and Linear pulls stop at 100 pages. For each adapter this file pins
 * what the receipt says for each provider sequence, and what a repeat does:
 *   - the cap with more issues behind it  → `partial` + the reason in `error`
 *   - the same capped sync repeated       → the same pages again, no resume
 *   - exhaustion exactly at the cap       → `success`
 *   - a shorter pull                      → `success`
 *   - a provider error partway through    → `failed` + the provider's message
 *   - a page that announces more issues without a cursor → `failed` + the provider's message
 *
 * Every sequence is served by a synthetic `fetch`: nothing leaves the process
 * and no credential is real. Each case reads the served receipt, then the
 * committed work and the persisted run / connection state back through their
 * own routes.
 *
 * The route's in-tree adapter lookup is a `require()` of compiled output, which
 * a vitest source run cannot resolve. The bundled reference plugins register the
 * same adapter objects, so loading them is how the served route reaches the real
 * adapters here.
 */
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as connectionRepo from "../repositories/integrationConnection.js";
import * as pluginManager from "../plugins/pluginManager.js";
import { users } from "../db/schema/index.js";

const JWT_SECRET = "page-cap-receipt-test-secret";
/** Where both paged adapters stop. */
const PAGE_CAP = 100;
const JIRA_HOST = "mysite.atlassian.net";
const CAPPED_NOTE =
  "Stopped at Orcy's 100-page sync limit with more issues still at the provider; counts cover only the fetched issues. Syncing again starts from the first page.";
const PROVIDERS = ["linear", "jira"] as const;
type Provider = (typeof PROVIDERS)[number];

interface ServedPull {
  /** 1-based page number of every request the adapter made, in order. */
  pages: number[];
  /** Cursor each request presented (`null` on the first page). */
  cursors: Array<string | null>;
}

interface Outcome {
  status: number;
  receipt: Record<string, unknown>;
  runs: unknown[];
  connection: Record<string, unknown>;
  /** Issues the sync committed, read back from the intake queue route. */
  committed: number;
}

function linearPage(page: number, more: boolean, cursor: string | null = `cursor-${page}`) {
  return {
    data: {
      team: {
        name: "Synthetic",
        issues: {
          nodes: [
            {
              id: `lin-${page}`,
              identifier: `SYN-${page}`,
              title: `Linear issue ${page}`,
              description: null,
              state: { name: "Todo", type: "unstarted" },
              priority: null,
              estimate: null,
              assignee: null,
              creator: null,
              labels: null,
              project: null,
              cycle: null,
              url: `https://linear.app/synthetic/SYN-${page}`,
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-02T00:00:00Z",
            },
          ],
          pageInfo: { hasNextPage: more, endCursor: cursor },
        },
      },
    },
  };
}

function jiraPage(page: number, more: boolean, token: string | null = `token-${page}`) {
  return {
    isLast: !more,
    nextPageToken: token ?? undefined,
    issues: [
      {
        id: String(10000 + page),
        key: `SYN-${page}`,
        self: `https://${JIRA_HOST}/rest/api/3/issue/${10000 + page}`,
        fields: {
          summary: `Jira issue ${page}`,
          description: null,
          status: { name: "To Do", statusCategory: { name: "To Do" } },
          priority: null,
          issuetype: null,
          labels: [],
          components: [],
          assignee: null,
          reporter: null,
          project: { key: "SYN", name: "Synthetic", id: "10000" },
          created: "2026-01-01T00:00:00.000+0000",
          updated: "2026-01-02T00:00:00.000+0000",
        },
      },
    ],
  };
}

/**
 * Serves a provider that holds `pages` pages of one issue each, answers page
 * `failAt` with a 503 and makes page `dropCursorAt` announce more issues
 * without a continuation cursor. As with a real provider, the cursor presented
 * names the page served, so a skipped or repeated cursor shows up in `cursors`
 * and a pull that starts over is served page 1 again.
 */
function servePull(provider: Provider, pages: number, failAt?: number, dropCursorAt?: number): ServedPull {
  const served: ServedPull = { pages: [], cursors: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const cursor =
        provider === "linear"
          ? (JSON.parse(String(init?.body)).variables.after as string | null)
          : url.searchParams.get("nextPageToken");
      served.cursors.push(cursor);
      const page = cursor === null ? 1 : Number(cursor.split("-")[1]) + 1;
      served.pages.push(page);
      if (page === failAt) {
        return new Response(JSON.stringify({ message: "synthetic outage" }), { status: 503 });
      }
      const cursorless = page === dropCursorAt;
      const body =
        provider === "linear"
          ? linearPage(page, cursorless || page < pages, cursorless ? null : undefined)
          : jiraPage(page, cursorless || page < pages, cursorless ? null : undefined);
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
  return served;
}

let app: HttpRuntimeHandle;
let headers: Record<string, string>;
let habitatId: string;
const connectionIds: Record<Provider, string> = { linear: "", jira: "" };
const priorEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const key of ["HOST", "ORCY_SSRF_ALLOWLIST"]) priorEnv[key] = process.env[key];
  delete process.env.HOST; // 127.0.0.1 default → local-dev posture
  // Jira requests go through the SSRF-validated fetch. Allowlisting the
  // synthetic host skips its DNS pass, so the stubbed `fetch` is the only
  // boundary between the adapter and the provider.
  process.env.ORCY_SSRF_ALLOWLIST = [priorEnv.ORCY_SSRF_ALLOWLIST, JIRA_HOST].filter(Boolean).join(",");

  await initTestDb();
  setJwtSecret(JWT_SECRET);
  pluginManager.setPluginDirectory(resolve(import.meta.dirname, "../../../../plugins"));
  await pluginManager.loadPlugins(["integration-linear", "integration-jira"]);
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]); // no discovery cycle: empty validated catalog
  await app.finalize();
});

afterAll(async () => {
  await app.close();
  pluginManager.resetPlugins();
  closeDb();
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

let session = 0;

beforeEach(async () => {
  await initTestDb();
  getDb()
    .insert(users)
    .values({ id: "cap-human", username: "cap-human", passwordHash: "x", displayName: "c", role: "admin" })
    .run();
  // The rate limiter counts requests per Authorization header. A fresh token per
  // test keeps each scenario in its own bucket instead of one shared per-minute budget.
  headers = {
    authorization: `Bearer ${jwt.sign(
      { sub: "cap-human", username: "cap-human", role: "admin", jti: `page-cap-${++session}` },
      JWT_SECRET,
      { issuer: "orcy" },
    )}`,
  };
  const habitat = habitatRepo.createHabitat({ name: "Page cap habitat" });
  habitatId = habitat.id;
  connectionIds.linear = connectionRepo.create({
    habitatId,
    provider: "linear",
    name: "Linear",
    authMethod: "api_key",
    accessToken: "synthetic-linear-token",
    teamId: "synthetic-team",
    createdBy: "cap-human",
  }).id;
  connectionIds.jira = connectionRepo.create({
    habitatId,
    provider: "jira",
    name: "Jira",
    authMethod: "api_key",
    accessToken: "synthetic-jira-token",
    externalAccountName: "dev@example.com",
    externalBaseUrl: `https://${JIRA_HOST}`,
    projectKey: "SYN",
    createdBy: "cap-human",
  }).id;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function getJson(url: string): Promise<{ status: number; body: any }> {
  const response = await app.inject({ method: "GET", url, headers });
  return { status: response.statusCode, body: response.json() };
}

/** Syncs through the served route, then reads the committed work and the persisted state back. */
async function syncAndReadBack(provider: Provider): Promise<Outcome> {
  const connectionId = connectionIds[provider];
  const sync = await app.inject({
    method: "POST",
    url: `/api/v1/integrations/${connectionId}/sync`,
    headers,
  });
  const runs = await getJson(`/api/v1/integrations/${connectionId}/sync-runs`);
  const connections = await getJson(`/api/v1/habitats/${habitatId}/integrations`);
  const intake = await getJson(`/api/v1/habitats/${habitatId}/intake-candidates`);
  expect([runs.status, connections.status, intake.status]).toEqual([200, 200, 200]);
  return {
    status: sync.statusCode,
    receipt: sync.json(),
    runs: runs.body.syncRuns,
    connection: connections.body.integrations.find((c: { id: string }) => c.id === connectionId),
    committed: intake.body.total,
  };
}

function receipt(status: string, createdCount: number, error?: string) {
  return {
    syncRunId: expect.any(String),
    status,
    createdCount,
    updatedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    ...(error === undefined ? {} : { error }),
  };
}

function persistedRun(status: string, createdCount: number, error: string | null) {
  return {
    id: expect.any(String),
    connectionId: expect.any(String),
    habitatId,
    trigger: "manual",
    status,
    startedAt: expect.any(String),
    finishedAt: expect.any(String),
    createdCount,
    updatedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    error,
  };
}

describe.each(PROVIDERS)("%s pull", (provider) => {
  const cursor = (page: number) => `${provider === "linear" ? "cursor" : "token"}-${page}`;
  const cursorsUpTo = (count: number) => [null, ...Array.from({ length: count - 1 }, (_, i) => cursor(i + 1))];

  it("reports the cap as partial with the reason, and keeps every fetched issue", async () => {
    // The provider holds 30 pages beyond the cap: data remains behind it.
    const served = servePull(provider, PAGE_CAP + 30);

    const outcome = await syncAndReadBack(provider);

    expect(outcome.status).toBe(200);
    expect(outcome.receipt).toEqual(receipt("partial", PAGE_CAP, CAPPED_NOTE));
    expect(outcome.committed).toBe(PAGE_CAP);
    expect(outcome.runs).toEqual([persistedRun("partial", PAGE_CAP, CAPPED_NOTE)]);
    // The note is the run's, not the connection's: `lastSyncError` stays errors-only.
    expect(outcome.connection).toMatchObject({
      lastSyncStatus: "partial",
      lastSyncError: null,
      lastSyncAt: expect.any(String),
    });
    // The cap itself is unchanged: 100 requests, no 101st.
    expect(served.pages).toHaveLength(PAGE_CAP);
    expect(served.cursors).toEqual(cursorsUpTo(PAGE_CAP));
  });

  it("starts again from the first page when a capped sync is repeated", async () => {
    // Nothing remembers where a capped pull stopped, so a repeat fetches the same
    // pages. The note says so; this pins that it stays true.
    const served = servePull(provider, PAGE_CAP + 30);
    await syncAndReadBack(provider);

    const second = await syncAndReadBack(provider);

    expect(second.receipt).toEqual({
      syncRunId: expect.any(String),
      status: "partial",
      createdCount: 0,
      updatedCount: PAGE_CAP,
      skippedCount: 0,
      failedCount: 0,
      error: CAPPED_NOTE,
    });
    expect(served.pages).toHaveLength(2 * PAGE_CAP);
    expect(served.cursors).toEqual([...cursorsUpTo(PAGE_CAP), ...cursorsUpTo(PAGE_CAP)]);
  });

  it("reports a pull that ends exactly at the cap as complete", async () => {
    const served = servePull(provider, PAGE_CAP);

    const outcome = await syncAndReadBack(provider);

    expect(outcome.receipt).toEqual(receipt("success", PAGE_CAP));
    expect(outcome.committed).toBe(PAGE_CAP);
    expect(outcome.runs).toEqual([persistedRun("success", PAGE_CAP, null)]);
    expect(outcome.connection).toMatchObject({
      lastSyncStatus: "success",
      lastSyncError: null,
    });
    expect(served.pages).toHaveLength(PAGE_CAP);
    expect(served.cursors).toEqual(cursorsUpTo(PAGE_CAP));
  });

  it("reports a shorter pull as complete", async () => {
    const served = servePull(provider, 2);

    const outcome = await syncAndReadBack(provider);

    expect(outcome.receipt).toEqual(receipt("success", 2));
    expect(outcome.committed).toBe(2);
    expect(outcome.runs).toEqual([persistedRun("success", 2, null)]);
    expect(outcome.connection).toMatchObject({ lastSyncStatus: "success", lastSyncError: null });
    expect(served.cursors).toEqual([null, cursor(1)]);
  });

  it("reports a provider error as failed with the provider's message, committing nothing", async () => {
    const served = servePull(provider, PAGE_CAP + 30, 2);

    const outcome = await syncAndReadBack(provider);

    expect(outcome.receipt).toEqual({
      syncRunId: expect.any(String),
      status: "failed",
      createdCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      error: expect.stringContaining("503"),
    });
    expect(outcome.committed).toBe(0);
    expect(outcome.runs).toEqual([
      expect.objectContaining({ status: "failed", failedCount: 0, error: outcome.receipt.error }),
    ]);
    expect(outcome.connection).toMatchObject({
      lastSyncStatus: "failed",
      lastSyncError: outcome.receipt.error,
    });
    expect(served.pages).toEqual([1, 2]);
  });

  // Page 2 shows the guard is not about the cap; page 100 is the cap boundary,
  // where a cursorless page used to end the loop as a complete pull.
  it.each([2, PAGE_CAP])(
    "fails when page %i announces more issues without a cursor, committing nothing",
    async (dropCursorAt) => {
      const served = servePull(provider, PAGE_CAP + 30, undefined, dropCursorAt);

      const outcome = await syncAndReadBack(provider);

      expect(outcome.receipt).toEqual({
        syncRunId: expect.any(String),
        status: "failed",
        createdCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        error: expect.stringMatching(/next-page (cursor|token)/),
      });
      expect(outcome.committed).toBe(0);
      expect(outcome.runs).toEqual([
        expect.objectContaining({ status: "failed", createdCount: 0, error: outcome.receipt.error }),
      ]);
      expect(outcome.connection).toMatchObject({
        lastSyncStatus: "failed",
        lastSyncError: outcome.receipt.error,
      });
      expect(served.pages).toEqual(Array.from({ length: dropCursorAt }, (_, i) => i + 1));
    },
  );
});

describe("Jira pagination without isLast", () => {
  it.each([undefined, null])("preserves token-based pagination when isLast is %s", async (isLast) => {
    const cursors: Array<string | null> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const cursor = url.searchParams.get("nextPageToken");
      cursors.push(cursor);
      const page = cursor ? 2 : 1;
      return new Response(JSON.stringify({
        ...jiraPage(page, page === 1, page === 1 ? "token-1" : null),
        isLast,
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));

    const outcome = await syncAndReadBack("jira");

    expect(cursors).toEqual([null, "token-1"]);
    expect(outcome.receipt).toEqual(receipt("success", 2));
    expect(outcome.committed).toBe(2);
    expect(outcome.runs).toEqual([persistedRun("success", 2, null)]);
    expect(outcome.connection).toMatchObject({ lastSyncStatus: "success", lastSyncError: null });
  });
});
