/**
 * Unit regression tests for the run-scoped wire coordinator: shared-only
 * prerequisite on non-wire selections, fail-safe wire builds on uncertain
 * selection, stale done-marker clearing, initial build diagnostics, and the
 * watch edges a `vitest run` cannot exercise (sibling watchers, add/change/
 * unlink arming, mid-build input edits, and one-shot skipping watch work).
 *
 * Every test injects a THROWAWAY workspace root — a mkdtemp tree carrying the
 * packages/<pkg>/src layout — as the coordinator's resolved root, so the
 * snapshot walk, the anchored productionInputs pattern and the set-delta
 * logic all exercise the real code paths against the fixture tree. No test
 * writes into the real packages/ checkout: the LIVE coordinator of a
 * surrounding watch session watches that tree, and a probe written there
 * triggers spurious wire rebuilds and consumer reruns.
 *
 * NOTE: this file deliberately never references the wireBuild module via a
 * static `import ... from` statement — `isWireConsumer` classifies by that
 * import text, and such an import here would turn this unit test into a wire
 * consumer that forces the four-package build whenever it runs alone (even
 * inside a comment, the quoted module specifier matches). The mocked seam is
 * fetched through a dynamic import for the same reason.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestProject } from "vitest/node";

vi.mock(import("node:fs"), async (importOriginal) => {
  const fs = await importOriginal();
  const readFileSyncMock = vi.fn();
  readFileSyncMock.mockImplementation((...args: Parameters<typeof fs.readFileSync>) =>
    fs.readFileSync(...args),
  );
  return { ...fs, readFileSync: readFileSyncMock };
});

vi.mock("./wireBuild.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./wireBuild.js")>()),
  buildWireTargets: vi.fn(),
}));

vi.mock("../../../../scripts/ensure-workspace-build.mjs", () => ({
  ensureWorkspaceBuild: vi.fn(),
}));

// Static import of the module under test is safe: it is not a wire consumer
// import, and the mocked seam below keeps the setup from ever spawning tsc.
import wireGlobalSetup, { isWireConsumer } from "./wireGlobalSetup.js";
import { ensureWorkspaceBuild } from "../../../../scripts/ensure-workspace-build.mjs";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const MCP_ROOT = resolve(THIS_DIR, "..", "..");
const REPO_ROOT = resolve(MCP_ROOT, "..", "..");
// A real wire consumer file — its source contains the wireBuild import the
// coordinator's isWireConsumer check looks for.
const CONSUMER_FILE = join(THIS_DIR, "notificationSelfServiceWire.test.ts");
// A real non-wire unit test file — imports @orcy/shared but never the wire seam.
const UNIT_TEST_FILE = join(THIS_DIR, "api.test.ts");

/** The throwaway workspace root injected as the coordinator's resolved root. */
let workspaceRoot: string;

/**
 * A minimal workspace the coordinator accepts as its own: the four walked
 * packages, a production input in each, and the api build tsconfig the
 * pattern assertions reference. Fresh per test, so a leaked probe from one
 * test can never poison another run's baseline snapshot.
 */
function makeWorkspaceFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "orcy-wire-coordinator-"));
  for (const pkg of ["api", "daemon", "mcp", "shared"]) {
    mkdirSync(join(root, "packages", pkg, "src"), { recursive: true });
    writeFileSync(join(root, "packages", pkg, "src", "index.ts"), `export const ${pkg}FixtureInput = true;\n`);
  }
  writeFileSync(join(root, "packages", "api", "tsconfig.build.json"), "{}\n");
  return root;
}

/** A path inside the fixture's packages/ tree. */
function fixturePath(...segments: string[]): string {
  return join(workspaceRoot, "packages", ...segments);
}

/**
 * Probe cleanup. `force` keeps a probe that never landed (a build mock that
 * returned before writing it) from turning the cleanup into an ENOENT that
 * masks the real outcome of the test.
 */
function removeMidSetupProbe(probe: string): void {
  rmSync(probe, { force: true });
}

type RerunSpy = ReturnType<typeof vi.fn>;

