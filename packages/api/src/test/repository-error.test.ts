import { describe, it, expect } from "vitest";
import Fastify from "fastify";
import {
  RepositoryError,
  repositoryCreateError,
  repositoryUpdateError,
  repositoryDeleteError,
  repositoryUpsertError,
  repositoryReadError,
  repositoryNotFoundError,
  repositoryTransactionError,
  assertFound,
} from "../errors/repository.js";
import { isAppError } from "../errors.js";
import { registerErrorHandler } from "../errors/plugin.js";
import { captureServerLog } from "./helpers/serverLog.js";

describe("RepositoryError", () => {
  it("extends AppError", () => {
    const err = new RepositoryError("agent", "create", "Failed to create agent");
    expect(isAppError(err)).toBe(true);
  });

  it("has statusCode 500 by default", () => {
    const err = new RepositoryError("agent", "create", "Failed to create agent");
    expect(err.statusCode).toBe(500);
  });

  it("has code REPOSITORY_ERROR", () => {
    const err = new RepositoryError("agent", "create", "Failed to create agent");
    expect(err.code).toBe("REPOSITORY_ERROR");
  });

  it("exposes entity, operation, and entityId", () => {
    const cause = new Error("UNIQUE constraint failed");
    const err = new RepositoryError("agent", "update", "msg", cause, "agent-123");
    expect(err.entity).toBe("agent");
    expect(err.operation).toBe("update");
    expect(err.entityId).toBe("agent-123");
    expect(err.cause).toBe(cause);
  });

  it("keeps entity context in details and the cause text out of it", () => {
    const err = new RepositoryError("task", "delete", "msg", new Error("boom"), "task-456");
    expect(err.details).toEqual({ entity: "task", operation: "delete", entityId: "task-456" });
    expect(err.details).not.toHaveProperty("causeMessage");
  });

  it("sets name to RepositoryError", () => {
    const err = new RepositoryError("agent", "create", "msg");
    expect(err.name).toBe("RepositoryError");
  });

  it("includes causeCode in details when cause is a SqliteError", () => {
    const sqliteErr = new Error("UNIQUE constraint failed") as Error & {
      code: string;
      name: string;
    };
    sqliteErr.name = "SqliteError";
    sqliteErr.code = "SQLITE_CONSTRAINT_UNIQUE";
    const err = new RepositoryError("agent", "create", "msg", sqliteErr, "agent-1");
    expect((err.details as Record<string, unknown>).causeCode).toBe("SQLITE_CONSTRAINT_UNIQUE");
  });

  it("leaves causeCode undefined when cause is not a SqliteError", () => {
    const plainErr = new Error("boom");
    const err = new RepositoryError("agent", "create", "msg", plainErr, "agent-1");
    expect((err.details as Record<string, unknown>).causeCode).toBeUndefined();
  });
});

describe("error handler — storage text stays off the wire", () => {
  // Raw storage text as SQLite or the file system words it: a table name, SQL and a path.
  const MARKER =
    "MARKER no such table: secrets (SELECT secret FROM secrets) /srv/orcy/data/orcy.db";
  const sqlite = (code: string) =>
    Object.assign(new Error(MARKER), { name: "SqliteError", code });
  const cases = [
    {
      name: "a RepositoryError with a SQLite cause",
      fault: () => {
        throw repositoryCreateError("widget", sqlite("SQLITE_ERROR"), "w-1");
      },
      status: 500,
      body: {
        error: "Failed to create widget",
        code: "REPOSITORY_ERROR",
        details: { entity: "widget", operation: "create", entityId: "w-1", causeCode: "SQLITE_ERROR" },
      },
    },
    {
      name: "a RepositoryError with a plain cause",
      fault: () => {
        throw repositoryUpdateError("widget", new Error(MARKER));
      },
      status: 500,
      body: {
        error: "Failed to update widget",
        code: "REPOSITORY_ERROR",
        details: { entity: "widget", operation: "update" },
      },
    },
    // Preservation: the two branches that never carried storage text keep their fixed messages.
    {
      name: "a raw SQLite error",
      fault: () => {
        throw sqlite("SQLITE_BUSY");
      },
      status: 503,
      body: {
        error: "Database is busy, please retry",
        code: "SERVICE_UNAVAILABLE",
        details: { sqliteCode: "SQLITE_BUSY" },
      },
    },
    {
      name: "an unhandled error",
      fault: () => {
        throw new Error(MARKER);
      },
      status: 500,
      body: { error: "Internal server error", code: "INTERNAL_ERROR" },
    },
  ];
  it.each(cases)(
    "$name answers $status without the storage text and logs the cause",
    async ({ fault, status, body }) => {
      const serverLog = captureServerLog();
      const app = Fastify({ logger: serverLog.logger });
      await registerErrorHandler(app);
      app.get("/fault", async () => {
        fault();
      });
      await app.ready();

      const res = await app.inject({ method: "GET", url: "/fault" });
      expect(res.statusCode).toBe(status);
      expect(res.json()).toEqual(body);
      expect(res.body).not.toContain(MARKER);
      expect(serverLog.text()).toContain(MARKER);
      await app.close();
    },
  );
});

