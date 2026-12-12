import { taskComments, taskCommentMentions } from "../db/schema/index.js";
import { createTask } from "../repositories/task.js";
import { randomUUID } from "node:crypto";
import { getDb } from "../db/index.js";
import { createHabitat } from "../repositories/habitat.js";
import { createColumn } from "../repositories/column.js";
import { createMission } from "../repositories/mission.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

let _mentionsStore: Record<string, Array<Record<string, unknown>>> = {};
let _insertRun = vi.fn();
let _selectAll = vi.fn();

function createMockDb() {
  const doInsert = () => {
    let _vals: Record<string, unknown> = {};
    const chain = {
      values: (vals: Record<string, unknown>) => {
        _vals = vals;
        return chain;
      },
      onConflictDoNothing: () => chain,
      run: () => {
        const key = String(_vals.commentId ?? "");
        if (!_mentionsStore[key]) _mentionsStore[key] = [];
        _mentionsStore[key].push({ ..._vals });
        _insertRun(_vals);
      },
    };
    return chain;
  };

  const doSelect = () => {
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      all: () => _selectAll(),
    };
    return chain;
  };

  return { insert: () => doInsert(), select: () => doSelect() };
}

let realDb: typeof import("../db/index.js") | undefined;
vi.mock("../db/index.js", () => ({
  getDb: () => realDb ? realDb.getDb() : createMockDb(),
}));

vi.mock("uuid", () => ({
  v4: vi.fn(() => realDb ? randomUUID() : "mock-uuid"),
}));

import { createMentions, getMentionsByCommentIds } from "../repositories/commentMention.js";

async function seedMentions() {
  realDb = await vi.importActual<typeof import("../db/index.js")>("../db/index.js");
  await realDb.initTestDb();
  const { id: habitatId } = createHabitat({ name: "Mentions" });
  const { id: columnId } = createColumn({ habitatId, name: "Todo" });
  const { id: missionId } = createMission({ habitatId, columnId, title: "Mentions", createdBy: "tester" });
  const { id: taskId } = createTask({ missionId, title: "Mentions", createdBy: "tester" });
  const db = getDb();
  db.insert(taskComments).values(["c1", "c2", "c3", "without-mentions"].map(id => ({
    id, taskId, authorType: "human" as const, authorId: "author", content: id,
  }))).run();
  db.insert(taskCommentMentions).values([
    { id: "m1", commentId: "c1", mentionedType: "human", mentionedId: "u1", mentionText: "@one" },
    { id: "m2", commentId: "c2", mentionedType: "agent", mentionedId: "a2", mentionText: "@two" },
    { id: "m3", commentId: "c3", mentionedType: "human", mentionedId: "u3", mentionText: "@three" },
  ]).run();
}

describe("commentMention repository", () => {
  afterEach(() => {
    realDb?.closeDb();
    realDb = undefined;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    _mentionsStore = {};
    _selectAll = vi.fn(() => []);
    _insertRun = vi.fn();
  });

  describe("createMentions", () => {
    it("creates mentions and returns them with id and createdAt", () => {
      const input = [
        {
          commentId: "comment-1",
          mentionedType: "agent" as const,
          mentionedId: "agent-1",
          mentionText: "@helper",
        },
      ];

      const result = createMentions(input);

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("mock-uuid");
      expect(result[0].commentId).toBe("comment-1");
      expect(result[0].mentionedType).toBe("agent");
      expect(result[0].mentionedId).toBe("agent-1");
      expect(result[0].mentionText).toBe("@helper");
      expect(result[0].createdAt).toBeDefined();
      expect(typeof result[0].createdAt).toBe("string");
      expect(_insertRun).toHaveBeenCalledTimes(1);
    });

    it("creates multiple mentions", () => {
      const input = [
        {
          commentId: "comment-1",
          mentionedType: "agent" as const,
          mentionedId: "agent-1",
          mentionText: "@helper",
        },
        {
          commentId: "comment-1",
          mentionedType: "human" as const,
          mentionedId: "user-2",
          mentionText: "@vikas",
        },
      ];

      const result = createMentions(input);

      expect(result).toHaveLength(2);
      expect(result[0].mentionedType).toBe("agent");
      expect(result[1].mentionedType).toBe("human");
      expect(result[1].mentionedId).toBe("user-2");
      expect(_insertRun).toHaveBeenCalledTimes(2);
    });

    it("returns empty array for empty input", () => {
      const result = createMentions([]);
      expect(result).toEqual([]);
      expect(_insertRun).not.toHaveBeenCalled();
    });

    it("handles multiple mentions across different comments", () => {
      const input = [
        {
          commentId: "comment-a",
          mentionedType: "human" as const,
          mentionedId: "u1",
          mentionText: "@a",
        },
        {
          commentId: "comment-b",
          mentionedType: "agent" as const,
          mentionedId: "a1",
          mentionText: "@b",
        },
      ];

      const result = createMentions(input);

      expect(result).toHaveLength(2);
      expect(Object.keys(_mentionsStore)).toHaveLength(2);
    });
  });

  describe("getMentionsByCommentIds", () => {
    it("returns mentions for given comment ids", async () => {
      await seedMentions();
      expect(getMentionsByCommentIds(["c1"])).toEqual([
        expect.objectContaining({ id: "m1", commentId: "c1", mentionedType: "human" }),
      ]);
    });

    it("returns empty array when no comment ids provided", () => {
      const result = getMentionsByCommentIds([]);
      expect(result).toEqual([]);
    });

    it("returns empty array when no mentions found", async () => {
      await seedMentions();
      expect(getMentionsByCommentIds(["without-mentions", "missing"])).toEqual([]);
    });

    it("returns multiple mentions across comments", async () => {
      await seedMentions();
      expect(getMentionsByCommentIds(["c2", "c1", "missing"]).map(mention => mention.id).sort())
        .toEqual(["m1", "m2"]);
    });
  });
});
