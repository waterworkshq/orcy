/**
 * Genuine two-process overlap gate for the staged-enforcement suite.
 *
 * Sequential runs are not concurrency proof: the recorded incident was two
 * overlapping Vitest invocations in one checkout whose hook-time recursive
 * rmSync of the shared temp directory unlinked each other's live databases
 * (readonly-database failures). This gate spawns two REAL concurrent
 * invocations of the staged suite — the second staggered ~2s so its module
 * load lands mid-run of the first, the historical collision window — and
 * requires both full suites to pass, overlap in time and leave no residue.
 *
 * Excluded from the default suite (package.json --exclude, perfWorkflow
 * precedent; runs as `test:staged-overlap`) because it costs ~2x the staged
 * chain. Recursion-safe by construction: children run ONLY the staged file,
 * never this one. No child_process mocking anywhere.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";

// Two full staged chains (~45s each serially) overlapped with a 2s stagger,
// plus pnpm/corepack startup for both children — generous headroom under the
// 10-minute budget.
vi.setConfig({ testTimeout: 600_000 });

const PACKAGE_ROOT = join(import.meta.dirname, "..", "..");
const STAGED_FILE = "src/test/stagedEnforcementMigration.test.ts";
const PARENT_DIR = join(PACKAGE_ROOT, ".test-staged-enforcement");
const STAGGER_MS = 2_000;

interface ChildResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runStagedSuite(report: string): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("corepack", ["pnpm", "exec", "vitest", "run", STAGED_FILE, "--reporter=json", "--outputFile", report], {
      cwd: PACKAGE_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function readSuite(report: string) {
  const result = JSON.parse(readFileSync(report, "utf8"));
  expect(result.success).toBe(true);
  expect(result.testResults).toHaveLength(1);
  const [suite] = result.testResults;
  expect(suite.name).toBe(join(PACKAGE_ROOT, STAGED_FILE));
  // Preserve the current coverage floor while allowing new cases.
  expect(result.numTotalTests).toBeGreaterThanOrEqual(24);
  expect(result.numPassedTests).toBe(result.numTotalTests);
  expect(suite.assertionResults).toHaveLength(result.numTotalTests);
  const names = suite.assertionResults.map((test: { status: string; fullName: string }) => {
    expect(test.status, test.fullName).toBe("passed");
    return test.fullName;
  });
  return { names, start: suite.startTime, end: suite.endTime };
}

describe("staged enforcement two-process overlap gate", () => {
  it("runs the complete staged suite twice concurrently and leaves no residue", async () => {
    const reports = mkdtempSync(join(tmpdir(), "orcy-overlap-"));
    try {
      const paths = [join(reports, "first.json"), join(reports, "second.json")];
      const first = runStagedSuite(paths[0]);
      await new Promise((resolve) => setTimeout(resolve, STAGGER_MS));
      const results = await Promise.all([first, runStagedSuite(paths[1])]);
      for (const [index, result] of results.entries()) {
        expect(result.code, `child ${index + 1}: ${result.stderr.slice(-2000)} ${result.stdout.slice(-2000)}`).toBe(0);
      }

      const residue = existsSync(PARENT_DIR) ? readdirSync(PARENT_DIR) : [];
      expect(residue, "stale entries left in .test-staged-enforcement").toEqual([]);

      const [a, b] = paths.map(readSuite);
      expect(a.names).toEqual(b.names);
      expect(Math.max(a.start, b.start)).toBeLessThan(Math.min(a.end, b.end));
    } finally {
      rmSync(reports, { recursive: true, force: true });
    }
  });
});
