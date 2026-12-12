/**
 * Genuine two-process overlap gate for the staged-enforcement suite.
 *
 * Sequential runs are not concurrency proof: the recorded incident was two
 * overlapping Vitest invocations in one checkout whose hook-time recursive
 * rmSync of the shared temp directory unlinked each other's live databases
 * (readonly-database failures). This gate spawns two REAL concurrent
 * invocations of the staged suite — the second staggered ~2s so its module
 * load lands mid-run of the first, the historical collision window — and
 * requires a complete passing report from each child and no residue in the
 * constant parent.
 *
 * Excluded from the default suite (package.json --exclude, perfWorkflow
 * precedent; runs as `test:staged-overlap`) because it costs ~2x the staged
 * chain. Recursion-safe by construction: children run ONLY the staged file,
 * never this one. No child_process mocking anywhere.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, it, expect, vi } from "vitest";

// Budget for two overlapping staged migration chains and their runner startup.
vi.setConfig({ testTimeout: 600_000 });

const PACKAGE_ROOT = join(import.meta.dirname, "..", "..");
const STAGED_FILE = "src/test/stagedEnforcementMigration.test.ts";
const PARENT_DIR = join(PACKAGE_ROOT, ".test-staged-enforcement");
const STAGGER_MS = 2_000;
const execute = promisify(execFile);

async function collectStagedCases(path: string): Promise<string[]> {
  // Static collection avoids allocating another run directory at module load.
  await execute("corepack", [
    "pnpm", "exec", "vitest", "list", STAGED_FILE, "--staticParse", "--json", path,
  ], { cwd: PACKAGE_ROOT });
  const cases: { file: string; name: string }[] = JSON.parse(readFileSync(path, "utf8"));
  expect(cases.length, "staged suite must register tests").toBeGreaterThan(0);
  for (const entry of cases) {
    expect(entry.file).toBe(join(PACKAGE_ROOT, STAGED_FILE));
    expect(entry.name).toBeTruthy();
  }
  return cases.map((entry) => entry.name).sort();
}

interface StagedReport {
  testResults: readonly {
    startTime: number;
    endTime: number;
    assertionResults: readonly { ancestorTitles: readonly string[]; title: string; status: string }[];
  }[];
}

function expectCompleteStagedReport(report: StagedReport, expected: string[]) {
  expect(report).toMatchObject({
    success: true,
    numTotalTests: expected.length,
    numPassedTests: expected.length,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [{ name: join(PACKAGE_ROOT, STAGED_FILE), status: "passed" }],
  });
  const [suite] = report.testResults;
  const names = suite.assertionResults.map(({ ancestorTitles, title, status }) => {
    expect(status, title).toBe("passed");
    return [...ancestorTitles, title].join(" > ");
  });
  expect(names.sort()).toEqual(expected);
  expect(suite.startTime).toBeGreaterThan(0);
  expect(suite.endTime).toBeGreaterThan(suite.startTime);
  return suite;
}

async function runStagedSuite(path: string, expected: string[]) {
  // execFile rejects on a nonzero exit, including when the JSON looks clean.
  await execute("corepack", [
    "pnpm", "exec", "vitest", "run", STAGED_FILE,
    "--maxWorkers=1", "--reporter=json", "--outputFile", path,
  ], { cwd: PACKAGE_ROOT });
  return expectCompleteStagedReport(JSON.parse(readFileSync(path, "utf8")), expected);
}

describe("staged enforcement child report validation", () => {
  const expected = ["upgrade > clean", "upgrade > dirty"];
  const clean = { ancestorTitles: ["upgrade"], title: "clean", status: "passed" };
  const dirty = { ...clean, title: "dirty" };
  const file = {
    name: join(PACKAGE_ROOT, STAGED_FILE),
    status: "passed",
    startTime: 1,
    endTime: 2,
    assertionResults: [dirty, clean],
  };
  const report = {
    success: true,
    numTotalTests: 2,
    numPassedTests: 2,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [file],
  };

  it("accepts all collected cases in any order", () => {
    expectCompleteStagedReport(report, expected);
  });

  it.each([
    ["empty run", { ...report, testResults: [] }],
    ["wrong suite", { ...report, testResults: [{ ...file, name: "other.test.ts" }] }],
    ["extra suite", { ...report, testResults: [file, file] }],
    ["partial run", {
      ...report, numTotalTests: 1, numPassedTests: 1,
      testResults: [{ ...file, assertionResults: [clean] }],
    }],
    ["duplicate replacing a missing case", {
      ...report, testResults: [{ ...file, assertionResults: [clean, clean] }],
    }],
    ...["pending", "todo", "failed"].map((status) => [
      `${status} case`,
      { ...report, testResults: [{ ...file, assertionResults: [clean, { ...dirty, status }] }] },
    ] as const),
  ] as const)("rejects a %s", (_label, invalidReport) => {
    expect(() => expectCompleteStagedReport(invalidReport, expected)).toThrow();
  });
});

describe("staged enforcement two-process overlap gate", () => {
  it("both overlapping child runs pass the full staged suite and leave no residue", async () => {
    const reportDir = mkdtempSync(join(tmpdir(), "orcy-staged-overlap-"));
    try {
      const expected = await collectStagedCases(join(reportDir, "collected.json"));
      // Wait for both invocations before inspecting residue, even on failure.
      const children = await Promise.allSettled([
        runStagedSuite(join(reportDir, "first.json"), expected),
        new Promise<void>((resolve) => setTimeout(resolve, STAGGER_MS))
          .then(() => runStagedSuite(join(reportDir, "second.json"), expected)),
      ]);
      const residue = existsSync(PARENT_DIR) ? readdirSync(PARENT_DIR) : [];
      expect.soft(residue, "stale entries left in .test-staged-enforcement").toEqual([]);
      const [first, second] = children.map((child) => {
        if (child.status === "rejected") throw child.reason;
        return child.value;
      });
      const latestStart = Math.max(first.startTime, second.startTime);
      const earliestEnd = Math.min(first.endTime, second.endTime);
      expect(latestStart, "the two staged suites must overlap").toBeLessThan(earliestEnd);
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });
});
