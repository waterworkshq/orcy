import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * AC-DETECT-9 — `orcy triage release-trigger` CLI command parses args and
 * POSTs the expected payload to `/api/triage/release-trigger`.
 *
 * The CLI command module imports the `api` HTTP client at module-load time
 * (`client.ts` reads `getOrcyConfig()` at import). To intercept the POST we
 * mock the entire `../src/client.js` module so the command's `api.post` call
 * lands in our spy.
 *
 * The command is invoked via commander's `parse(...)` with the same argv
 * shape `orcy triage release-trigger <habitat> --version ...` would produce
 * in production.
 */

const apiMock = vi.hoisted(() => ({
  post: vi.fn().mockResolvedValue({ release: { id: "rel-1", version: "0.1.0" } }),
}));

vi.mock("../src/client.js", () => ({
  api: {
    post: (...args: unknown[]) => apiMock.post(...args),
  },
}));

import { createProgram as createRootProgram } from "../src/program.js";

function runCli(argv: string[]): Promise<void> {
  const program = createRootProgram();
  program.exitOverride();
  try {
    program.parse(argv);
  } catch (err) {
    // commander throws on --help / unknown flags; the action runs sync via
    // withErrorHandling which itself returns a deferred promise. We don't
    // await here — the microtask is flushed by the await in the test.
    if (!(err instanceof Error) || !err.message.includes("exited")) throw err;
  }
  return Promise.resolve();
}

describe("AC-DETECT-9: orcy triage release-trigger CLI command", () => {
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exit;

  beforeEach(() => {
    apiMock.post.mockClear();
    console.log = vi.fn();
    console.error = vi.fn();
    process.exit = vi.fn() as unknown as typeof process.exit;
  });

  afterEach(() => {
    console.log = origLog;
    console.error = origErr;
    process.exit = origExit;
  });

  it("POSTs to /api/triage/release-trigger with version and no detectedBy", async () => {
    runCli(["node", "orcy", "triage", "release-trigger", "habitat-123", "--version", "v0.24.0"]);
    await new Promise((r) => setImmediate(r));

    expect(apiMock.post).toHaveBeenCalledTimes(1);
    const [path, body] = apiMock.post.mock.calls[0];
    expect(path).toBe("/api/triage/release-trigger");
    expect(body).toMatchObject({
      habitatId: "habitat-123",
      version: "v0.24.0",
    });
    expect(body).not.toHaveProperty("detectedBy");
    expect(body).not.toHaveProperty("releaseType");
    expect(body).not.toHaveProperty("releaseNotes");
  });

  it("forwards --type and --notes into the payload as releaseType / releaseNotes", async () => {
    runCli([
      "node",
      "orcy",
      "triage",
      "release-trigger",
      "habitat-123",
      "--version",
      "v0.24.0",
      "--type",
      "minor",
      "--notes",
      "shipped the thing",
    ]);
    await new Promise((r) => setImmediate(r));

    expect(apiMock.post).toHaveBeenCalledTimes(1);
    const [, body] = apiMock.post.mock.calls[0];
    expect(body).toMatchObject({
      habitatId: "habitat-123",
      version: "v0.24.0",
      releaseType: "minor",
      releaseNotes: "shipped the thing",
    });
  });

  it("rejects an invalid --type without POSTing", async () => {
    runCli([
      "node",
      "orcy",
      "triage",
      "release-trigger",
      "habitat-123",
      "--version",
      "v0.24.0",
      "--type",
      "garbage",
    ]);
    await new Promise((r) => setImmediate(r));

    // The action validates `--type` against RELEASE_TYPES before POSTing;
    // an invalid value surfaces via withErrorHandling → process.exit(1).
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(apiMock.post).not.toHaveBeenCalled();
  });

  it("forwards prerelease --version v1.1.0-rc.1 verbatim with --type/--notes and prints prerelease:true", async () => {
    apiMock.post.mockResolvedValueOnce({
      release: { id: "r-rc", version: "1.1.0-rc.1", prerelease: true, releaseType: "minor" },
      promotedCount: 0,
      incompleteProjections: [],
    });
    runCli([
      "node", "orcy", "triage", "release-trigger", "habitat-123",
      "--version", "v1.1.0-rc.1", "--type", "minor", "--notes", "rc notes",
    ]);
    await new Promise((r) => setImmediate(r));

    expect(process.exit).not.toHaveBeenCalled();
    expect(apiMock.post).toHaveBeenCalledTimes(1);
    const [path, body] = apiMock.post.mock.calls[0];
    expect(path).toBe("/api/triage/release-trigger");
    expect(body).toEqual({
      habitatId: "habitat-123",
      version: "v1.1.0-rc.1",
      releaseType: "minor",
      releaseNotes: "rc notes",
    });
    expect(vi.mocked(console.log)).toHaveBeenCalledTimes(1);
    const printed = JSON.parse(vi.mocked(console.log).mock.calls[0][0] as string);
    expect(printed.release.version).toBe("1.1.0-rc.1");
    expect(printed.release.prerelease).toBe(true);
  });

  it("prints a final release result with prerelease:false", async () => {
    apiMock.post.mockResolvedValueOnce({
      release: { id: "r-fin", version: "1.1.0", prerelease: false, releaseType: "minor" },
      promotedCount: 1,
      incompleteProjections: [],
    });
    runCli(["node", "orcy", "triage", "release-trigger", "habitat-123", "--version", "1.1.0"]);
    await new Promise((r) => setImmediate(r));

    expect(process.exit).not.toHaveBeenCalled();
    const [, body] = apiMock.post.mock.calls[0];
    expect(body).toEqual({ habitatId: "habitat-123", version: "1.1.0" });
    const printed = JSON.parse(vi.mocked(console.log).mock.calls[0][0] as string);
    expect(printed.release.version).toBe("1.1.0");
    expect(printed.release.prerelease).toBe(false);
  });

  it("surfaces server 400 explicit-type refusal on a typeless first prerelease (exit 1)", async () => {
    apiMock.post.mockRejectedValueOnce(
      new Error("API 400: First detected release requires an explicit type"),
    );
    runCli(["node", "orcy", "triage", "release-trigger", "habitat-123", "--version", "1.0.0-rc.1"]);
    await new Promise((r) => setImmediate(r));

    expect(process.exit).toHaveBeenCalledWith(1);
    expect(apiMock.post).toHaveBeenCalledTimes(1);
    const [, body] = apiMock.post.mock.calls[0];
    expect(body).toEqual({ habitatId: "habitat-123", version: "1.0.0-rc.1" });
  });
});
