// Run: node --test scripts/ (or pnpm test:scripts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import {
  assertNotNested,
  assertSupportedPlatform,
  createOwnedRunDir,
  materializePrivateWorkspace,
  maxWorkersFor,
  parseArgs,
  prepareWorkBase,
  privateTestArgs,
  removeOwnedPrivateRoot,
  resolveGitExecutable,
  resolveTestFilters,
  resolveVitestEntry,
  safeGitEnvironment,
  verifyPrivateWorkspace,
} from "./isolated-test.mjs";

function fixtureGit(cwd, args) {
  const git = resolveGitExecutable();
  assert.notEqual(git, realpathSync(new URL("./isolated-test.mjs", import.meta.url)));
  assert.notEqual(git, realpathSync(new URL(import.meta.url)));
  const result = spawnSync(git, ["--no-pager", ...args], {
    cwd,
    env: safeGitEnvironment(process.env),
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function makeWorkspace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orcy-isolated-test-")));
  const sourceRoot = join(root, "checkout");
  const workBase = join(root, "work");
  const write = (rel, data) => {
    const path = join(sourceRoot, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  };
  write(
    ".gitignore",
    "node_modules/\ndist/\n.compiled-api/\n.gitnexus/\n.claude/\ndocs/plans/\ndocs/deferred/\n.env\n*.db\n",
  );
  write("package.json", '{"name":"fixture"}\n');
  write("pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n");
  write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  write(".npmrc", "workspace-concurrency=1\n");
  write("tsconfig.json", "{}\n");
  write("scripts/ensure-workspace-build.mjs", "export {};\n");
  write("scripts/dev-db-path.mjs", "export {};\n");
  write("scripts/generate-route-index.mjs", "export {};\n");
  write("install.sh", "#!/bin/sh\nexit 0\n");
  write("README.md", "# fixture\n");
  write("CONTRIBUTING.md", "# contributing\n");
  write(".env.example", "KEY=value\n");
  write("docs/guide.md", "# fixture\n");
  write("docs/API.md", "# API\n");
  write("docs/API-ROUTES.md", "# routes\n");
  write("docs/SKILL.md", "# skill\n");
  write("docs/INSTALL.md", "# install\n");
  write("docs/ARCHITECTURE.md", "# architecture\n");
  write("docs/plans/local.md", "# ignored\n");
  write("docs/deferred/local.md", "# ignored\n");
  write("plugins/auto-label/index.ts", "export {};\n");
  write("packages/installer/skills/orcy-mcp-usage/SKILL.md", "# mcp skill\n");
  write("packages/installer/skills/orcy-pulse/SKILL.md", "# pulse skill\n");
  write("packages/installer/src/markdown-injector.ts", "export {};\n");
  write("packages/api/src/test/fixtures/tracked.log", "tracked log\n");
  write("packages/api/src/test/fixtures/tracked.db", "tracked db\n");
  write("packages/api/src/test/fixtures/.env", "TRACKED=fixture\n");
  write("packages/api/src/test/fixtures/dist/tracked.txt", "tracked dist fixture\n");
  write("packages/api/src/test/fixtures/large.txt", `${"x".repeat(200_000)}\n`);
  write(".gitnexus/secret.json", '{"ignored":true}\n');
  write(".claude/secret.json", '{"ignored":true}\n');
  write("node_modules/third-party/index.js", "export {};\n");
  for (const [name, manifest] of [
    ["api", { name: "@orcy/api", dependencies: { "@orcy/shared": "workspace:*" } }],
    ["shared", { name: "@orcy/shared" }],
  ]) {
    const pkg = `packages/${name}`;
    mkdirSync(join(sourceRoot, pkg, "node_modules"), { recursive: true });
    write(`${pkg}/package.json`, `${JSON.stringify(manifest)}\n`);
    write(`${pkg}/tsconfig.json`, "{}\n");
    write(`${pkg}/src/index.ts`, `export const name = ${JSON.stringify(name)};\n`);
    write(`${pkg}/src/test/a.test.ts`, "export {};\n");
    write(`${pkg}/src/test/fixtures/data.json`, '{"fixture":true}\n');
  }
  mkdirSync(join(sourceRoot, "packages/api/node_modules/@orcy"), { recursive: true });
  write("packages/api/.env", "SECRET=ignored\n");
  write("packages/api/local.db", "ignored\n");
  write("packages/api/deleted.txt", "tracked then deleted\n");
  symlinkSync("../../../shared", join(sourceRoot, "packages/api/node_modules/@orcy/shared"), "dir");
  symlinkSync("../../../node_modules/third-party", join(sourceRoot, "packages/api/node_modules/third-party"), "dir");
  write("packages/api/dist/old.js", "stale\n");
  write("packages/api/.compiled-api/old.json", "{}\n");
  write("node_modules/vitest/package.json", JSON.stringify({ name: "vitest", bin: { vitest: "vitest.mjs" } }));
  write("node_modules/vitest/vitest.mjs", "export {};\n");
  symlinkSync("../../../node_modules/vitest", join(sourceRoot, "packages/api/node_modules/vitest"), "dir");
  fixtureGit(sourceRoot, ["init", "-q"]);
  fixtureGit(sourceRoot, ["add", "-A"]);
  fixtureGit(sourceRoot, [
    "add", "-f",
    "packages/api/src/test/fixtures/tracked.log",
    "packages/api/src/test/fixtures/tracked.db",
    "packages/api/src/test/fixtures/.env",
    "packages/api/src/test/fixtures/dist/tracked.txt",
  ]);
  unlinkSync(join(sourceRoot, "packages/api/deleted.txt"));
  write("packages/api/untracked.log", "untracked log\n");
  return { root, sourceRoot, workBase };
}

test("parseArgs accepts one package and explicit test files only", () => {
  assert.deepEqual(parseArgs(["--package", "api", "--", "src/test/a.test.ts", "src/test/b.test.ts"]), {
    pkg: "api",
    filters: ["src/test/a.test.ts", "src/test/b.test.ts"],
  });
  assert.throws(() => parseArgs(["--package", "ui", "--", "src/test/a.test.ts"]), /not supported/);
  assert.throws(() => parseArgs(["--package", "api", "src/test/a.test.ts"]), /missing '--' before test files/);
  assert.throws(() => parseArgs(["--package", "api", "--"]), /at least one test file/);
  assert.throws(() => parseArgs(["--package", "api", "--", "--watch"]), /ordinary serialized/);
  assert.deepEqual(parseArgs(["--", "--help"]), { help: true });
  assert.deepEqual(parseArgs(["--package", "api", "--", "--help"]), { help: true });
});

test("recursion, platform, and worker-cap guards", () => {
  assert.throws(() => assertNotNested({ ORCY_ISOLATED_DEPTH: "1" }), /nested/);
  assert.throws(() => assertNotNested({ VITEST_WORKER_ID: "1" }), /nested/);
  assert.throws(() => assertNotNested({ ORCY_INSTALL_E2E: "1" }), /serialized/);
  assert.doesNotThrow(() => assertNotNested({}));
  assert.throws(() => assertSupportedPlatform("win32"), /Windows is unsupported/);
  assert.doesNotThrow(() => assertSupportedPlatform("linux"));
  assert.equal(maxWorkersFor(1), 1);
  assert.equal(maxWorkersFor(2), 2);
  assert.equal(maxWorkersFor(5), 2);
});

test("private workspace copies bounded inputs, links manifest deps, and cleans up", () => {
  const { root, sourceRoot, workBase } = makeWorkspace();
  try {
    const preparedWorkBase = prepareWorkBase(sourceRoot, workBase);
    const owned = createOwnedRunDir(preparedWorkBase);
    assert.equal(lstatSync(owned.path).mode & 0o777, 0o700);
    const privateRoot = owned.path;
    const workspace = materializePrivateWorkspace(sourceRoot, privateRoot, "api");
    assert.deepEqual([...workspace.packages].toSorted(), ["api", "shared"]);
    verifyPrivateWorkspace(privateRoot, workspace);
    assert.equal(existsSync(join(privateRoot, "packages/shared/node_modules/@orcy")), false);
    for (const ignored of [
      "packages/api/dist",
      "packages/api/.compiled-api",
      ".gitnexus/secret.json",
      ".claude/secret.json",
      "docs/plans/local.md",
      "docs/deferred/local.md",
      "packages/api/.env",
      "packages/api/local.db",
      "packages/api/deleted.txt",
      "packages/api/untracked.log",
    ]) {
      assert.equal(existsSync(join(privateRoot, ignored)), false, ignored);
    }
    for (const publicInput of [
      "README.md",
      "CONTRIBUTING.md",
      ".env.example",
      "docs/API.md",
      "docs/API-ROUTES.md",
      "docs/SKILL.md",
      "scripts/dev-db-path.mjs",
      "scripts/generate-route-index.mjs",
      "plugins/auto-label/index.ts",
      "packages/api/src/test/fixtures/tracked.log",
      "packages/api/src/test/fixtures/tracked.db",
      "packages/api/src/test/fixtures/.env",
      "packages/api/src/test/fixtures/dist/tracked.txt",
    ]) {
      assert.equal(existsSync(join(privateRoot, publicInput)), true, publicInput);
    }
    assert.equal(
      readFileSync(join(privateRoot, "packages/api/src/test/fixtures/large.txt"), "utf8"),
      `${"x".repeat(200_000)}\n`,
    );
    assert.equal(
      realpathSync(join(privateRoot, "packages/api/node_modules/@orcy/shared")),
      realpathSync(join(privateRoot, "packages/shared")),
    );

    const sourceIndex = join(sourceRoot, "packages/api/src/index.ts");
    const privateIndex = join(privateRoot, "packages/api/src/index.ts");
    const original = readFileSync(sourceIndex, "utf8");
    writeFileSync(privateIndex, "private edit\n");
    assert.equal(readFileSync(sourceIndex, "utf8"), original);
    writeFileSync(sourceIndex, "source edit\n");
    assert.equal(readFileSync(privateIndex, "utf8"), "private edit\n");

    const extraRoot = join(privateRoot, "packages/extra");
    mkdirSync(extraRoot, { recursive: true });
    writeFileSync(
      join(extraRoot, "package.json"),
      JSON.stringify({ name: "@orcy/extra", dependencies: { "@orcy/shared": "workspace:*" } }),
    );
    const deps = new Map(workspace.workspaceDeps);
    deps.set("extra", new Set(["shared"]));
    const withExtra = { packages: new Set([...workspace.packages, "extra"]), workspaceDeps: deps };
    assert.throws(() => verifyPrivateWorkspace(privateRoot, withExtra), /missing @orcy links/);
    mkdirSync(join(extraRoot, "node_modules/@orcy"), { recursive: true });
    symlinkSync(join(privateRoot, "packages/shared"), join(extraRoot, "node_modules/@orcy/shared"), "dir");
    assert.doesNotThrow(() => verifyPrivateWorkspace(privateRoot, withExtra));

    const selected = resolveTestFilters(join(sourceRoot, "packages/api"), sourceRoot, sourceRoot, [
      "src/test/a.test.ts",
    ]);
    assert.deepEqual(privateTestArgs(join(privateRoot, "packages/api"), selected), [
      join(privateRoot, "packages/api/src/test/a.test.ts"),
    ]);

    const scopeLink = join(privateRoot, "packages/api/node_modules/@orcy/shared");
    unlinkSync(scopeLink);
    symlinkSync(join(sourceRoot, "packages/shared"), scopeLink, "dir");
    assert.throws(() => verifyPrivateWorkspace(privateRoot, workspace), /resolves outside the private tree/);

    removeOwnedPrivateRoot(owned, preparedWorkBase, sourceRoot);
    assert.equal(existsSync(privateRoot), false);
    assert.equal(existsSync(sourceIndex), true);
    assert.equal(existsSync(join(sourceRoot, "packages/api/dist/old.js")), true);
    assert.throws(() => removeOwnedPrivateRoot({ ...owned, path: sourceRoot }, preparedWorkBase, sourceRoot), /non-owned/);
    assert.throws(() => prepareWorkBase(sourceRoot, sourceRoot), /outside the checkout/);

    const ownedA = createOwnedRunDir(preparedWorkBase);
    const ownedB = createOwnedRunDir(preparedWorkBase);
    const backup = join(preparedWorkBase, "backup");
    renameSync(ownedA.path, backup);
    symlinkSync(ownedB.path, ownedA.path, "dir");
    assert.throws(() => removeOwnedPrivateRoot(ownedA, preparedWorkBase, sourceRoot), /replaced or non-owned/);
    assert.equal(existsSync(ownedB.path), true);
    unlinkSync(ownedA.path);
    removeOwnedPrivateRoot(ownedB, preparedWorkBase, sourceRoot);
    rmSync(backup, { recursive: true, force: true });

    const installerRun = createOwnedRunDir(preparedWorkBase);
    materializePrivateWorkspace(sourceRoot, installerRun.path, "installer");
    assert.equal(existsSync(join(installerRun.path, "install.sh")), true);
    removeOwnedPrivateRoot(installerRun, preparedWorkBase, sourceRoot);

    const mcpRun = createOwnedRunDir(preparedWorkBase);
    materializePrivateWorkspace(sourceRoot, mcpRun.path, "mcp");
    for (const rel of [
      "README.md",
      "docs/SKILL.md",
      "packages/installer/skills/orcy-mcp-usage/SKILL.md",
      "packages/installer/skills/orcy-pulse/SKILL.md",
      "packages/installer/src/markdown-injector.ts",
    ]) {
      assert.equal(existsSync(join(mcpRun.path, rel)), true, rel);
    }
    assert.equal(readFileSync(join(mcpRun.path, "packages/api/src/index.ts"), "utf8"), "source edit\n");
    assert.equal(existsSync(join(mcpRun.path, ".env.example")), false);
    removeOwnedPrivateRoot(mcpRun, preparedWorkBase, sourceRoot);

    const guardedRun = createOwnedRunDir(preparedWorkBase);
    const sentinel = join(root, "sentinel.txt");
    writeFileSync(sentinel, "outside\n");
    const guardedDest = join(guardedRun.path, "packages/api/src/index.ts");
    mkdirSync(dirname(guardedDest), { recursive: true });
    symlinkSync(sentinel, guardedDest);
    assert.throws(() => materializePrivateWorkspace(sourceRoot, guardedRun.path, "api"), /EEXIST|file already exists/);
    assert.equal(readFileSync(sentinel, "utf8"), "outside\n");
    removeOwnedPrivateRoot(guardedRun, preparedWorkBase, sourceRoot);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("test filters resolve to private test files and reject unsafe files", () => {
  const { root, sourceRoot } = makeWorkspace();
  try {
    const packageRoot = join(sourceRoot, "packages/api");
    assert.deepEqual(
      resolveTestFilters(packageRoot, sourceRoot, sourceRoot, [
        "src/test/a.test.ts",
        join(packageRoot, "src/test/a.test.ts"),
      ]),
      ["src/test/a.test.ts", "src/test/a.test.ts"],
    );
    assert.deepEqual(
      resolveTestFilters(packageRoot, sourceRoot, join(sourceRoot, "packages/shared"), ["src/test/a.test.ts"]),
      ["src/test/a.test.ts"],
    );
    const outsideCwd = join(root, "outside-cwd");
    mkdirSync(join(outsideCwd, "packages/api/src/test"), { recursive: true });
    writeFileSync(join(outsideCwd, "packages/api/src/test/a.test.ts"), "export {};\n");
    assert.deepEqual(
      resolveTestFilters(packageRoot, sourceRoot, outsideCwd, ["packages/api/src/test/a.test.ts"]),
      ["src/test/a.test.ts"],
    );
    assert.throws(() => resolveTestFilters(packageRoot, sourceRoot, sourceRoot, ["docs/guide.md"]), /inside packages/);
    assert.throws(() => resolveTestFilters(packageRoot, sourceRoot, sourceRoot, ["src/index.ts"]), /not a test file/);
    assert.throws(() => resolveTestFilters(packageRoot, sourceRoot, sourceRoot, ["src/test/missing.test.ts"]), /not found/);
    assert.throws(() => resolveTestFilters(packageRoot, sourceRoot, sourceRoot, ["--watch"]), /injected flag/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vitest entry resolves through package links and rejects missing installs", () => {
  const { root, sourceRoot, workBase } = makeWorkspace();
  try {
    const preparedWorkBase = prepareWorkBase(sourceRoot, workBase);
    const owned = createOwnedRunDir(preparedWorkBase);
    materializePrivateWorkspace(sourceRoot, owned.path, "api");
    const entry = resolveVitestEntry(join(owned.path, "packages/api"), sourceRoot);
    assert.equal(realpathSync(entry), realpathSync(join(sourceRoot, "node_modules/vitest/vitest.mjs")));
    rmSync(join(owned.path, "packages/api/node_modules/vitest"), { recursive: true, force: true });
    assert.throws(() => resolveVitestEntry(join(owned.path, "packages/api"), sourceRoot), /not installed/);
    removeOwnedPrivateRoot(owned, preparedWorkBase, sourceRoot);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejected work bases have no side effects and inherited git redirects are stripped", () => {
  const { root, sourceRoot } = makeWorkspace();
  try {
    assert.throws(() => prepareWorkBase(sourceRoot, join(sourceRoot, "nested/work")), /outside the checkout/);
    assert.equal(existsSync(join(sourceRoot, "nested")), false);
    assert.throws(() => prepareWorkBase(sourceRoot, join(sourceRoot, "..nested")), /outside the checkout/);
    assert.equal(existsSync(join(sourceRoot, "..nested")), false);
    assert.throws(() => prepareWorkBase(sourceRoot, join(root, "dist/work")), /node_modules or dist/);
    assert.equal(existsSync(join(root, "dist")), false);
    assert.throws(() => prepareWorkBase(sourceRoot, join(root, "node_modules/work")), /node_modules or dist/);
    assert.equal(existsSync(join(root, "node_modules")), false);
    const rootEntries = readdirSync(root).toSorted();
    assert.throws(() => prepareWorkBase(sourceRoot, root), /outside the checkout/);
    assert.deepEqual(readdirSync(root).toSorted(), rootEntries);

    const outside = join(root, "outside");
    mkdirSync(outside);
    const linked = join(root, "linked-parent");
    symlinkSync(outside, linked, "dir");
    assert.throws(() => prepareWorkBase(sourceRoot, join(linked, "work")), /symlink redirect/);
    assert.equal(existsSync(join(outside, "work")), false);
    assert.throws(() => prepareWorkBase(sourceRoot, linked), /symlink redirect/);
    assert.equal(lstatSync(linked).isSymbolicLink(), true);

    const tempReal = join(root, "temp-real");
    const tempDir = join(tempReal, "temp");
    mkdirSync(tempDir, { recursive: true });
    const tempLink = join(root, "temp-link");
    symlinkSync(tempReal, tempLink, "dir");
    const savedTmpdir = process.env.TMPDIR;
    const savedWorkBase = process.env.ORCY_ISOLATED_WORK_BASE;
    delete process.env.ORCY_ISOLATED_WORK_BASE;
    process.env.TMPDIR = join(tempLink, "temp");
    try {
      const uid = typeof process.getuid === "function" ? process.getuid() : "user";
      const stableBase = join(realpathSync(tempDir), `orcy-isolated-work-${uid}`);
      assert.equal(prepareWorkBase(sourceRoot), stableBase);
      assert.equal(prepareWorkBase(sourceRoot), stableBase);
      const explicitLinked = join(tempLink, "explicit-work");
      assert.throws(() => prepareWorkBase(sourceRoot, explicitLinked), /symlink redirect/);
      assert.equal(existsSync(join(tempReal, "explicit-work")), false);

      const collisionReal = join(root, "temp-collision");
      mkdirSync(collisionReal, { recursive: true });
      const blocked = join(realpathSync(collisionReal), `orcy-isolated-work-${uid}`);
      writeFileSync(blocked, "occupied\n");
      process.env.TMPDIR = join(collisionReal);
      const fallback = prepareWorkBase(sourceRoot);
      assert.notEqual(fallback, blocked);
      assert.equal(fallback.startsWith(`${join(realpathSync(collisionReal), `orcy-isolated-work-${uid}-`)}`), true);
      assert.equal(lstatSync(fallback).isDirectory(), true);
      assert.equal(readFileSync(blocked, "utf8"), "occupied\n");
      rmSync(fallback, { recursive: true, force: true });
    } finally {
      if (savedTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmpdir;
      if (savedWorkBase === undefined) delete process.env.ORCY_ISOLATED_WORK_BASE;
      else process.env.ORCY_ISOLATED_WORK_BASE = savedWorkBase;
    }

    const fakeBin = join(root, "fake-bin");
    mkdirSync(fakeBin);
    const fakeGit = join(fakeBin, "git");
    writeFileSync(fakeGit, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    const relativeFakeBin = relative(process.cwd(), fakeBin);
    const resolvedGit = resolveGitExecutable({ PATH: `${relativeFakeBin}${delimiter}${process.env.PATH ?? ""}` });
    assert.notEqual(resolvedGit, realpathSync(fakeGit));
    assert.equal(isAbsolute(resolvedGit), true);

    const alternate = join(root, "alternate");
    mkdirSync(alternate);
    fixtureGit(alternate, ["init", "-q"]);
    const inherited = {
      GIT_DIR: join(alternate, ".git"),
      GIT_WORK_TREE: alternate,
      GIT_INDEX_FILE: join(alternate, ".git", "index"),
    };
    const saved = {};
    for (const key of Object.keys(inherited)) {
      saved[key] = process.env[key];
      process.env[key] = inherited[key];
    }
    try {
      const listed = fixtureGit(sourceRoot, ["ls-files", "packages/api/deleted.txt"]);
      assert.match(listed.stdout, /^packages\/api\/deleted\.txt$/m);
      const prepared = prepareWorkBase(sourceRoot, join(root, "work"));
      const owned = createOwnedRunDir(prepared);
      const workspace = materializePrivateWorkspace(sourceRoot, owned.path, "api", { ...process.env, ...inherited });
      assert.equal(workspace.packages.has("api"), true);
      assert.equal(readFileSync(join(owned.path, "packages/api/src/test/a.test.ts"), "utf8"), "export {};\n");
      removeOwnedPrivateRoot(owned, prepared, sourceRoot);
    } finally {
      for (const key of Object.keys(saved)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
