/**
 * Run-scoped Vitest `globalSetup` for `@orcy/cli`.
 *
 * Replaces the four per-file `beforeAll` `@orcy/cli...` builds and the
 * presence-only shared build shortcut with one fresh, dependency-ordered build
 * per run before workers start, plus a fresh `@orcy/cli...` rebuild when a
 * watch rerun selects a built-CLI test.
 *
 * Scope boundary: eliminates redundant in-worker rebuilds within a single
 * `@orcy/cli` Vitest invocation only. Shared `dist/` directories are still
 * written in place; concurrent cross-package or simultaneous runs on the same
 * checkout are NOT made safe here (keep `workspace-concurrency=1`).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseCLI, type TestProject } from "vitest/node";
import { CLI_BUILD_ERROR_KEY } from "./cliBuildReady.js";

type BuildTarget = "@orcy/cli..." | "@orcy/daemon..." | "@orcy/shared";

const BUILT_CLI_CONSUMER =
  /["'][^"']*(?:\.\.[\\/]dist[\\/]|packages[\\/]cli[\\/]dist[\\/]|error-handler-exit\.mjs)[^"']*["']/;
const DAEMON_CONSUMER =
  /["'](?:@orcy\/daemon|\.\.[\\/]src[\\/](?:program|commands[\\/]daemon)\.js)["']/;

class CliBuildCancelledError extends Error {
  readonly signal: NodeJS.Signals;

  constructor(target: BuildTarget, signal: NodeJS.Signals) {
    super(`${target} build cancelled by ${signal}`);
    this.name = "CliBuildCancelledError";
    this.signal = signal;
  }
}

function matchesPattern(file: string, pattern: RegExp): boolean {
  try {
    return pattern.test(readFileSync(file, "utf8"));
  } catch {
    // Unreadable files fail safe to building the target.
    return true;
  }
}

function isBuiltCliConsumer(file: string): boolean {
  return matchesPattern(file, BUILT_CLI_CONSUMER);
}

function buildTargetFor(files: string[]): BuildTarget {
  if (files.length === 0 || files.some(isBuiltCliConsumer)) return "@orcy/cli...";
  if (files.some((file) => matchesPattern(file, DAEMON_CONSUMER))) return "@orcy/daemon...";
  return "@orcy/shared";
}

function cliFilters(): string[] {
  try {
    // Strip Vitest :line and :start-end suffixes before globbing file paths.
    return parseCLI(["vitest", ...process.argv.slice(2)]).filter.map((filter) =>
      filter.replace(/:\d+(-\d+)?$/, ""),
    );
  } catch {
    return [];
  }
}

function terminateProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function runBuild(repoRoot: string, target: BuildTarget): Promise<void> {
  return new Promise((resolveBuild, rejectBuild) => {
    let cancelledSignal: NodeJS.Signals | undefined;
    let child: ChildProcess;

    const onSignal = (signal: NodeJS.Signals): void => {
      cancelledSignal = signal;
      process.exitCode = signal === "SIGINT" ? 130 : 143;
      // Forward SIGTERM so non-interactive shell descendants (which ignore SIGINT) terminate too.
      terminateProcessTree(child, "SIGTERM");
    };
    const onSigint = (): void => onSignal("SIGINT");
    const onSigterm = (): void => onSignal("SIGTERM");

    try {
      child = spawn(
        "corepack",
        ["pnpm", "--workspace-concurrency=1", "--filter", target, "build", "--noEmitOnError"],
        {
          cwd: repoRoot,
          stdio: "inherit",
          detached: process.platform !== "win32",
        },
      );
    } catch (error) {
      rejectBuild(error);
      return;
    }

    const detachListeners = (): void => {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    };

    process.prependListener("SIGINT", onSigint);
    process.prependListener("SIGTERM", onSigterm);

    child.once("error", (error) => {
      detachListeners();
      rejectBuild(error);
    });

    child.once("close", (exitCode, termSignal) => {
      detachListeners();
      if (cancelledSignal) {
        rejectBuild(new CliBuildCancelledError(target, cancelledSignal));
        return;
      }
      if (termSignal) {
        rejectBuild(new Error(`${target} build terminated by signal ${termSignal}`));
        return;
      }
      if (exitCode !== 0) {
        rejectBuild(new Error(`${target} build failed with exit code ${exitCode ?? "unknown"}`));
        return;
      }
      resolveBuild();
    });
  });
}

async function buildOrProvideError(
  project: TestProject,
  repoRoot: string,
  target: BuildTarget,
  keepWatchAlive: boolean,
): Promise<void> {
  try {
    await runBuild(repoRoot, target);
    if (target === "@orcy/cli...") project.provide(CLI_BUILD_ERROR_KEY, undefined);
  } catch (error) {
    if (error instanceof CliBuildCancelledError) {
      console.error(`[cli-build] ${error.message}`);
      process.exit(process.exitCode ?? 143);
    }
    if (!keepWatchAlive) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    // Throwing from onTestsRerun kills Vitest watch; publish the error so the
    // four built-CLI hooks refuse stale dist/ until a subsequent build passes.
    project.provide(
      CLI_BUILD_ERROR_KEY,
      `${detail}; refusing to run against stale output. Fix the compiler error above and rerun.`,
    );
  }
}

export default async function setup(project: TestProject): Promise<void> {
  const repoRoot = resolve(project.config.root, "..", "..");
  const selected = await project.globTestFiles(cliFilters()).catch(() => {
    console.warn("[cli-build] could not list the selected test files — building @orcy/cli...");
    return { testFiles: [] as string[] };
  });
  const target = buildTargetFor(selected.testFiles);
  const isWatch = project.globalConfig.watch;

  await buildOrProvideError(project, repoRoot, target, isWatch && target === "@orcy/cli...");

  if (!isWatch) return;

  let activeBuild: Promise<void> | undefined;
  project.onTestsRerun(async (specifications) => {
    // Chain reruns FIFO (including Vitest's own rerun triggered when
    // rebuilding @orcy/shared writes dist/) so no reader starts mid-build.
    const files = specifications.map((spec) => spec.moduleId);
    const previous = activeBuild;
    if (!files.some(isBuiltCliConsumer)) {
      await previous;
      return;
    }
    const build = Promise.resolve(previous).then(() =>
      buildOrProvideError(project, repoRoot, "@orcy/cli...", true),
    );
    activeBuild = build;
    try {
      await build;
    } finally {
      if (activeBuild === build) activeBuild = undefined;
    }
  });
}