describe("factory functions", () => {
  it("repositoryCreateError produces a create-type error", () => {
    const cause = new Error("FK violation");
    const err = repositoryCreateError("habitat", cause, "hab-1");
    expect(err.entity).toBe("habitat");
    expect(err.operation).toBe("create");
    expect(err.message).toBe("Failed to create habitat");
    expect(err.entityId).toBe("hab-1");
    expect(err.cause).toBe(cause);
  });

  it("repositoryUpdateError produces an update-type error", () => {
    const err = repositoryUpdateError("task", undefined, "task-1");
    expect(err.operation).toBe("update");
    expect(err.message).toBe("Failed to update task");
  });

  it("repositoryDeleteError produces a delete-type error", () => {
    const err = repositoryDeleteError("agent", undefined, "agent-1");
    expect(err.operation).toBe("delete");
    expect(err.message).toBe("Failed to delete agent");
  });

  it("repositoryUpsertError produces an upsert-type error", () => {
    const err = repositoryUpsertError("pulse", undefined, "pulse-1");
    expect(err.operation).toBe("upsert");
    expect(err.message).toBe("Failed to upsert pulse");
  });

  it("repositoryReadError produces a read-type error", () => {
    const err = repositoryReadError("board", undefined, "board-1");
    expect(err.operation).toBe("read");
    expect(err.message).toBe("Failed to read board");
  });

  it("repositoryNotFoundError produces a not-found error with read operation", () => {
    const err = repositoryNotFoundError("comment", "comment-1");
    expect(err.operation).toBe("read");
    expect(err.message).toBe("comment not found: comment-1");
    expect(err.entityId).toBe("comment-1");
    expect(err.cause).toBeUndefined();
  });

  it("repositoryTransactionError produces a transaction-type error", () => {
    const cause = new Error("SQLITE_BUSY");
    const err = repositoryTransactionError("feature", cause, "feat-1");
    expect(err.operation).toBe("transaction");
    expect(err.message).toBe("Transaction failed for feature");
    expect(err.cause).toBe(cause);
  });

  it("all factories work without optional cause/entityId", () => {
    expect(repositoryCreateError("a").entity).toBe("a");
    expect(repositoryUpdateError("b").entityId).toBeUndefined();
    expect(repositoryDeleteError("c").cause).toBeUndefined();
  });
});

describe("assertFound", () => {
  it("returns the value when present", () => {
    const obj = { id: "x" };
    expect(assertFound(obj, "entity", "x")).toBe(obj);
  });

  it("throws repositoryNotFoundError when value is null", () => {
    try {
      assertFound(null, "agent", "agent-1");
      expect.fail("should have thrown");
    } catch (err) {
      expect(isAppError(err)).toBe(true);
      expect((err as Error & { code: string }).code).toBe("REPOSITORY_ERROR");
      expect((err as Error & { message: string }).message).toBe("agent not found: agent-1");
    }
  });

  it("throws repositoryNotFoundError when value is undefined", () => {
    try {
      assertFound(undefined, "board", "board-1");
      expect.fail("should have thrown");
    } catch (err) {
      expect((err as Error & { message: string }).message).toBe("board not found: board-1");
    }
  });
});
