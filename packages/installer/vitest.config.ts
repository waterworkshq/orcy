import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    include: ["test/**/*.test.ts"],
    // Fresh checkout: tests resolve @orcy/shared through its built dist/.
    globalSetup: ["../../scripts/ensure-workspace-build.mjs"],
    fileParallelism: false,
  },
});
