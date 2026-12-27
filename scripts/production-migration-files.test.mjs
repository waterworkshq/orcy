// Tests for the canonical API production-migration file inventory and the CI
// lane split between lint-and-tests.yml and production-migration.yml.
// Run: node --test scripts/production-migration-files.test.mjs (or pnpm test:scripts).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { excludeArgs, readProductionMigrationFiles } from "./production-migration-files.mjs";

const SELF = fileURLToPath(import.meta.url);
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = fileURLToPath(new URL("./production-migration-files.mjs", import.meta.url));

// Explicit child recursion guard (survives NODE_OPTIONS stripping) plus
// resolved self-target rejection before spawning any subprocess.
const CHILD = "ORCY_PRODUCTION_MIGRATION_FILES_TEST_CHILD";
if (process.env[CHILD]) {
  throw new Error("production-migration-files.test.mjs does not run as a spawned child");
}
assert.notEqual(realpathSync(SCRIPT), realpathSync(SELF), "the started command must not be this test file");
assert.ok(!/\.test\.[cm]?[jt]sx?$/.test(SCRIPT), "a test file must not start another test file");

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    killSignal: "SIGKILL",
    ...options,
    env: { ...process.env, [CHILD]: "1" },
  });
}

function withFixture(scripts, files, fn) {
  const root = mkdtempSync(join(tmpdir(), "orcy-migration-inventory-"));
  try {
    const manifestPath = join(root, "packages", "api", "package.json");
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileSync(manifestPath, JSON.stringify({ name: "@orcy/api", scripts }, null, 2));
    for (const file of files) {
      const target = join(root, "packages", "api", file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, "// fixture\n");
    }
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function stripComments(text) {
  return text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
}

function extractStepBlock(workflowText, stepName) {
  const marker = `- name: ${stepName}`;
  const lines = workflowText.split("\n");
  const start = lines.findIndex((line) => line.trim() === marker);
  assert.ok(start >= 0, `missing step "${stepName}"`);
  const indent = lines[start].indexOf("-");
  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() !== "" && !line.trimStart().startsWith("#")) {
      const currentIndent = line.search(/\S/);
      if (currentIndent <= indent) break;
    }
    body.push(line);
  }
  return stripComments(body.join("\n"));
}

test("canonical inventory resolves the live seven production migration files", () => {
  const files = readProductionMigrationFiles(ROOT);
  assert.deepEqual(files, [
    "src/test/migrationCompletenessGuard.test.ts",
    "src/test/enumCheckConstraints.test.ts",
    "src/test/productionMigrationChain.test.ts",
    "src/test/f3QuarantineResetFreeze.test.ts",
    "src/test/pluginQuarantineProductionMigration.test.ts",
    "src/test/compiledStartup.test.ts",
    "src/test/webhookRetryBootSmoke.test.ts",
  ]);

  const ran = runCli(["--exclude-lines"], { cwd: tmpdir() });
  assert.equal(ran.error, undefined, String(ran.error));
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(ran.stdout.trimEnd().split("\n"), excludeArgs(files));
});

test("local default @orcy/api test script keeps every production migration file", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "packages", "api", "package.json"), "utf8"));
  const files = readProductionMigrationFiles(ROOT);
  for (const file of files) {
    assert.ok(
      !manifest.scripts.test.includes(file),
      `local packages/api test script must still include ${file}`,
    );
  }
});

test("missing-file control fails both function and CLI and names the missing file", () => {
  const present = "src/test/present.test.ts";
  const missing = "src/test/deletedMigration.test.ts";
  withFixture(
    { "test:production-migration": `vitest run ${present} ${missing}` },
    [present],
    (root) => {
      assert.throws(() => readProductionMigrationFiles(root), /missing test file\(s\): src\/test\/deletedMigration\.test\.ts/);

      const ran = runCli(["--exclude-lines", "--root", root]);
      assert.equal(ran.error, undefined, String(ran.error));
      assert.equal(ran.status, 1);
      assert.equal(ran.stdout, "");
      assert.match(ran.stderr, /missing test file\(s\): src\/test\/deletedMigration\.test\.ts/);
    },
  );
});

