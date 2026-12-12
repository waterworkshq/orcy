import { defineConfig, devices } from "@playwright/test";
import path from "path";
import { fileURLToPath } from "url";
import { apiOrigin, resolveApiPort } from "./e2e.harness.endpoints.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Same precedence chain run-e2e.js exports into: $PORT, else 3000. Used for
// the webServer readiness URL, the API child's own PORT, and (through the
// Vite config) the /api + /sse proxy targets.
const apiPort = resolveApiPort();
const uiPort = 5173;
const uiOrigin = `http://localhost:${uiPort}`;

if (apiPort === uiPort) {
  throw new Error(`API port ${apiPort} is reserved for the UI preview. Choose another PORT.`);
}

const config = defineConfig({
  testDir: "./e2e",
  // The seeded harness files live in the shared testDir but belong to their own
  // configs: the vitest safety suite is not a Playwright test (loading it under
  // Playwright crashes the loader), and the seeded spec must only run against
  // its dedicated owned servers — never this shared-DB harness.
  // The Habitat controls and Sprint card controls tests are standalone, server-free component harnesses.
  testIgnore: /runtime-matrix\.spec\.ts$|learning-loop-seeded\.spec\.ts$|playwright\.seeded\.safety\.test\.ts$|habitat-signals-controls\.spec\.ts$|sprint-card-controls\.spec\.ts$|workflow-parallel-gates\.spec\.ts$/,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: "list",
  use: {
    baseURL: uiOrigin,
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], channel: "chrome" },
    },
  ],
  webServer: [
    {
      command: `node ${path.resolve(__dirname, "../api/dist/index.js")}`,
      url: `${apiOrigin(apiPort)}/health`,
      reuseExistingServer: true,
      timeout: 30_000,
      env: {
        DB_PATH: path.resolve(__dirname, "../../.e2e-db/orcy.db"),
        PORT: String(apiPort),
      },
    },
    {
      command: `node ${path.resolve(__dirname, "node_modules/vite/bin/vite.js")} preview --port ${uiPort}`,
      url: `${uiOrigin}/app/`,
      reuseExistingServer: true,
      timeout: 30_000,
    },
  ],
});
// The audit download spec is a standalone component harness, not a shared-server test.
config.testIgnore = [config.testIgnore as RegExp, /audit-export-download\.spec\.ts$/];
export default config;
