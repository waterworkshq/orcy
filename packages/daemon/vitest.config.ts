import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    include: ["test/**/*.test.ts"],
    fileParallelism: false,
    // Fresh checkout: tests resolve @orcy/shared through its built dist/.
    globalSetup: ["../../scripts/ensure-workspace-build.mjs"],
  },
});
