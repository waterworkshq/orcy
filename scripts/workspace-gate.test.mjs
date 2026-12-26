// Teeth of the gate behind the required `Workspace tests (Node 24)` check:
// the plan in the workflow covers the workspace, and an incomplete run fails
// through both entry points. Run: node --test scripts/ (or pnpm test:scripts).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { gate, TEST_STEP } from "./workspace-gate.mjs";

const SELF = fileURLToPath(import.meta.url);
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = fileURLToPath(new URL("./workspace-gate.mjs", import.meta.url));
// This file starts a sibling process, so before anything else it checks that
// the target is another file. Pointed at its own URL, each copy once started
// the next every 70 ms until the host ran out of memory.
const CHILD = "ORCY_WORKSPACE_GATE_TEST_CHILD";
if (process.env[CHILD]) throw new Error("workspace-gate.test.mjs does not run as a spawned child");
assert.notEqual(realpathSync(SCRIPT), realpathSync(SELF), "the started command must not be this test file");
assert.ok(!/\.test\.[cm]?[jt]sx?$/.test(SCRIPT), "a test file must not start another test file");
// One synchronous child at a time, killed if it outlives its bound.
const child = (args, options) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", ...options, env: { ...process.env, [CHILD]: "1" } });

const workflow = (file) => parse(readFileSync(join(ROOT, ".github", "workflows", file), "utf8"));
const LEGS = workflow("lint-and-tests.yml").jobs["workspace-parts"].strategy.matrix.include.map(({ name }) => name);
const LEG = "workspace-part (";

const scratch = (name) => mkdtempSync(join(tmpdir(), `orcy-workspace-gate-${name}-`));

/** One workspace leg as the job listing reports it. */
function leg(name, { conclusion = "success", test = "success", steps } = {}) {
  return {
    name: `${LEG}${name})`,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    steps: steps ?? [
      { name: "Set up job", conclusion: "success" },
      { name: TEST_STEP, conclusion: test },
    ],
  };
}

/** The workspace legs of a run, plus other jobs the gate must ignore. */
const run = (legs) => [
  ...legs,
  { name: "Typecheck (all packages)", status: "completed", conclusion: "failure", steps: [] },
  { name: "Workspace tests (Node 24)", status: "in_progress", conclusion: null, steps: [] },
];

// Each case shapes the legs it lists from the planned names.
const all = (names) => names.map((name) => leg(name));
const withLeg = (part, change) => (names) => all(names).map((job) => (job.name.includes(part) ? leg(job.name.slice(LEG.length, -1), change) : job));
const without = (part) => (names) => all(names).filter((job) => !job.name.includes(part));

/** A throwaway workspace holding what the gate reads: every manifest's name and scripts. */
function workspace(edit) {
  const root = scratch("tree");
  const write = (dir, manifest) => {
    mkdirSync(dirname(join(root, dir, "package.json")), { recursive: true });
    writeFileSync(join(root, dir, "package.json"), JSON.stringify(manifest));
  };
  for (const dir of [".", ...readdirSync(join(ROOT, "packages")).map((name) => join("packages", name))]) {
    const { name, scripts } = JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8"));
    write(dir, { name, scripts });
  }
  edit?.(root, write);
  return root;
}
const added = (name, scripts) => (root, write) => write(join("packages", name), { name: `@orcy/${name}`, scripts });
const renamed = (dir, name) => (root, write) => write(join("packages", dir), { name, scripts: { test: "vitest run" } });

