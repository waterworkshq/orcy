/**
 * Unit regression tests for the API test run's missing-output prerequisite.
 *
 * Every case hands the real prerequisite a throwaway repository root with no
 * built output and a fake `corepack` first on PATH that records each build it
 * is asked for. Nothing here compiles, and the real packages/ checkout is only
 * read (by the classification census). The fake is file-local: the root script
 * suite's one belongs to `ensure-workspace-build.test.mjs` and is not exported.
 */
import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { OnTestsRerunHandler, TestProject } from "vitest/node";
import * as prerequisite from "./ensureApiTestBuildGlobalSetup.js";
import { CLI_BUILD_ERROR_KEY } from "./helpers/builtCliReady.js";

const TEST_DIR = import.meta.dirname;
// Built from parts so each case's exact spelling is visible in its title.
const segments = (...parts: string[]) => parts.join("/");
const quoted = (...parts: string[]) => parts.map((part) => JSON.stringify(part)).join(", ");
const CLI_ENTRY = segments("packages", "cli", "dist", "index.js");
const CLI_DIR = segments("..", "..", "..", "cli");
const CLI_RELATIVE_ENTRY = segments("..", "..", "..", "cli", "dist", "index.js");
const CLI_PACKAGE = segments("@orcy", "cli");
const CLI_SOURCE = segments("packages", "cli", "src", "commands", "serve.ts");
const CLI_RELATIVE_SOURCE = segments("..", "..", "cli", "src", "commands", "serve.ts");
const UNIT_TEST = 'import { it } from "vitest";\nit("unit", () => {});\n';
const CLI_WIRE_TEST = `import { join } from "node:path";\nconst cli = join(root, ${JSON.stringify(CLI_ENTRY)});\n`;

const build = (name: string) => `pnpm --filter @orcy/${name} build --noEmitOnError`;
const SHARED_DAEMON_API = ["shared", "daemon", "api"].map(build);
const WITH_CLI = [...SHARED_DAEMON_API, build("cli")];
const leaf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
type RerunSpecs = Parameters<OnTestsRerunHandler>[0];

interface SetupOptions {
  argv?: string[];
  scan?: "lists" | "throws";
  watch?: boolean;
  warmCli?: boolean;
  failCli?: boolean;
}

/** Marks packages/cli/dist complete enough for ensureWorkspaceBuild to skip it. */
function markCliWarm(root: string): void {
  mkdirSync(join(root, "packages", "cli", "src"), { recursive: true });
  mkdirSync(join(root, "packages", "cli", "dist"), { recursive: true });
  writeFileSync(join(root, "packages", "cli", "src", "index.ts"), "export {};\n");
  writeFileSync(join(root, "packages", "cli", "dist", "index.js"), "export {};\n");
  writeFileSync(join(root, "packages", "cli", "dist", "index.d.ts"), "export {};\n");
}

/** Runs the real prerequisite against a throwaway root with a fake `corepack`. */
async function withPrerequisiteSetup(
  sources: Record<string, string>,
  options: SetupOptions,
  verify: (state: {
    project: TestProject;
    testDir: string;
    calls: () => string[];
    clearCalls: () => void;
    rerunHandlers: OnTestsRerunHandler[];
    provided: Record<string, unknown>;
    error?: unknown;
  }) => void | Promise<void>,
): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orcy-api-prerequisite-")));
  const testDir = join(root, "packages", "api", "src", "test");
  for (const name of ["shared", "daemon", "api", "cli"]) mkdirSync(join(root, "packages", name), { recursive: true });
  if (options.warmCli) markCliWarm(root);
  mkdirSync(join(root, "bin"));
  mkdirSync(testDir, { recursive: true });
  const callsPath = join(root, "calls.log");
  writeFileSync(
    join(root, "bin", "corepack"),
    [
      "#!/bin/sh",
      `echo "$PWD|$*" >> "${callsPath}"`,
      '[ "${FAKE_CLI_FAIL:-}" != "1" ] || [ "$3" != "@orcy/cli" ] || exit 1',
      "",
    ].join("\n"),
  );
  chmodSync(join(root, "bin", "corepack"), 0o755);
  for (const [name, source] of Object.entries(sources)) writeFileSync(join(testDir, name), source);

  const rerunHandlers: OnTestsRerunHandler[] = [];
  const provided: Record<string, unknown> = {};
  // vitest's own filter matching, reduced to its substring rule on file paths.
  const project = {
    config: { root: join(root, "packages", "api") },
    globalConfig: { watch: options.watch ?? false },
    provide: (key: string, value: unknown) => {
      provided[key] = value;
    },
    globTestFiles: async (filters: string[]) => {
      if (options.scan === "throws") throw new Error("selection unavailable");
      return {
        testFiles: Object.keys(sources)
          .filter((name) => filters.length === 0 || filters.some((filter) => name.includes(leaf(filter))))
          .map((name) => join(testDir, name)),
      };
    },
    onTestsRerun: (handler: OnTestsRerunHandler) => {
      rerunHandlers.push(handler);
    },
  } as unknown as TestProject;

  const calls = (): string[] =>
    existsSync(callsPath)
      ? readFileSync(callsPath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => line.slice(line.indexOf("|") + 1))
      : [];
  const clearCalls = (): void => {
    if (existsSync(callsPath)) writeFileSync(callsPath, "");
  };

  const prior = { PATH: process.env.PATH, argv: process.argv, FAKE_CLI_FAIL: process.env.FAKE_CLI_FAIL };
  process.env.PATH = `${join(root, "bin")}:${prior.PATH}`;
  process.argv = [...prior.argv.slice(0, 2), ...(options.argv ?? [])];
  if (options.failCli) process.env.FAKE_CLI_FAIL = "1";
  else delete process.env.FAKE_CLI_FAIL;
  try {
    let error: unknown;
    try {
      await prerequisite.default(project);
    } catch (err) {
      error = err;
    }
    await verify({ project, testDir, calls, clearCalls, rerunHandlers, provided, error });
  } finally {
    process.env.PATH = prior.PATH;
    process.argv = prior.argv;
    if (prior.FAKE_CLI_FAIL === undefined) delete process.env.FAKE_CLI_FAIL;
    else process.env.FAKE_CLI_FAIL = prior.FAKE_CLI_FAIL;
    rmSync(root, { recursive: true, force: true });
  }
}

