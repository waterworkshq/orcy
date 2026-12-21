#!/usr/bin/env node
/**
 * Reversible drift demonstration for the Tailwind 3 visual controls.
 *
 * It temporarily mutates production design tokens in
 * packages/ui/src/styles/design-system.css, runs one visual test expecting a
 * failure, restores the file byte-for-byte, verifies the baseline directory
 * was not modified, and reruns the test expecting a pass. The mutation is
 * never left on disk and no baseline is auto-replaced.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uiRoot = path.resolve(__dirname, "../..");
const repoRoot = path.resolve(uiRoot, "../..");
const targetFile = path.join(uiRoot, "src/styles/design-system.css");
const baselineDir = path.resolve(
  process.env.ORCY_VISUAL_BASELINE_DIR || "/run/media/vikas/Work/orcy-visual-baselines/tailwind-3",
);
const scratchBase = process.env.ORCY_VISUAL_SCRATCH_ROOT || "/run/media/vikas/Work";
const scratchDir = fs.mkdtempSync(path.join(scratchBase, "orcy-729-drift-demo-"));

const testTitle = "\\bboard · desktop · dark";
const targetTestFile = "surfaces.visual.ts";
const configPath = "e2e/visual/playwright.visual.config.ts";

const original = fs.readFileSync(targetFile);
const originalText = original.toString("utf8");
const originalHash = sha256(original);
fs.copyFileSync(targetFile, path.join(scratchDir, "design-system.css.original"));

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function baselineHashes() {
  if (!fs.existsSync(baselineDir)) return {};
  return Object.fromEntries(
    fs
      .readdirSync(baselineDir)
      .filter((name) => name.endsWith(".png"))
      .sort()
      .map((name) => [name, sha256(fs.readFileSync(path.join(baselineDir, name)))]),
  );
}

function runVisualTest(label) {
  const env = {
    ...process.env,
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
  };
  delete env.ORCY_VISUAL_UPDATE_BASELINES;
  const result = spawnSync(
    "corepack",
    [
      "pnpm",
      "--filter",
      "@orcy/ui",
      "exec",
      "playwright",
      "test",
      "--config",
      configPath,
      targetTestFile,
      "--grep",
      testTitle,
      "--reporter=line",
    ],
    { cwd: repoRoot, env, encoding: "utf8" },
  );
  const logPath = path.join(scratchDir, `${label}.log`);
  fs.writeFileSync(logPath, `${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  return { status: result.status, logPath, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
}

function restore() {
  fs.writeFileSync(targetFile, original);
  const restored = fs.readFileSync(targetFile);
  if (sha256(restored) !== originalHash || restored.compare(original) !== 0) {
    throw new Error("Failed to restore design-system.css byte-for-byte");
  }
}

let signalRestoreInstalled = false;
function installSignalRestore() {
  if (signalRestoreInstalled) return;
  signalRestoreInstalled = true;
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      try {
        restore();
        console.error(`\n[drift-demo] interrupted; restored ${targetFile}`);
      } finally {
        process.exit(130);
      }
    });
  }
}

function mutate(label, from, to) {
  if (!originalText.includes(from)) {
    throw new Error(`Mutation anchor not found for ${label}: ${JSON.stringify(from)}`);
  }
  if (originalText.split(from).length - 1 !== 1) {
    throw new Error(`Mutation anchor must be unique for ${label}`);
  }
  fs.writeFileSync(targetFile, originalText.replace(from, to));
}

const beforeBaselines = baselineHashes();
let failed = false;
installSignalRestore();

try {
  console.log(`[drift-demo] worktree: ${repoRoot}`);
  console.log(`[drift-demo] scratch:  ${scratchDir}`);
  console.log(`[drift-demo] baseline: ${baselineDir} (${Object.keys(beforeBaselines).length} images)`);
  console.log(`[drift-demo] target:   ${targetFile}`);

  // 1) Screenshot drift: --primary changes the mission progress bar color.
  mutate("screenshot-drift", "  --primary: #b1cad7;", "  --primary: #ff00ff;");
  const screenshotRun = runVisualTest("screenshot-drift");
  restore();
  console.log(
    `[drift-demo] screenshot drift -> exit ${screenshotRun.status} (expected non-zero), log ${screenshotRun.logPath}`,
  );
  if (screenshotRun.status === 0) {
    throw new Error("Screenshot drift was NOT detected (visual test passed after --primary mutation)");
  }
  if (!/toHaveScreenshot|Screenshot comparison failed|Expected:|Received:/m.test(screenshotRun.output)) {
    throw new Error(`Unexpected failure mode for screenshot drift; see ${screenshotRun.logPath}`);
  }
  if (!/Expected:.*\.png|snapshot|pixels|Screenshot/m.test(screenshotRun.output)) {
    throw new Error(`Screenshot drift failure did not mention the snapshot diff; see ${screenshotRun.logPath}`);
  }

  // 2) Computed-style drift: --on-surface changes the asserted body text color.
  mutate("computed-style-drift", "  --on-surface: #e2e6eb;", "  --on-surface: #ff00ff;");
  const styleRun = runVisualTest("computed-style-drift");
  restore();
  console.log(
    `[drift-demo] computed-style drift -> exit ${styleRun.status} (expected non-zero), log ${styleRun.logPath}`,
  );
  if (styleRun.status === 0) {
    throw new Error("Computed-style drift was NOT detected after --on-surface mutation");
  }
  if (!/rgb\(255, 0, 255\)|rgb\(226, 230, 235\)/.test(styleRun.output)) {
    throw new Error(`Computed-style drift did not fail on the color assertion; see ${styleRun.logPath}`);
  }

  const afterBaselines = baselineHashes();
  if (JSON.stringify(beforeBaselines) !== JSON.stringify(afterBaselines)) {
    throw new Error("Baseline directory changed during drift demonstration");
  }
  console.log("[drift-demo] baseline hashes unchanged after both failing runs");

  const restoredHash = sha256(fs.readFileSync(targetFile));
  if (restoredHash !== originalHash) {
    throw new Error("design-system.css hash mismatch after restore");
  }

  const passRun = runVisualTest("restored-pass");
  console.log(
    `[drift-demo] restored tree -> exit ${passRun.status} (expected 0), log ${passRun.logPath}`,
  );
  if (passRun.status !== 0) {
    throw new Error(`Restored tree failed the visual test; see ${passRun.logPath}`);
  }

  console.log("[drift-demo] PASS: real drift detected by screenshot + computed style, tree restored, baseline untouched");
} catch (error) {
  failed = true;
  console.error(`[drift-demo] FAIL: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  restore();
  const restoredTree = fs.readFileSync(targetFile);
  console.log(`[drift-demo] final design-system.css sha256 ${sha256(restoredTree)} (original ${originalHash})`);
  console.log(`[drift-demo] logs kept in ${scratchDir}`);
}
process.exit(failed ? 1 : 0);
