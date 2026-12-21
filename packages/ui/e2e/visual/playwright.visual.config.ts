import { defineConfig } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Visual baselines live outside git so a build/token trial can never rewrite
 * them silently. Set ORCY_VISUAL_BASELINE_DIR to compare another Tailwind
 * major (for example tailwind-4) against or alongside tailwind-3.
 */
export const DEFAULT_VISUAL_BASELINE_DIR = "/run/media/vikas/Work/orcy-visual-baselines/tailwind-3";
const baselineDir = path.resolve(
  process.env.ORCY_VISUAL_BASELINE_DIR || DEFAULT_VISUAL_BASELINE_DIR,
);
const updateBaselines = process.env.ORCY_VISUAL_UPDATE_BASELINES === "1";
fs.mkdirSync(baselineDir, { recursive: true });
const outputDir = path.resolve(
  process.env.ORCY_VISUAL_OUTPUT_DIR || "/run/media/vikas/Work/orcy-visual-output/tailwind-3",
);
fs.mkdirSync(outputDir, { recursive: true });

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
  metadata: { baselineDir, updateBaselines },
});
