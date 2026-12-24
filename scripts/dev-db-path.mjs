import { copyFileSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root anchored by this module's own location, never the caller's working directory. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The single development database shared by `pnpm dev`, `pnpm dev:api` and `pnpm db:seed`. */
export const canonicalDevDbPath = join(REPO_ROOT, 'packages', 'api', 'orcy-dev.db');

/** The old root-level seed database; only migrated when the canonical file is absent. */
export const legacyRootDevDbPath = join(REPO_ROOT, 'orcy-dev.db');

const SIDECARS = ['-wal', '-shm'];
const migrationMarkerPath = `${canonicalDevDbPath}.migrating`;

function moveFile(source, target) {
  try {
    renameSync(source, target);
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error;
    copyFileSync(source, target);
    unlinkSync(source);
  }
}

/** Preserve an orphan sidecar under a non-pairing name so SQLite never consumes it. */
function quarantine(path) {
  if (!existsSync(path)) return false;
  moveFile(path, `${path}.orphaned`);
  return true;
}

function quarantineCanonicalSidecars() {
  let changed = false;
  for (const suffix of SIDECARS) changed = quarantine(`${canonicalDevDbPath}${suffix}`) || changed;
  return changed;
}

/** Main file already at canonical: resume sidecars left by an interrupted move, or quarantine duplicates. */
function moveLegacySidecarsToExistingCanonical() {
  let changed = false;
  for (const suffix of SIDECARS) {
    const source = `${legacyRootDevDbPath}${suffix}`;
    const target = `${canonicalDevDbPath}${suffix}`;
    if (!existsSync(source)) continue;
    if (existsSync(target)) {
      changed = quarantine(source) || changed;
    } else {
      moveFile(source, target);
      changed = true;
    }
  }
  return changed;
}

/** Fresh or resumed migration with legacy main present: sidecars first, main last. */
function moveLegacySidecarsBeforeMain(resuming) {
  for (const suffix of SIDECARS) {
    const source = `${legacyRootDevDbPath}${suffix}`;
    const target = `${canonicalDevDbPath}${suffix}`;
    if (!existsSync(source)) continue;
    // On resume, a target already present came from this same legacy main (interrupted rename/copy).
    if (!resuming) quarantine(target);
    moveFile(source, target);
  }
}

/**
 * Non-clobbering compatibility disposition for existing developer databases:
 * - canonical missing, legacy present: move sidecars before the main file (main
 *   last, marked in progress so a retry resumes), quarantining orphan sidecars;
 * - canonical present, legacy main present: keep canonical untouched, leave
 *   legacy in place and report it;
 * - canonical present, legacy main absent: resume any stranded legacy sidecars;
 * - neither main present: quarantine orphan sidecars rather than pair them.
 */
export function applyDevDbMigrationDisposition() {
  const canonicalMainExists = existsSync(canonicalDevDbPath);
  const legacyMainExists = existsSync(legacyRootDevDbPath);

  if (canonicalMainExists && legacyMainExists) {
    console.error(
      `[dev-db] ignoring legacy development database ${legacyRootDevDbPath}; ` +
        `keeping canonical ${canonicalDevDbPath} unchanged. Remove the legacy file manually if unused.`,
    );
    return 'kept-canonical';
  }

  if (canonicalMainExists) {
    const changed = moveLegacySidecarsToExistingCanonical();
    if (existsSync(migrationMarkerPath)) unlinkSync(migrationMarkerPath);
    return changed ? 'resumed-sidecars' : 'none';
  }

  mkdirSync(dirname(canonicalDevDbPath), { recursive: true });

  if (!legacyMainExists) {
    let changed = false;
    for (const suffix of SIDECARS) {
      changed = quarantine(`${legacyRootDevDbPath}${suffix}`) || changed;
    }
    changed = quarantineCanonicalSidecars() || changed;
    if (existsSync(migrationMarkerPath)) unlinkSync(migrationMarkerPath);
    return changed ? 'quarantined-orphans' : 'none';
  }

  const resuming = existsSync(migrationMarkerPath);
  if (!resuming) {
    // Canonical main is absent, so pre-existing canonical sidecars are orphans and
    // must not pair with the legacy main about to move here.
    quarantineCanonicalSidecars();
    writeFileSync(migrationMarkerPath, `${process.pid}\n`);
  }
  moveLegacySidecarsBeforeMain(resuming);
  moveFile(legacyRootDevDbPath, canonicalDevDbPath);
  if (existsSync(migrationMarkerPath)) unlinkSync(migrationMarkerPath);
  return 'moved-legacy';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  applyDevDbMigrationDisposition();
  process.stdout.write(`${canonicalDevDbPath}\n`);
}
