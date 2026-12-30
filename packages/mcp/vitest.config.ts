import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Run-scoped wire coordinator: ensures @orcy/shared for non-wire runs,
    // and compiles shared/daemon/api/mcp ONCE per run before any worker spawns
    // when a wire consumer (or an uncertain selection) is present. Running
    // ensure-workspace-build ahead of it would compile shared twice on a cold
    // wire entry. Without the coordinator, parallel wire files each rebuild
    // the same dist/ trees from their beforeAll hooks and the spawned API child
    // can link a half-written module while the other build is still emitting.
    globalSetup: ["src/test/wireGlobalSetup.ts"],
  },
});
