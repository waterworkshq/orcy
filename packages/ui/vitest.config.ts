import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'jsdom',
    setupFiles: ['./vitest.setup.ts'],
    // Fresh checkout: tests resolve @orcy/shared through its built dist/.
    globalSetup: ['../../scripts/ensure-workspace-build.mjs'],
    exclude: ['e2e/**', 'node_modules/**', 'dist/**'],
  },
});