const CLI_LEG = `${LEG}@orcy/cli test)`;
const CASES = [
  { case: "every leg succeeded", root: () => ROOT, ok: true },
  { case: "a leg failed", legs: withLeg("@orcy/cli test", { conclusion: "failure" }), problem: `${CLI_LEG}: failure` },
  { case: "a leg hit its timeout", legs: withLeg("@orcy/cli test", { conclusion: "cancelled" }), problem: `${CLI_LEG}: cancelled` },
  { case: "a leg was skipped", legs: withLeg("@orcy/cli test", { conclusion: "skipped" }), problem: `${CLI_LEG}: skipped` },
  { case: "a leg was still running", legs: withLeg("@orcy/cli test", { conclusion: null }), problem: `${CLI_LEG}: in_progress` },
  { case: "a leg's tests were skipped", legs: withLeg("@orcy/cli test", { test: "skipped" }), problem: `${CLI_LEG}: "${TEST_STEP}" is skipped` },
  { case: "a leg's steps are missing from the listing", legs: withLeg("@orcy/cli test", { steps: [] }), problem: `${CLI_LEG}: "${TEST_STEP}" is missing` },
  { case: "a leg never ran", legs: without("@orcy/installer test"), problem: "no workspace leg ran @orcy/installer test" },
  { case: "no leg ran", legs: () => [], problem: "no workspace leg ran orcy test:scripts" },
  { case: "the browser control was dropped", legs: without("habitat-controls"), problem: "no workspace leg ran @orcy/ui test:e2e:habitat-controls" },
  { case: "the serial extraction proof was dropped", legs: without("extraction-concurrency"), problem: "no workspace leg ran @orcy/api test:extraction-concurrency" },
  { case: "two legs ran one suite", legs: (names) => all([...names, "@orcy/ui test"]), problem: "@orcy/ui test ran in 2 legs" },
  { case: "a leg kept a descriptive name", legs: (names) => all(names.map((name) => (name.includes("habitat") ? "habitat controls" : name))), problem: '"habitat controls" is not a script of this checkout' },
  { case: "a package was added without a leg", root: () => workspace(added("newcomer", { test: "vitest run" })), problem: "no workspace leg ran @orcy/newcomer test" },
  { case: "a package was added without a test script", root: () => workspace(added("library", { build: "tsc" })), ok: true },
  { case: "a package a leg names is gone", root: () => workspace(renamed("installer", "@orcy/gone")), problem: '"@orcy/installer test" is not a script of this checkout' },
];

for (const [index, { case: title, legs = all, root = () => workspace(), ok = false, problem }] of CASES.entries()) {
  test(`${title}: ${ok ? "passes" : "fails"}`, () => {
    const jobs = run(legs(LEGS));
    const dir = root();
    const result = gate(jobs, dir);
    assert.equal(result.ok, ok, result.problems.join("\n"));
    if (problem) assert.ok(result.problems.some((line) => line.includes(problem)), result.problems.join("\n"));

    // The command the aggregate runs, fed the listing in either gh api shape.
    const listing = join(scratch("listing"), "jobs.json");
    writeFileSync(listing, JSON.stringify(index % 2 ? [{ jobs }] : { total_count: jobs.length, jobs }));
    const ran = child([listing, dir]);
    assert.equal(ran.error, undefined, String(ran.error));
    assert.equal(ran.status, ok ? 0 : 1, ran.stderr || ran.stdout);
    assert.ok(ran.stdout.startsWith(result.legs.join("\n")), ran.stdout);
    if (problem) assert.ok(ran.stdout.includes(`✗ ${problem}`) || ran.stdout.includes(`: ${problem}`), ran.stdout);
  });
}

test("the command defaults to the repository it lives in", () => {
  const listing = join(scratch("listing"), "jobs.json");
  writeFileSync(listing, JSON.stringify({ total_count: LEGS.length, jobs: run(all(LEGS)) }));
  const ran = child([listing], { cwd: tmpdir() });
  assert.equal(ran.error, undefined, String(ran.error));
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.equal(ran.stdout, `${all(LEGS).map((job) => `${job.name}: success`).join("\n")}\n`);
});

test("the required check runs the gate on the listing of its own run", () => {
  const jobs = workflow("lint-and-tests.yml").jobs;
  const aggregate = jobs["workspace-tests"];
  const runs = aggregate.steps.map((step) => step.run ?? "");
  // The context the ruleset requires, reached even when a leg fails, and able
  // to read the listing: without these the gate is not part of the check.
  assert.equal(aggregate.name, "Workspace tests (Node 24)");
  assert.equal(aggregate.if, "always()");
  assert.deepEqual(aggregate.permissions, { actions: "read", contents: "read" });
  // The default listing of the run's jobs: whole after a re-run of failed
  // jobs, where a listing of every attempt would show each leg twice.
  assert.ok(runs.some((run) => run.includes("/actions/runs/$GITHUB_RUN_ID/jobs?") && !run.includes("filter=")));
  assert.ok(runs.some((run) => run.includes("workspace-gate.mjs")));
  // The step the gate reads a leg's result from is the step that runs the tests.
  assert.ok(jobs["workspace-parts"].steps.some((step) => step.name === TEST_STEP && step.uses === undefined));
});

test("both workflows cancel a superseded pull request run and keep every main run", () => {
  // One group per pull request ref cancels a superseded run; one group per run
  // id keeps each main run, pending or not. The two workflows never share.
  const policy = (file) => {
    const { group, "cancel-in-progress": cancel } = workflow(file).concurrency;
    return [group, cancel];
  };
  const expected = [
    "${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}",
    "${{ github.event_name == 'pull_request' }}",
  ];
  assert.deepEqual(policy("lint-and-tests.yml"), expected);
  assert.deepEqual(policy("production-migration.yml"), expected);
});
