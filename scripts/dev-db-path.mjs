import { copyFileSync, existsSync, mkdirSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root anchored by this module's own location, never the caller's working directory. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The single development database shared by `pnpm dev`, `pnpm dev:api` and `pnpm db:seed`. */
export const canonicalDevDbPath = join(REPO_ROOT, 'packages', 'api', 'orcy-dev.db');

/** The old root-level seed database; only migrated when the canonical main file is absent. */
export const legacyRootDevDbPath = join(REPO_ROOT, 'orcy-dev.db');

function moveFile(source, target) {
  try {
    renameSync(source, target);
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error;
    copyFileSync(source, target);
    unlinkSync(source);
  }
}

/**
 * Non-clobbering compatibility disposition for existing developer databases:
 * - both main files present: keep canonical untouched, leave legacy main and
 *   sidecars untouched, and report the legacy file as an ignored leftover;
 * - canonical main missing, legacy main present: move sidecars first and the
 *   main file LAST as the commit point, so an interrupted move leaves the legacy
 *   main at the root and the next run retries cleanly; legacy sidecars overwrite
 *   any orphan canonical sidecar (a sidecar with no canonical main);
 * - neither main present: do nothing (the caller creates canonical on first use).
 */
export function applyDevDbMigrationDisposition() {
  const canonicalMainExists = existsSync(canonicalDevDbPath);
  const legacyMainExists = existsSync(legacyRootDevDbPath);

  if (canonicalMainExists) {
    if (legacyMainExists) {
      console.error(
        `[dev-db] ignoring legacy development database ${legacyRootDevDbPath}; ` +
          `keeping canonical ${canonicalDevDbPath} unchanged. Remove the legacy file manually if unused.`,
      );
      return 'kept-canonical';
    }
    return 'none';
  }
  if (!legacyMainExists) return 'none';

  mkdirSync(dirname(canonicalDevDbPath), { recursive: true });
  for (const suffix of ['-wal', '-shm']) {
    const source = `${legacyRootDevDbPath}${suffix}`;
    if (existsSync(source)) {
      moveFile(source, `${canonicalDevDbPath}${suffix}`);
    }
    // No legacy sidecar: keep any canonical sidecar staged by an interrupted prior
    // run, since the legacy main is still here and the pair completes on this retry.
  }
  moveFile(legacyRootDevDbPath, canonicalDevDbPath);
  return 'moved-legacy';
}

function invokedDirectly() {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  try {
    applyDevDbMigrationDisposition();
    process.stdout.write(`${canonicalDevDbPath}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
