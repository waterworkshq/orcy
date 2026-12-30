import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/cliBuildGlobalSetup.ts"],
    fileParallelism: false,
  },
});
