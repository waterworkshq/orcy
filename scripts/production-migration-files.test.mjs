// Tests for the canonical API production-migration file inventory and the CI
// lane split between lint-and-tests.yml and production-migration.yml.
// Run: node --test scripts/production-migration-files.test.mjs (or pnpm test:scripts).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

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
const assertSafeChildTarget = (target) => {
  assert.notEqual(realpathSync(target), realpathSync(SELF), "the started command must not be this test file");
  assert.ok(!/\.test\.[cm]?[jt]sx?$/.test(target), "a test file must not start another test file");
};
assertSafeChildTarget(SCRIPT);

function runCli(scriptPath, args, options = {}) {
  assertSafeChildTarget(scriptPath);
  return spawnSync(process.execPath, [scriptPath, ...args], {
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

const workflow = (file) => parse(readFileSync(join(ROOT, ".github", "workflows", file), "utf8"));

const EXPECTED_SHARD_RUN = [
  'migration_exclude_output="$(node scripts/production-migration-files.mjs --exclude-lines)"',
  'test -n "$migration_exclude_output"',
  'mapfile -t migration_excludes <<< "$migration_exclude_output"',
  'pnpm --filter @orcy/api test --shard=${{ matrix.shard }} --maxWorkers=4 "${migration_excludes[@]}"',
].join("\n");

function requireSingleStep(job, stepName) {
  const matches = (job?.steps ?? []).filter((step) => step.name === stepName);
  assert.equal(matches.length, 1, `expected exactly one "${stepName}" step`);
  return matches[0];
}

function assertNotIgnored(node, label) {
  const ignore = node?.["continue-on-error"];
  assert.ok(ignore === undefined || ignore === false, `${label} must not ignore errors`);
}

function assertEnabled(node, label) {
  assert.equal(node?.if, undefined, `${label} must not be conditional`);
  assertNotIgnored(node, label);
}

function assertWorkflowContract(lint, migration) {
  for (const [label, wf] of [["lint-and-tests.yml", lint], ["production-migration.yml", migration]]) {
    assert.deepEqual(wf?.on?.pull_request?.branches, ["main"], `${label} PR trigger must cover main`);
    assert.deepEqual(wf?.on?.push?.branches, ["main"], `${label} push trigger must cover main`);
  }

  const testJob = lint?.jobs?.test;
  assert.ok(testJob, "lint-and-tests.yml must define jobs.test");
  assertEnabled(testJob, "jobs.test");
  assert.deepEqual(testJob.strategy?.matrix?.include, [
    { name: "API shard 1/2", "node-version": "24", shard: "1/2" },
    { name: "API shard 2/2", "node-version": "24", shard: "2/2" },
    { name: "Native compatibility", "node-version": "26" },
  ]);

  const shardStep = requireSingleStep(testJob, "Run API shard");
  assert.equal(shardStep.if, "matrix.shard");
  assert.equal(shardStep.uses, undefined);
  assertNotIgnored(shardStep, "Run API shard");
  assert.equal(shardStep.run?.trim(), EXPECTED_SHARD_RUN);

  const gateJob = migration?.jobs?.gate;
  assert.ok(gateJob, "production-migration.yml must define jobs.gate");
  assert.equal(gateJob.name, "Production migration gate (Node ${{ matrix.node-version }})");
  assertEnabled(gateJob, "jobs.gate");
  assert.deepEqual(gateJob.strategy?.matrix?.["node-version"], ["24", "26"]);
  assert.deepEqual(gateJob.strategy?.matrix?.include, [
    { "node-version": "24.24.0", floor: true },
    { "node-version": "26.15.0", floor: true },
  ]);

  const installStep = requireSingleStep(gateJob, "Install dependencies");
  assertEnabled(installStep, "Install dependencies");
  assert.equal(installStep.env?.npm_config_engine_strict, "${{ matrix.floor && 'true' || 'false' }}");
  assert.equal(installStep.run?.trim(), "pnpm install --frozen-lockfile");

  const gateStep = requireSingleStep(gateJob, "Production migration gate");
  assertEnabled(gateStep, "Production migration gate");
  assert.equal(gateStep.uses, undefined);
  assert.equal(gateStep.run?.trim(), "pnpm --filter @orcy/api test:production-migration");

  const pmGuardStep = requireSingleStep(gateJob, "Package-manager boundary guard");
  assertEnabled(pmGuardStep, "Package-manager boundary guard");
  assert.equal(pmGuardStep.uses, undefined);
  assert.equal(pmGuardStep.run?.trim(), "pnpm --filter @orcy/installer exec vitest run test/root-package-manager-boundary.test.ts");

  for (const name of ["Verify production dependencies at the Node floor", "Exercise jsdom at the Node floor"]) {
    const step = requireSingleStep(gateJob, name);
    assert.equal(step.if, "matrix.floor", `${name} must run on floor entries`);
    assert.equal(step.uses, undefined);
    assertNotIgnored(step, name);
  }
  assert.equal(
    requireSingleStep(gateJob, "Exercise jsdom at the Node floor").run?.trim(),
    "pnpm --filter @orcy/ui exec vitest run src/components/ui/Dialog.test.tsx",
  );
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

  const ran = runCli(SCRIPT, ["--exclude-lines"], { cwd: tmpdir() });
  assert.equal(ran.error, undefined, String(ran.error));
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(ran.stdout.trimEnd().split("\n"), excludeArgs(files));
});

test("local default @orcy/api test script keeps every production migration file", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "packages", "api", "package.json"), "utf8"));
  for (const file of readProductionMigrationFiles(ROOT)) {
    assert.ok(!manifest.scripts.test.includes(file), `local packages/api test script must still include ${file}`);
  }
});

