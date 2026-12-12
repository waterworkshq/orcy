import { closeDb, initTestDb } from "../db/index.js";
import { createColumn } from "../repositories/column.js";
import { createHabitat } from "../repositories/habitat.js";
import { createMission } from "../repositories/mission.js";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../repositories/comment.js", () => ({
  createComment: vi.fn(),
  createReplyComment: vi.fn(),
  getCommentById: vi.fn(),
  getCommentsByTaskId: vi.fn(),
  updateComment: vi.fn(),
  deleteComment: vi.fn(),
}));
vi.mock("../repositories/task.js", () => ({ getTaskById: vi.fn(), getHabitatIdForTask: vi.fn() }));
vi.mock("../sse/broadcaster.js", () => ({ sseBroadcaster: { publish: vi.fn() } }));
vi.mock("../errors.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../errors.js")>();
  return { ...actual };
});

const cmtMentionMocks = vi.hoisted(() => ({ createMentions: vi.fn(() => [] as any[]) }));
const helperMocks = vi.hoisted(() => ({ resolveMentions: vi.fn(() => [] as any[]) }));

vi.mock("../repositories/commentMention.js", () => ({
  createMentions: cmtMentionMocks.createMentions,
  getMentionsByCommentIds: vi.fn(() => []),
}));
vi.mock("../services/commentHelper.js", () => ({ resolveMentions: helperMocks.resolveMentions }));

import { addComment, getComments, editComment, removeComment } from "../services/commentService.js";
import * as commentRepo from "../repositories/comment.js";
import { getTaskById, getHabitatIdForTask } from "../repositories/task.js";
import { sseBroadcaster } from "../sse/broadcaster.js";

function makeComment(overrides: Record<string, unknown> = {}) {
  return {
    id: "c1",
    taskId: "task-1",
    parentId: null,
    authorType: "human",
    authorId: "u1",
    content: "Hi",
    createdAt: "2025-01-01",
    updatedAt: "2025-01-01",
    ...overrides,
  };
}

