import { defineConfig } from "@playwright/test";

// Standalone mounted-component check: no API, database, or web server.
const config = defineConfig({
  testDir: "./e2e",
  testMatch: [
    "habitat-signals-controls.spec.ts",
    "sprint-card-controls.spec.ts",
    "workflow-parallel-gates.spec.ts",
    "runtime-matrix.spec.ts",
  ],
  use: { browserName: "chromium", channel: "chrome" },
});
config.testMatch = [config.testMatch as string[], "audit-export-download.spec.ts", "mobile-column-scroll.spec.ts"].flat();
export default config;
