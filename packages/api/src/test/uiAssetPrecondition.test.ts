/**
 * Conditional UI asset requests through the production assembly: a failed
 * precondition (`If-Match` / `If-Unmodified-Since`) answers 412 in the API
 * error envelope with one warn-level handled record, instead of falling into
 * the error handler's last branch (generic 500, error-level unhandled fault).
 *
 * The app is the real `createHttpApplication` over a temporary UI directory,
 * and a capturing pino stream shows what each request really logged.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";

const INDEX = "<html>precondition-ui</html>";
const ASSET = "ASSET-BYTES-0123456789";
const NESTED = "console.log('nested')";
/** Older than any freshly written file, so the asset is always "modified since". */
const STALE = new Date(0).toUTCString();
/** pino level numbers: 30 info, 40 warn, 50 error. */
type LogRecord = { level: number; msg: string; code?: string; path?: string };

let app: HttpRuntimeHandle;
let records: LogRecord[];
let uiDir: string;
let priorUiPath: string | undefined;

beforeAll(async () => {
  uiDir = await mkdtemp(path.join(tmpdir(), "ui-asset-precondition-"));
  await writeFile(path.join(uiDir, "index.html"), INDEX, "utf8");
  await writeFile(path.join(uiDir, "asset.txt"), ASSET, "utf8");
  await mkdir(path.join(uiDir, "assets"));
  await writeFile(path.join(uiDir, "assets", "app.js"), NESTED, "utf8");

  records = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      records.push(
        ...String(chunk)
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as LogRecord),
      );
      done();
    },
  });

  priorUiPath = process.env.ORCY_UI_PATH;
  process.env.ORCY_UI_PATH = uiDir;
  app = await createHttpApplication({ logger: { level: "info", stream } });
  await app.installPluginRoutes([]);
  await app.finalize();
});

afterAll(async () => {
  await app.close();
  if (priorUiPath === undefined) delete process.env.ORCY_UI_PATH;
  else process.env.ORCY_UI_PATH = priorUiPath;
  await rm(uiDir, { recursive: true, force: true });
});

/** Each test reads `records`: everything its own requests logged. */
beforeEach(() => {
  records.length = 0;
});

const get = (url: string, headers: Record<string, string> = {}) =>
  app.inject({ method: "GET", url, headers });

const SURFACES = [
  ["a direct asset", "/app/asset.txt", ASSET],
  ["a nested asset", "/app/assets/app.js", NESTED],
  ["the SPA fallback", "/app/missions/deep-link", INDEX],
] as const;

const FAILING = [
  ["If-Match", { "if-match": '"bogus"' }],
  ["stale If-Unmodified-Since", { "if-unmodified-since": STALE }],
] as const;

describe.each(SURFACES)("conditional request for %s", (_label, url, bytes) => {
  it.each(FAILING)("answers a failing %s with 412 and one handled warn record", async (_condition, headers) => {
    const res = await get(url, headers);
    expect(res.statusCode).toBe(412);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.json()).toEqual({ error: "Precondition Failed", code: "PRECONDITION_FAILED" });
    // Nothing from the file answer describes this one: its length is the JSON
    // body's, and no range, caching or entity header survives onto it.
    expect(res.headers).toMatchObject({
      "content-length": String(Buffer.byteLength(res.body)),
      "x-api-version": "1",
    });
    for (const header of [
      "content-range",
      "accept-ranges",
      "etag",
      "last-modified",
      "cache-control",
      "content-encoding",
    ]) {
      expect(res.headers[header], header).toBeUndefined();
    }
    expect(records.filter((r) => r.level === 40)).toMatchObject([
      { code: "PRECONDITION_FAILED", path: url },
    ]);
    expect(records.filter((r) => r.level >= 50)).toEqual([]);
  });

  it("keeps the ordinary 200, 206, 304 and passing-condition answers, with no warn or error record", async () => {
    const plain = await get(url);
    expect(plain.statusCode).toBe(200);
    expect(plain.body).toBe(bytes);
    const etag = String(plain.headers.etag);
    const lastModified = String(plain.headers["last-modified"]);

    const partial = await get(url, { range: "bytes=0-5" });
    expect(partial.statusCode).toBe(206);
    expect(partial.headers["content-range"]).toBe(`bytes 0-5/${bytes.length}`);
    expect(partial.body).toBe(bytes.slice(0, 6));

    const cached = await get(url, { "if-none-match": etag });
    expect(cached.statusCode).toBe(304);
    expect(cached.body).toBe("");

    const PASSING: Record<string, string>[] = [
      { "if-match": etag },
      { "if-unmodified-since": lastModified },
    ];
    for (const headers of PASSING) {
      const passing = await get(url, headers);
      expect(passing.statusCode, JSON.stringify(headers)).toBe(200);
      expect(passing.body, JSON.stringify(headers)).toBe(bytes);
    }

    expect(records.filter((r) => r.level >= 40)).toEqual([]);
  });
});

describe("answers beside the handled precondition", () => {
  it("logs an unmatched route as before: 404 NOT_FOUND with an info-level record", async () => {
    const res = await get("/no/such/route");
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "Not found", code: "NOT_FOUND" });
    expect(records).toMatchObject([{ level: 30, msg: "Route not found", path: "/no/such/route" }]);
  });

  it("leaves other framework-origin errors on the unhandled path (no general 4xx policy)", async () => {
    // An unsatisfiable range is the file-serving layer's own 4xx. Its answer
    // belongs to a separate issue and must not change with the 412 branch.
    const res = await get("/app/asset.txt", { range: "bytes=100000-100005" });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "Internal server error", code: "INTERNAL_ERROR" });
    expect(records).toMatchObject([{ level: 50, msg: "Unhandled error", code: "INTERNAL_ERROR" }]);
  });
});