describe("commentService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    helperMocks.resolveMentions.mockReturnValue([]);
    cmtMentionMocks.createMentions.mockReturnValue([]);
    vi.mocked(commentRepo.createComment).mockReturnValue(makeComment() as any);
    vi.mocked(commentRepo.createReplyComment).mockReturnValue(makeComment() as any);
    vi.mocked(commentRepo.getCommentById).mockReturnValue(null);
    vi.mocked(commentRepo.getCommentsByTaskId).mockReturnValue({ comments: [], total: 0 });
    vi.mocked(commentRepo.updateComment).mockReturnValue(null);
    vi.mocked(commentRepo.deleteComment).mockReturnValue(true);
    vi.mocked(getTaskById).mockReturnValue(null);
    vi.mocked(getHabitatIdForTask).mockReturnValue(null);
  });

  describe("addComment", () => {
    it("throws when task not found", () => {
      vi.mocked(getTaskById).mockReturnValue(null);
      expect(() => addComment("t1", "human", "u1", "Hi")).toThrow("Task not found");
    });

    it("throws when parent comment not found", () => {
      vi.mocked(getTaskById).mockReturnValue({ id: "t1" } as any);
      expect(() => addComment("t1", "human", "u1", "Reply", "missing")).toThrow(
        "Parent comment not found",
      );
    });

    it("throws when parent comment belongs to different task", () => {
      vi.mocked(getTaskById).mockReturnValue({ id: "t1" } as any);
      vi.mocked(commentRepo.getCommentById).mockReturnValue(makeComment({ taskId: "t2" }) as any);
      expect(() => addComment("t1", "human", "u1", "Nope", "p1")).toThrow(
        "Parent comment belongs to a different task",
      );
    });

    it("routes replies through the conditional reply primitive and maps a vanished parent to the missing-parent error", () => {
      vi.mocked(getTaskById).mockReturnValue({ id: "t1" } as any);
      vi.mocked(commentRepo.getCommentById).mockReturnValue(makeComment({ id: "p1" }) as any);
      vi.mocked(commentRepo.createReplyComment).mockReturnValue(null);

      expect(() => addComment("task-1", "human", "u1", "Reply", "p1")).toThrow(
        "Parent comment not found",
      );
      expect(commentRepo.createReplyComment).toHaveBeenCalledWith({
        taskId: "task-1",
        parentId: "p1",
        authorType: "human",
        authorId: "u1",
        content: "Reply",
      });
      expect(commentRepo.createComment).not.toHaveBeenCalled();
    });

    it("matched reply insert keeps the enriched comment, mentions and SSE fan", () => {
      vi.mocked(getTaskById).mockReturnValue({ id: "t1" } as any);
      vi.mocked(commentRepo.getCommentById).mockReturnValue(makeComment({ id: "p1" }) as any);
      vi.mocked(commentRepo.createReplyComment).mockReturnValue(
        makeComment({ id: "reply-c", parentId: "p1" }) as any,
      );
      vi.mocked(getHabitatIdForTask).mockReturnValue("h1");

      const result = addComment("task-1", "human", "u1", "Reply", "p1");

      expect(result.id).toBe("reply-c");
      expect(result.parentId).toBe("p1");
      expect(commentRepo.createComment).not.toHaveBeenCalled();
      expect(sseBroadcaster.publish).toHaveBeenCalledWith(
        "h1",
        expect.objectContaining({ type: "task.commented" }),
      );
    });

    it("root creation stays on the unconditional primitive", () => {
      vi.mocked(getTaskById).mockReturnValue({ id: "t1" } as any);
      vi.mocked(commentRepo.createComment).mockReturnValue(makeComment({ id: "root-c" }) as any);

      const result = addComment("t1", "human", "u1", "Root");

      expect(result.id).toBe("root-c");
      expect(commentRepo.createReplyComment).not.toHaveBeenCalled();
      expect(commentRepo.createComment).toHaveBeenCalledWith({
        taskId: "t1",
        authorType: "human",
        authorId: "u1",
        content: "Root",
        parentId: null,
      });
    });

    it("creates comment and broadcasts", () => {
      vi.mocked(getTaskById).mockReturnValue({ id: "t1" } as any);
      vi.mocked(getHabitatIdForTask).mockReturnValue("h1");
      vi.mocked(commentRepo.createComment).mockReturnValue(makeComment({ id: "new-c" }) as any);

      const result = addComment("t1", "human", "u1", "Hello");

      expect(result.id).toBe("new-c");
      expect(sseBroadcaster.publish).toHaveBeenCalledWith(
        "h1",
        expect.objectContaining({ type: "task.commented" }),
      );
    });

    it("handles mentions", () => {
      vi.mocked(getTaskById).mockReturnValue({ id: "t1" } as any);
      vi.mocked(getHabitatIdForTask).mockReturnValue("h1");
      vi.mocked(commentRepo.createComment).mockReturnValue(makeComment({ id: "c1" }) as any);
      helperMocks.resolveMentions.mockReturnValue([
        { mentionedType: "human", mentionedId: "u2", mentionText: "@bob", mentionedName: "bob" },
      ]);
      cmtMentionMocks.createMentions.mockReturnValue([
        {
          id: "m1",
          commentId: "c1",
          mentionedType: "human",
          mentionedId: "u2",
          mentionText: "@bob",
          createdAt: "2025-01-01",
        },
      ] as any);

      addComment("t1", "human", "u1", "Hey @bob");

      expect(sseBroadcaster.publish).toHaveBeenCalledWith(
        "h1",
        expect.objectContaining({ type: "task.mentioned" }),
      );
    });
  });

  describe("getComments", () => {
    it("returns a paged slice of comments for the requested Task", async () => {
      await initTestDb();
      try {
        const comments = await vi.importActual<typeof import("../repositories/comment.js")>("../repositories/comment.js");
        const { createTask } = await vi.importActual<typeof import("../repositories/taskCrud.js")>("../repositories/taskCrud.js");
        const { id: habitatId } = createHabitat({ name: "Comments" });
        const { id: columnId } = createColumn({ habitatId, name: "Todo" });
        const { id: missionId } = createMission({ habitatId, columnId, title: "Comments", createdBy: "tester" });
        const { id: taskId } = createTask({ missionId, title: "Target", createdBy: "tester" });
        const other = createTask({ missionId, title: "Other", createdBy: "tester" });
        const input = { authorType: "human" as const, authorId: "u1" };
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2025-01-01T00:00:00.000Z"));
        const oldest = comments.createComment({ ...input, taskId, content: "Oldest" });
        vi.setSystemTime(new Date("2025-01-02T00:00:00.000Z"));
        comments.createComment({ ...input, taskId, content: "Newest" });
        comments.createComment({ ...input, taskId: other.id, content: "Unrelated" });

        vi.mocked(commentRepo.getCommentsByTaskId).mockImplementationOnce(comments.getCommentsByTaskId);
        expect(getComments(taskId, 1, 1)).toMatchObject({
          comments: [{ id: oldest.id, taskId, content: "Oldest" }],
          total: 2,
        });
      } finally {
        vi.useRealTimers();
        closeDb();
      }
    });
  });

  describe("editComment", () => {
    it("throws when not found", () => {
      expect(() => editComment("task-1", "c1", "human", "u1", "x")).toThrow("Comment not found");
    });

    it("throws generic not found when the comment belongs to a different task (before author check)", () => {
      vi.mocked(commentRepo.getCommentById).mockReturnValue(
        makeComment({ taskId: "t2", authorType: "human", authorId: "u1" }) as any,
      );
      expect(() => editComment("task-1", "c1", "human", "u1", "x")).toThrow("Comment not found");
    });

    it("throws when not authorized", () => {
      vi.mocked(commentRepo.getCommentById).mockReturnValue(
        makeComment({ authorType: "agent", authorId: "a2" }) as any,
      );
      expect(() => editComment("task-1", "c1", "human", "u1", "x")).toThrow("Not authorized");
    });

    it("updates when authorized", () => {
      vi.mocked(commentRepo.getCommentById).mockReturnValue(makeComment() as any);
      vi.mocked(commentRepo.updateComment).mockReturnValue(makeComment({ content: "New" }) as any);
      expect(editComment("task-1", "c1", "human", "u1", "New")!.content).toBe("New");
    });

    it("throws generic not found on a final zero-match UPDATE (row vanished or author changed after the pre-read)", () => {
      vi.mocked(commentRepo.getCommentById).mockReturnValue(makeComment() as any);
      vi.mocked(commentRepo.updateComment).mockReturnValue(null);
      expect(() => editComment("task-1", "c1", "human", "u1", "New")).toThrow("Comment not found");
    });
  });

  describe("removeComment", () => {
    it("throws when not found", () => {
      expect(() => removeComment("task-1", "c1", "human", "u1")).toThrow("Comment not found");
    });

    it("throws generic not found when the comment belongs to a different task (before author check)", () => {
      vi.mocked(commentRepo.getCommentById).mockReturnValue(
        makeComment({ taskId: "t2", authorType: "human", authorId: "u1" }) as any,
      );
      expect(() => removeComment("task-1", "c1", "human", "u1")).toThrow("Comment not found");
      expect(commentRepo.deleteComment).not.toHaveBeenCalled();
    });

    it("throws when not authorized", () => {
      vi.mocked(commentRepo.getCommentById).mockReturnValue(
        makeComment({ authorType: "agent" }) as any,
      );
      expect(() => removeComment("task-1", "c1", "human", "u1")).toThrow("Not authorized");
    });

    it("deletes and broadcasts", () => {
      vi.mocked(commentRepo.getCommentById).mockReturnValue(makeComment() as any);
      vi.mocked(getHabitatIdForTask).mockReturnValue("h1");
      expect(removeComment("task-1", "c1", "human", "u1")).toBe(true);
      expect(sseBroadcaster.publish).toHaveBeenCalledWith(
        "h1",
        expect.objectContaining({ type: "task.comment_deleted" }),
      );
    });

    it("throws generic not found and never publishes on a final zero-match DELETE", () => {
      vi.mocked(commentRepo.getCommentById).mockReturnValue(makeComment() as any);
      vi.mocked(commentRepo.deleteComment).mockReturnValue(false);
      vi.mocked(getHabitatIdForTask).mockReturnValue("h1");
      expect(() => removeComment("task-1", "c1", "human", "u1")).toThrow("Comment not found");
      expect(sseBroadcaster.publish).not.toHaveBeenCalled();
    });
  });
});
