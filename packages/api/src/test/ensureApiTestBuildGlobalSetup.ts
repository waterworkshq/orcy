/**
 * RUN-SCOPED PREREQUISITE — builds the output API tests load from `dist/`
 * once per run and before workers spawn.
 *
 * A fresh checkout has no compiled output. API tests resolve `@orcy/shared` and
 * `@orcy/daemon` through their built `dist/`, and two files import this
 * package's own `dist/`. Those three packages use presence-checked
 * `ensureWorkspaceBuild` here; the run-scoped compiled artifact
 * (`compiledApiGlobalSetup.ts`) is a separate API build.
 *
 * The CLI is built only for a selection that uses it: every consumer names the
 * CLI package in its own text, and no shared helper or fixture spawns the CLI
 * on a caller's behalf (its test pins that). When selected, `@orcy/cli` is
 * rebuilt unconditionally once per run with `--noEmitOnError` (never
 * presence-gated) so CLI wire tests execute current source without racing in
 * worker `beforeAll` hooks.
 *
 * In watch mode (`project.globalConfig.watch`), `onTestsRerun` rebuilds
 * `@orcy/cli` whenever a rerun includes a selected CLI consumer in this
 * project. Vitest awaits `onTestsRerun` before dispatching workers. A failed
 * watch rebuild records its error via `project.provide(CLI_BUILD_ERROR_KEY, ...)`
 * instead of throwing out of `scheduleRerun`'s uncaught timer, so the watch
 * session stays alive, the seven built-CLI consumers fail clearly in
 * `beforeAll` via `assertBuiltCliReady()`, unrelated unit-only reruns still
 * pass, and the next CLI rerun after repair clears the error and recovers.
 * One-shot runs still throw directly and block all workers. This does not
 * auto-watch `packages/cli/src/`.
 *
 * Remaining hazards intentionally not solved here:
 *  - Warm `packages/shared/dist` and `packages/daemon/dist` are only
 *    presence-checked; runtime-body edits with unchanged types are not rebuilt.
 *  - `packages/cli/package.json` runs `tsc` without cleaning `dist/`, so
 *    deleted or renamed CLI source files can leave orphan outputs in `dist/`.
 *  - Cross-invocation races remain: this writes live `packages/cli/dist`, and
 *    other packages (`@orcy/cli` hooks, `@orcy/mcp` wireBuild, cold
 *    `ensure-workspace-build.mjs`) still write live `dist/` without a lock.
 *    Keep `.npmrc` at `workspace-concurrency=1`.
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseCLI, type TestProject } from "vitest/node";
import { ensureWorkspaceBuild } from "../../../../scripts/ensure-workspace-build.mjs";
import { CLI_BUILD_ERROR_KEY } from "./helpers/builtCliReady.js";

/**
 * A test file's own text names the CLI package: an import, its directory in any
 * spelling (`packages/cli`, `../cli`, either separator, unless the `src` tree
 * is what is being read), a segmented `join(..., "cli", "dist", ...)`, or a call
 * that ensures it. Recognising too much costs one CLI build; too little costs a
 * missing entry on a cold checkout.
 */
const CLI_CONSUMER =
  /@orcy\/cli|(?:packages|\.\.)[\\/]cli(?![\\/]+src)|ensureWorkspaceBuild\([^)]*["']cli["']|["']cli["']\s*,\s*["']dist["']/;

/** Whether a test file uses the built CLI. An unreadable file counts: it cannot be proven to go without. */
export function isCliConsumer(file: string): boolean {
  try {
    return CLI_CONSUMER.test(readFileSync(file, "utf8"));
  } catch {
    return true;
  }
}

/**
 * The file filters of this run. A `:line` or `:from-to` suffix narrows WITHIN a
 * file for vitest; the glob matches paths, so the suffix is dropped or a
 * selected file looks unselected.
 */
function cliFilters(): string[] {
  try {
    return parseCLI(["vitest", ...process.argv.slice(2)]).filter.map((filter) => filter.replace(/:\d+(-\d+)?$/, ""));
  } catch {
    return [];
  }
}

/**
 * Rebuild `@orcy/cli` in place with `--noEmitOnError` so a failing compile
 * throws before workers run instead of emitting broken output (no `--`
 * separator — pnpm forwards it literally to `tsc`).
 */
function buildCli(repoRoot: string): void {
  console.log("[test-build] building @orcy/cli (--noEmitOnError) for selected CLI consumer(s)");
  execSync("corepack pnpm --filter @orcy/cli build --noEmitOnError", {
    cwd: repoRoot,
    stdio: "inherit",
  });
}

export default async function ensureApiTestBuild(project: TestProject): Promise<void> {
  const repoRoot = resolve(project.config.root, "..", "..");
  project.provide(CLI_BUILD_ERROR_KEY, null);
  // The selection only decides whether the CLI is needed. A scan that fails
  // leaves that unknown, so every package is built rather than none.
  const selected = await project.globTestFiles(cliFilters()).catch(() => {
    console.warn("[test-build] could not list the selected test files — building every package");
    return { testFiles: [] as string[] };
  });
  ensureWorkspaceBuild(repoRoot, "shared", "daemon", "api");
  // An empty selection leaves what will run unknown to this scan, so the CLI is
  // built rather than guessed away.
  if (selected.testFiles.length === 0 || selected.testFiles.some(isCliConsumer)) buildCli(repoRoot);
  if (project.globalConfig.watch) {
    project.onTestsRerun((specifications) => {
      if (!specifications.some((spec) => spec.project === project && isCliConsumer(spec.moduleId))) return;
      try {
        buildCli(repoRoot);
        project.provide(CLI_BUILD_ERROR_KEY, null);
      } catch (error) {
        const status = (error as { status?: number | null }).status;
        const detail = status != null ? ` (exit ${status})` : "";
        project.provide(
          CLI_BUILD_ERROR_KEY,
          `Built CLI failed to compile${detail}; refusing to run against stale output. Fix the compiler error above and rerun.`,
        );
      }
    });
  }
}
