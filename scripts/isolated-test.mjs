#!/usr/bin/env node
/**
 * Opt-in one-shot isolated test invocation:
 *   node scripts/isolated-test.mjs --package <daemon|installer|mcp|api|cli> -- <test file...>
 * Copies bounded source/test inputs into a private namespace with empty dist/,
 * so existing Vitest global setups build and publish private outputs while
 * simultaneous invocations use their own package resolution.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants as fsConstants, closeSync, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SELF_PATH = fileURLToPath(import.meta.url);
const SELF_REAL = realpathSync(SELF_PATH);
const SELF_STAT = statSync(SELF_REAL);
const SUPPORTED = new Set(["daemon", "installer", "mcp", "api", "cli"]);
const NESTED_ENV = "ORCY_ISOLATED_DEPTH";
const RUN_DIR_RE = /^run-[A-Za-z0-9]{6}$/;
const TIMEOUT_MS = 10 * 60_000;
const KILL_GRACE_MS = 5_000;
const GIT_TIMEOUT_MS = 30_000;
// Root files imported by the target suites' configs/global setups.
const ROOT_FILES = ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", ".npmrc", "tsconfig.json", "scripts/ensure-workspace-build.mjs"];
const ROOT_FILE_SET = new Set(ROOT_FILES);
const PUBLIC_DOCS = [
  "docs/API-ROUTES.md", "docs/API.md", "docs/ARCHITECTURE.md", "docs/CAPABILITIES.md", "docs/COMPARISON.md",
  "docs/CONFIGURATION.md", "docs/DATABASE.md", "docs/DEPLOYMENT.md", "docs/HUMAN-GUIDE.md", "docs/INSTALL.md",
  "docs/PROJECT-STRUCTURE.md", "docs/ROADMAP.md", "docs/SECURITY.md", "docs/SKILL.md", "docs/TESTING.md",
  "docs/TROUBLESHOOTING.md",
];
const PACKAGE_CLOSURES = {
  daemon: ["shared", "daemon"],
  installer: ["shared", "installer"],
  cli: ["shared", "daemon", "cli"],
  mcp: ["shared", "daemon", "api", "mcp"],
  api: ["shared", "daemon", "api", "mcp", "cli", "installer"],
};
// Public tracked root/data inputs read by accepted focused suites (per package).
const PACKAGE_TRACKED_INPUTS = {
  daemon: [],
  cli: [],
  installer: ["install.sh"],
  mcp: ["README.md", "docs/SKILL.md", "docs/INSTALL.md", "docs/ARCHITECTURE.md", "packages/installer/skills", "packages/installer/src/markdown-injector.ts"],
  api: ["README.md", "CONTRIBUTING.md", ".env.example", "scripts/dev-db-path.mjs", "scripts/generate-route-index.mjs", "plugins", ...PUBLIC_DOCS],
};
const SKIPPED_SEGMENTS = new Set(["node_modules", "dist", ".compiled-api", "coverage", ".cache", ".turbo", ".git", ".gitnexus", ".claude", ".codex", ".serena", ".orcy"]);
const SKIPPED_PREFIXES = ["docs/plans/", "docs/deferred/", "docs/archive/", "docs/superpowers/"];
const NM_SKIP = new Set([".modules.yaml", ".cache"]);
const USAGE = "Usage: node scripts/isolated-test.mjs --package <daemon|installer|mcp|api|cli> -- <test file...>";

export function parseArgs(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return { help: true };
  if (argv.length === 2 && argv[0] === "--" && (argv[1] === "--help" || argv[1] === "-h")) return { help: true };
  // `corepack pnpm test:isolated -- --package ...` forwards the separator literally.
  if (argv[0] === "--" && argv[1]?.startsWith("--package")) argv = argv.slice(1);
  let pkg;
  if (argv[0] === "--package") { pkg = argv[1]; argv = argv.slice(2); }
  else if (argv[0]?.startsWith("--package=")) { pkg = argv[0].slice("--package=".length); argv = argv.slice(1); }
  else throw new Error("expected --package <name> -- <test files>");
  if (!pkg || !SUPPORTED.has(pkg)) throw new Error(`package '${pkg ?? ""}' is not supported (supported: ${[...SUPPORTED].join(", ")}); keep unsupported sets on the ordinary serialized test commands`);
  if (argv[0] !== "--") throw new Error("missing '--' before test files");
  const filters = argv.slice(1);
  if (filters.length === 1 && (filters[0] === "--help" || filters[0] === "-h")) return { help: true };
  if (filters.length === 0) throw new Error("at least one test file is required after '--'");
  for (const filter of filters) {
    if (!filter || filter.startsWith("-") || /[\0\r\n]/.test(filter)) {
      throw new Error(`unsupported test filter '${filter}' (flags/watch/globs stay on the ordinary serialized test commands)`);
    }
  }
  return { pkg, filters };
}

export function assertNotNested(env = process.env) {
  if (env[NESTED_ENV] || env.VITEST_WORKER_ID) throw new Error("refusing a nested or test-worker isolated invocation");
  if (env.ORCY_INSTALL_E2E) throw new Error("ORCY_INSTALL_E2E stays on the ordinary serialized test command");
}

export function assertSupportedPlatform(platform = process.platform) {
  if (platform === "win32") throw new Error("isolated test command requires POSIX process groups; Windows is unsupported");
}

function isInside(child, parent) {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function findSourceRoot(start = process.cwd()) {
  let dir = realpathSync(start);
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml")) && existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`not inside an orcy checkout (no pnpm-workspace.yaml above ${start})`);
    dir = parent;
  }
}

function prospectiveRealPath(lexical) {
  let current = lexical;
  const missing = [];
  for (;;) {
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink()) throw new Error(`isolated work base must not traverse symlink redirect: ${current}`);
      if (!stat.isDirectory()) throw new Error(`isolated work base ancestor is not a directory: ${current}`);
      const real = realpathSync(current);
      if (real !== current) throw new Error(`isolated work base must not traverse symlink redirect: ${current}`);
      return resolve(real, ...missing.toReversed());
    }
    const parent = dirname(current);
    if (parent === current) throw new Error(`isolated work base has no existing ancestor: ${lexical}`);
    missing.push(basename(current));
    current = parent;
  }
}

function assertWorkBaseSafe(path, sourceRoot) {
  if (isInside(path, sourceRoot) || isInside(sourceRoot, path)) throw new Error(`isolated work base must be outside the checkout: ${path}`);
  if (path.split(sep).some((part) => part === "node_modules" || part === "dist")) throw new Error(`isolated work base must not contain node_modules or dist: ${path}`);
}

function defaultWorkBase() {
  const lexical = realpathSync(resolve(tmpdir()));
  const stat = lstatSync(lexical, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`validated temp directory required: ${lexical}`);
  const real = prospectiveRealPath(lexical);
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  const candidate = join(real, `orcy-isolated-work-${uid}`);
  const existing = lstatSync(candidate, { throwIfNoEntry: false });
  const own = typeof process.getuid !== "function" || existing?.uid === process.getuid();
  if (!existing || (existing.isDirectory() && !existing.isSymbolicLink() && own)) return candidate;
  return join(real, `orcy-isolated-work-${uid}-${randomBytes(8).toString("hex")}`);
}

export function prepareWorkBase(sourceRoot, requested = process.env.ORCY_ISOLATED_WORK_BASE) {
  const source = realpathSync(sourceRoot);
  const lexical = resolve(requested ?? defaultWorkBase());
  const prospective = prospectiveRealPath(lexical);
  assertWorkBaseSafe(lexical, source);
  assertWorkBaseSafe(prospective, source);
  const existing = lstatSync(lexical, { throwIfNoEntry: false });
  if (existing && typeof process.getuid === "function" && existing.uid !== process.getuid()) {
    throw new Error(`isolated work base is not owned by current user: ${lexical}`);
  }
  mkdirSync(lexical, { recursive: true, mode: 0o700 });
  const real = realpathSync(lexical);
  const rechecked = prospectiveRealPath(lexical);
  const created = lstatSync(lexical);
  if (!created.isDirectory() || created.isSymbolicLink()) throw new Error(`isolated work base is not a directory: ${lexical}`);
  if (typeof process.getuid === "function" && created.uid !== process.getuid()) {
    throw new Error(`isolated work base is not owned by current user: ${lexical}`);
  }
  if (real !== prospective || rechecked !== prospective) throw new Error(`isolated work base changed during creation: ${lexical}`);
  assertWorkBaseSafe(lexical, source);
  assertWorkBaseSafe(real, source);
  return real;
}

export function createOwnedRunDir(workBase) {
  const path = mkdtempSync(join(workBase, "run-"));
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`created run root is not a directory: ${path}`);
    return { path, dev: stat.dev, ino: stat.ino };
  } catch (error) {
    try {
      rmdirSync(path);
    } catch (cleanupError) {
      if (error && typeof error === "object" && error.cause === undefined) error.cause = cleanupError;
    }
    throw error;
  }
}

export function removeOwnedPrivateRoot(owned, workBase, sourceRoot) {
  const lexical = resolve(owned.path);
  if (dirname(lexical) !== workBase || !RUN_DIR_RE.test(basename(lexical)) || isInside(lexical, sourceRoot) || isInside(sourceRoot, lexical)) {
    throw new Error(`refusing to remove non-owned path: ${lexical}`);
  }
  const stat = lstatSync(lexical, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== owned.dev || stat.ino !== owned.ino) {
    throw new Error(`refusing to remove replaced or non-owned path: ${lexical}`);
  }
  // Lexical removal only: unlinks nested symlinks without traversing them.
  rmSync(lexical, { recursive: true, force: true });
}

export function resolveGitExecutable(env = process.env) {
  assertSupportedPlatform();
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, "git");
    let stat;
    try { stat = statSync(candidate); } catch { continue; }
    if (!stat.isFile() || (stat.mode & 0o111) === 0) continue;
    const real = realpathSync(candidate);
    const realStat = statSync(real);
    if (real === SELF_REAL || (realStat.dev === SELF_STAT.dev && realStat.ino === SELF_STAT.ino)) throw new Error("refusing self as git executable");
    return real;
  }
  throw new Error("git executable not found on PATH");
}

function shouldSkipRel(rel) {
  if (SKIPPED_PREFIXES.some((prefix) => rel.startsWith(prefix))) return true;
  const segments = rel.split("/");
  if (segments.some((s) => SKIPPED_SEGMENTS.has(s) || s.startsWith(".vite") || s.startsWith(".vitest") || s.startsWith(".pnpm-workspace-state"))) return true;
  const base = segments.at(-1);
  if (base === ".env.example") return false;
  if (base === ".npmrc") return rel !== ".npmrc";
  return /^(?:\.env(?:\..*)?|.*\.(?:db|db-wal|db-shm|sqlite|sqlite3|log)|\.DS_Store)$/.test(base);
}

function regularFileAt(root, rel) {
  const parts = rel.split("/");
  let current = root;
  for (let i = 0; i < parts.length; i += 1) {
    current = join(current, parts[i]);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink()) throw new Error(`refusing symlink path component: ${rel}`);
    if (i < parts.length - 1) { if (!stat.isDirectory()) throw new Error(`refusing non-directory path component: ${rel}`); continue; }
    if (!stat.isFile()) throw new Error(`refusing non-regular input: ${rel}`);
    return stat;
  }
  return null;
}

export function safeGitEnvironment(env = process.env) {
  const safe = {};
  for (const [key, value] of Object.entries(env)) if (!key.startsWith("GIT_")) safe[key] = value;
  return { ...safe, GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", PAGER: "cat", GIT_TERMINAL_PROMPT: "0", [NESTED_ENV]: "1" };
}

function matchesInputPath(rel, paths) {
  return paths.some((path) => rel === path || rel.startsWith(`${path}/`));
}

function gitLsFiles(git, sourceRoot, env, extraArgs, pathspecs) {
  const result = spawnSync(
    git,
    ["--no-pager", "-c", "core.quotepath=false", "--literal-pathspecs", "ls-files", "-z", ...extraArgs, "--", ...pathspecs],
    {
      cwd: sourceRoot,
      env: safeGitEnvironment(env),
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (result.error) throw new Error(`git ls-files failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`git ls-files failed (${result.status}): ${(result.stderr ?? "").trim() || "no diagnostics"}`);
  return result.stdout.split("\0").filter(Boolean);
}

function listWorkspaceFiles(sourceRoot, selectedPackage, closure, env) {
  const git = resolveGitExecutable(env);
  const extraInputs = PACKAGE_TRACKED_INPUTS[selectedPackage] ?? [];
  const packagePaths = closure.map((name) => `packages/${name}`);
  const tracked = gitLsFiles(git, sourceRoot, env, ["--cached"], [...ROOT_FILES, ...extraInputs, ...packagePaths]);
  const untracked = gitLsFiles(git, sourceRoot, env, ["--others", "--exclude-standard"], packagePaths);
  const files = new Set();
  const collect = (candidates, untrackedInput) => {
    for (const rel of candidates) {
      if (!rel) continue;
      if (rel.startsWith("/") || rel.includes("\\") || rel.split("/").some((p) => !p || p === "." || p === "..")) throw new Error(`unsafe path from git ls-files: ${rel}`);
      if (!ROOT_FILE_SET.has(rel) && !matchesInputPath(rel, extraInputs) && !closure.some((name) => rel.startsWith(`packages/${name}/`))) continue;
      if (untrackedInput && shouldSkipRel(rel)) continue;
      if (!regularFileAt(sourceRoot, rel)) continue; // tracked but deleted in the working tree
      files.add(rel);
    }
  };
  collect(tracked, false);
  collect(untracked, true);
  return [...files].toSorted();
}

function copyWorkspaceFiles(sourceRoot, privateRoot, files) {
  const chunk = Buffer.allocUnsafe(64 * 1024);
  for (const rel of files) {
    const dest = join(privateRoot, ...rel.split("/"));
    if (!isInside(dest, privateRoot) || dest === privateRoot) throw new Error(`refusing copy outside private root: ${rel}`);
    const checked = regularFileAt(sourceRoot, rel);
    if (!checked) throw new Error(`source input vanished before copy: ${rel}`);
    const sourcePath = join(sourceRoot, ...rel.split("/"));
    const fd = openSync(sourcePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.dev !== checked.dev || stat.ino !== checked.ino) throw new Error(`source input changed before copy: ${rel}`);
      mkdirSync(dirname(dest), { recursive: true });
      const destFd = openSync(dest, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
      try {
        let position = 0;
        while (position < stat.size) {
          const bytes = readSync(fd, chunk, 0, Math.min(chunk.length, stat.size - position), position);
          if (bytes === 0) throw new Error(`source input changed before copy: ${rel}`);
          for (let written = 0; written < bytes;) written += writeSync(destFd, chunk, written, bytes - written);
          position += bytes;
        }
        const rechecked = fstatSync(fd);
        if (
          position !== stat.size ||
          !rechecked.isFile() ||
          rechecked.dev !== stat.dev ||
          rechecked.ino !== stat.ino ||
          rechecked.size !== stat.size
        ) {
          throw new Error(`source input changed before copy: ${rel}`);
        }
        fchmodSync(destFd, stat.mode & 0o777);
      } finally {
        closeSync(destFd);
      }
    } finally {
      closeSync(fd);
    }
  }
}

function workspaceDeps(manifest) {
  const deps = new Set();
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const dep of Object.keys(manifest[field] ?? {})) if (dep.startsWith("@orcy/")) deps.add(dep.slice(6));
  }
  return deps;
}

function linkThirdPartyNodeModules(sourceNodeModules, destNodeModules) {
  if (!existsSync(sourceNodeModules)) throw new Error(`node_modules missing at ${sourceNodeModules} — run corepack pnpm install first`);
  const sourceStat = lstatSync(sourceNodeModules);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) throw new Error(`node_modules is not a real directory: ${sourceNodeModules}`);
  mkdirSync(destNodeModules, { recursive: true });
  for (const entry of readdirSync(sourceNodeModules, { withFileTypes: true })) {
    if (entry.name === "@orcy" || NM_SKIP.has(entry.name) || entry.name.startsWith(".vite") || entry.name.startsWith(".vitest") || entry.name.startsWith(".pnpm-workspace-state") || entry.name.startsWith(".pnpm-debug.log")) continue;
    symlinkSync(join(sourceNodeModules, entry.name), join(destNodeModules, entry.name));
  }
}

export function materializePrivateWorkspace(sourceRoot, privateRoot, selectedPackage, env = process.env) {
  const closure = PACKAGE_CLOSURES[selectedPackage];
  copyWorkspaceFiles(sourceRoot, privateRoot, listWorkspaceFiles(sourceRoot, selectedPackage, closure, env));
  const packages = new Set();
  const workspaceDependencyMap = new Map();
  for (const name of closure) {
    const manifestPath = join(privateRoot, "packages", name, "package.json");
    if (!existsSync(manifestPath)) continue;
    packages.add(name);
    workspaceDependencyMap.set(name, workspaceDeps(JSON.parse(readFileSync(manifestPath, "utf8"))));
  }
  linkThirdPartyNodeModules(join(sourceRoot, "node_modules"), join(privateRoot, "node_modules"));
  for (const [name, expected] of workspaceDependencyMap) {
    const destNodeModules = join(privateRoot, "packages", name, "node_modules");
    linkThirdPartyNodeModules(join(sourceRoot, "packages", name, "node_modules"), destNodeModules);
    if (expected.size === 0) continue;
    const scope = join(destNodeModules, "@orcy");
    mkdirSync(scope, { recursive: true });
    for (const dep of expected) {
      if (!packages.has(dep)) throw new Error(`private package ${name} expects @orcy/${dep}, which is not mirrored`);
      symlinkSync(join(privateRoot, "packages", dep), join(scope, dep), "dir");
    }
  }
  return { packages, workspaceDeps: workspaceDependencyMap };
}

export function verifyPrivateWorkspace(privateRoot, { packages, workspaceDeps: dependencyMap }) {
  for (const name of packages) {
    const packageRoot = join(privateRoot, "packages", name);
    if (!existsSync(join(packageRoot, "package.json"))) throw new Error(`private package manifest missing: ${name}`);
    for (const artifact of ["dist", ".compiled-api", "node_modules/.vite", "node_modules/.vitest"]) {
      if (existsSync(join(packageRoot, artifact))) throw new Error(`private package ${name} must start with no build output or cache: ${artifact}`);
    }
    const expected = dependencyMap.get(name) ?? new Set();
    const scope = join(packageRoot, "node_modules", "@orcy");
    const scopeStat = lstatSync(scope, { throwIfNoEntry: false });
    if (!scopeStat) {
      if (expected.size > 0) throw new Error(`private package ${name} is missing @orcy links for ${[...expected].toSorted().join(", ")}`);
      continue; // leaves need no @orcy scope
    }
    if (!scopeStat.isDirectory() || scopeStat.isSymbolicLink()) throw new Error(`private @orcy scope is not a real directory: ${scope}`);
    const actual = new Set(readdirSync(scope));
    for (const dep of expected) if (!actual.has(dep)) throw new Error(`private package ${name} is missing workspace link @orcy/${dep}`);
    for (const dep of actual) {
      if (!expected.has(dep)) throw new Error(`unexpected workspace link @orcy/${dep} in ${name}`);
      const linkPath = join(scope, dep);
      if (!lstatSync(linkPath).isSymbolicLink()) throw new Error(`private workspace link is not a symlink: ${linkPath}`);
      const target = join(privateRoot, "packages", dep);
      if (!existsSync(target) || realpathSync(linkPath) !== realpathSync(target)) throw new Error(`workspace link ${linkPath} resolves outside the private tree`);
    }
  }
}

export function resolveTestFilters(packageRoot, sourceRoot, cwd, filters) {
  const root = realpathSync(packageRoot);
  return filters.map((filter) => {
    if (filter.startsWith("-") || /[\0\r\n]/.test(filter)) throw new Error(`refusing injected flag or control character in test filter: ${filter}`);
    let outside = false;
    for (const candidate of [resolve(packageRoot, filter), resolve(cwd, filter), resolve(sourceRoot, filter)]) {
      const stat = lstatSync(candidate, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isSymbolicLink()) throw new Error(`refusing symlink test file: ${filter}`);
      if (!stat.isFile()) continue;
      const real = realpathSync(candidate);
      if (!isInside(real, root) || real === root) { outside = true; continue; }
      const rel = relative(root, real).split(sep).join("/");
      if (!rel.endsWith(".test.ts")) throw new Error(`not a test file: ${filter}`);
      return rel;
    }
    if (outside) throw new Error(`test file must be inside packages/${basename(root)}: ${filter}`);
    throw new Error(`test file not found: ${filter}`);
  });
}

export function maxWorkersFor(count) {
  return Math.max(1, Math.min(2, count));
}

export function privateTestArgs(privatePackageRoot, selected) {
  return selected.map((rel) => {
    const absolute = resolve(privatePackageRoot, rel);
    if (!isInside(absolute, privatePackageRoot) || absolute === privatePackageRoot) throw new Error(`test file escapes private package root: ${rel}`);
    const stat = lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) throw new Error(`private test file missing or not regular: ${rel}`);
    return absolute;
  });
}

export function resolveVitestEntry(packageRoot, sourceRoot) {
  const vitestRoot = join(packageRoot, "node_modules", "vitest");
  const manifestPath = join(vitestRoot, "package.json");
  if (!existsSync(manifestPath)) throw new Error(`vitest is not installed for ${packageRoot} — run corepack pnpm install first`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.name !== "vitest") throw new Error(`unexpected package at ${manifestPath}: ${manifest.name}`);
  const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.vitest;
  if (!bin) throw new Error("vitest package has no bin entry");
  const entry = resolve(vitestRoot, bin);
  const lst = lstatSync(entry, { throwIfNoEntry: false });
  if (!lst || !lst.isFile()) throw new Error(`vitest entry is missing: ${entry}`);
  const realEntry = realpathSync(entry);
  const entryStat = statSync(realEntry);
  if (realEntry === SELF_REAL || (entryStat.dev === SELF_STAT.dev && entryStat.ino === SELF_STAT.ino)) throw new Error("refusing to execute isolated-test script as Vitest");
  if (!isInside(realEntry, join(sourceRoot, "node_modules"))) throw new Error(`unexpected vitest entry target: ${realEntry}`);
  return realEntry;
}

function groupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid) return false;
  try { process.kill(-pgid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
}

function signalGroup(pgid, signal) {
  if (!Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid) return;
  try { process.kill(-pgid, signal); } catch { /* already gone */ }
}

