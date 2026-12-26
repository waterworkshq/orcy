/**
 * Native file-backed template DB helper for non-migration tests using better-sqlite3 via initDb.
 *
 * Opt-in helper for file-backed native `initDb` tests that do NOT test migration execution
 * itself. Never use for migration-chain or journal tests. Builds a migrated template database
 * once per module registry, closes it before reading its bytes (so WAL is checkpointed into the
 * main `.db` file), and writes fresh bytes into a private temp directory per open so callers
 * keep real native `better-sqlite3` file storage without replaying migrations.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { closeDb, getDb, initDb, isDatabaseInitialized } from "../../db/index.js";

/** Options for opening an isolated native file-backed test database from the cached template. */
export interface OpenNativeTestDbOptions {
  /** Whether to enforce `PRAGMA foreign_keys = ON` on the opened connection. Defaults to `true`. */
  foreignKeys?: boolean;
}

/** Handle representing one isolated native file-backed test database and its owned temp dir. */
export interface NativeTestDbHandle {
  /** Path to the handle's private SQLite database file (`<tempDir>/orcy.db`). */
  dbFile: string;
  /** Path to the handle's owned temporary directory (removed by `close()`). */
  tempDir: string;
  /** Idempotently closes the database connection and removes only this handle's `tempDir`. */
  close(): Promise<void>;
}

let cachedTemplateBytes: Buffer | null = null;
let buildingPromise: Promise<Buffer> | null = null;
let activeHandleId = 0;
let nextHandleId = 1;
let opening = false;

function assertNoActiveConnection(): void {
  if (!opening && activeHandleId !== 0 && !isDatabaseInitialized()) {
    // External closeDb() tore down the prior connection without calling handle.close().
    activeHandleId = 0;
  }
  if (opening || activeHandleId !== 0 || isDatabaseInitialized()) {
    throw new Error(
      "Cannot call openNativeTestDb() while a database connection is already initialized; close the active handle first.",
    );
  }
}

async function buildTemplateBytes(): Promise<Buffer> {
  const tplDir = fs.mkdtempSync(path.join(os.tmpdir(), "orcy-native-tpl-"));
  const templateDbPath = path.join(tplDir, "template.db");
  let closed = false;
  try {
    await initDb(templateDbPath);

    const integrityRows = getDb().all(sql.raw("PRAGMA integrity_check")) as Array<
      Record<string, unknown>
    >;
    const integrityValue =
      integrityRows.length > 0 ? Object.values(integrityRows[0])[0] : undefined;
    if (integrityRows.length !== 1 || integrityValue !== "ok") {
      throw new Error(
        `Native template DB failed PRAGMA integrity_check: ${JSON.stringify(integrityRows)}`,
      );
    }

    const fkRows = getDb().all(sql.raw("PRAGMA foreign_key_check")) as Array<
      Record<string, unknown>
    >;
    if (fkRows.length > 0) {
      throw new Error(
        `Native template DB failed PRAGMA foreign_key_check: ${JSON.stringify(fkRows)}`,
      );
    }

    // Checkpoint and close BEFORE reading bytes so WAL pages are flushed into template.db.
    // closeDb() swallows close errors, so verify TRUNCATE checkpoint and absence of non-empty WAL.
    const checkpointRows = getDb().all(sql.raw("PRAGMA wal_checkpoint(TRUNCATE)")) as Array<
      Record<string, unknown>
    >;
    const firstCheckpointRow = checkpointRows[0];
    const checkpointBusy = Number(
      firstCheckpointRow?.["busy"] ??
        (firstCheckpointRow ? Object.values(firstCheckpointRow)[0] : undefined),
    );
    if (checkpointRows.length !== 1 || checkpointBusy !== 0) {
      throw new Error(
        `Native template DB failed PRAGMA wal_checkpoint(TRUNCATE): ${JSON.stringify(checkpointRows)}`,
      );
    }

    closeDb();
    const walPath = `${templateDbPath}-wal`;
    if (fs.existsSync(walPath) && fs.statSync(walPath).size > 0) {
      throw new Error(
        `Native template DB WAL was not checkpointed on close (${walPath} is non-empty); refusing to cache incomplete template.db`,
      );
    }
    closed = true;

    const bytes = fs.readFileSync(templateDbPath);
    cachedTemplateBytes = bytes;
    return bytes;
  } catch (err) {
    if (!closed) {
      try {
        closeDb();
      } catch {
        // Best-effort close so retries start without an open connection.
      }
    }
    cachedTemplateBytes = null;
    buildingPromise = null;
    throw err;
  } finally {
    fs.rmSync(tplDir, { recursive: true, force: true });
  }
}

async function getTemplateBytes(): Promise<Buffer> {
  if (cachedTemplateBytes) return cachedTemplateBytes;
  if (!buildingPromise) {
    buildingPromise = buildTemplateBytes();
  }
  return buildingPromise;
}

/**
 * Open an isolated native `better-sqlite3` file database copied from the lazily built,
 * module-memoized template DB. Safe under fake `Date` timers (`mkdtempSync` naming).
 */
export async function openNativeTestDb(
  options: OpenNativeTestDbOptions = {},
): Promise<NativeTestDbHandle> {
  assertNoActiveConnection();

  const templateBytes = await getTemplateBytes();
  assertNoActiveConnection();

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "orcy-native-test-"));
  const dbFile = path.join(tempDir, "orcy.db");
  const fkEnabled = options.foreignKeys !== false;
  const handleId = nextHandleId++;
  activeHandleId = handleId;
  opening = true;

  try {
    fs.writeFileSync(dbFile, templateBytes);
    await initDb(dbFile);

    getDb().run(sql.raw(`PRAGMA foreign_keys = ${fkEnabled ? "ON" : "OFF"}`));
    const fkRows = getDb().all(sql.raw("PRAGMA foreign_keys")) as Array<Record<string, unknown>>;
    const actualFk = fkRows.length > 0 ? Number(Object.values(fkRows[0])[0]) : NaN;
    const expectedFk = fkEnabled ? 1 : 0;
    if (actualFk !== expectedFk) {
      throw new Error(
        `Expected PRAGMA foreign_keys = ${expectedFk} after pin, got ${String(actualFk)}`,
      );
    }
  } catch (err) {
    if (activeHandleId === handleId) {
      activeHandleId = 0;
      try {
        closeDb();
      } catch {
        // Best-effort close on failed open.
      }
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw err;
  } finally {
    opening = false;
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      if (activeHandleId === handleId) {
        activeHandleId = 0;
        closeDb();
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  };

  return { dbFile, tempDir, close };
}
