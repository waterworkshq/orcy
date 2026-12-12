import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeAgent } from "./factories/agent.js";
import { makeTask } from "./factories/task.js";
import { makeHabitat } from "./factories/habitat.js";
import { mockRequest, mockReply } from "./factories/mockRequest.js";

vi.mock("../lib/logger.js", () => ({
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock("../db/index.js", () => ({
  getDb: vi.fn(),
  initDb: vi.fn(),
  closeDb: vi.fn(),
}));

vi.mock("../repositories/agent.js", () => ({
  heartbeat: vi.fn(),
  getAgentById: vi.fn(),
  listAgents: vi.fn().mockReturnValue([]),
  createAgent: vi.fn(),
  updateAgent: vi.fn(),
  deleteAgent: vi.fn(),
  getAgentByApiKey: vi.fn(),
  getStaleAgents: vi.fn().mockReturnValue([]),
  setAgentOffline: vi.fn(),
}));

vi.mock("../repositories/task.js", () => ({
  getTaskById: vi.fn(),
  getHabitatIdForTask: vi.fn(),
  releaseTask: vi.fn(),
}));

vi.mock("../repositories/habitat.js", () => ({
  getHabitatById: vi.fn().mockReturnValue(null),
  createHabitat: vi.fn(),
  updateHabitat: vi.fn(),
  deleteHabitat: vi.fn(),
  listHabitats: vi.fn().mockReturnValue([]),
}));

vi.mock("../services/timeTrackingService.js", () => ({
  recordWork: vi.fn(),
}));

vi.mock("../services/auditQueryService.js", () => ({
  queryAuditEvents: vi.fn(() => ({
    events: [
      {
        id: "task_event:evt-1",
        habitatId: "habitat-1",
        occurredAt: new Date().toISOString(),
        entity: { type: "task", id: "task-1" },
        action: "claimed",
        actor: { type: "agent", id: "agent-1" },
        source: "unknown",
        provenance: {},
        linkedEntities: [],
        summary: "Task claimed",
        metadata: {},
        completeness: { status: "legacy_partial", caveats: [] },
      },
    ],
    warnings: [],
    completenessSummary: {
      totalEvents: 1,
      byStatus: { complete: 0, legacy_partial: 1, source_unavailable: 0 },
      caveats: [],
    },
  })),
  summarizeAuditCompleteness: vi.fn(() => ({
    totalEvents: 2,
    byStatus: { complete: 0, legacy_partial: 2, source_unavailable: 0 },
    caveats: [],
  })),
}));

vi.mock("../sse/broadcaster.js", () => ({
  sseBroadcaster: {
    publish: vi.fn(),
  },
}));

vi.mock("../plugins/pluginManager.js", () => ({
  emitAgentRegistered: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("child_process", () => ({
  execFileSync: vi.fn(),
}));

vi.mock("fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("fs")>(),
  existsSync: vi.fn().mockReturnValue(false),
  rmSync: vi.fn(),
  mkdirSync: vi.fn(),
  openSync: vi.fn(),
  fstatSync: vi.fn(),
  closeSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

import { logger } from "../lib/logger.js";
import { getDb } from "../db/index.js";
import { heartbeat } from "../services/agentService.js";
import { recordWork } from "../services/timeTrackingService.js";
import * as agentRepo from "../repositories/agent.js";
import * as taskRepo from "../repositories/task.js";
import { getHabitatById } from "../repositories/habitat.js";
import { execFileSync } from "child_process";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, writeFileSync, type Stats } from "fs";
import {
  createWorktree,
  removeWorktree,
  _resetActiveWorktrees,
} from "../services/gitWorktreeService.js";

const VALID_TASK_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const VALID_HABITAT_ID = "habitat-1234";
const VALID_REPO_PATH = "/home/user/project";

describe("Silent catch block remediation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetActiveWorktrees();
    vi.mocked(getHabitatById).mockReturnValue(null);
    vi.mocked(taskRepo.getTaskById).mockReturnValue(null);
    vi.mocked(taskRepo.getHabitatIdForTask).mockReturnValue(null);
  });

  describe("middleware/rateLimit.ts - getAgentRateLimit", () => {
    it("logs warning and returns default when db query fails", async () => {
      vi.mocked(getDb).mockImplementation(() => {
        throw new Error("db unavailable");
      });

      const { perAgentRateLimit } = await import("../middleware/rateLimit.js");

      const req = mockRequest({ headers: {}, agent: { id: "agent-1" } });
      const { reply } = mockReply();

      await perAgentRateLimit(req, reply);

      expect(logger.warn).toHaveBeenCalledWith(
        { err: expect.any(Error), agentId: "agent-1" },
        "Failed to query agent rate limit, using default",
      );
    });
  });

  describe("services/agentService.ts - heartbeat recordWork", () => {
    it("logs warning when recordWork fails during heartbeat", () => {
      vi.mocked(agentRepo.heartbeat).mockReturnValue(
        makeAgent({ id: "agent-1", status: "working", currentTaskId: "task-1" }),
      );

      vi.mocked(taskRepo.getTaskById).mockReturnValue(
        makeTask({ id: "task-1", status: "in_progress" }),
      );

      vi.mocked(recordWork).mockImplementation(() => {
        throw new Error("tracking failed");
      });

      heartbeat("agent-1", "task-1");

      expect(logger.warn).toHaveBeenCalledWith(
        { err: expect.any(Error), taskId: "task-1", agentId: "agent-1" },
        "Failed to record work during heartbeat",
      );
    });
  });

  describe("services/auditArchivalService.ts - archive read/parse", () => {
    it.each(["open", "stat", "read"] as const)("logs and wraps archive %s failures", async (failure) => {
      vi.mocked(existsSync).mockReturnValue(true);
      const underlying = Object.assign(new Error(`${failure} failed`), { code: failure === "open" ? "EACCES" : "EIO" });
      vi.mocked(openSync).mockImplementation(() => {
        if (failure === "open") throw underlying;
        return 17;
      });
      vi.mocked(fstatSync).mockImplementation(() => {
        if (failure === "stat") throw underlying;
        return { isFile: () => true } as Stats;
      });
      vi.mocked(readFileSync).mockImplementation(() => { throw underlying; });
      vi.mocked(writeFileSync).mockImplementation(() => {});

      const mockGet = vi.fn().mockReturnValue({ eventRetentionDays: 90 });
      const mockAll = vi.fn().mockReturnValue([
        {
          id: "evt-1",
          taskId: "task-1",
          actorType: "agent",
          actorId: "agent-1",
          action: "claimed",
          fromColumnId: null,
          toColumnId: null,
          fromStatus: null,
          toStatus: null,
          metadata: null,
          timestamp: new Date().toISOString(),
          habitatId: "habitat-1",
        },
      ]);

      const chainable = {
        from: vi.fn().mockReturnThis(),
        innerJoin: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        get: mockGet,
        all: mockAll,
      };

      const mockDb = {
        select: vi.fn().mockReturnValue(chainable),
        delete: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ run: vi.fn() }),
        }),
      };

      vi.mocked(getDb).mockReturnValue(mockDb as unknown as ReturnType<typeof getDb>);

      const { archiveOldEvents } = await import("../services/auditArchivalService.js");
      try {
        archiveOldEvents("habitat-1");
        expect.fail("expected archive failure");
      } catch (err) {
        expect(err).toMatchObject({ message: "Failed to read or recognize existing audit archive", cause: underlying });
      }
      if (failure === "open") expect(closeSync).not.toHaveBeenCalled();
      else expect(closeSync).toHaveBeenCalledWith(17);
      expect(writeFileSync).not.toHaveBeenCalled();

      expect(logger.warn).toHaveBeenCalledWith(
        { err: underlying, archivePath: expect.any(String) },
        "Failed to read or recognize existing audit archive",
      );
    });
  });

  describe("services/gitWorktreeService.ts - cleanup catch blocks", () => {
    function setupHabitatWithWorktree() {
      vi.mocked(getHabitatById).mockReturnValue(
        makeHabitat({
          id: VALID_HABITAT_ID,
          name: "Test Habitat",
          description: "",
          gitWorktreeSettings: {
            repoPath: VALID_REPO_PATH,
            branchPrefix: "task",
            autoCleanup: true,
          },
          createdAt: "",
          updatedAt: "",
        }),
      );
    }

    it("logs warning when fallback worktree creation fails", () => {
      setupHabitatWithWorktree();

      vi.mocked(execFileSync)
        .mockImplementationOnce(() => {
          throw new Error("worktree add failed");
        })
        .mockImplementationOnce(() => {
          throw new Error("detached add failed");
        })
        .mockImplementationOnce(() => {
          throw new Error("branch list failed");
        });

      const result = createWorktree(VALID_TASK_ID, VALID_HABITAT_ID);

      expect(result).toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        { err: expect.any(Error), branchName: expect.any(String), repoPath: expect.any(String) },
        "Failed fallback worktree creation from existing branch",
      );
    });

    it("logs warning when branch deletion fails during removeWorktree", () => {
      setupHabitatWithWorktree();

      vi.mocked(execFileSync)
        .mockImplementationOnce(() => "worktree created")
        .mockImplementationOnce(() => {
          throw new Error("worktree remove failed");
        })
        .mockImplementationOnce(() => {
          throw new Error("branch delete failed");
        });

      const entry = createWorktree(VALID_TASK_ID, VALID_HABITAT_ID);
      expect(entry).not.toBeNull();

      const removed = removeWorktree(VALID_TASK_ID);
      expect(removed).toBe(true);

      expect(logger.warn).toHaveBeenCalledWith(
        { err: expect.any(Error), branch: expect.any(String) },
        "Failed to delete worktree branch during cleanup",
      );
    });
  });

  describe("db/index.ts - closeDb logging", () => {
    it("logs error via logger.error for database close failure", async () => {
      const dbModule = await vi.importActual<typeof import("../db/index.js")>("../db/index.js");
      const fs = await vi.importActual<typeof import("fs")>("fs");
      vi.mocked(readFileSync).mockImplementation(fs.readFileSync);
      vi.mocked(existsSync).mockImplementation(fs.existsSync);
      const db = await dbModule.initTestDb();
      const { session: { client: connection } } = db as unknown as {
        session: { client: { close: () => void } };
      };
      const closeErr = new Error("close failed");
      const close = vi.spyOn(connection, "close").mockImplementationOnce(() => { throw closeErr; });
      try {
        expect(() => dbModule.closeDb()).not.toThrow();
        expect(close).toHaveBeenCalledTimes(1);
        expect(dbModule.isDatabaseInitialized()).toBe(false);
        expect(logger.error).toHaveBeenCalledWith(
          { err: closeErr },
          "Failed to close database connection",
        );
      } finally {
        close.mockRestore();
        connection.close();
      }
    });
  });
});