const sleep = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

async function terminateGroup(pgid, graceMs = KILL_GRACE_MS) {
  if (!groupAlive(pgid)) return true;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    signalGroup(pgid, signal);
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && groupAlive(pgid)) await sleep(25);
    if (!groupAlive(pgid)) return true;
  }
  return false;
}

function stopGroup(state, signal = "SIGTERM") {
  if (!state.pgid) return;
  signalGroup(state.pgid, signal);
  if (signal === "SIGTERM" && !state.killTimer) {
    state.killTimer = setTimeout(() => { state.killTimer = undefined; if (state.pgid) signalGroup(state.pgid, "SIGKILL"); }, KILL_GRACE_MS);
    state.killTimer.unref?.();
  }
}

async function runVitest(packageRoot, packageName, sourceRoot, testArgs, state) {
  const vitestEntry = resolveVitestEntry(packageRoot, sourceRoot);
  const childEnv = { ...process.env, [NESTED_ENV]: "1", npm_config_verify_deps_before_run: "false" };
  delete childEnv.ORCY_COMPILED_API_ARTIFACT;
  delete childEnv.ORCY_MCP_WIRE_BUILD_DONE;
  const child = spawn(process.execPath, [vitestEntry, "run", `--maxWorkers=${maxWorkersFor(testArgs.length)}`, ...testArgs], { cwd: packageRoot, env: childEnv, stdio: "inherit", detached: true });
  const pgid = child.pid;
  state.pgid = pgid;
  if (state.signal) stopGroup(state);
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; stopGroup(state); }, TIMEOUT_MS);
  timeout.unref?.();
  try {
    const outcome = await new Promise((resolveExit) => {
      child.once("error", (error) => resolveExit({ error }));
      child.once("close", (code, signal) => resolveExit({ code, signal }));
    });
    if (outcome.error) { console.error(`[isolated-test] could not start vitest for @orcy/${packageName}: ${outcome.error.message}`); return 1; }
    if (timedOut) { console.error(`[isolated-test] @orcy/${packageName} exceeded ${TIMEOUT_MS}ms and was terminated`); return 124; }
    if (state.signal) return state.signal === "SIGINT" ? 130 : 143;
    if (outcome.signal) return 1;
    return outcome.code ?? 1;
  } finally {
    clearTimeout(timeout);
    if (state.killTimer) { clearTimeout(state.killTimer); state.killTimer = undefined; }
  }
}