interface FakeProject {
  config: { root: string };
  globalConfig: { watch: boolean };
  vite: { watcher: EventEmitter & { add: (paths: string[]) => void } };
  vitest: {
    config: { watchTriggerPatterns?: unknown[] };
    watcher: { onFileChange: (file: string) => void };
  };
  onTestsRerun: RerunSpy;
  provide: ReturnType<typeof vi.fn>;
  globTestFiles: (filters: string[]) => Promise<{ testFiles: string[] }>;
}

/** `watch` defaults to true: a watch session, the mode the fixture was built for. */
function makeFakeProject(configRoot: string, testFiles: string[], watch = true): FakeProject {
  const watcher = new EventEmitter() as EventEmitter & { add: (paths: string[]) => void };
  watcher.add = vi.fn();
  const project: FakeProject = {
    config: { root: configRoot },
    globalConfig: { watch },
    vite: { watcher },
    vitest: { config: {}, watcher: { onFileChange: vi.fn() } },
    onTestsRerun: vi.fn(),
    provide: vi.fn(),
    globTestFiles: vi.fn().mockResolvedValue({ testFiles }),
  };
  return project;
}

async function armedSetup(testFiles = [CONSUMER_FILE]): Promise<{
  project: FakeProject;
  watcher: EventEmitter & { add: (paths: string[]) => void };
  rerun: () => void;
  teardown: () => void;
}> {
  // The coordinator derives its workspace root from the project root —
  // hand it the fixture's mcp package so every anchored pattern and
  // snapshot walk lands inside the throwaway tree.
  const project = makeFakeProject(fixturePath("mcp"), testFiles);
  const teardown = await wireGlobalSetup(project as unknown as TestProject);
  // Discard the coordinator's initial per-run build so each test counts only
  // the watch-triggered rebuilds it simulates itself.
  buildWireTargets.mockClear();
  const registered = project.onTestsRerun.mock.calls[0]?.[0] as (() => void) | undefined;
  if (!registered) throw new Error("coordinator did not register an onTestsRerun hook");
  return { project, watcher: project.vite.watcher, rerun: registered, teardown };
}

const wireBuildModule = await import("./wireBuild.js");
const buildWireTargets = vi.mocked(wireBuildModule.buildWireTargets);
const mockEnsureWorkspaceBuild = vi.mocked(ensureWorkspaceBuild);
const DONE_ENV = wireBuildModule.WIRE_BUILD_DONE_ENV;
const PRIOR_DONE_ENV = process.env[DONE_ENV];

beforeEach(() => {
  buildWireTargets.mockClear();
  mockEnsureWorkspaceBuild.mockReset();
  workspaceRoot = makeWorkspaceFixture();
});

