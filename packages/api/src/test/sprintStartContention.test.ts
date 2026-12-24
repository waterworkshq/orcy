import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import jwt from "jsonwebtoken";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { initDb, closeDb, getDb } from "../db/index.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as sprintRepo from "../repositories/sprint.js";
import * as sprintService from "../services/sprintService.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import { sprintRoutes } from "../routes/sprints.js";
import { registerErrorHandler } from "../errors/plugin.js";
import { RepositoryError } from "../errors/repository.js";
import { logger } from "../lib/logger.js";

const secret = "dev-secret-change-in-production";
const BUSY_MESSAGE =
  "Sprint start temporarily unavailable due to database contention; retry shortly";

let dir: string;
let dbFilePath: string;
let app: FastifyInstance;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "orcy-371-"));
  dbFilePath = join(dir, "orcy.db");
  await initDb(dbFilePath);
  setJwtSecret(secret);
  app = Fastify({ logger: false });
  await registerErrorHandler(app);
  await app.register(sprintRoutes, { prefix: "/api" });
  await app.ready();
});

afterEach(async () => {
  vi.restoreAllMocks();
  try {
    await app.close();
  } catch {
    // app may not have finished booting in a failed test
  }
  try {
    closeDb();
  } catch {
    // db may already be closed by a failing test
  }
  rmSync(dir, { recursive: true, force: true });
});

function authHeaders(): Record<string, string> {
  const token = jwt.sign(
    { sub: "user-1", username: "user-1", role: "admin" },
    secret,
    { issuer: "orcy" },
  );
  return { authorization: `Bearer ${token}` };
}

function createSprintForHabitat(habitatId: string, name: string, startDate: string, endDate: string) {
  return sprintService.createSprint(habitatId, { name, startDate, endDate }, "user-1");
}

function countStartedEvents(habitatId: string): { count: () => number; unsubscribe: () => void } {
  let started = 0;
  const unsubscribe = sseBroadcaster.subscribe(habitatId, (event) => {
    if (event.type === "sprint.started") started++;
  });
  return { count: () => started, unsubscribe };
}

function publishStarted(
  publishSpy: ReturnType<typeof vi.spyOn>,
): boolean {
  return publishSpy.mock.calls.some(
    (call: unknown[]) => (call[1] as { type?: string } | undefined)?.type === "sprint.started",
  );
}

function captureThrow(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected function to throw");
}

describe("served Sprint start writer contention", () => {
  it("returns a retryable 503 refusal under an independent held writer lock and starts once it clears", async () => {
    const habitat = habitatRepo.createHabitat({ name: "Contended" });
    const sprint = createSprintForHabitat(habitat.id, "Contended Sprint", "2026-01-01", "2026-01-14");
    const journal = (getDb().all(sql`PRAGMA journal_mode`) as Array<{ journal_mode: string }>)[0]!;
    expect(journal.journal_mode.toLowerCase()).toBe("wal");

    const events = countStartedEvents(habitat.id);
    const startSpy = vi.spyOn(sprintRepo, "start");
    const lock = new Database(dbFilePath);
    try {
      lock.exec("BEGIN IMMEDIATE");
      getDb().run(sql`PRAGMA busy_timeout = 25`);

      const refused = await app.inject({
        method: "POST",
        url: `/api/sprints/${sprint.id}/start`,
        headers: authHeaders(),
      });
      expect(refused.statusCode).toBe(503);
      expect(refused.json().code).toBe("SERVICE_UNAVAILABLE");
      expect(refused.headers["retry-after"]).toBe("1");
      expect(refused.json().error).toBe(BUSY_MESSAGE);
      expect(startSpy).toHaveBeenCalledTimes(1);

      lock.exec("COMMIT");
      getDb().run(sql`PRAGMA busy_timeout = 5000`);
      expect(sprintRepo.getById(sprint.id)?.status).toBe("planning");
      expect(events.count()).toBe(0);

      const retried = await app.inject({
        method: "POST",
        url: `/api/sprints/${sprint.id}/start`,
        headers: authHeaders(),
      });
      expect(retried.statusCode).toBe(200);
      expect(retried.json().sprint.status).toBe("active");
      expect(sprintRepo.getById(sprint.id)?.status).toBe("active");
      expect(events.count()).toBe(1);
    } finally {
      events.unsubscribe();
      if (lock.inTransaction) lock.exec("ROLLBACK");
      lock.close();
      getDb().run(sql`PRAGMA busy_timeout = 5000`);
    }
  });
});

