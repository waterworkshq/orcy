import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Fresh checkout: a focused run that selects no wire consumer still
    // resolves @orcy/shared through its built dist/.
    // Run-scoped wire coordinator: compiles shared/daemon/api/mcp ONCE per
    // run, before any worker spawns, when a wire test is selected. Without
    // this, parallel wire files each rebuild the same dist/ trees from their
    // beforeAll hooks and the spawned API child can link a half-written
    // module (empty file -> missing named export) while the other build is
    // still emitting.
    globalSetup: [
      "../../scripts/ensure-workspace-build.mjs",
      "src/test/wireGlobalSetup.ts",
    ],
  },
});