afterEach(() => {
  if (PRIOR_DONE_ENV === undefined) delete process.env[DONE_ENV];
  else process.env[DONE_ENV] = PRIOR_DONE_ENV;
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe("wire coordinator watch gating", () => {
  it("puts the three sibling package ROOTS under watch so tsconfig edits are seen", async () => {
    const { watcher, project, teardown } = await armedSetup();

    expect(watcher.add).toHaveBeenCalledTimes(1);
    expect(watcher.add).toHaveBeenCalledWith([
      join(workspaceRoot, "packages", "api"),
      join(workspaceRoot, "packages", "daemon"),
      join(workspaceRoot, "packages", "shared"),
    ]);
    // The trigger pattern must count sibling root tsconfigs, while compiled
    // output stays inert (a dist write must schedule no rebuild loop).
    const [trigger] = project.vitest.config.watchTriggerPatterns as [{ pattern: RegExp }];
    expect(trigger.pattern.test(join(workspaceRoot, "packages/api/tsconfig.build.json"))).toBe(true);
    expect(trigger.pattern.test(join(workspaceRoot, "packages/shared/src/newModule.ts"))).toBe(true);
    expect(trigger.pattern.test(join(workspaceRoot, "packages/api/dist/index.js"))).toBe(false);
    teardown();
  });

  it("anchors every watch decision to the injected root, not the real checkout", async () => {
    const { project, teardown } = await armedSetup();

    // The anchored productionInputs pattern must cover the fixture tree
    // ONLY. A real-tree path matching here is exactly the leak that let the
    // mid-setup probe arm the LIVE coordinator of a watch session.
    const [trigger] = project.vitest.config.watchTriggerPatterns as [{ pattern: RegExp }];
    expect(trigger.pattern.test(join(REPO_ROOT, "packages/shared/src/__midSetupProbe.ts"))).toBe(false);
    expect(trigger.pattern.test(join(REPO_ROOT, "packages/api/tsconfig.build.json"))).toBe(false);
    teardown();
  });

  it("rebuilds before the rerun for a sibling tsconfig edit", async () => {
    const { watcher, rerun, teardown } = await armedSetup();

    watcher.emit("change", fixturePath("api", "tsconfig.build.json"));
    rerun();

    expect(buildWireTargets).toHaveBeenCalledTimes(1);
    expect(buildWireTargets).toHaveBeenCalledWith(fixturePath("mcp"));
    teardown();
  });

  it("rebuilds before the rerun for a NEWLY CREATED production-input file", async () => {
    const { watcher, rerun, teardown } = await armedSetup();

    watcher.emit("add", fixturePath("shared", "src", "newModule.ts"));
    rerun();

    expect(buildWireTargets).toHaveBeenCalledTimes(1);
    teardown();
  });

  it("arms a tsconfig edit from a Windows-separated change event", async () => {
    const { watcher, rerun, teardown } = await armedSetup();

    // Real workspace-root path with Windows separators, exactly as chokidar
    // delivers them on win32 — only the change path is exercised here.
    watcher.emit("change", fixturePath("api", "tsconfig.build.json").replace(/\//g, "\\"));
    rerun();

    expect(buildWireTargets).toHaveBeenCalledTimes(1);
    teardown();
  });

  it("arms a new input from a Windows-separated add event", async () => {
    const { watcher, rerun, teardown } = await armedSetup();

    // Independent setup so a broken normalization in the add handler fails
    // this test even when the change handler is fine (and vice versa).
    watcher.emit("add", fixturePath("shared", "src", "newModule.ts").replace(/\//g, "\\"));
    rerun();

    expect(buildWireTargets).toHaveBeenCalledTimes(1);
    teardown();
  });

  it("arms the rebuild when a production input appears during the build window", async () => {
    const probe = fixturePath("shared", "src", "__midSetupProbe.ts");
    // The mocked initial build "runs" while a new input lands mid-window:
    // the baseline is captured before the build, the post-watch snapshot
    // after, and the coordinator must arm the first rerun for the newcomer.
    // The probe lands in the fixture — the real tree stays untouched, so
    // the LIVE coordinator of a surrounding watch session never sees it.
    buildWireTargets.mockImplementationOnce(() => {
      writeFileSync(probe, "export const midSetupProbe = true;\n");
    });
    try {
      const { rerun, teardown } = await armedSetup();
      rerun();
      expect(buildWireTargets).toHaveBeenCalledTimes(1);
      teardown();
    } finally {
      removeMidSetupProbe(probe);
    }
  });

  it("tolerates a mid-build probe that never landed instead of masking the run with ENOENT", async () => {
    const probe = fixturePath("shared", "src", "__midSetupProbe.ts");
    // The mocked build returns before writing the probe: the cleanup must
    // not throw over the real outcome (bare rmSync failed exactly here).
    buildWireTargets.mockImplementationOnce(() => {});
    const { rerun, teardown } = await armedSetup();
    rerun();
    expect(buildWireTargets).not.toHaveBeenCalled();
    teardown();
    expect(() => removeMidSetupProbe(probe)).not.toThrow();
  });

  it("arms the rebuild when an existing input is EDITED IN PLACE during the build window", async () => {
    const input = fixturePath("shared", "src", "index.ts");
    // An in-place edit leaves set membership identical across the two
    // snapshots and no watcher event predates the watch — only a
    // content-sensitive baseline/post-build comparison can surface it, or
    // the first rerun executes against a stale dist.
    buildWireTargets.mockImplementationOnce(() => {
      writeFileSync(input, "export const sharedFixtureInput = false;\n");
    });
    const { rerun, teardown } = await armedSetup();
    rerun();
    expect(buildWireTargets).toHaveBeenCalledTimes(1);
    teardown();
  });

  it("arms the rebuild when an input is UNREADABLE across both snapshots, not unchanged", async () => {
    // A persistently unreadable input (e.g. EACCES) fingerprints as the
    // unreadable sentinel in BOTH snapshots. Equal sentinels are NOT
    // evidence of unchanged content — the input was never verified, and
    // passing silently would let the watcher run against an unverified
    // build — so the comparison must treat the sentinel on either side as
    // changed.
    const input = fixturePath("shared", "src", "index.ts");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    await vi.mocked(readFileSync).withImplementation((path, options) => {
      if (path === input) throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
      return fs.readFileSync(path, options);
    }, async () => {
      const { rerun, teardown } = await armedSetup();
      try {
        rerun();
        expect(buildWireTargets).toHaveBeenCalledTimes(1);
      } finally {
        teardown();
      }
    });
  });

  it("does not arm when the production tree is unchanged across setup", async () => {
    const { rerun, teardown } = await armedSetup();

    rerun();

    expect(buildWireTargets).not.toHaveBeenCalled();
    teardown();
  });

  it("ignores add events for inputs that predate the run (rescan noise)", async () => {
    const { watcher, rerun, teardown } = await armedSetup();

    // watcher.add() of the sibling roots rescans them; an "add" surfacing a
    // pre-existing input is scan noise and must not arm a needless rebuild.
    watcher.emit("add", fixturePath("api", "src", "index.ts"));
    rerun();

    expect(buildWireTargets).not.toHaveBeenCalled();
    teardown();
  });

  it("arms again when a pre-existing input is deleted and recreated", async () => {
    const { watcher, rerun, teardown } = await armedSetup();
    const input = fixturePath("daemon", "src", "index.ts");

    watcher.emit("unlink", input);
    rerun();
    expect(buildWireTargets).toHaveBeenCalledTimes(1);

    // The unlink dropped the path from the pre-run snapshot, so the recreate
    // is a genuine new input and must arm again.
    watcher.emit("add", input);
    rerun();
    expect(buildWireTargets).toHaveBeenCalledTimes(2);
    teardown();
  });

  it("does not rebuild when only a test file changed", async () => {
    const { watcher, rerun, teardown } = await armedSetup();

    watcher.emit("change", fixturePath("mcp", "src", "test", "code-evidence.test.ts"));
    rerun();

    expect(buildWireTargets).not.toHaveBeenCalled();
    teardown();
  });

  it("routes a deleted production input to a consumer rerun and rebuilds", async () => {
    const { watcher, rerun, project, teardown } = await armedSetup();

    watcher.emit("unlink", fixturePath("daemon", "src", "index.ts"));
    expect(project.vitest.watcher.onFileChange).toHaveBeenCalledWith(fixturePath("daemon", "src", "index.ts"));
    rerun();

    expect(buildWireTargets).toHaveBeenCalledTimes(1);
    teardown();
  });

  it("stops arming the rebuild flag after teardown", async () => {
    const { watcher, rerun, teardown } = await armedSetup();
    teardown();

    watcher.emit("change", fixturePath("api", "src", "index.ts"));
    watcher.emit("add", fixturePath("api", "src", "newModule.ts"));
    rerun();

    expect(buildWireTargets).not.toHaveBeenCalled();
  });
});

describe("wire coordinator one-shot runs", () => {
  it("builds once and registers nothing watch-only", async () => {
    const project = makeFakeProject(fixturePath("mcp"), [CONSUMER_FILE], false);
    const teardown = await wireGlobalSetup(project as unknown as TestProject);

    expect(buildWireTargets).toHaveBeenCalledTimes(1);
    expect(buildWireTargets).toHaveBeenCalledWith(fixturePath("mcp"));
    // The four-package wire build already compiles shared; a separate
    // shared ensure here is the double build this consolidation removes.
    expect(mockEnsureWorkspaceBuild).not.toHaveBeenCalled();
    // Every line below is rerun bookkeeping, and a one-shot run has no rerun.
    expect(project.vite.watcher.add).not.toHaveBeenCalled();
    expect(project.vitest.config.watchTriggerPatterns).toBeUndefined();
    expect(project.vitest.watcher.onFileChange).not.toHaveBeenCalled();
    expect(project.onTestsRerun).not.toHaveBeenCalled();
    for (const event of ["change", "add", "unlink"]) {
      expect(project.vite.watcher.listenerCount(event)).toBe(0);
    }
    teardown();
  });

  it("takes no input snapshot", async () => {
    const project = makeFakeProject(fixturePath("mcp"), [CONSUMER_FILE], false);
    await wireGlobalSetup(project as unknown as TestProject);

    // Only the consumer's own source is read, to classify it. A fingerprint
    // scan would read every input under the four package roots — twice.
    expect(vi.mocked(readFileSync).mock.calls.map(([path]) => String(path))).toEqual([CONSUMER_FILE]);
  });
});

describe("wire coordinator prerequisite consolidation and fail-safe selection", () => {
  it.each([false, true])("ensures shared and builds no wire targets on a known non-wire selection (watch=%s)", async (watch) => {
    const project = makeFakeProject(fixturePath("mcp"), [UNIT_TEST_FILE], watch);
    const teardown = await wireGlobalSetup(project as unknown as TestProject);

    expect(buildWireTargets).not.toHaveBeenCalled();
    expect(mockEnsureWorkspaceBuild).toHaveBeenCalledTimes(1);
    expect(mockEnsureWorkspaceBuild).toHaveBeenCalledWith(workspaceRoot);
    expect(project.vite.watcher.add).not.toHaveBeenCalled();
    expect(project.onTestsRerun).not.toHaveBeenCalled();
    teardown();
  });

  it.each([false, true])("builds the wire targets once on an empty listing (watch=%s)", async (watch) => {
    const project = makeFakeProject(fixturePath("mcp"), [], watch);
    const teardown = await wireGlobalSetup(project as unknown as TestProject);

    expect(buildWireTargets).toHaveBeenCalledTimes(1);
    expect(buildWireTargets).toHaveBeenCalledWith(fixturePath("mcp"));
    expect(mockEnsureWorkspaceBuild).not.toHaveBeenCalled();
    teardown();
  });

  it("builds wire targets instead of aborting or guessing non-wire when listing fails", async () => {
    const project = makeFakeProject(fixturePath("mcp"), [UNIT_TEST_FILE], false);
    project.globTestFiles = vi.fn().mockRejectedValue(new Error("selection unavailable"));
    const teardown = await wireGlobalSetup(project as unknown as TestProject);

    expect(buildWireTargets).toHaveBeenCalledTimes(1);
    expect(mockEnsureWorkspaceBuild).not.toHaveBeenCalled();
    teardown();
  });

  it("treats an unreadable selected file as a wire consumer", async () => {
    const missing = join(workspaceRoot, "missing.test.ts"); // ENOENT from real readFileSync
    const project = makeFakeProject(fixturePath("mcp"), [missing], false);
    const teardown = await wireGlobalSetup(project as unknown as TestProject);

    expect(buildWireTargets).toHaveBeenCalledTimes(1);
    expect(mockEnsureWorkspaceBuild).not.toHaveBeenCalled();
    teardown();
  });

  it("surfaces compiler diagnostics as text and rejects when the initial wire build fails", async () => {
    buildWireTargets.mockImplementationOnce(() => {
      throw Object.assign(new Error("Command failed"), {
        stdout: Buffer.from("src/a.ts(1,14): error TS2322: bad\n"),
        stderr: Buffer.alloc(0),
      });
    });
    await expect(
      wireGlobalSetup(makeFakeProject(fixturePath("mcp"), [CONSUMER_FILE], false) as unknown as TestProject),
    ).rejects.toThrow(/TS2322: bad/);
    expect(mockEnsureWorkspaceBuild).not.toHaveBeenCalled();
  });

  it("clears a stale inherited done marker before building and before workers inherit env", async () => {
    let markerSeenByBuild: string | undefined;
    process.env[DONE_ENV] = "1";
    buildWireTargets.mockImplementationOnce(() => {
      markerSeenByBuild = process.env[DONE_ENV];
    });
    (await wireGlobalSetup(makeFakeProject(fixturePath("mcp"), [CONSUMER_FILE], false) as unknown as TestProject))();
    // Had wireBuild's real guard seen "1" here it would have skipped the build.
    expect(markerSeenByBuild).toBeUndefined();

    // Non-wire runs must not hand a stale marker to workers either.
    process.env[DONE_ENV] = "1";
    (await wireGlobalSetup(makeFakeProject(fixturePath("mcp"), [UNIT_TEST_FILE], false) as unknown as TestProject))();
    expect(process.env[DONE_ENV]).toBeUndefined();
  });
});

describe("wire consumer census", () => {
  it("is referenced only by the seam, coordinator and test files the classifier catches", () => {
    // The scan inspects each selected test file's own text. A helper or fixture
    // referencing wireBuild on a caller's behalf would hide that need.
    const srcRoot = resolve(THIS_DIR, "..");
    const owners = new Set(
      ["wireBuild.ts", "wireGlobalSetup.ts", "wireGlobalSetup.test.ts"].map((name) => join(THIS_DIR, name)),
    );
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
      );
    const mediated = walk(srcRoot).filter((file) => {
      if (!file.endsWith(".ts") || owners.has(file)) return false;
      if (!readFileSync(file, "utf8").includes("wireBuild")) return false;
      return !file.endsWith(".test.ts") || !isWireConsumer(file);
    });
    expect(mediated.map((file) => relative(srcRoot, file))).toEqual([]);
  });
});

describe("wire coordinator fail-closed watch recovery", () => {
  const BUILD_ERR_KEY = "orcyMcpWireBuildError";

  it("initializes provided wire error state to null for both wire and non-wire selections", async () => {
    for (const files of [[CONSUMER_FILE], [UNIT_TEST_FILE]]) {
      const project = makeFakeProject(fixturePath("mcp"), files, true);
      (await wireGlobalSetup(project as unknown as TestProject))();
      expect(project.provide).toHaveBeenCalledWith(BUILD_ERR_KEY, null);
    }
  });

  it("publishes stdout+stderr on failed watch rebuild without throwing and clears only after a successful rebuild", async () => {
    const { project, watcher, rerun, teardown } = await armedSetup();
    project.provide.mockClear();

    watcher.emit("change", fixturePath("shared", "src", "index.ts"));
    buildWireTargets.mockImplementationOnce(() => {
      throw Object.assign(new Error("Command failed"), {
        stdout: Buffer.from("src/a.ts(1,5): error TS2322: watch-broken\n"),
        stderr: Buffer.from("stderr-detail-line\n"),
      });
    });
    expect(() => rerun()).not.toThrow();

    expect(project.provide.mock.lastCall?.[0]).toBe(BUILD_ERR_KEY);
    const failMsg = String(project.provide.mock.lastCall?.[1]);
    expect(failMsg).toContain("refusing to run against stale output");
    expect(failMsg).toContain("TS2322: watch-broken");
    expect(failMsg).toContain("stderr-detail-line");
    expect(process.env[DONE_ENV]).toBe("1"); // seam fallback stays a no-op

    // Unchanged/manual rerun and test-only rerun must neither rebuild nor clear the error.
    buildWireTargets.mockClear();
    project.provide.mockClear();
    rerun();
    watcher.emit("change", fixturePath("mcp", "src", "test", "code-evidence.test.ts"));
    rerun();
    expect(buildWireTargets).not.toHaveBeenCalled();
    expect(project.provide).not.toHaveBeenCalled();

    // Repair rebuild succeeds and clears the provided error.
    watcher.emit("change", fixturePath("shared", "src", "index.ts"));
    rerun();
    expect(buildWireTargets).toHaveBeenCalledTimes(1);
    expect(project.provide).toHaveBeenLastCalledWith(BUILD_ERR_KEY, null);
    teardown();
  });

  it("never publishes an empty error string when failed watch rebuild streams are empty", async () => {
    const { project, watcher, rerun, teardown } = await armedSetup();
    watcher.emit("change", fixturePath("daemon", "src", "index.ts"));
    buildWireTargets.mockImplementationOnce(() => {
      throw Object.assign(new Error("Command failed: wire build"), {
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
      });
    });
    rerun();
    const failMsg = String(project.provide.mock.lastCall?.[1]);
    expect(failMsg).toContain("Command failed: wire build");
    teardown();
  });
});
