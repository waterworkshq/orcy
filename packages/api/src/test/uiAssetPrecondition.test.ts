/**
 * Client-fault answers of the file-serving layer through the production
 * assembly: a failed precondition (`If-Match` / `If-Unmodified-Since`) answers
 * 412, and an unsatisfiable `Range` answers 416, each in the API error
 * envelope with one warn-level handled record, instead of falling into the
 * error handler's last branch (generic 500, error-level unhandled fault).
 *
 * The app is the real `createHttpApplication` over a temporary UI directory,
 * and a capturing pino stream shows what each request really logged.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import Fastify from "fastify";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { registerErrorHandler } from "../errors/plugin.js";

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

/** A pino stream whose lines land in `records`. */
const capturingStream = () =>
  new Writable({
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

beforeAll(async () => {
  uiDir = await mkdtemp(path.join(tmpdir(), "ui-asset-precondition-"));
  await writeFile(path.join(uiDir, "index.html"), INDEX, "utf8");
  await writeFile(path.join(uiDir, "asset.txt"), ASSET, "utf8");
  await mkdir(path.join(uiDir, "assets"));
  await writeFile(path.join(uiDir, "assets", "app.js"), NESTED, "utf8");

  records = [];
  priorUiPath = process.env.ORCY_UI_PATH;
  process.env.ORCY_UI_PATH = uiDir;
  app = await createHttpApplication({ logger: { level: "info", stream: capturingStream() } });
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

/** Two forms that leave the file-serving layer no valid byte range. */
const UNSATISFIABLE = [
  ["a start-beyond-size range", "bytes=100000-100005"],
  ["an end-before-start range", "bytes=5-2"],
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

describe.each(SURFACES)("unsatisfiable range for %s", (_label, url, bytes) => {
  it.each(UNSATISFIABLE)("answers %s with 416, the file layer's Content-Range and one handled warn record", async (_form, range) => {
    const res = await get(url, { range });
    expect(res.statusCode).toBe(416);
    expect(res.json()).toEqual({ error: "Range Not Satisfiable", code: "RANGE_NOT_SATISFIABLE" });
    // Only the file-serving layer knows the size; the handler copies its
    // `bytes */<size>` value onto the JSON answer unchanged.
    expect(res.headers["content-range"]).toBe(`bytes */${bytes.length}`);
    expect(records.filter((r) => r.level === 40)).toMatchObject([{ code: "RANGE_NOT_SATISFIABLE", path: url }]);
    expect(records.filter((r) => r.level >= 50)).toEqual([]);
  });

  it("ignores a wrong-unit or multi-range request: the whole file, no warn or error record", async () => {
    for (const range of ["items=0-5", "bytes=0-5,10-15"]) {
      const res = await get(url, { range });
      expect(res.statusCode, range).toBe(200);
      expect(res.headers["content-range"], range).toBeUndefined();
      expect(res.body, range).toBe(bytes);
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
    // A body that is not valid JSON is the framework's own 400 (#1165). Only
    // the file-serving layer's 412 and 416 are handled above; every other
    // framework-origin 4xx keeps the generic 500.
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "content-type": "application/json" },
      payload: "{",
    });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "Internal server error", code: "INTERNAL_ERROR" });
    expect(records).toMatchObject([{ level: 50, msg: "Unhandled error", code: "INTERNAL_ERROR" }]);
  });
});

/** What a 416 from anywhere but the file-serving layer might carry. */
const OTHER_416S = [
  ["a well-formed string Content-Range", { "Content-Range": "bytes */9" }, "bytes */9"],
  // Node refuses a header value holding anything but tab, printable ASCII and
  // U+0080 to U+00FF. Only what it refuses stops the copy: whitespace around
  // the value and a Latin-1 character are copied as written.
  ["a Content-Range with surrounding whitespace", { "Content-Range": " bytes */9 " }, " bytes */9 "],
  ["a Content-Range with a Latin-1 character", { "Content-Range": "bytes */9\u00e9" }, "bytes */9\u00e9"],
  ["no headers", undefined, undefined],
  ["null headers", null, undefined],
  ["a numeric Content-Range", { "Content-Range": 9 }, undefined],
  ["a string where the headers go", "bytes */9", undefined],
  // No code in the workspace produces these. Each is a value Node refuses, so
  // the copy would throw and the answer fall back to its default envelope:
  // one row each for carriage return, line feed and NUL, then one for each
  // further region (the other control characters, DEL, everything above U+00FF).
  ["a Content-Range with a carriage return", { "Content-Range": "bytes */9\rX-Injected: 1" }, undefined],
  ["a Content-Range with a line feed", { "Content-Range": "bytes */9\nX-Injected: 1" }, undefined],
  ["a Content-Range with a NUL", { "Content-Range": "bytes */9\u0000" }, undefined],
  ["a Content-Range with another control character", { "Content-Range": "bytes */9\u0001" }, undefined],
  ["a Content-Range with DEL", { "Content-Range": "bytes */9\u007f" }, undefined],
  ["a Content-Range with a character above U+00FF", { "Content-Range": "bytes */9\u20ac" }, undefined],
] as const;

describe("a 416 the file-serving layer did not produce", () => {
  it.each(OTHER_416S)("answers it with the envelope and one warn record, copying the Content-Range only for %s", async (_case, headers, expected) => {
    const bare = Fastify({ logger: { level: "info", stream: capturingStream() } });
    await registerErrorHandler(bare);
    bare.get("/elsewhere", async () => {
      throw Object.assign(new Error("Range Not Satisfiable"), { statusCode: 416, headers });
    });
    records.length = 0;

    const res = await bare.inject({ method: "GET", url: "/elsewhere" });
    expect(res.statusCode).toBe(416);
    expect(res.json()).toEqual({ error: "Range Not Satisfiable", code: "RANGE_NOT_SATISFIABLE" });
    expect(res.headers["content-range"]).toBe(expected);
    expect(res.headers["x-injected"]).toBeUndefined();
    expect(records.filter((r) => r.level === 40)).toMatchObject([{ code: "RANGE_NOT_SATISFIABLE", path: "/elsewhere" }]);
    expect(records.filter((r) => r.level >= 50)).toEqual([]);
    await bare.close();
  });
});