/** Builds the real prerequisite requests for a run that selects `sources`. */
async function buildsFor(
  sources: Record<string, string>,
  argv: string[] = [],
  scan: "lists" | "throws" = "lists",
  options: { warmCli?: boolean } = {},
): Promise<string[]> {
  let recorded: string[] = [];
  await withPrerequisiteSetup(sources, { argv, scan, warmCli: options.warmCli }, ({ error, calls }) => {
    if (error !== undefined) throw error;
    recorded = calls();
  });
  return recorded;
}

describe("missing-output prerequisite for an API test run", () => {
  it("builds shared, daemon and api, and the CLI only for a selection that uses the built CLI", async () => {
    expect(await buildsFor({ "unit.test.ts": UNIT_TEST })).toEqual(SHARED_DAEMON_API);
    expect(await buildsFor({ "unit.test.ts": UNIT_TEST, "wire.test.ts": CLI_WIRE_TEST })).toEqual(WITH_CLI);
  });

  it("rebuilds the CLI once with --noEmitOnError even when packages/cli/dist already exists", async () => {
    expect(await buildsFor({ "unit.test.ts": UNIT_TEST }, [], "lists", { warmCli: true })).toEqual(SHARED_DAEMON_API);
    expect(await buildsFor({ "unit.test.ts": UNIT_TEST, "wire.test.ts": CLI_WIRE_TEST }, [], "lists", { warmCli: true })).toEqual(WITH_CLI);
  });

  it("propagates a CLI compiler failure instead of letting workers continue", async () => {
    await withPrerequisiteSetup({ "wire.test.ts": CLI_WIRE_TEST }, { warmCli: true, failCli: true }, ({ error, calls }) => {
      expect(error).toBeInstanceOf(Error);
      expect(calls()).toEqual(WITH_CLI);
    });
  });

  it("registers no watch rerun handler during one-shot runs", async () => {
    await withPrerequisiteSetup({ "wire.test.ts": CLI_WIRE_TEST }, { watch: false }, ({ error, rerunHandlers }) => {
      expect(error).toBeUndefined();
      expect(rerunHandlers).toEqual([]);
    });
  });

  it("rebuilds the CLI on watch reruns only for CLI consumers in this project, provides errors without throwing, and clears on recovery", async () => {
    await withPrerequisiteSetup(
      { "unit.test.ts": UNIT_TEST, "wire.test.ts": CLI_WIRE_TEST },
      { watch: true, warmCli: true },
      async ({ error, project, testDir, calls, clearCalls, rerunHandlers, provided }) => {
        expect(error).toBeUndefined();
        expect(calls()).toEqual(WITH_CLI);
        expect(provided[CLI_BUILD_ERROR_KEY]).toBeNull();
        expect(rerunHandlers).toHaveLength(1);
        const rerun = rerunHandlers[0]!;
        const foreignProject = { config: { root: "/other/package" } } as unknown as TestProject;

        clearCalls();
        await rerun([{ project, moduleId: join(testDir, "unit.test.ts") }] as unknown as RerunSpecs);
        await rerun([{ project: foreignProject, moduleId: join(testDir, "wire.test.ts") }] as unknown as RerunSpecs);
        expect(calls()).toEqual([]);

        await rerun([
          { project, moduleId: join(testDir, "unit.test.ts") },
          { project, moduleId: join(testDir, "wire.test.ts") },
        ] as unknown as RerunSpecs);
        expect(calls()).toEqual([build("cli")]);
        expect(provided[CLI_BUILD_ERROR_KEY]).toBeNull();

        clearCalls();
        process.env.FAKE_CLI_FAIL = "1";
        await rerun([{ project, moduleId: join(testDir, "wire.test.ts") }] as unknown as RerunSpecs);
        expect(calls()).toEqual([build("cli")]);
        expect(provided[CLI_BUILD_ERROR_KEY]).toEqual(expect.stringContaining("failed to compile"));

        clearCalls();
        await rerun([{ project, moduleId: join(testDir, "unit.test.ts") }] as unknown as RerunSpecs);
        expect(calls()).toEqual([]);

        clearCalls();
        await rerun([{ project, moduleId: join(testDir, "wire.test.ts") }] as unknown as RerunSpecs);
        expect(calls()).toEqual([build("cli")]);
        expect(provided[CLI_BUILD_ERROR_KEY]).toEqual(expect.stringContaining("failed to compile"));

        clearCalls();
        delete process.env.FAKE_CLI_FAIL;
        await rerun([{ project, moduleId: join(testDir, "wire.test.ts") }] as unknown as RerunSpecs);
        expect(calls()).toEqual([build("cli")]);
        expect(provided[CLI_BUILD_ERROR_KEY]).toBeNull();
      },
    );
  });

  it("counts a line or line-range filter as selecting its file", async () => {
    // vitest's own glob matches a filter as a path substring, so an unstripped
    // `file:line` filter selects nothing. A LONE suffixed filter then falls to
    // the empty-selection rule below and passes either way; only a mixed
    // selection tells a stripped suffix from an unstripped one.
    const mixed = { "unit.test.ts": UNIT_TEST, "wire.test.ts": CLI_WIRE_TEST };
    for (const suffix of [":42", ":10-20"]) {
      expect(await buildsFor({ "wire.test.ts": CLI_WIRE_TEST }, ["run", `src/test/wire.test.ts${suffix}`])).toEqual(WITH_CLI);
      expect(await buildsFor(mixed, ["run", "src/test/unit.test.ts", `src/test/wire.test.ts${suffix}`])).toEqual(WITH_CLI);
    }
  });

  it("builds the CLI when the selection cannot be trusted to list what will run", async () => {
    // A filter that selects no file leaves the real selection unknown to the
    // scan (a filter grammar it does not parse), so nothing is guessed away.
    expect(await buildsFor({ "unit.test.ts": UNIT_TEST }, ["run", "src/test/no-such.test.ts"])).toEqual(WITH_CLI);
  });

  it("builds every package when the selection cannot be read", async () => {
    // The selection only decides whether the CLI is needed. A scan that throws
    // must leave that unknown, not abort the run before anything is built.
    expect(await buildsFor({ "unit.test.ts": UNIT_TEST }, [], "throws")).toEqual(WITH_CLI);
  });
});

