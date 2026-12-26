/**
 * Unit self-tests for the native file-backed template DB helper (`helpers/nativeTestDb.ts`).
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { closeDb, getDb, getWorkspaceRoot, isDatabaseInitialized } from "../db/index.js";
import { habitats } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import { openNativeTestDb, type NativeTestDbHandle } from "./helpers/nativeTestDb.js";

function readPragmaScalar(pragma: string): unknown {
  const rows = getDb().all(sql.raw(`PRAGMA ${pragma}`)) as Array<Record<string, unknown>>;
  return rows.length > 0 ? Object.values(rows[0])[0] : undefined;
}

function readJournalCount(): number {
  const journalPath = path.join(
    getWorkspaceRoot(),
    "packages",
    "api",
    "drizzle",
    "meta",
    "_journal.json",
  );
  const journal = JSON.parse(fs.readFileSync(journalPath, "utf-8")) as {
    entries: unknown[];
  };
  return journal.entries.length;
}

function readAppliedMigrationCount(): number {
  const rows = getDb().all(sql.raw("SELECT COUNT(*) AS n FROM __drizzle_migrations")) as Array<
    Record<string, unknown>
  >;
  return Number(Object.values(rows[0])[0]);
}

describe("nativeTestDb helper", () => {
  it("isolates sequential opens with intact copies", async () => {
    let sentinelId = "";
    let handleA: NativeTestDbHandle | undefined;
    try {
      handleA = await openNativeTestDb({ foreignKeys: true });
      sentinelId = habitatRepo.createHabitat({ name: "native-template-isolation-sentinel" }).id;
      const presentInA = getDb().select().from(habitats).where(eq(habitats.id, sentinelId)).all();
      expect(presentInA).toHaveLength(1);
    } finally {
      await handleA?.close();
    }

    let handleB: NativeTestDbHandle | undefined;
    try {
      handleB = await openNativeTestDb({ foreignKeys: true });
      const presentInB = getDb().select().from(habitats).where(eq(habitats.id, sentinelId)).all();
      expect(presentInB).toHaveLength(0);
      expect(readPragmaScalar("integrity_check")).toBe("ok");
    } finally {
      await handleB?.close();
    }
  });

  it("owns only its temp directory and supports idempotent double close", async () => {
    const siblingDir = fs.mkdtempSync(path.join(os.tmpdir(), "orcy-native-sibling-"));
    let handle1: NativeTestDbHandle | undefined;
    let handle2: NativeTestDbHandle | undefined;
    let handle3: NativeTestDbHandle | undefined;
    let handle4: NativeTestDbHandle | undefined;
    try {
      handle1 = await openNativeTestDb({ foreignKeys: true });
      const dir1 = handle1.tempDir;
      const file1 = handle1.dbFile;
      expect(fs.existsSync(dir1)).toBe(true);
      expect(isDatabaseInitialized()).toBe(true);
      await expect(openNativeTestDb({ foreignKeys: true })).rejects.toThrow(/already initialized/i);
      expect(isDatabaseInitialized()).toBe(true);

      await handle1.close();
      await handle1.close();

      expect(fs.existsSync(dir1)).toBe(false);
      expect(fs.existsSync(`${file1}-wal`)).toBe(false);
      expect(fs.existsSync(`${file1}-shm`)).toBe(false);
      expect(isDatabaseInitialized()).toBe(false);
      expect(fs.existsSync(siblingDir)).toBe(true);

      handle2 = await openNativeTestDb({ foreignKeys: true });
      const dir2 = handle2.tempDir;
      expect(dir2).not.toBe(dir1);
      await handle2.close();

      expect(fs.existsSync(dir2)).toBe(false);
      expect(isDatabaseInitialized()).toBe(false);
      expect(fs.existsSync(siblingDir)).toBe(true);

      // External closeDb() clears the live connection; reopening must recover and stale close() must not kill handle4.
      handle3 = await openNativeTestDb({ foreignKeys: true });
      const dir3 = handle3.tempDir;
      closeDb();
      expect(isDatabaseInitialized()).toBe(false);
      handle4 = await openNativeTestDb({ foreignKeys: true });
      await handle3.close();
      expect(fs.existsSync(dir3)).toBe(false);
      expect(isDatabaseInitialized()).toBe(true);
      await handle4.close();
      expect(isDatabaseInitialized()).toBe(false);
    } finally {
      await handle1?.close();
      await handle2?.close();
      await handle3?.close();
      await handle4?.close();
      fs.rmSync(siblingDir, { recursive: true, force: true });
    }
  });

  it("pins PRAGMA foreign_keys explicitly and preserves the full applied migration journal", async () => {
    const expectedMigrations = readJournalCount();

    let fkOnHandle: NativeTestDbHandle | undefined;
    try {
      fkOnHandle = await openNativeTestDb({ foreignKeys: true });
      expect(Number(readPragmaScalar("foreign_keys"))).toBe(1);
      expect(readAppliedMigrationCount()).toBe(expectedMigrations);
    } finally {
      await fkOnHandle?.close();
    }

    let fkDefaultHandle: NativeTestDbHandle | undefined;
    try {
      fkDefaultHandle = await openNativeTestDb();
      expect(Number(readPragmaScalar("foreign_keys"))).toBe(1);
      expect(readAppliedMigrationCount()).toBe(expectedMigrations);
    } finally {
      await fkDefaultHandle?.close();
    }

    let fkOffHandle: NativeTestDbHandle | undefined;
    try {
      fkOffHandle = await openNativeTestDb({ foreignKeys: false });
      expect(Number(readPragmaScalar("foreign_keys"))).toBe(0);
      expect(readAppliedMigrationCount()).toBe(expectedMigrations);
    } finally {
      await fkOffHandle?.close();
    }
  });
});
