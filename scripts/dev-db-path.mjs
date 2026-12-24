import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root anchored by this module's own location, never the caller's working directory. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const Database = createRequire(join(REPO_ROOT, 'packages', 'api', 'package.json'))('better-sqlite3');

/** The single development database shared by `pnpm dev`, `pnpm dev:api` and `pnpm db:seed`. */
export const canonicalDevDbPath = join(REPO_ROOT, 'packages', 'api', 'orcy-dev.db');

/** The old root-level seed database; only migrated when the canonical main file is absent. */
export const legacyRootDevDbPath = join(REPO_ROOT, 'orcy-dev.db');

/**
 * Cross-process mutex on a SEPARATE SQLite lock file (`<dbPath>.lock.db`), so service
 * transactions on `dbPath` (raw `BEGIN IMMEDIATE` in createMission) never nest inside
 * this lock's transaction. The OS releases the POSIX lock on process exit/SIGKILL; the
 * lock file is never unlinked (unlink+reopen could split inodes and admit two holders).
 */
export async function withDevDbLock(dbPath, fn) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const lock = new Database(`${dbPath}.lock.db`);
  lock.pragma('busy_timeout = 30000');
  try {
    try {
      lock.exec('BEGIN IMMEDIATE');
    } catch (error) {
      throw new Error(`another process holds the dev database lock for ${dbPath}: ${error.message}`, { cause: error });
    }
    return await fn();
  } finally {
    if (lock.inTransaction) lock.exec('ROLLBACK');
    lock.close();
  }
}

/**
 * Unlocked migration body (callers hold `withDevDbLock` on the canonical lock):
 * - both main files present: keep canonical untouched, leave legacy main and sidecars
 *   untouched, and report the legacy file as an ignored leftover;
 * - canonical main absent, legacy main present: remove orphan canonical sidecars, then
 *   `VACUUM INTO` an atomic standalone canonical copy folding committed WAL data in
 *   (never overwrites an existing canonical file, creates no sidecars); remove legacy
 *   files only after the copy succeeds;
 * - neither main present: do nothing (the caller creates canonical on first use).
 * Crash window: canonical is only born complete via VACUUM INTO; a crash after the copy
 * before legacy cleanup leaves both mains, so the next run takes the kept-canonical path.
 */
export function migrateLegacyDevDb() {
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
  // VACUUM INTO leaves pre-existing target sidecars behind; remove orphan canonical
  // sidecars before the new standalone canonical file is born.
  rmSync(`${canonicalDevDbPath}-wal`, { force: true });
  rmSync(`${canonicalDevDbPath}-shm`, { force: true });
  const source = new Database(legacyRootDevDbPath, { readonly: true, fileMustExist: true });
  try {
    source.prepare('VACUUM INTO ?').run(canonicalDevDbPath);
  } finally {
    source.close();
  }
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${legacyRootDevDbPath}${suffix}`, { force: true });
  return 'moved-legacy';
}

/** Serialized migration used by standalone CLI/dev scripts. */
export function applyDevDbMigrationDisposition() {
  return withDevDbLock(canonicalDevDbPath, () => migrateLegacyDevDb());
}

function invokedDirectly() {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  applyDevDbMigrationDisposition().then(
    () => {
      process.stdout.write(`${canonicalDevDbPath}\n`);
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
