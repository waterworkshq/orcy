import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import initSqlJs from "sql.js";
import { describe, expect, it, vi } from "vitest";
import type { InitTestDbOptions } from "../db/index.js";
import { missions, organizations, tasks, teamMembers, teams, columns, habitats } from "../db/schema/index.js";
import { createSqlJsTestSchema, TEST_SCHEMA_PATH_ENV } from "../db/sqlJsTestSchema.js";

const drizzleDir = join(import.meta.dirname, "../../drizzle");

type DbModule = typeof import("../db/index.js");

async function loadFreshDbModule(): Promise<DbModule> {
  vi.resetModules();
  return import("../db/index.js");
}

function readForeignKeys(db: ReturnType<DbModule["getDb"]>): number {
  const [row] = db.all<Record<string, unknown>>(sql.raw("PRAGMA foreign_keys"));
  return Number(Object.values(row)[0]);
}

function rawSqliteHandle(db: ReturnType<DbModule["getDb"]>): { db: unknown } {
  return (db as unknown as { session: { client: { db: unknown } } }).session.client;
}

function assertFkBehavior(db: ReturnType<DbModule["getDb"]>, expectedOn: boolean, tag: string): void {
  expect(readForeignKeys(db)).toBe(expectedOn ? 1 : 0);

  const now = "2026-01-01T00:00:00.000Z";
  const orgId = `org-${tag}`;
  const teamId = `team-${tag}`;
  const habId = `hab-${tag}`;
  const colId = `col-${tag}`;
  const missionId = `mis-${tag}`;
  const taskId = `task-${tag}`;

  db.insert(organizations).values({ id: orgId, name: "Org", slug: orgId, createdAt: now }).run();
  db.insert(teams).values({ id: teamId, organizationId: orgId, name: "Team", slug: teamId, createdAt: now }).run();

  const insertDanglingMember = () =>
    db.insert(teamMembers).values({
      id: `mem-${tag}`,
      teamId,
      userId: `missing-user-${tag}`,
      role: "member",
      joinedAt: now,
    }).run();

  if (expectedOn) {
    expect(insertDanglingMember).toThrow(/FOREIGN KEY constraint failed/i);
  } else {
    expect(insertDanglingMember).not.toThrow();
  }

  db.insert(habitats).values({ id: habId, name: `Hab ${tag}`, createdAt: now, updatedAt: now }).run();
  db.insert(columns).values({ id: colId, habitatId: habId, name: "Todo", order: 0 }).run();
  db.insert(missions).values({ id: missionId, habitatId: habId, columnId: colId, title: "M", createdBy: "test", createdAt: now, updatedAt: now }).run();
  db.insert(tasks).values({ id: taskId, missionId, title: "T", status: "pending", priority: "medium", labels: [], createdBy: "test", createdAt: now, updatedAt: now }).run();

  db.delete(missions).where(eq(missions.id, missionId)).run();
  const remaining = db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).all();
  expect(remaining).toHaveLength(expectedOn ? 0 : 1);
}