describe("served Sprint start controls (uncontended)", () => {
  it("starts normally, refuses a real active-Sprint conflict without a retry hint, and keeps domain error mappings", async () => {
    const habitat = habitatRepo.createHabitat({ name: "Controls" });
    const one = createSprintForHabitat(habitat.id, "One", "2026-01-01", "2026-01-14");
    const two = createSprintForHabitat(habitat.id, "Two", "2026-01-15", "2026-01-28");
    const events = countStartedEvents(habitat.id);
    const startSpy = vi.spyOn(sprintRepo, "start");
    try {
      const first = await app.inject({
        method: "POST",
        url: `/api/sprints/${one.id}/start`,
        headers: authHeaders(),
      });
      expect(first.statusCode).toBe(200);
      expect(first.json().sprint.status).toBe("active");
      expect(events.count()).toBe(1);

      startSpy.mockClear();
      const conflict = await app.inject({
        method: "POST",
        url: `/api/sprints/${two.id}/start`,
        headers: authHeaders(),
      });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().code).toBe("CONFLICT");
      expect(conflict.json().error).toBe("Habitat already has an active sprint");
      expect(conflict.headers["retry-after"]).toBeUndefined();
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(events.count()).toBe(1);
      expect(sprintRepo.getById(two.id)?.status).toBe("planning");
      const activeRows = getDb().all(
        sql`SELECT id FROM sprints WHERE habitat_id = ${habitat.id} AND status = 'active'`,
      ) as Array<{ id: string }>;
      expect(activeRows).toEqual([{ id: one.id }]);

      const notPlanning = await app.inject({
        method: "POST",
        url: `/api/sprints/${one.id}/start`,
        headers: authHeaders(),
      });
      expect(notPlanning.statusCode).toBe(400);
      expect(notPlanning.json().code).toBe("VALIDATION_ERROR");
      expect(notPlanning.json().error).toBe("Sprint is not in planning status");
      expect(notPlanning.headers["retry-after"]).toBeUndefined();

      const notFound = await app.inject({
        method: "POST",
        url: `/api/sprints/does-not-exist/start`,
        headers: authHeaders(),
      });
      expect(notFound.statusCode).toBe(404);
      expect(notFound.json().code).toBe("NOT_FOUND");
      expect(notFound.json().error).toBe("Sprint not found");
      expect(notFound.headers["retry-after"]).toBeUndefined();
    } finally {
      events.unsubscribe();
    }
  });
});

