// Teeth of the gate behind the required `Workspace tests (Node 24)` check:
// each leg's command runs the suites it names, the plan covers the workspace,
// the required check runs the gate, and an incomplete run fails through both
// entry points. Run: node --test scripts/ (or pnpm test:scripts).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { coversOf, gate, TEST_STEP } from "./workspace-gate.mjs";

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
const jobs = workflow("lint-and-tests.yml").jobs;
const legJob = jobs["workspace-parts"];
// The plan as the workflow states it: each leg's label and the suites it names.
const PLAN = legJob.strategy.matrix.include.map(({ name, covers }) => ({ label: name, covers }));
const LEG = "workspace-part (";

const scratch = (name) => mkdtempSync(join(tmpdir(), `orcy-workspace-gate-${name}-`));

/** One workspace leg as the job listing reports it. */
function leg({ label, covers }, { conclusion = "success", test = "success", steps } = {}) {
  return {
    name: `${LEG}${label})`,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    steps: steps ?? [
      { name: "Set up job", conclusion: "success" },
      { name: TEST_STEP, conclusion: test },
      { name: `Covers ${covers}`, conclusion: "success" },
    ],
  };
}

/** The workspace legs of a run, plus other jobs the gate must ignore. */
const run = (legs) => [
  ...legs,
  { name: "Typecheck (all packages)", status: "completed", conclusion: "failure", steps: [] },
  { name: "Workspace tests (Node 24)", status: "in_progress", conclusion: null, steps: [] },
];

// Each case shapes the legs it lists from the plan.
const all = (plan) => plan.map((entry) => leg(entry));
const withLeg = (label, change) => (plan) => plan.map((entry) => (entry.label === label ? leg(entry, change) : leg(entry)));
const without = (label) => (plan) => plan.filter((entry) => entry.label !== label).map((entry) => leg(entry));
// A leg whose listing holds no step that names its suites.
const noSuites = (label) => (plan) =>
  plan.map((entry) => (entry.label === label ? leg(entry, { steps: [{ name: TEST_STEP, conclusion: "success" }] }) : leg(entry)));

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
const named = (label, covers) => (plan) => plan.map((entry) => (entry.label === label ? leg({ label, covers }) : leg(entry)));

const CLI_LEG = `${LEG}cli)`;
const CASES = [
  { case: "every leg succeeded", root: () => ROOT, ok: true },
  { case: "a leg failed", legs: withLeg("cli", { conclusion: "failure" }), problem: `${CLI_LEG}: failure` },
  { case: "a leg hit its timeout", legs: withLeg("cli", { conclusion: "cancelled" }), problem: `${CLI_LEG}: cancelled` },
  { case: "a leg was skipped", legs: withLeg("cli", { conclusion: "skipped" }), problem: `${CLI_LEG}: skipped` },
  { case: "a leg was still running", legs: withLeg("cli", { conclusion: null }), problem: `${CLI_LEG}: in_progress` },
  { case: "a leg's tests were skipped", legs: withLeg("cli", { test: "skipped" }), problem: `${CLI_LEG}: "${TEST_STEP}" is skipped` },
  { case: "a leg's steps are missing from the listing", legs: withLeg("cli", { steps: [] }), problem: `${CLI_LEG}: "${TEST_STEP}" is missing` },
  { case: "a leg names no suites", legs: noSuites("cli"), problem: `${CLI_LEG}: names no suites` },
  { case: "a leg names a suite that is not a script of this checkout", legs: named("cli", "cli tests"), problem: `${CLI_LEG}: "cli tests" is not a script of this checkout` },
  { case: "a leg never ran", legs: without("installer"), problem: "no workspace leg ran @orcy/installer test" },
  { case: "no leg ran", legs: () => [], problem: "no workspace leg ran orcy test:scripts" },
  { case: "the browser control was dropped", legs: without("habitat controls"), problem: "no workspace leg ran @orcy/ui test:e2e:habitat-controls" },
  { case: "the serial extraction proof was dropped", legs: without("extraction concurrency"), problem: "no workspace leg ran @orcy/api test:extraction-concurrency" },
  { case: "two legs ran one suite", legs: (plan) => [...all(plan), leg({ label: "ui again", covers: "@orcy/ui test" })], problem: "@orcy/ui test ran in 2 legs" },
  { case: "a package was added without a leg", root: () => workspace(added("newcomer", { test: "vitest run" })), problem: "no workspace leg ran @orcy/newcomer test" },
  { case: "a package was added without a test script", root: () => workspace(added("library", { build: "tsc" })), ok: true },
  { case: "a package a leg names is gone", root: () => workspace(renamed("installer", "@orcy/gone")), problem: '"@orcy/installer test" is not a script of this checkout' },
];

