#!/usr/bin/env node
/**
 * Reversible drift demonstration for the visual controls.
 *
 * It captures a disposable baseline for one real surface into an OS temporary
 * directory, writes disposable mutated copies of
 * packages/ui/src/styles/design-system.css alongside it, and asks the visual
 * harness to compile those copies through ORCY_VISUAL_DRIFT_CSS_FILE. The
 * mutations must fail screenshot and computed-style checks; the unmodified
 * tree must pass against the disposable baseline. Tracked source files and any
 * shared baseline directory supplied via ORCY_VISUAL_BASELINE_DIR are never
 * modified.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uiRoot = path.resolve(__dirname, "../..");
const repoRoot = path.resolve(uiRoot, "../..");
const targetFile = path.join(uiRoot, "src/styles/design-system.css");
const preservedBaselineDir = process.env.ORCY_VISUAL_BASELINE_DIR?.trim()
  ? path.resolve(process.env.ORCY_VISUAL_BASELINE_DIR.trim())
  : undefined;
const scratchBase = process.env.ORCY_VISUAL_SCRATCH_ROOT?.trim() || os.tmpdir();
fs.mkdirSync(scratchBase, { recursive: true });
const scratchDir = fs.mkdtempSync(path.join(scratchBase, "orcy-visual-drift-"));
const demoBaselineDir = path.join(scratchDir, "baselines");
fs.mkdirSync(demoBaselineDir);

const testTitle = "\\bmission · desktop · dark";
const targetTestFile = "surfaces.visual.ts";
const configPath = "e2e/visual/playwright.visual.config.ts";

const original = fs.readFileSync(targetFile);
const originalText = original.toString("utf8");
const originalHash = sha256(original);

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function baselineHashes(directory) {
  if (!directory || !fs.existsSync(directory)) return {};
  return Object.fromEntries(
    fs
      .readdirSync(directory)
      .filter((name) => name.endsWith(".png"))
      .sort()
      .map((name) => [name, sha256(fs.readFileSync(path.join(directory, name)))]),
  );
}

function makeMutatedCss(label, mutations) {
  let text = originalText;
  for (const [from, to] of mutations) {
    if (!text.includes(from)) {
      throw new Error(`Mutation anchor not found for ${label}: ${JSON.stringify(from)}`);
    }
    if (text.split(from).length - 1 !== 1) {
      throw new Error(`Mutation anchor must be unique for ${label}: ${JSON.stringify(from)}`);
    }
    text = text.replace(from, to);
  }
  const mutationPath = path.join(scratchDir, `design-system-${label}.css`);
  fs.writeFileSync(mutationPath, text);
  return mutationPath;
}

function runVisualTest(label, options = {}) {
  const outputDir = fs.mkdtempSync(path.join(scratchDir, `output-${label}-`));
  const env = {
    ...process.env,
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
    ORCY_VISUAL_BASELINE_DIR: demoBaselineDir,
    ORCY_VISUAL_OUTPUT_DIR: outputDir,
  };
  delete env.ORCY_VISUAL_UPDATE_BASELINES;
  delete env.ORCY_VISUAL_REPLACE_BASELINES;
  delete env.ORCY_VISUAL_DRIFT_CSS_FILE;
  if (options.updateBaselines) env.ORCY_VISUAL_UPDATE_BASELINES = "1";
  if (options.cssOverride) env.ORCY_VISUAL_DRIFT_CSS_FILE = options.cssOverride;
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
  return {
    status: result.status,
    logPath,
    outputDir,
    output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  };
}

const preservedBefore = baselineHashes(preservedBaselineDir);
let failed = false;

try {
  console.log(`[drift-demo] worktree: ${repoRoot}`);
  console.log(`[drift-demo] scratch:  ${scratchDir}`);
  console.log(`[drift-demo] target:   ${targetFile}`);
  if (preservedBaselineDir) {
    console.log(
      `[drift-demo] preserved baseline: ${preservedBaselineDir} (${Object.keys(preservedBefore).length} images)`,
    );
  }

  const captureRun = runVisualTest("capture-baseline", { updateBaselines: true });
  console.log(
    `[drift-demo] disposable baseline -> exit ${captureRun.status} (expected 0), log ${captureRun.logPath}`,
  );
  if (captureRun.status !== 0) {
    throw new Error(`Current tree failed while capturing disposable baseline; see ${captureRun.logPath}`);
  }
  if (Object.keys(baselineHashes(demoBaselineDir)).length === 0) {
    throw new Error("Disposable baseline capture wrote no screenshots");
  }

  // 1) Screenshot drift: --primary changes the mission progress bar color.
  const screenshotCss = makeMutatedCss("screenshot-drift", [
    ["  --primary: #b1cad7;", "  --primary: #ff00ff;"],
  ]);
  const screenshotRun = runVisualTest("screenshot-drift", { cssOverride: screenshotCss });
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
  const styleCss = makeMutatedCss("computed-style-drift", [
    ["  --on-surface: #e2e6eb;", "  --on-surface: #ff00ff;"],
  ]);
  const styleRun = runVisualTest("computed-style-drift", { cssOverride: styleCss });
  console.log(
    `[drift-demo] computed-style drift -> exit ${styleRun.status} (expected non-zero), log ${styleRun.logPath}`,
  );
  if (styleRun.status === 0) {
    throw new Error("Computed-style drift was NOT detected after --on-surface mutation");
  }
  if (!/rgb\(255, 0, 255\)|rgb\(226, 230, 235\)/.test(styleRun.output)) {
    throw new Error(`Computed-style drift did not fail on the color assertion; see ${styleRun.logPath}`);
  }

  if (preservedBaselineDir) {
    const preservedAfter = baselineHashes(preservedBaselineDir);
    if (JSON.stringify(preservedBefore) !== JSON.stringify(preservedAfter)) {
      throw new Error("Shared baseline directory changed during drift demonstration");
    }
    console.log("[drift-demo] shared baseline hashes unchanged");
  } else {
    console.log("[drift-demo] no shared ORCY_VISUAL_BASELINE_DIR supplied");
  }

  const sourceHash = sha256(fs.readFileSync(targetFile));
  if (sourceHash !== originalHash) {
    throw new Error("production design-system.css changed during drift demonstration");
  }
  console.log("[drift-demo] production design-system.css untouched");

  const passRun = runVisualTest("restored-pass");
  console.log(
    `[drift-demo] unmodified tree -> exit ${passRun.status} (expected 0), log ${passRun.logPath}`,
  );
  if (passRun.status !== 0) {
    throw new Error(`Unmodified tree failed the visual test; see ${passRun.logPath}`);
  }

  console.log("[drift-demo] PASS: real drift detected by screenshot + computed style, source untouched, shared baseline untouched");
} catch (error) {
  failed = true;
  console.error(`[drift-demo] FAIL: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  const finalHash = sha256(fs.readFileSync(targetFile));
  if (finalHash !== originalHash) {
    console.error("[drift-demo] ERROR: production design-system.css hash changed");
    failed = true;
  }
  console.log(`[drift-demo] final design-system.css sha256 ${finalHash} (original ${originalHash})`);
  console.log(`[drift-demo] logs kept in ${scratchDir}`);
}
process.exit(failed ? 1 : 0);