describe("initTestDb PRAGMA foreign_keys parity", () => {
  it.each<{
    label: string;
    calls: Array<{ options?: InitTestDbOptions; expectedOn: boolean; closeBefore: boolean }>;
  }>([
    {
      label: "default ON across cold, restore after closeDb, and restore without closeDb",
      calls: [
        { expectedOn: true, closeBefore: false },
        { expectedOn: true, closeBefore: true },
        { expectedOn: true, closeBefore: false },
      ],
    },
    {
      label: "explicit true across cold, restore after closeDb, and restore without closeDb",
      calls: [
        { options: { foreignKeys: true }, expectedOn: true, closeBefore: false },
        { options: { foreignKeys: true }, expectedOn: true, closeBefore: true },
        { options: { foreignKeys: true }, expectedOn: true, closeBefore: false },
      ],
    },
    {
      label: "explicit false across cold, restore after closeDb, and restore without closeDb",
      calls: [
        { options: { foreignKeys: false }, expectedOn: false, closeBefore: false },
        { options: { foreignKeys: false }, expectedOn: false, closeBefore: true },
        { options: { foreignKeys: false }, expectedOn: false, closeBefore: false },
      ],
    },
    {
      label: "switching false -> true -> default -> false honors every call's option",
      calls: [
        { options: { foreignKeys: false }, expectedOn: false, closeBefore: false },
        { options: { foreignKeys: true }, expectedOn: true, closeBefore: true },
        { expectedOn: true, closeBefore: false },
        { options: { foreignKeys: false }, expectedOn: false, closeBefore: true },
      ],
    },
  ])("$label", async ({ calls }) => {
    const dbMod = await loadFreshDbModule();
    try {
      let prevHandle: { db: unknown } | null = null;
      for (let i = 0; i < calls.length; i += 1) {
        const step = calls[i]!;
        if (step.closeBefore) {
          dbMod.closeDb();
          expect(prevHandle?.db).toBeNull();
        }
        await dbMod.initTestDb(step.options);
        if (prevHandle && !step.closeBefore) {
          // Repeated initTestDb() without closeDb() must close the replaced sql.js handle.
          expect(prevHandle.db).toBeNull();
        }
        const db = dbMod.getDb();
        prevHandle = rawSqliteHandle(db);
        expect(prevHandle.db).not.toBeNull();
        assertFkBehavior(db, step.expectedOn, `c${i}`);
      }
    } finally {
      dbMod.closeDb();
    }
  });

  it("matches default ON and explicit OFF parity on the ORCY_TEST_SQLJS_SCHEMA cold path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orcy-inittestdb-fk-"));
    try {
      const schemaPath = join(dir, "schema.sqlite");
      const built = createSqlJsTestSchema(await initSqlJs(), drizzleDir);
      try {
        writeFileSync(schemaPath, built.export());
      } finally {
        built.close();
      }
      vi.stubEnv(TEST_SCHEMA_PATH_ENV, schemaPath);

      const defaultMod = await loadFreshDbModule();
      try {
        await defaultMod.initTestDb();
        assertFkBehavior(defaultMod.getDb(), true, "env-default-cold");
        defaultMod.closeDb();
        await defaultMod.initTestDb();
        assertFkBehavior(defaultMod.getDb(), true, "env-default-warm");
      } finally {
        defaultMod.closeDb();
      }

      const offMod = await loadFreshDbModule();
      try {
        await offMod.initTestDb({ foreignKeys: false });
        assertFkBehavior(offMod.getDb(), false, "env-off-cold");
        offMod.closeDb();
        await offMod.initTestDb({ foreignKeys: false });
        assertFkBehavior(offMod.getDb(), false, "env-off-warm");
      } finally {
        offMod.closeDb();
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serializes overlapping cold calls without cross-closing mid-seed and honors the second caller's foreignKeys mode", async () => {
    vi.resetModules();
    const bcrypt = (await import("bcryptjs")).default;
    const origHash = bcrypt.hash.bind(bcrypt);
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let releaseResolve!: () => void;
    const release = new Promise<void>((resolve) => { releaseResolve = resolve; });

    const hashSpy = vi.spyOn(bcrypt, "hash").mockImplementationOnce(async (data, salt) => {
      enteredResolve();
      await release;
      return origHash(String(data), salt);
    });

    const dbMod = await import("../db/index.js");
    try {
      const first = dbMod.initTestDb({ foreignKeys: false });
      await entered;
      const firstHandle = rawSqliteHandle(dbMod.getDb());
      expect(firstHandle.db).not.toBeNull();

      const second = dbMod.initTestDb({ foreignKeys: true });
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      // The waiting caller must not close the first caller's live handle while seedDefaultUser is suspended.
      expect(firstHandle.db).not.toBeNull();

      releaseResolve();
      const [dbFirst, dbSecond] = await Promise.all([first, second]);
      expect(hashSpy).toHaveBeenCalledTimes(1);
      // Singleton replacement closes the first handle cleanly once the second caller restores `_snapshot`.
      expect(rawSqliteHandle(dbFirst as unknown as ReturnType<DbModule["getDb"]>).db).toBeNull();
      expect(dbSecond).toBe(dbMod.getDb());
      expect(rawSqliteHandle(dbMod.getDb()).db).not.toBeNull();
      assertFkBehavior(dbMod.getDb(), true, "overlap-second");
    } finally {
      releaseResolve();
      hashSpy.mockRestore();
      dbMod.closeDb();
    }
  });

  it("clears the in-flight cold-build promise and closes only its own handle when seeding fails, allowing retry", async () => {
    vi.resetModules();
    const bcrypt = (await import("bcryptjs")).default;
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let rejectSeed!: (err: Error) => void;
    const gate = new Promise<string>((_resolve, reject) => { rejectSeed = reject; });

    const hashSpy = vi.spyOn(bcrypt, "hash").mockImplementationOnce(async () => {
      enteredResolve();
      return gate;
    });

    const dbMod = await import("../db/index.js");
    try {
      const first = dbMod.initTestDb({ foreignKeys: false });
      await entered;
      const firstHandle = rawSqliteHandle(dbMod.getDb());
      expect(firstHandle.db).not.toBeNull();

      const second = dbMod.initTestDb({ foreignKeys: true });
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      expect(firstHandle.db).not.toBeNull();

      rejectSeed(new Error("seed-boom"));
      await expect(first).rejects.toThrow("seed-boom");
      expect(firstHandle.db).toBeNull();

      const dbSecond = await second;
      expect(hashSpy).toHaveBeenCalledTimes(2);
      expect(dbSecond).toBe(dbMod.getDb());
      assertFkBehavior(dbMod.getDb(), true, "retry-after-fail");
    } finally {
      hashSpy.mockRestore();
      dbMod.closeDb();
    }
  });
});
