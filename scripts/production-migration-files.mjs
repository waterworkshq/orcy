/**
 * Single source of truth for the API production-migration test inventory.
 *
 * Reads `packages/api/package.json` `scripts["test:production-migration"]` so
 * the dedicated `production-migration.yml` workflow, local `hooks/pre-push`,
 * and the `lint-and-tests.yml` API shard exclusions all derive from one list.
 *
 * Fails loudly when the script shape is unexpected, lists duplicates, or names
 * a file that does not exist on disk (missing-file control).
 *
 * Usage:
 *   node scripts/production-migration-files.mjs [--exclude-lines] [--root <dir>]
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_NAME = "test:production-migration";
const PREFIX = "vitest run";
const TEST_FILE_PATTERN = /^src\/test\/[A-Za-z0-9_.-]+\.test\.ts$/;

/** Parse and validate `packages/api/package.json` `scripts["test:production-migration"]`. */
export function readProductionMigrationFiles(root) {
  const manifestPath = join(root, "packages", "api", "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const script = manifest.scripts?.[SCRIPT_NAME];
  if (typeof script !== "string" || !/^vitest run(?:\s|$)/.test(script)) {
    throw new Error(`${SCRIPT_NAME} must start with "${PREFIX} " in ${manifestPath}`);
  }

  const tokens = script.slice(PREFIX.length).trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new Error(`${SCRIPT_NAME} lists no test files in ${manifestPath}`);
  }

  const seen = new Set();
  const missing = [];
  for (const file of tokens) {
    if (!TEST_FILE_PATTERN.test(file) || file.includes("..")) {
      throw new Error(`${SCRIPT_NAME} contains invalid entry "${file}" in ${manifestPath}`);
    }
    if (seen.has(file)) {
      throw new Error(`${SCRIPT_NAME} lists duplicate file "${file}" in ${manifestPath}`);
    }
    seen.add(file);

    const fullPath = join(root, "packages", "api", file);
    if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
      missing.push(file);
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `${SCRIPT_NAME} references missing test file(s): ${missing.join(", ")}`,
    );
  }

  return tokens;
}

/** Return CLI argv tokens (`--exclude`, `<file>`, ...) for Vitest. */
export function excludeArgs(files) {
  return files.flatMap((file) => ["--exclude", file]);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    let excludeLines = false;
    let root = fileURLToPath(new URL("..", import.meta.url));
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === "--exclude-lines") {
        excludeLines = true;
      } else if (arg === "--root") {
        const next = args[++i];
        if (!next) throw new Error("missing value for --root");
        root = next;
      } else {
        throw new Error(`unknown argument: ${arg}`);
      }
    }

    const files = readProductionMigrationFiles(root);
    const lines = excludeLines ? excludeArgs(files) : files;
    process.stdout.write(`${lines.join("\n")}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
