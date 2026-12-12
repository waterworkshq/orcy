import { randomUUID } from "node:crypto";
import { getDb } from "../db/index.js";
import { createHabitat } from "../repositories/habitat.js";
import { pulses, pulseReactions } from "../db/schema/index.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

let _selectAllResult: Array<Record<string, unknown>> = [];
let _insertRun = vi.fn();
let _deleteRun = vi.fn();
let _insertShouldThrow = false;

function createMockDb() {
  const doInsert = () => {
    const chain = {
      values: () => chain,
      run: () => {
        if (_insertShouldThrow) {
          const err = new Error("UNIQUE constraint failed: pulseReactions") as Error & {
            code: string;
            name: string;
          };
          err.name = "SqliteError";
          err.code = "SQLITE_CONSTRAINT_UNIQUE";
          throw err;
        }
        _insertRun();
      },
    };
    return chain;
  };

  const doSelect = () => {
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      groupBy: () => chain,
      all: () => _selectAllResult,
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

let realDb: typeof import("../db/index.js") | undefined;
vi.mock("../db/index.js", () => ({
  getDb: () => realDb ? realDb.getDb() : createMockDb(),
}));

vi.mock("uuid", () => ({
  v4: vi.fn(() => realDb ? randomUUID() : "mock-reaction-uuid"),
}));

import {
  toggleReaction,
  getReactionCounts,
  getReactionsByPulse,
} from "../repositories/pulseReaction.js";

async function seedReactions() {
  realDb = await vi.importActual<typeof import("../db/index.js")>("../db/index.js");
  await realDb.initTestDb();
  const { id: habitatId } = createHabitat({ name: "Reaction tests" });
  getDb().insert(pulses).values(["target", "other", "empty"].map(id => ({
    id, habitatId, scope: "habitat" as const, signalType: "question" as const,
    fromType: "human" as const, fromId: "tester", subject: id,
  }))).run();
  getDb().insert(pulseReactions).values([
    { id: "r1", pulseId: "target", reactorType: "human", reactorId: "u1", reaction: "seen" },
    { id: "r2", pulseId: "other", reactorType: "human", reactorId: "u2", reaction: "ack" },
  ]).run();
}

describe("pulseReaction repository", () => {
  afterEach(() => {
    realDb?.closeDb();
    realDb = undefined;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    _selectAllResult = [];
    _insertRun = vi.fn();
    _deleteRun = vi.fn();
    _insertShouldThrow = false;
  });

  describe("toggleReaction", () => {
    it("adds reaction when none exist", () => {
      _selectAllResult = [];

      const result = toggleReaction({
        pulseId: "pulse-1",
        reactorType: "human",
        reactorId: "user-1",
        reaction: "seen",
      });

      expect(result.added).toBe(true);
      expect(_insertRun).toHaveBeenCalled();
      expect(_deleteRun).not.toHaveBeenCalled();
    });

    it("removes reaction when it already exists (toggle off)", () => {
      _selectAllResult = [{ id: "r1", pulseId: "pulse-1" }];

      const result = toggleReaction({
        pulseId: "pulse-1",
        reactorType: "human",
        reactorId: "user-1",
        reaction: "seen",
      });

      expect(result.added).toBe(false);
      expect(_deleteRun).toHaveBeenCalled();
      expect(_insertRun).not.toHaveBeenCalled();
    });

    it("handles race condition — returns false when insert throws", () => {
      _selectAllResult = [];
      _insertShouldThrow = true;

      const result = toggleReaction({
        pulseId: "pulse-1",
        reactorType: "human",
        reactorId: "user-1",
        reaction: "ack",
      });

      expect(result.added).toBe(false);
      expect(_deleteRun).toHaveBeenCalled();
    });

    it("toggles for agent reactor type", () => {
      _selectAllResult = [];

      const result = toggleReaction({
        pulseId: "pulse-1",
        reactorType: "agent",
        reactorId: "agent-1",
        reaction: "question",
      });

      expect(result.added).toBe(true);
    });
  });

  describe("getReactionCounts", () => {
    it("returns zero counts when no reactions", () => {
      _selectAllResult = [];

      const result = getReactionCounts("pulse-1");

      expect(result).toEqual({ seen: 0, ack: 0, question: 0 });
    });

    it("returns counts for each reaction type", () => {
      _selectAllResult = [
        { reaction: "seen", total: 3 },
        { reaction: "ack", total: 1 },
      ];

      const result = getReactionCounts("pulse-1");

      expect(result.seen).toBe(3);
      expect(result.ack).toBe(1);
      expect(result.question).toBe(0);
    });

    it("returns all counts when all types present", () => {
      _selectAllResult = [
        { reaction: "seen", total: 5 },
        { reaction: "ack", total: 2 },
        { reaction: "question", total: 1 },
      ];

      const result = getReactionCounts("pulse-1");

      expect(result).toEqual({ seen: 5, ack: 2, question: 1 });
    });
  });

  describe("getReactionsByPulse", () => {
    it("returns reactions for a pulse", async () => {
      await seedReactions();
      expect(getReactionsByPulse("target")).toEqual([
        expect.objectContaining({ id: "r1", pulseId: "target", reactorType: "human", reaction: "seen" }),
      ]);
    });

    it("returns empty array when no reactions", async () => {
      await seedReactions();
      expect(getReactionsByPulse("empty")).toEqual([]);
    });
  });
});