describe("CLI consumer classification", () => {
  const isCliConsumer = prerequisite.isCliConsumer as ((file: string) => boolean) | undefined;

  it.each([
    [`join(root, ${JSON.stringify(CLI_ENTRY)})`, true],
    [`import pkg from "${CLI_PACKAGE}"`, true],
    [`join(import.meta.dirname, ${JSON.stringify(CLI_DIR)})`, true],
    [`join(root, ${JSON.stringify(CLI_RELATIVE_ENTRY)})`, true],
    [`join(root, ${quoted("packages", "cli", "dist", "index.js")})`, true],
    [`ensureWorkspaceBuild(root, ${JSON.stringify("cli")})`, true],
    [`readRootFile(${JSON.stringify(CLI_SOURCE)})`, false],
    [`readRootFile(${JSON.stringify(CLI_RELATIVE_SOURCE)})`, false],
    ['import { getDb } from "../db/index.js"', false],
  ])("classifies %j as %j", (source, expected) => {
    expect(isCliConsumer, "prerequisite does not export isCliConsumer").toBeTypeOf("function");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "orcy-api-classify-")));
    try {
      writeFileSync(join(root, "case.test.ts"), source);
      expect(isCliConsumer?.(join(root, "case.test.ts"))).toBe(expected);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names the CLI only from top-level test files, so a selected-file scan cannot miss a consumer", () => {
    // The prerequisite decides from each SELECTED file's own text — a top-level
    // `*.test.ts`. A helper, fixture or sibling module that spawned the CLI on
    // a caller's behalf would hide that need; if one appears, the classification
    // has to grow with it.
    expect(isCliConsumer, "prerequisite does not export isCliConsumer").toBeTypeOf("function");
    if (!isCliConsumer) return;
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
      );
    const isTopLevelTest = (file: string) => /^[^/]+\.test\.ts$/.test(relative(TEST_DIR, file));
    // The prerequisite's own module names every spelling by construction.
    const itself = join(TEST_DIR, "ensureApiTestBuildGlobalSetup.ts");
    const mediated = walk(TEST_DIR).filter((file) => file !== itself && !isTopLevelTest(file) && isCliConsumer(file));
    expect(mediated).toEqual([]);
  });
});