test("rejects empty, malformed, extra-flag, path-traversal, and duplicate script entries", () => {
  const valid = "src/test/alpha.test.ts";
  const invalidCases = [
    ["empty list", "vitest run", /lists no test files/],
    ["missing vitest run prefix", `node ${valid}`, /must start with "vitest run "/],
    ["unexpected flag", `vitest run --fileParallelism=false ${valid}`, /invalid entry/],
    ["path traversal", `vitest run src/test/../alpha.test.ts`, /invalid entry/],
    ["non-test file", `vitest run src/test/helper.ts`, /invalid entry/],
    ["duplicate file", `vitest run ${valid} ${valid}`, /duplicate file/],
  ];
  for (const [label, script, pattern] of invalidCases) {
    withFixture({ "test:production-migration": script }, [valid], (root) => {
      assert.throws(() => readProductionMigrationFiles(root), pattern, label);

      const ran = runCli(["--root", root]);
      assert.equal(ran.error, undefined, String(ran.error));
      assert.equal(ran.status, 1, label);
      assert.equal(ran.stdout, "", label);
      assert.match(ran.stderr, pattern, label);
    });
  }
});

test("rejects unknown CLI flags", () => {
  const ran = runCli(["--unknown"]);
  assert.equal(ran.error, undefined, String(ran.error));
  assert.equal(ran.status, 1);
  assert.equal(ran.stdout, "");
  assert.match(ran.stderr, /unknown argument: --unknown/);
});

test("CI workflows keep sole migration ownership, required names, and floor guarantees", () => {
  const lintWorkflow = readFileSync(join(ROOT, ".github", "workflows", "lint-and-tests.yml"), "utf8");
  const migWorkflow = readFileSync(join(ROOT, ".github", "workflows", "production-migration.yml"), "utf8");

  const shardStep = extractStepBlock(lintWorkflow, "Run API shard");
  assert.match(shardStep, /if:\s*matrix\.shard/);
  assert.match(shardStep, /migration_exclude_output="\$\(node scripts\/production-migration-files\.mjs --exclude-lines\)"/);
  assert.match(shardStep, /test -n "\$migration_exclude_output"/);
  assert.match(shardStep, /mapfile -t migration_excludes <<< "\$migration_exclude_output"/);
  assert.match(shardStep, /pnpm --filter @orcy\/api test --shard=\$\{\{ matrix\.shard \}\} --maxWorkers=4 "\$\{migration_excludes\[@\]\}"/);
  assert.ok(!shardStep.includes("< <("), "command substitution must be used so failures abort the step");

  const migBody = stripComments(migWorkflow);
  for (const token of [
    "name: Production migration gate (Node ${{ matrix.node-version }})",
    "node-version: ['24', '26']",
    "node-version: '24.24.0'",
    "node-version: '26.15.0'",
    "npm_config_engine_strict: ${{ matrix.floor && 'true' || 'false' }}",
  ]) {
    assert.ok(migBody.includes(token), `production-migration.yml missing required token: ${token}`);
  }

  const gateStep = extractStepBlock(migWorkflow, "Production migration gate");
  assert.ok(!/^\s*if:/m.test(gateStep), "Production migration gate step must never be conditional/skipped");
  assert.match(gateStep, /run:\s*pnpm --filter @orcy\/api test:production-migration/);

  for (const floorStepName of [
    "Verify production dependencies at the Node floor",
    "Exercise jsdom at the Node floor",
  ]) {
    const step = extractStepBlock(migWorkflow, floorStepName);
    assert.match(step, /if:\s*matrix\.floor/, `${floorStepName} must run on floor entries`);
  }

  const pmGuardStep = extractStepBlock(migWorkflow, "Package-manager boundary guard");
  assert.ok(!/^\s*if:/m.test(pmGuardStep), "Package-manager boundary guard must run unconditionally");
  assert.match(pmGuardStep, /test\/root-package-manager-boundary\.test\.ts/);
});
