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
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REQUIRES_SOURCE_OUTPUT = new Set(["shared", "daemon", "api", "cli"]);
const SHARED_EXPORTS = ["index.js", "index.d.ts", "types/index.js", "types/index.d.ts"];

// A required entry truncated to zero bytes (an interrupted write) must not pass
// as complete. Declarations stay existence-only: an empty .d.ts can be legitimate.
function hasRequiredEntry(distDir, entry) {
  try {
    const stat = statSync(resolve(distDir, entry));
    return stat.isFile() && (entry.endsWith(".d.ts") || stat.size > 0);
  } catch {
    return false;
  }
}

function hasSourceOutput(sourceDir, distDir) {
  return readdirSync(sourceDir, { recursive: true, withFileTypes: true }).every((entry) => {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) return true;
    if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".d.ts")) return true;

    const source = relative(sourceDir, resolve(entry.parentPath, entry.name));
    if (source.startsWith(`test${sep}`) || source.startsWith(`__tests__${sep}`)) return true;

    // These packages emit JS and declarations under dist using src as rootDir.
    const stem = resolve(distDir, source.slice(0, -3));
    return existsSync(`${stem}.js`) && existsSync(`${stem}.d.ts`);
  });
}

/**
 * @param {string} repoRoot
 * @param {...string} packages Directory names under `packages/`, in build
 *   order: a package's build resolves its own workspace dependencies through
 *   their built output. Defaults to `@orcy/shared`, the one build every
 *   test entry needs.
 */
export function ensureWorkspaceBuild(repoRoot, ...packages) {
  for (const name of packages.length ? packages : ["shared"]) {
    const packageDir = resolve(repoRoot, "packages", name);
    const distDir = resolve(packageDir, "dist");
    const entries = name === "shared" ? SHARED_EXPORTS : ["index.js"];
    if (
      entries.every((entry) => hasRequiredEntry(distDir, entry)) &&
      (!REQUIRES_SOURCE_OUTPUT.has(name) || hasSourceOutput(resolve(packageDir, "src"), distDir))
    ) continue;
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
