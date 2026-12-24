import { existsSync, linkSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root anchored by this module's own location, never the caller's working directory. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The single development database shared by `pnpm dev`, `pnpm dev:api` and `pnpm db:seed`. */
export const canonicalDevDbPath = join(REPO_ROOT, 'packages', 'api', 'orcy-dev.db');

/** The old root-level seed database; only migrated when the canonical main file is absent. */
export const legacyRootDevDbPath = join(REPO_ROOT, 'orcy-dev.db');

let cachedDatabase;
function loadDatabase() {
  cachedDatabase ??= createRequire(join(REPO_ROOT, 'packages', 'api', 'package.json'))('better-sqlite3');
  return cachedDatabase;
}

/**
 * Cross-process mutex on a SEPARATE SQLite lock file (`<dbPath>.lock.db`), so service
 * transactions on `dbPath` (raw `BEGIN IMMEDIATE` in createMission) never nest inside
 * this lock's transaction. The OS releases the POSIX lock on process exit/SIGKILL; the
 * lock file is never unlinked (unlink+reopen could split inodes and admit two holders).
 */
export async function withDevDbLock(dbPath, fn) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const Database = loadDatabase();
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
 * - canonical main absent, legacy main present: remove orphan canonical sidecars and any
 *   stale staging temp, then `VACUUM INTO` a temporary sibling file (read-write source
 *   with busy timeout so hot WAL recovery folds frames in) and atomically `linkSync` that
 *   completed standalone file into canonical (fails EEXIST instead of overwriting);
 *   remove legacy files only after the link succeeds;
 * - neither main present: do nothing (resolver stays side-effect-free on clean checkout).
 * Crash window: canonical main only ever appears via atomic linkSync of a COMPLETED file;
 * SIGKILL mid-VACUUM leaves only disposable `.migrating.db` temp, removed by the next
 * locked run before VACUUM; after link before legacy cleanup both mains exist, so the next
 * run takes kept-canonical and never overwrites the complete canonical file.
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
  for (const suffix of ['-wal', '-shm']) rmSync(`${canonicalDevDbPath}${suffix}`, { force: true });
  const tmpPath = `${canonicalDevDbPath}.migrating.db`;
  for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(`${tmpPath}${suffix}`, { force: true });
  const Database = loadDatabase();
  const source = new Database(legacyRootDevDbPath, { readonly: false, fileMustExist: true });
  source.pragma('busy_timeout = 30000');
  try {
    source.prepare('VACUUM INTO ?').run(tmpPath);
  } finally {
    source.close();
  }
  let linked = true;
  try {
    try {
      linkSync(tmpPath, canonicalDevDbPath);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      linked = false;
    }
  } finally {
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(`${tmpPath}${suffix}`, { force: true });
  }
  if (!linked) {
    console.error(
      `[dev-db] canonical development database ${canonicalDevDbPath} appeared during migration; ` +
        `keeping it unchanged and leaving ${legacyRootDevDbPath} in place.`,
    );
    return 'kept-canonical';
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
