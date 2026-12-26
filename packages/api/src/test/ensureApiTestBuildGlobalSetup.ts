/**
 * RUN-SCOPED PREREQUISITE — builds the output API tests load from `dist/`
 * when required entry files are missing, once per run and before workers spawn.
 *
 * A fresh checkout has no compiled output. API tests resolve `@orcy/shared` and
 * `@orcy/daemon` through their built `dist/`, and two files import this
 * package's own `dist/`. Daemon wire tests also spawn the built CLI. Preparing
 * it here prevents those files from writing to the same output in parallel.
 * Packages are listed in build order.
 *
 * The helper skips builds when the expected compiled output exists. The run-scoped
 * compiled artifact (`compiledApiGlobalSetup.ts`) is a separate API build.
 *
 * The CLI is the one output built only for a selection that uses it: every
 * consumer names the CLI package in its own text, and no shared helper or
 * fixture spawns the CLI on a caller's behalf (its test pins that).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseCLI, type TestProject } from "vitest/node";
import { ensureWorkspaceBuild } from "../../../../scripts/ensure-workspace-build.mjs";

/** A test file's own text names the CLI package — an import, its directory, or a bare relative path. */
const CLI_CONSUMER = /@orcy\/cli|packages\/cli(?![\\/]+src)|\.\.\/cli["']/;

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

export default async function ensureApiTestBuild(project: TestProject): Promise<void> {
  const repoRoot = resolve(project.config.root, "..", "..");
  const { testFiles } = await project.globTestFiles(cliFilters());
  const packages = ["shared", "daemon", "api"];
  // An empty selection leaves what will run unknown to this scan, so the CLI is
  // built rather than guessed away.
  if (testFiles.length === 0 || testFiles.some(isCliConsumer)) packages.push("cli");
  ensureWorkspaceBuild(repoRoot, ...packages);
}
