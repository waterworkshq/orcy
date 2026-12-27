/**
 * Fails the required `Workspace tests (Node 24)` check unless the workspace
 * suites a run owes each ran in exactly one successful leg.
 *
 * `needs` holds one entry per job, so the `workspace-parts` matrix reaches the
 * aggregate as one result. A leg removed from the matrix, a package added
 * without a leg, or a skipped test command all leave that result green. This
 * reads the run's own job listing instead.
 *
 * A job listing carries step names, not matrix values, so each leg ends with
 * a `Covers <package> <script>, …` step named from its `matrix.covers`. Those
 * are the suites the leg says it ran; workspace-gate.test.mjs binds each
 * leg's command to them.
 *
 * Used two ways:
 *  - as `node scripts/workspace-gate.mjs <jobs.json> [repo root]`, where
 *    jobs.json is the `actions/runs/<run id>/jobs` response;
 *  - through `gate()` from workspace-gate.test.mjs.
 */
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const LEG = "workspace-part (";
export const TEST_STEP = "Run leg tests";
const COVERS_STEP = "Covers ";
// What the workspace cannot say about itself: the root `test` script reruns the
// whole workspace, the API shard job runs the API's default suite, and two
// proofs sit outside the default suites.
const ROOT_ENTRY = "orcy test:scripts";
const DEFAULT_SUITE_ELSEWHERE = ["@orcy/api"];
const REQUIRED = ["@orcy/ui test:e2e:habitat-controls", "@orcy/api test:extraction-concurrency"];

/** The suites a leg's `Covers` step names, or null when the step is not one. */
export function coversOf(stepName) {
  return typeof stepName === "string" && stepName.startsWith(COVERS_STEP) ? stepName.slice(COVERS_STEP.length) : null;
}

/** Name and scripts of the root project and of every workspace package. */
function manifests(root) {
  const dirs = ["", ...readdirSync(join(root, "packages")).map((dir) => join("packages", dir))];
  return dirs
    .filter((dir) => existsSync(join(root, dir, "package.json")))
    .map((dir) => {
      const manifest = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
      return { root: dir === "", name: manifest.name, scripts: Object.keys(manifest.scripts ?? {}) };
    });
}

/** Suites a complete run owes, as `<package> <script>`. */
function owed(all) {
  const suites = new Set([ROOT_ENTRY, ...REQUIRED]);
  for (const { root, name, scripts } of all) {
    if (!root && scripts.includes("test") && !DEFAULT_SUITE_ELSEWHERE.includes(name)) suites.add(`${name} test`);
  }
  return suites;
}

/**
 * @param {Array<{name?: string, status?: string, conclusion?: string|null, steps?: Array<{name: string, conclusion?: string|null}>}>} jobs
 *   the run's job listing
 * @param {string} root repository root to enumerate packages from
 */
export function gate(jobs, root) {
  const all = manifests(root);
  const known = new Set(all.flatMap(({ name, scripts }) => scripts.map((script) => `${name} ${script}`)));
  const problems = [];
  const runs = new Map();
  const legs = jobs.filter(({ name }) => typeof name === "string" && name.startsWith(LEG));
  for (const leg of legs) {
    const steps = leg.steps ?? [];
    const test = steps.find((step) => step.name === TEST_STEP)?.conclusion ?? "missing";
    const covers = steps.map((step) => coversOf(step.name)).find((suites) => suites !== null);
    if (leg.conclusion !== "success") problems.push(`${leg.name}: ${leg.conclusion ?? leg.status ?? "no conclusion"}`);
    else if (test !== "success") problems.push(`${leg.name}: "${TEST_STEP}" is ${test}`);
    else if (covers === undefined) problems.push(`${leg.name}: names no suites`);
    for (const suite of covers?.split(", ") ?? []) {
      if (!known.has(suite)) problems.push(`${leg.name}: "${suite}" is not a script of this checkout`);
      runs.set(suite, (runs.get(suite) ?? 0) + 1);
    }
  }
  for (const suite of owed(all)) {
    if (runs.get(suite) !== 1) problems.push(runs.has(suite) ? `${suite} ran in ${runs.get(suite)} legs` : `no workspace leg ran ${suite}`);
  }
  return { ok: problems.length === 0, legs: legs.map((leg) => `${leg.name}: ${leg.conclusion ?? leg.status}`), problems };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [jobsPath, root = fileURLToPath(new URL("..", import.meta.url))] = process.argv.slice(2);
  const listing = JSON.parse(readFileSync(jobsPath, "utf8"));
  const { ok, legs, problems } = gate(Array.isArray(listing) ? listing.flatMap((page) => page.jobs) : listing.jobs, root);
  console.log(legs.join("\n"));
  if (!ok) {
    console.log(problems.map((problem) => `✗ ${problem}`).join("\n"));
    process.exitCode = 1;
  }
}