for (const [index, { case: title, legs = all, root = () => workspace(), ok = false, problem }] of CASES.entries()) {
  test(`${title}: ${ok ? "passes" : "fails"}`, () => {
    const listed = run(legs(PLAN));
    const dir = root();
    const result = gate(listed, dir);
    assert.equal(result.ok, ok, result.problems.join("\n"));
    if (problem) assert.ok(result.problems.some((line) => line.includes(problem)), result.problems.join("\n"));

    // The command the aggregate runs, fed the listing in either gh api shape.
    const listing = join(scratch("listing"), "jobs.json");
    writeFileSync(listing, JSON.stringify(index % 2 ? [{ jobs: listed }] : { total_count: listed.length, jobs: listed }));
    const ran = child([listing, dir]);
    assert.equal(ran.error, undefined, String(ran.error));
    assert.equal(ran.status, ok ? 0 : 1, ran.stderr || ran.stdout);
    assert.ok(ran.stdout.startsWith(result.legs.join("\n")), ran.stdout);
    if (problem) assert.ok(ran.stdout.includes(`✗ ${problem}`) || ran.stdout.includes(`: ${problem}`), ran.stdout);
  });
}

test("the command defaults to the repository it lives in", () => {
  const listing = join(scratch("listing"), "jobs.json");
  writeFileSync(listing, JSON.stringify({ total_count: PLAN.length, jobs: run(all(PLAN)) }));
  const ran = child([listing], { cwd: tmpdir() });
  assert.equal(ran.error, undefined, String(ran.error));
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.equal(ran.stdout, `${all(PLAN).map((job) => `${job.name}: success`).join("\n")}\n`);
});

test("each leg's command runs the suites it names, in the steps the gate reads", () => {
  const steps = legJob.steps;
  const tests = steps.find((step) => step.name === TEST_STEP);
  const covers = steps.find((step) => coversOf(step.name) !== null);
  // The step that runs the tests, and the step that names them for the gate:
  // neither can be replaced, skipped or reordered.
  assert.deepEqual([tests?.run, tests?.uses, tests?.if], ["${{ matrix.test }}", undefined, undefined]);
  assert.deepEqual([covers?.name, covers?.run, covers?.uses, covers?.if], ["Covers ${{ matrix.covers }}", 'echo "${{ matrix.covers }}"', undefined, undefined]);
  assert.ok(steps.indexOf(tests) < steps.indexOf(covers), "the covers step follows the tests");
  for (const { name, covers: suites, test: command } of legJob.strategy.matrix.include) {
    // `pnpm [--filter <package>]… [run] <script>`: the filters must select the
    // named packages and nothing else, and the script must be the named one.
    const selected = /^pnpm ((?:--filter \S+ )*?)(?:run )?([\w:-]+)$/.exec(command);
    assert.ok(selected, `${name}: "${command}" is not a pnpm test command`);
    const packages = [...selected[1].matchAll(/--filter (\S+)/g)].map(([, pkg]) => pkg).toSorted();
    const [first, ...rest] = suites.split(", ");
    const script = first.slice(first.lastIndexOf(" ") + 1);
    assert.ok(rest.every((suite) => suite.endsWith(` ${script}`)), `${name}: one script per leg`);
    // The root project is selected by running from the root, not by a filter.
    const namedPackages = [first, ...rest].map((suite) => suite.slice(0, -script.length - 1)).filter((pkg) => pkg !== "orcy");
    assert.deepEqual(packages, namedPackages.toSorted(), `${name}: its command does not run the packages it names`);
    assert.equal(selected[2], script, `${name}: its command does not run the script it names`);
  }
});

test("the required check runs the gate on the listing of its own run", () => {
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
