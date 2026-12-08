import { defineConfig } from "@playwright/test";

// Standalone mounted-component check: no API, database, or web server.
export default defineConfig({
  testDir: "./e2e",
  testMatch: [
    "audit-export-download.spec.ts",
    "habitat-signals-controls.spec.ts",
    "sprint-card-controls.spec.ts",
  ],
  use: { browserName: "chromium", channel: "chrome" },
});