test("missing-file control fails both function and real CLI boundary", () => {
  const present = "src/test/present.test.ts";
  const missing = "src/test/deletedMigration.test.ts";
  withFixture(
    { "test:production-migration": `vitest run ${present} ${missing}` },
    [present],
    (root) => {
      assert.throws(() => readProductionMigrationFiles(root), /missing test file\(s\): src\/test\/deletedMigration\.test\.ts/);

      // Copy the script into the fixture repo so the real default-root CLI path
      // is exercised without adding a test-only flag to the script.
      const copiedScript = join(root, "scripts", "production-migration-files.mjs");
      mkdirSync(dirname(copiedScript), { recursive: true });
      copyFileSync(SCRIPT, copiedScript);
      const ran = runCli(copiedScript, ["--exclude-lines"]);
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
    });
  }
});

test("rejects unknown CLI flags", () => {
  const ran = runCli(SCRIPT, ["--unknown"]);
  assert.equal(ran.error, undefined, String(ran.error));
  assert.equal(ran.status, 1);
  assert.equal(ran.stdout, "");
  assert.match(ran.stderr, /unknown argument: --unknown/);
});

test("CI workflows keep sole migration ownership, exact commands, and enabled gates", () => {
  const lint = workflow("lint-and-tests.yml");
  const migration = workflow("production-migration.yml");
  assertWorkflowContract(lint, migration);

  const clone = (value) => structuredClone(value);
  const stepOf = (wf, jobId, name) => wf.jobs[jobId].steps.find((step) => step.name === name);
  const counterexamples = [
    ["gate command suffix changed", (l, m) => { stepOf(m, "gate", "Production migration gate").run = "pnpm --filter @orcy/api test:production-migration:other"; }],
    ["gate command appended shell token", (l, m) => { stepOf(m, "gate", "Production migration gate").run += " && true"; }],
    ["gate step moved to another job", (l, m) => { m.jobs.other = { steps: [stepOf(m, "gate", "Production migration gate")] }; m.jobs.gate.steps = m.jobs.gate.steps.filter((s) => s.name !== "Production migration gate"); }],
    ["gate step skipped via if", (l, m) => { stepOf(m, "gate", "Production migration gate").if = "false"; }],
    ["gate job disabled via if", (l, m) => { m.jobs.gate.if = "false"; }],
    ["gate step continue-on-error", (l, m) => { stepOf(m, "gate", "Production migration gate")["continue-on-error"] = true; }],
    ["gate job continue-on-error", (l, m) => { m.jobs.gate["continue-on-error"] = true; }],
    ["API shard step skipped via if", (l) => { stepOf(l, "test", "Run API shard").if = "false"; }],
    ["API shard step continue-on-error", (l) => { stepOf(l, "test", "Run API shard")["continue-on-error"] = true; }],
    ["API shard uses process substitution", (l) => { stepOf(l, "test", "Run API shard").run = stepOf(l, "test", "Run API shard").run.replace(/migration_exclude_output=.*\n.*mapfile.*/s, 'mapfile -t migration_excludes < <(node scripts/production-migration-files.mjs --exclude-lines)'); }],
  ];
  for (const [label, mutate] of counterexamples) {
    const l = clone(lint);
    const m = clone(migration);
    mutate(l, m);
    assert.throws(() => assertWorkflowContract(l, m), label);
  }
});
