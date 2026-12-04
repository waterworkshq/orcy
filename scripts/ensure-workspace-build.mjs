/**
 * Builds a workspace package's `dist/` when it is absent, for test entry points.
 *
 * A `workspace:*` import resolves through the package `exports` map to BUILT
 * files, so on a fresh checkout (dependencies installed, nothing compiled) a
 * test run fails before its first test: "Failed to resolve entry for package
 * @orcy/shared". CI builds ahead of every test step; this is the same step for
 * the local entry points. Output that exists is left untouched — after editing
 * sources, rebuilding stays an explicit `pnpm --filter <pkg> build`.
 *
 * Used three ways:
 *  - as the vitest `globalSetup` of a package whose tests need only
 *    `@orcy/shared` (the default export);
 *  - through `ensureWorkspaceBuild()` for a package with a longer list;
 *  - as `node scripts/ensure-workspace-build.mjs` ahead of `test:scripts`.
 */
import { execSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * @param {string} repoRoot
 * @param {...string} packages Directory names under `packages/`, in build
 *   order: a package's build resolves its own workspace dependencies through
 *   their built output. Defaults to `@orcy/shared`, the one build every
 *   test entry needs.
 */
export function ensureWorkspaceBuild(repoRoot, ...packages) {
  for (const name of packages.length ? packages : ["shared"]) {
    if (existsSync(resolve(repoRoot, "packages", name, "dist", "index.js"))) continue;
    console.log(`[test-build] packages/${name}/dist is absent — building @orcy/${name}`);
    // --noEmitOnError: a failed build leaves the output absent, so the next run
    // retries and reports the compiler errors again instead of running tests
    // against files a failed compile happened to emit.
    // ponytail: builds in place through the package's own build script; two runs
    // that start on a never-built checkout at the same instant are not
    // serialized — a cross-builder lock is the upgrade if that ever bites.
    execSync(`corepack pnpm --filter @orcy/${name} build --noEmitOnError`, {
      cwd: repoRoot,
      stdio: "inherit",
    });
  }
}

/** vitest `globalSetup` — the consuming package's tests need only `@orcy/shared`. */
export default function ensureSharedBuild(project) {
  ensureWorkspaceBuild(resolve(project.config.root, "..", ".."));
}

// argv[1] keeps the path as typed while import.meta.url is symlink-resolved.
function invokedDirectly() {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false; // no main path (node -e, an embedder) or one that is gone
  }
}

if (invokedDirectly()) {
  ensureWorkspaceBuild(REPO_ROOT);
}
