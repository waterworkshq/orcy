import { copyFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root anchored by this module's own location, never the caller's working directory. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The single development database shared by `pnpm dev`, `pnpm dev:api` and `pnpm db:seed`. */
export const canonicalDevDbPath = join(REPO_ROOT, 'packages', 'api', 'orcy-dev.db');

/** The old root-level seed database; only migrated when the canonical file is absent. */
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
 * - canonical missing, legacy root present: move legacy main file and any
 *   `-wal`/`-shm` sidecars to the canonical location;
 * - both present: keep canonical untouched, leave legacy in place and report it;
 * - neither present: do nothing (the caller creates canonical on first use).
 */
export function applyDevDbMigrationDisposition() {
  if (!existsSync(legacyRootDevDbPath)) return 'none';
  if (existsSync(canonicalDevDbPath)) {
    console.error(
      `[dev-db] ignoring legacy development database ${legacyRootDevDbPath}; ` +
        `keeping canonical ${canonicalDevDbPath} unchanged. Remove the legacy file manually if unused.`,
    );
    return 'kept-canonical';
  }
  mkdirSync(dirname(canonicalDevDbPath), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) {
    const source = `${legacyRootDevDbPath}${suffix}`;
    if (existsSync(source)) moveFile(source, `${canonicalDevDbPath}${suffix}`);
  }
  return 'moved-legacy';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  applyDevDbMigrationDisposition();
  process.stdout.write(`${canonicalDevDbPath}\n`);
}
