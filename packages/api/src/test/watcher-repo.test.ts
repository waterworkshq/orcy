import { taskWatchers } from "../db/schema/index.js";
import { createHabitat } from "../repositories/habitat.js";
import { createColumn } from "../repositories/column.js";
import { createMission } from "../repositories/mission.js";
import { createTask } from "../repositories/task.js";
import { getDb } from "../db/index.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

let _watchersStore: Array<{ taskId: string; userId: string; createdAt: string }> = [];
let _selectResult: Array<Record<string, unknown>> = [];
let _selectGetResult: Record<string, unknown> | undefined = undefined;
let _deleteRun = vi.fn();
let _insertRun = vi.fn();

function createMockDb() {
  const doInsert = () => {
    const chain = {
      values: (vals: Record<string, unknown>) => {
        _insertRun(vals);
        return chain;
      },
      onConflictDoNothing: () => chain,
      run: () => {},
    };
    return chain;
  };

  const doSelect = (columns?: Record<string, unknown>) => {
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      all: () => _selectResult,
      get: () => _selectGetResult,
    };
    return chain;
  };

  const doDelete = () => {
    const chain = {
      where: () => chain,
      run: () => {
        _deleteRun();
      },
    };
    return chain;
  };

  return { insert: () => doInsert(), select: () => doSelect(), delete: () => doDelete() };
}

// Keep the existing mock fixtures for their original cases.
let realDb: typeof import("../db/index.js") | undefined;
vi.mock("../db/index.js", () => ({
  getDb: () => realDb ? realDb.getDb() : createMockDb(),
}));


import {
  addWatcher,
  removeWatcher,
  isWatching,
  getWatchersForTask,
  getWatcherUserIdsForTask,
  getWatchedTasksForUser,
  removeWatchersForTask,
} from "../repositories/watcher.js";

async function seedWatchers() {
  realDb = await vi.importActual<typeof import("../db/index.js")>("../db/index.js");
  await realDb.initTestDb();
  const { id: habitatId } = createHabitat({ name: "Watchers" });
  const { id: columnId } = createColumn({ habitatId, name: "Todo" });
  const { id: missionId } = createMission({ habitatId, columnId, title: "Watchers", createdBy: "tester" });
  const first = createTask({ missionId, title: "First", createdBy: "tester" });
  const second = createTask({ missionId, title: "Second", createdBy: "tester" });
  const unwatched = createTask({ missionId, title: "Unwatched", createdBy: "tester" });
  getDb().insert(taskWatchers).values([
    { taskId: first.id, userId: "user-1", createdAt: "2025-01-02" },
    { taskId: second.id, userId: "user-1", createdAt: "2025-02-01" },
    { taskId: first.id, userId: "user-2", createdAt: "2025-01-01" },
  ]).run();
  return { first, second, unwatched };
}

describe("watcher repository", () => {
  afterEach(() => {
    realDb?.closeDb();
    realDb = undefined;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    _watchersStore = [];
    _selectResult = [];
    _selectGetResult = undefined;
    _deleteRun = vi.fn();
    _insertRun = vi.fn();
  });

  describe("addWatcher", () => {
    it("adds a watcher and returns the watcher object", () => {
      const result = addWatcher("task-1", "user-1");

      expect(result.taskId).toBe("task-1");
      expect(result.userId).toBe("user-1");
      expect(result.createdAt).toBeDefined();
      expect(_insertRun).toHaveBeenCalledTimes(1);
    });
  });

  describe("removeWatcher", () => {
    it("removes existing watcher and returns true", () => {
      _selectGetResult = { taskId: "task-1", userId: "user-1", createdAt: "2025-01-01" };

      const result = removeWatcher("task-1", "user-1");

      expect(result).toBe(true);
      expect(_deleteRun).toHaveBeenCalled();
    });

    it("returns false when watcher does not exist", () => {
      _selectGetResult = undefined;

      const result = removeWatcher("task-1", "user-1");

      expect(result).toBe(false);
      expect(_deleteRun).not.toHaveBeenCalled();
    });
  });

  describe("isWatching", () => {
    it("returns true when user is watching", () => {
      _selectGetResult = { taskId: "task-1", userId: "user-1", createdAt: "2025-01-01" };

      const result = isWatching("task-1", "user-1");

      expect(result).toBe(true);
    });

    it("returns false when user is not watching", () => {
      _selectGetResult = undefined;

      const result = isWatching("task-1", "user-1");

      expect(result).toBe(false);
    });
  });

  describe("getWatchersForTask", () => {
    it("returns watchers for a task ordered by createdAt", async () => {
      const { first } = await seedWatchers();
      expect(getWatchersForTask(first.id).map(row => row.userId)).toEqual(["user-2", "user-1"]);
    });

    it("returns empty array when no watchers", async () => {
      const { unwatched } = await seedWatchers();
      expect(getWatchersForTask(unwatched.id)).toEqual([]);
    });
  });

  describe("getWatcherUserIdsForTask", () => {
    it("returns user IDs for task watchers", () => {
      _selectResult = [{ userId: "user-1" }, { userId: "user-2" }];

      const result = getWatcherUserIdsForTask("task-1");

      expect(result).toEqual(["user-1", "user-2"]);
    });

    it("returns empty array when no watchers", () => {
      _selectResult = [];

      const result = getWatcherUserIdsForTask("task-1");

      expect(result).toEqual([]);
    });
  });

  describe("getWatchedTasksForUser", () => {
    it("returns tasks watched by user ordered by createdAt desc", async () => {
      const { first, second } = await seedWatchers();
      expect(getWatchedTasksForUser("user-1").map(row => row.taskId)).toEqual([second.id, first.id]);
    });

    it("returns empty array when user watches nothing", async () => {
      await seedWatchers();
      expect(getWatchedTasksForUser("user-3")).toEqual([]);
    });
  });

  describe("removeWatchersForTask", () => {
    it("removes all watchers for a task", () => {
      removeWatchersForTask("task-1");

      expect(_deleteRun).toHaveBeenCalled();
    });

    it("does not throw when no watchers exist", () => {
      expect(() => removeWatchersForTask("nonexistent")).not.toThrow();
    });
  });
});
