import { defineConfig } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Visual baselines are deliberately kept outside version control so a build
 * or token trial cannot rewrite them silently. Override the portable default
 * with ORCY_VISUAL_BASELINE_DIR to compare against a captured baseline tree
 * (for example the Tailwind 3 baseline reproduced from commit a3a943d4).
 */
export const DEFAULT_VISUAL_BASELINE_DIR = path.join(__dirname, ".baselines", "tailwind-3");

const baselineEnv = process.env.ORCY_VISUAL_BASELINE_DIR?.trim();
const outputEnv = process.env.ORCY_VISUAL_OUTPUT_DIR?.trim();
const baselineDir = path.resolve(baselineEnv || DEFAULT_VISUAL_BASELINE_DIR);
const updateBaselines = process.env.ORCY_VISUAL_UPDATE_BASELINES === "1";
const replaceBaselines = process.env.ORCY_VISUAL_REPLACE_BASELINES === "1";
const cliUpdateFlags = process.argv
  .slice(2)
  .filter((arg) => /^(?:-u|--update-snapshots)(?:=|$)/.test(arg));

if (cliUpdateFlags.length > 0 && !updateBaselines) {
  throw new Error(
    `Refusing Playwright ${cliUpdateFlags.join(", ")} without ORCY_VISUAL_UPDATE_BASELINES=1; baselines are read-only during comparison runs.`,
  );
}

if (updateBaselines && !baselineEnv) {
  throw new Error(
    "ORCY_VISUAL_UPDATE_BASELINES=1 requires an explicit ORCY_VISUAL_BASELINE_DIR; choose a fresh directory for a new baseline capture.",
  );
}

const uniqueOutputDir = path.join(
  os.tmpdir(),
  "orcy-visual-output",
  `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
);
const outputDir = path.resolve(outputEnv || uniqueOutputDir);
if (!outputEnv) process.env.ORCY_VISUAL_OUTPUT_DIR = outputDir;

function isSameOrNested(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

if (isSameOrNested(baselineDir, outputDir) || isSameOrNested(outputDir, baselineDir)) {
  throw new Error(
    `ORCY_VISUAL_OUTPUT_DIR (${outputDir}) must be separate from ORCY_VISUAL_BASELINE_DIR (${baselineDir}).`,
  );
}

const outputChecked = process.env.ORCY_VISUAL_OUTPUT_DIR_CHECKED === "1";
if (!outputChecked) {
  const outputEntries = fs.existsSync(outputDir) ? fs.readdirSync(outputDir) : [];
  if (outputEntries.length > 0) {
    throw new Error(
      `ORCY_VISUAL_OUTPUT_DIR (${outputDir}) must be a fresh unique directory per run; found ${outputEntries.join(", ")}. Use mktemp -d or a new path.`,
    );
  }
}

if (updateBaselines) {
  fs.mkdirSync(baselineDir, { recursive: true });
  const existing = fs.readdirSync(baselineDir);
  if (existing.length > 0 && !replaceBaselines) {
    throw new Error(
      `Refusing to overwrite existing baselines in ${baselineDir}; use a fresh directory or set ORCY_VISUAL_REPLACE_BASELINES=1 after reviewing the images.`,
    );
  }
  try {
    fs.accessSync(baselineDir, fs.constants.W_OK);
  } catch {
    throw new Error(`Baseline directory is not writable: ${baselineDir}`);
  }
}
fs.mkdirSync(outputDir, { recursive: true });
process.env.ORCY_VISUAL_OUTPUT_DIR_CHECKED = "1";

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.visual\.ts$/,
  outputDir,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: "list",
  updateSnapshots: updateBaselines ? "all" : "none",
  snapshotPathTemplate: path.join(baselineDir, "{arg}{ext}"),
  expect: {
    toHaveScreenshot: {
      threshold: 0.2,
      maxDiffPixels: 0,
      animations: "disabled",
      caret: "hide",
      scale: "css",
    },
  },
  use: {
    browserName: "chromium",
    channel: "chrome",
    headless: true,
    locale: "en-US",
    timezoneId: "UTC",
    deviceScaleFactor: 1,
    reducedMotion: "reduce",
    colorScheme: "dark",
    trace: "off",
    screenshot: "off",
    video: "off",
  },
  metadata: { baselineDir, outputDir, updateBaselines, replaceBaselines },
});