async function main(argv) {
  const state = { signal: null, pgid: undefined, killTimer: undefined };
  const onSignal = (signal) => {
    if (state.signal) { if (state.pgid) signalGroup(state.pgid, "SIGKILL"); return; }
    state.signal = signal;
    stopGroup(state);
  };
  const onSigint = () => onSignal("SIGINT");
  const onSigterm = () => onSignal("SIGTERM");
  process.prependListener("SIGINT", onSigint);
  process.prependListener("SIGTERM", onSigterm);
  let ownedRun;
  let workBase;
  let sourceRoot;
  let exitCode = 1;
  try {
    assertNotNested();
    assertSupportedPlatform();
    const parsed = parseArgs(argv);
    if (parsed.help) { console.log(USAGE); exitCode = 0; return exitCode; }
    sourceRoot = findSourceRoot();
    const packageRoot = join(sourceRoot, "packages", parsed.pkg);
    if (!existsSync(join(packageRoot, "package.json"))) throw new Error(`package not found: ${parsed.pkg}`);
    const selected = resolveTestFilters(packageRoot, sourceRoot, process.cwd(), parsed.filters);
    workBase = prepareWorkBase(sourceRoot);
    ownedRun = createOwnedRunDir(workBase);
    const workspace = materializePrivateWorkspace(sourceRoot, ownedRun.path, parsed.pkg);
    if (!workspace.packages.has(parsed.pkg)) throw new Error(`selected package not mirrored: ${parsed.pkg}`);
    verifyPrivateWorkspace(ownedRun.path, workspace);
    const privatePackageRoot = join(ownedRun.path, "packages", parsed.pkg);
    const testArgs = privateTestArgs(privatePackageRoot, selected);
    if (state.signal) { exitCode = state.signal === "SIGINT" ? 130 : 143; return exitCode; }
    console.log(`[isolated-test] @orcy/${parsed.pkg} in ${ownedRun.path}`);
    exitCode = await runVitest(privatePackageRoot, parsed.pkg, sourceRoot, testArgs, state);
    return exitCode;
  } finally {
    if (state.killTimer) { clearTimeout(state.killTimer); state.killTimer = undefined; }
    let preserve = false;
    if (state.pgid && groupAlive(state.pgid)) {
      const gone = await terminateGroup(state.pgid);
      if (!gone || groupAlive(state.pgid)) {
        preserve = true;
        if (exitCode === 0) exitCode = 1;
        console.error(`[isolated-test] process group ${state.pgid} did not exit; preserved ${ownedRun?.path}`);
      }
    }
    if (ownedRun && workBase && sourceRoot && !preserve) {
      try { removeOwnedPrivateRoot(ownedRun, workBase, sourceRoot); } catch (error) { console.error(`[isolated-test] cleanup failed: ${error.message}`); if (exitCode === 0) exitCode = 1; }
    }
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.exitCode = exitCode;
  }
}

function invokedDirectly() {
  try { return realpathSync(process.argv[1]) === SELF_REAL; } catch { return false; }
}

if (invokedDirectly()) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[isolated-test] ${error.message}\n${USAGE}`);
    process.exitCode = 1;
  });
}
