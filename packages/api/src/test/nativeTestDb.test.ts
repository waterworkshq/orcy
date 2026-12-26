/**
 * Unit self-tests for the native file-backed template DB helper (`helpers/nativeTestDb.ts`).
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { eq, sql } from "drizzle-orm";
import { getDb, getWorkspaceRoot, isDatabaseInitialized } from "../db/index.js";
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

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

describe("nativeTestDb helper", () => {
  it("isolates sequential opens with intact copies and warm opens under 20 ms median", async () => {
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

    // Warm-open cycles after template build and one warm open above.
    const samplesMs: number[] = [];
    for (let i = 0; i < 5; i++) {
      let handle: NativeTestDbHandle | undefined;
      const start = performance.now();
      try {
        handle = await openNativeTestDb({ foreignKeys: true });
        await handle.close();
        samplesMs.push(performance.now() - start);
      } finally {
        await handle?.close();
      }
    }
    expect(median(samplesMs)).toBeLessThan(20);
  });

  it("owns only its temp directory and supports idempotent double close", async () => {
    const siblingDir = fs.mkdtempSync(path.join(os.tmpdir(), "orcy-native-sibling-"));
    let handle1: NativeTestDbHandle | undefined;
    let handle2: NativeTestDbHandle | undefined;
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
    } finally {
      await handle1?.close();
      await handle2?.close();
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