describe("Sprint start non-contention error mapping", () => {
  it("keeps SQLITE_LOCKED on the RepositoryError 500 mapping with no start event", () => {
    const locked = Object.assign(new Error("database table is locked"), {
      name: "SqliteError",
      code: "SQLITE_LOCKED",
    });
    const txSpy = vi.spyOn(getDb(), "transaction");
    txSpy.mockImplementationOnce((() => {
      throw locked;
    }) as never);
    expect(() => sprintRepo.start("sprint-1")).toThrow(RepositoryError);

    txSpy.mockImplementationOnce((() => {
      throw locked;
    }) as never);
    const publishSpy = vi.spyOn(sseBroadcaster, "publish");
    const thrown = captureThrow(() => sprintService.startSprint("sprint-1"));
    expect(thrown).toBeInstanceOf(RepositoryError);
    const repoErr = thrown as RepositoryError;
    expect(repoErr.statusCode).toBe(500);
    expect(repoErr.code).toBe("REPOSITORY_ERROR");
    expect(repoErr.retryAfterMs).toBeUndefined();
    expect(publishStarted(publishSpy)).toBe(false);
  });

  it("keeps generic and constraint failures on the RepositoryError 500 mapping, never 503", () => {
    const txSpy = vi.spyOn(getDb(), "transaction");
    const failures = [
      new Error("disk io failure"),
      Object.assign(new Error("UNIQUE constraint failed: sprints.id"), {
        name: "SqliteError",
        code: "SQLITE_CONSTRAINT_UNIQUE",
      }),
    ];
    for (const failure of failures) {
      txSpy.mockImplementationOnce((() => {
        throw failure;
      }) as never);
      const thrown = captureThrow(() => sprintService.startSprint("sprint-1"));
      expect(thrown).toBeInstanceOf(RepositoryError);
      const repoErr = thrown as RepositoryError;
      expect(repoErr.statusCode).toBe(500);
      expect(repoErr.code).toBe("REPOSITORY_ERROR");
      expect(repoErr.retryAfterMs).toBeUndefined();
    }
  });
});

describe("Sprint start writer-contention classification", () => {
  it("recognizes a drizzle-wrapped SQLITE_BUSY cause as busy and maps it to a retryable 503 without a start event", () => {
    const inner = Object.assign(new Error("database is locked"), {
      name: "SqliteError",
      code: "SQLITE_BUSY",
    });
    const wrapped = new Error("Failed query: update sprints set status = 'active'", {
      cause: inner,
    });
    const txSpy = vi.spyOn(getDb(), "transaction");
    const warnSpy = vi.spyOn(logger, "warn");
    txSpy.mockImplementationOnce((() => {
      throw wrapped;
    }) as never);
    expect(sprintRepo.start("sprint-1")).toEqual({ outcome: "busy" });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ err: wrapped, sprintId: "sprint-1" }),
      "Sprint start aborted by SQLite writer contention; returning retryable busy",
    );

    txSpy.mockImplementationOnce((() => {
      throw wrapped;
    }) as never);
    const publishSpy = vi.spyOn(sseBroadcaster, "publish");
    const thrown = captureThrow(() => sprintService.startSprint("sprint-1"));
    const busyErr = thrown as { statusCode?: number; code?: string; retryAfterMs?: number; message?: string };
    expect(busyErr.statusCode).toBe(503);
    expect(busyErr.code).toBe("SERVICE_UNAVAILABLE");
    expect(busyErr.retryAfterMs).toBe(500);
    expect(busyErr.message).toBe(BUSY_MESSAGE);
    expect(publishStarted(publishSpy)).toBe(false);
  });

  it("recognizes SQLITE_BUSY_RECOVERY at cause depth two as busy and maps it to a retryable 503", () => {
    const inner = Object.assign(new Error("database is locked"), {
      name: "SqliteError",
      code: "SQLITE_BUSY_RECOVERY",
    });
    const mid = new Error("sqlite session wrapper", { cause: inner });
    const outer = new Error("drizzle transaction wrapper", { cause: mid });
    const txSpy = vi.spyOn(getDb(), "transaction");
    txSpy.mockImplementationOnce((() => {
      throw outer;
    }) as never);
    expect(sprintRepo.start("sprint-1")).toEqual({ outcome: "busy" });

    txSpy.mockImplementationOnce((() => {
      throw outer;
    }) as never);
    const publishSpy = vi.spyOn(sseBroadcaster, "publish");
    const thrown = captureThrow(() => sprintService.startSprint("sprint-1"));
    const busyErr = thrown as { statusCode?: number; code?: string; retryAfterMs?: number };
    expect(busyErr.statusCode).toBe(503);
    expect(busyErr.code).toBe("SERVICE_UNAVAILABLE");
    expect(busyErr.retryAfterMs).toBe(500);
    expect(publishStarted(publishSpy)).toBe(false);
  });
});
