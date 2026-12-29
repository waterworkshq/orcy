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
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  verifyPrivateWorkspace,
} from "./isolated-test.mjs";

function fixtureGit(cwd, args) {
  const git = resolveGitExecutable();
  assert.notEqual(git, realpathSync(new URL("./isolated-test.mjs", import.meta.url)));
  assert.notEqual(git, realpathSync(new URL(import.meta.url)));
  const result = spawnSync(git, ["--no-pager", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: "0",
      GIT_PAGER: "cat",
      PAGER: "cat",
      GIT_TERMINAL_PROMPT: "0",
      ORCY_ISOLATED_DEPTH: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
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
    "node_modules/\ndist/\n.compiled-api/\n.gitnexus/\n.claude/\ndocs/plans/\n.env\n*.db\n",
  );
  write("package.json", '{"name":"fixture"}\n');
  write("pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n");
  write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  write(".npmrc", "workspace-concurrency=1\n");
  write("tsconfig.json", "{}\n");
  write("scripts/ensure-workspace-build.mjs", "export {};\n");
  write("docs/guide.md", "# fixture\n");
  write("docs/plans/local.md", "# ignored\n");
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
  unlinkSync(join(sourceRoot, "packages/api/deleted.txt"));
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
      "packages/api/.env",
      "packages/api/local.db",
      "packages/api/deleted.txt",
    ]) {
      assert.equal(existsSync(join(privateRoot, ignored)), false, ignored);
    }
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
