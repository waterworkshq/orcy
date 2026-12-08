import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          // Share Drizzle's bundled modules across isolated workers. Each driver loads normally.
          include: [
            "drizzle-orm",
            "drizzle-orm/sqlite-core",
            "drizzle-orm/better-sqlite3",
            "drizzle-orm/sql-js",
          ],
          exclude: ["sql.js", "better-sqlite3"],
        },
      },
    },
    include: ["src/test/**/*.test.ts"],
    // First: on a fresh checkout, build the output API tests load from dist/
    // (shared, daemon, this package, and CLI) when it is absent.
    // Then the run-scoped coordinator: compiles the api package ONCE per run and
    // publishes it atomically for every compiled consumer. The coordinator
    // skips its compilation when the run selects no compiled consumers.
    globalSetup: [
      "src/test/ensureApiTestBuildGlobalSetup.ts",
      "src/test/compiledApiGlobalSetup.ts",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      include: ["src/services/**/*.ts", "src/repositories/**/*.ts", "src/config/**/*.ts"],
    },
  },
});
