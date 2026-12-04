/**
 * Builds a workspace package when its test entry points are missing from `dist/`.
 *
 * A `workspace:*` import resolves through the package `exports` map to BUILT
 * files, so on a fresh checkout (dependencies installed, nothing compiled) a
 * test run fails before its first test: "Failed to resolve entry for package
 * @orcy/shared". CI builds ahead of every test step; this is the same step for
 * the local entry points. When the required entry files already exist,
 * rebuilding stays an explicit `pnpm --filter <pkg> build`.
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
const REQUIRED_DIST_ENTRIES = new Map([
  ["shared", ["index.js", "index.d.ts", "types/index.js", "types/index.d.ts"]],
  ["daemon", ["index.js", "index.d.ts"]],
  // Files opened directly by mergeApprovalConcurrency and the attachment
  // delete boundary worker. The private compiled API coordinator has its own build.
  ["api", [
    "index.js",
    "db/index.js",
    "db/schema/index.js",
    "middleware/rateLimit.js",
    "repositories/agent.js",
    "repositories/attachment.js",
    "repositories/column.js",
    "repositories/event.js",
    "repositories/habitat.js",
    "repositories/mission.js",
    "repositories/organization.js",
    "repositories/pullRequest.js",
    "repositories/task.js",
    "repositories/taskCrud.js",
    "repositories/taskStateMachine.js",
    "repositories/team.js",
    "repositories/teamMember.js",
    "repositories/user.js",
    "services/fileStorage.js",
    "services/githubWebhook.js",
  ]],
]);

/**
 * @param {string} repoRoot
 * @param {...string} packages Directory names under `packages/`, in build
 *   order: a package's build resolves its own workspace dependencies through
 *   their built output. Defaults to `@orcy/shared`, the one build every
 *   test entry needs.
 */
export function ensureWorkspaceBuild(repoRoot, ...packages) {
  for (const name of packages.length ? packages : ["shared"]) {
    const distDir = resolve(repoRoot, "packages", name, "dist");
    const entries = REQUIRED_DIST_ENTRIES.get(name) ?? ["index.js"];
    if (entries.every((entry) => existsSync(resolve(distDir, entry)))) continue;
    console.log(`[test-build] packages/${name}/dist is missing required output — building @orcy/${name}`);
    // --noEmitOnError: a failed build doesn't emit missing files, so the next run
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
