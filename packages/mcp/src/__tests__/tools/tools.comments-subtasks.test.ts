import { describe, it, expect, vi } from "vitest";
import { TASK_DISPATCH_HANDLER } from "../../tools/index.js";
import { TASK_DISPATCH_TOOL } from "../../tools/task-dispatch.js";
import { TASK_UPDATE_STATUSES } from "../../tools/constants.js";
import { createMockClient } from "../__fixtures__/mock-client.js";
import { ApiClientError } from "@orcy/shared";

/** Every mock on the client except `except` is uncalled: a refusal sent nothing. */
const expectNoClientCalls = (
  client: ReturnType<typeof createMockClient>,
  except: string[] = [],
) => {
  for (const name of Object.getOwnPropertyNames(client)) {
    const fn = client[name as keyof typeof client];
    if (vi.isMockFunction(fn) && !except.includes(name)) expect(fn, `client.${name}`).not.toHaveBeenCalled();
  }
};

describe("task dispatch delete-subtask", () => {
  it("propagates API errors", async () => {
    const client = createMockClient();
    client.deleteSubtask.mockRejectedValue(new Error("Subtask not found"));

    const result = await TASK_DISPATCH_HANDLER(client, {
      action: "delete-subtask",
      taskId: "task-1",
      subtaskId: "sub-999",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Subtask not found");
  });
});

describe("task dispatch get-comments", () => {
  it("returns comments from the API client", async () => {
    const client = createMockClient();
    const mockComments = [
      {
        id: "comment-1",
        taskId: "task-1",
        parentId: null,
        authorType: "human" as const,
        authorId: "user-1",
        content: "Please fix the error handling",
        createdAt: "2026-04-10T10:00:00Z",
        updatedAt: "2026-04-10T10:00:00Z",
      },
    ];
    client.getTaskComments.mockResolvedValue({ comments: mockComments, total: 1 });

    const raw = await TASK_DISPATCH_HANDLER(client, { action: "get-comments", taskId: "task-1" });
    const result = JSON.parse(raw.content[0].text);

    expect(result.comments).toHaveLength(1);
    expect(result.total).toBe(1);
    expect(result.comments[0].authorName).toBe("Human");
    expect(client.getTaskComments).toHaveBeenCalledWith("task-1", { limit: 50, offset: 0 });
  });

  it("enriches agent comments with agent name", async () => {
    const client = createMockClient();
    const mockComments = [
      {
        id: "comment-1",
        taskId: "task-1",
        parentId: null,
        authorType: "agent" as const,
        authorId: "agent-1",
        content: "Working on it",
        createdAt: "2026-04-10T10:00:00Z",
        updatedAt: "2026-04-10T10:00:00Z",
      },
    ];
    client.getTaskComments.mockResolvedValue({ comments: mockComments, total: 1 });
    client.getAgentById.mockResolvedValue({ agent: { id: "agent-1", name: "coding-agent" } });

    const raw = await TASK_DISPATCH_HANDLER(client, { action: "get-comments", taskId: "task-1" });
    const result = JSON.parse(raw.content[0].text);

    expect(result.comments[0].authorName).toBe("coding-agent");
  });

  it("passes pagination options", async () => {
    const client = createMockClient();
    client.getTaskComments.mockResolvedValue({ comments: [], total: 10 });

    await TASK_DISPATCH_HANDLER(client, {
      action: "get-comments",
      taskId: "task-1",
      limit: 5,
      offset: 5,
    });

    expect(client.getTaskComments).toHaveBeenCalledWith("task-1", { limit: 5, offset: 5 });
  });

  it("falls back to agent ID when agent lookup fails", async () => {
    const client = createMockClient();
    const mockComments = [
      {
        id: "comment-1",
        taskId: "task-1",
        parentId: null,
        authorType: "agent" as const,
        authorId: "agent-999",
        content: "Hello",
        createdAt: "2026-04-10T10:00:00Z",
        updatedAt: "2026-04-10T10:00:00Z",
      },
    ];
    client.getTaskComments.mockResolvedValue({ comments: mockComments, total: 1 });
    client.getAgentById.mockResolvedValue(null);

    const raw = await TASK_DISPATCH_HANDLER(client, { action: "get-comments", taskId: "task-1" });
    const result = JSON.parse(raw.content[0].text);

    expect(result.comments[0].authorName).toBe("agent-999");
  });
});

describe("task dispatch add-comment", () => {
  it("adds a comment to a task", async () => {
    const client = createMockClient();
    const mockComment = {
      id: "comment-1",
      taskId: "task-1",
      parentId: null,
      authorType: "agent" as const,
      authorId: "agent-1",
      content: "Starting work on this",
      createdAt: "2026-04-10T10:00:00Z",
      updatedAt: "2026-04-10T10:00:00Z",
    };
    client.addComment.mockResolvedValue({ comment: mockComment });

    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "add-comment",
      taskId: "task-1",
      content: "Starting work on this",
    });
    const result = JSON.parse(raw.content[0].text);

    expect(result.comment.id).toBe("comment-1");
    expect(result.comment.content).toBe("Starting work on this");
    expect(client.addComment).toHaveBeenCalledWith("task-1", "Starting work on this", undefined);
  });

  it("adds a reply comment with parentId", async () => {
    const client = createMockClient();
    const mockComment = {
      id: "comment-2",
      taskId: "task-1",
      parentId: "comment-1",
      authorType: "agent" as const,
      authorId: "agent-1",
      content: "I will fix that",
      createdAt: "2026-04-10T10:05:00Z",
      updatedAt: "2026-04-10T10:05:00Z",
    };
    client.addComment.mockResolvedValue({ comment: mockComment });

    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "add-comment",
      taskId: "task-1",
      content: "I will fix that",
      parentId: "comment-1",
    });
    const result = JSON.parse(raw.content[0].text);

    expect(result.comment.parentId).toBe("comment-1");
    expect(client.addComment).toHaveBeenCalledWith("task-1", "I will fix that", "comment-1");
  });

  it("propagates API errors", async () => {
    const client = createMockClient();
    client.addComment.mockRejectedValue(new Error("Task not found"));

    const result = await TASK_DISPATCH_HANDLER(client, {
      action: "add-comment",
      taskId: "task-999",
      content: "Hello",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Task not found");
  });
});

describe("task dispatch list-subtasks", () => {
  it("returns subtasks with counts", async () => {
    const client = createMockClient();
    const mockSubtasks = [
      {
        id: "sub-1",
        taskId: "task-1",
        title: "Step 1",
        completed: true,
        order: 0,
        assigneeId: null,
        createdAt: "2026-04-10T10:00:00Z",
        updatedAt: "2026-04-10T10:00:00Z",
      },
      {
        id: "sub-2",
        taskId: "task-1",
        title: "Step 2",
        completed: false,
        order: 1,
        assigneeId: null,
        createdAt: "2026-04-10T10:01:00Z",
        updatedAt: "2026-04-10T10:01:00Z",
      },
    ];
    client.listSubtasks.mockResolvedValue({ subtasks: mockSubtasks, total: 2, completedCount: 1 });

    const raw = await TASK_DISPATCH_HANDLER(client, { action: "list-subtasks", taskId: "task-1" });
    const result = JSON.parse(raw.content[0].text);

    expect(result.subtasks).toHaveLength(2);
    expect(result.total).toBe(2);
    expect(result.completedCount).toBe(1);
    expect(result.subtasks[0].completed).toBe(true);
    expect(client.listSubtasks).toHaveBeenCalledWith("task-1");
  });

  it("propagates API errors", async () => {
    const client = createMockClient();
    client.listSubtasks.mockRejectedValue(new Error("Task not found"));

    const result = await TASK_DISPATCH_HANDLER(client, {
      action: "list-subtasks",
      taskId: "task-999",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Task not found");
  });
});

describe("task dispatch create-subtask", () => {
  it("creates a subtask with title", async () => {
    const client = createMockClient();
    const mockSubtask = {
      id: "sub-1",
      taskId: "task-1",
      title: "Write tests",
      completed: false,
      order: 0,
      assigneeId: null,
      createdAt: "2026-04-10T10:00:00Z",
      updatedAt: "2026-04-10T10:00:00Z",
    };
    client.createSubtask.mockResolvedValue({ subtask: mockSubtask });

    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "create-subtask",
      taskId: "task-1",
      title: "Write tests",
    });
    const result = JSON.parse(raw.content[0].text);

    expect(result.subtask.id).toBe("sub-1");
    expect(result.subtask.title).toBe("Write tests");
    expect(client.createSubtask).toHaveBeenCalledWith("task-1", {
      title: "Write tests",
      order: undefined,
      assigneeId: undefined,
    });
  });

  it("creates a subtask with order and assignee", async () => {
    const client = createMockClient();
    const mockSubtask = {
      id: "sub-2",
      taskId: "task-1",
      title: "Deploy",
      completed: false,
      order: 2,
      assigneeId: "agent-1",
      createdAt: "2026-04-10T10:00:00Z",
      updatedAt: "2026-04-10T10:00:00Z",
    };
    client.createSubtask.mockResolvedValue({ subtask: mockSubtask });

    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "create-subtask",
      taskId: "task-1",
      title: "Deploy",
      order: 2,
      assigneeId: "agent-1",
    });
    const result = JSON.parse(raw.content[0].text);

    expect(result.subtask.assigneeId).toBe("agent-1");
    expect(result.subtask.order).toBe(2);
    expect(client.createSubtask).toHaveBeenCalledWith("task-1", {
      title: "Deploy",
      order: 2,
      assigneeId: "agent-1",
    });
  });
});

describe("task dispatch update — status transitions", () => {
  it("calls startTask when status is in_progress", async () => {
    const client = createMockClient();
    const mockTask = { id: "task-1", status: "in_progress" as const, assignedAgentId: null };
    client.startTask.mockResolvedValue({ task: mockTask });
    client.getAgentById.mockResolvedValue(null);

    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "update",
      taskId: "task-1",
      status: "in_progress",
    });
    const result = JSON.parse(raw.content[0].text);

    expect(client.startTask).toHaveBeenCalledWith("task-1", null);
    expect(result).toEqual({ success: true, task: { ...mockTask, assignedAgentName: null } });
  });

  it("calls failTask when status is failed", async () => {
    const client = createMockClient();
    const mockTask = { id: "task-1", status: "failed" as const, assignedAgentId: null };
    client.failTask.mockResolvedValue({ task: mockTask });
    client.getAgentById.mockResolvedValue(null);

    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "update",
      taskId: "task-1",
      status: "failed",
      failureReason: "Could not complete",
    });
    const result = JSON.parse(raw.content[0].text);

    expect(client.failTask).toHaveBeenCalledWith("task-1", "Could not complete", null);
    expect(result).toEqual({ success: true, task: { ...mockTask, assignedAgentName: null } });
  });

  it("calls submitTask when status is submitted", async () => {
    const client = createMockClient();
    const mockResponse = {
      success: true,
      task: {
        id: "task-1",
        status: "submitted" as const,
        columnId: "col-review",
        submittedAt: "2026-04-20T00:00:00Z",
      },
      message: "Task submitted for review.",
    };
    client.submitTask.mockResolvedValue(mockResponse);

    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "update",
      taskId: "task-1",
      status: "submitted",
      result: "Fixed the bug",
    });
    const result = JSON.parse(raw.content[0].text);

    expect(client.submitTask).toHaveBeenCalledWith("task-1", "Fixed the bug", [], null);
    expect(result).toEqual({ success: true });
  });

  it("calls submitTask with empty result when not provided", async () => {
    const client = createMockClient();
    client.submitTask.mockResolvedValue({
      success: true,
      task: {
        id: "task-1",
        status: "submitted" as const,
        columnId: "col-review",
        submittedAt: "2026-04-20T00:00:00Z",
      },
      message: "Task submitted for review.",
    });

    await TASK_DISPATCH_HANDLER(client, {
      action: "update",
      taskId: "task-1",
      status: "submitted",
    });

    expect(client.submitTask).toHaveBeenCalledWith("task-1", "", [], null);
  });

  it("calls approveTask (canonical review decision) when status is approved", async () => {
    const client = createMockClient();
    const mockTask = { id: "task-1", status: "approved" as const, assignedAgentId: null };
    client.approveTask.mockResolvedValue({ task: mockTask });
    client.getAgentById.mockResolvedValue(null);

    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "update",
      taskId: "task-1",
      status: "approved",
    });
    const result = JSON.parse(raw.content[0].text);

    expect(client.approveTask).toHaveBeenCalledWith("task-1");
    expect(client.updateTaskStatus).not.toHaveBeenCalled();
    expect(result).toEqual({ success: true, task: { ...mockTask, assignedAgentName: null } });
  });

  it("calls completeTask when status is done", async () => {
    const client = createMockClient();
    const mockResponse = {
      success: true,
      task: {
        id: "task-1",
        status: "done" as const,
        columnId: "col-done",
        completedAt: "2026-04-20T00:00:00Z",
        result: null,
        artifacts: [],
      },
      message: "Task completed.",
    };
    client.completeTask.mockResolvedValue(mockResponse);

    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "update",
      taskId: "task-1",
      status: "done",
      reviewNote: "Looks good",
    });
    const result = JSON.parse(raw.content[0].text);

    expect(client.completeTask).toHaveBeenCalledWith("task-1", "Looks good", []);
    expect(result).toEqual({ success: true });
  });

  it("calls completeTask without reviewNote when not provided", async () => {
    const client = createMockClient();
    client.completeTask.mockResolvedValue({
      success: true,
      task: {
        id: "task-1",
        status: "done" as const,
        columnId: "col-done",
        completedAt: "2026-04-20T00:00:00Z",
        result: null,
        artifacts: [],
      },
      message: "Task completed.",
    });

    await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", status: "done" });

    expect(client.completeTask).toHaveBeenCalledWith("task-1", undefined, []);
  });

  it.each(
    ["bogus", "pending", "claimed", "rejected", "", "constructor", "toString", "hasOwnProperty", ["in_progress"]].map(
      (status) => ({ status }),
    ),
  )("rejects unsupported status %j before any client call", async ({ status }) => {
    const client = createMockClient();
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", status });

    expect(raw.isError).toBe(true);
    expect(raw.content[0].text).toContain(JSON.stringify(status));
    for (const value of TASK_UPDATE_STATUSES) expect(raw.content[0].text).toContain(value);
    expectNoClientCalls(client);
  });

  it.each(
    TASK_UPDATE_STATUSES.flatMap((status) =>
      [
        { title: "New title" },
        { version: 2 },
        { requiredCapabilities: [] },
        { subtaskId: "sub-1", subtaskCompleted: true },
        { subtaskId: "sub-1", subtaskCompleted: false },
        { subtaskId: "sub-1", subtaskCompleted: null },
        { title: "Renamed", subtaskCompleted: null },
      ].map((fields) => ({ status, fields })),
    ),
  )("rejects status $status with $fields before any client call", async ({ status, fields }) => {
    const client = createMockClient();
    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "update",
      taskId: "task-1",
      status,
      ...fields,
    });

    expect(raw.isError).toBe(true);
    expect(raw.content[0].text).toContain("separate update calls");
    expectNoClientCalls(client);
  });

  it.each([true, false])("keeps the status refusal when subtaskCompleted=%s has no Subtask ID", async (subtaskCompleted) => {
    const client = createMockClient();
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", status: "done", subtaskCompleted });

    expect(raw.isError).toBe(true);
    expect(raw.content[0].text).toContain("Cannot combine status with Task metadata");
    expectNoClientCalls(client);
  });

  it.each([false, null].map((deleteSubtask) => ({ deleteSubtask })))("treats a $deleteSubtask delete flag as absent alongside a supported status", async ({ deleteSubtask }) => {
    const client = createMockClient();
    client.completeTask.mockResolvedValue({ success: true });
    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "update", taskId: "task-1", status: "done", deleteSubtask,
    });

    expect(raw.isError).toBeUndefined();
    expect(client.completeTask).toHaveBeenCalledWith("task-1", undefined, []);
    expectNoClientCalls(client, ["completeTask"]);
  });

  it.each([
    { fields: { status: "done", deleteSubtask: "false" }, error: "deleteSubtask must be true or false" },
    { fields: { status: "done", subtaskId: "sub-1", deleteSubtask: true }, error: "Cannot combine status with Task metadata" },
  ])("refuses $fields before any client call, naming: $error", async ({ fields, error }) => {
    const client = createMockClient();
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", ...fields });

    expect(raw.isError).toBe(true);
    expect(raw.content[0].text).toContain(error);
    expectNoClientCalls(client);
  });

  it.each(TASK_UPDATE_STATUSES)("treats a null completion as omitted beside status %s", async (status) => {
    const outcome = async (fields: Record<string, unknown>) => {
      const client = createMockClient();
      for (const name of ["startTask", "submitTask", "approveTask", "completeTask", "failTask"]) {
        (client[name as keyof typeof client] as vi.Mock).mockResolvedValue({
          success: true, task: { id: "task-1", assignedAgentId: null },
        });
      }
      const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", status, ...fields });
      return [raw.isError, raw.content[0].text, Object.values(client).flatMap((fn) => (fn as vi.Mock).mock.calls)];
    };

    // Same answer and the same client calls as a status transition that omits completion.
    expect(await outcome({ subtaskCompleted: null })).toEqual(await outcome({}));
  });

  it.each([true, false])("refuses subtaskCompleted=%s together with deleteSubtask=true before any client call, metadata present", async (subtaskCompleted) => {
    const client = createMockClient();
    // A resolving Task PATCH: on the base tree a string flag reported success.
    client.updateTask.mockResolvedValue({ task: { id: "task-1", assignedAgentId: null } });
    client.updateSubtask.mockResolvedValue({ subtask: { id: "sub-1" } });
    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "update",
      taskId: "task-1",
      subtaskCompleted,
      title: "Renamed",
      version: 3,
      subtaskId: "sub-1",
      deleteSubtask: true,
    });

    expect(raw.isError).toBe(true);
    expect(raw.content[0].text).toContain("Cannot combine subtaskCompleted with deleteSubtask");
    expect(raw.content[0].text).toContain("separate update call");
    expectNoClientCalls(client);
  });

  it.each(["true", "false", "", 1, {}])("rejects non-boolean subtaskCompleted %j before any client call", async (subtaskCompleted) => {
    const client = createMockClient();
    client.updateTask.mockResolvedValue({ task: { id: "task-1", assignedAgentId: null } });
    client.updateSubtask.mockResolvedValue({ subtask: { id: "sub-1" } });
    for (const fields of [{ title: "Renamed" }, { subtaskId: "sub-1" }, { subtaskId: "sub-1", deleteSubtask: true }]) {
      const raw = await TASK_DISPATCH_HANDLER(client, {
        action: "update",
        taskId: "task-1",
        subtaskCompleted,
        ...fields,
      });

      expect(raw.isError).toBe(true);
      expect(raw.content[0].text).toContain("must be true or false");
    }
    expectNoClientCalls(client);
  });

  const artifact = { type: "pr", url: "https://github.com/pr/1", description: "Fix PR" };
  it.each([
    { fields: { artifacts: [] } },
    { fields: { status: "submitted", result: "done", artifacts: [artifact] } },
    { fields: { status: "done", reviewNote: "ok", artifacts: [artifact] } },
    { fields: { subtaskId: "sub-1", subtaskCompleted: true, artifacts: [artifact] } },
  ])("rejects artifacts on update %j before any client call", async ({ fields }) => {
    const client = createMockClient();
    client.submitTask.mockResolvedValue({ success: true });
    client.completeTask.mockResolvedValue({ success: true });
    client.updateTask.mockResolvedValue({ task: { id: "task-1", assignedAgentId: null } });
    client.updateSubtask.mockResolvedValue({ subtask: { id: "sub-1" } });
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", ...fields });
    expect(raw.isError).toBe(true);
    expect(raw.content[0].text).toContain("action=submit");
    expect(raw.content[0].text).toContain("action=complete");
    for (const name of ["submitTask", "completeTask", "updateTask", "updateSubtask"] as const) {
      expect(client[name]).not.toHaveBeenCalled();
    }
    expectNoClientCalls(client);
  });

  // A malformed Subtask input is refused for what it is before the empty
  // capabilities clear beside it is weighed as a combination.
  it.each([
    { fields: { requiredCapabilities: [], subtaskId: "sub-1", deleteSubtask: "false" }, error: "deleteSubtask must be true or false" },
    { fields: { requiredCapabilities: [], subtaskId: "sub-1", subtaskTitle: null }, error: "subtaskTitle must be a string." },
  ])("refuses $fields for the malformed Subtask input before the capabilities-clear combination", async ({ fields, error }) => {
    const client = createMockClient();
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", ...fields });

    expect(raw.isError).toBe(true);
    expect(raw.content[0].text).toContain(error);
    expect(raw.content[0].text).not.toContain("requiredCapabilities");
    expectNoClientCalls(client);
  });

  it("rejects an empty requiredCapabilities clear combined with a Subtask operation", async () => {
    const client = createMockClient();
    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "update", taskId: "task-1", subtaskId: "sub-1", subtaskCompleted: true, requiredCapabilities: [],
    });
    expect(raw.isError).toBe(true);
    expect(raw.content[0].text).toContain("separate update calls");
    expect(client.updateSubtask).not.toHaveBeenCalled();
    expect(client.updateTask).not.toHaveBeenCalled();
    expectNoClientCalls(client);
  });

  it.each([
    { label: "status-free result", args: { result: "done text" }, field: "result", validStatus: "submitted", action: "submit" },
    { label: "status-free reviewNote", args: { reviewNote: "note" }, field: "reviewNote", validStatus: "done", action: "complete" },
    { label: "status-free failureReason", args: { failureReason: "why" }, field: "failureReason", validStatus: "failed", action: "fail" },
    { label: "done + result", args: { status: "done", result: "done text" }, field: "result", validStatus: "submitted", action: "submit" },
    { label: "submitted + reviewNote", args: { status: "submitted", reviewNote: "note" }, field: "reviewNote", validStatus: "done", action: "complete" },
    { label: "in_progress + failureReason", args: { status: "in_progress", failureReason: "why" }, field: "failureReason", validStatus: "failed", action: "fail" },
    { label: "failed + result", args: { status: "failed", result: "done text" }, field: "result", validStatus: "submitted", action: "submit" },
    { label: "Subtask + result", args: { subtaskId: "sub-1", subtaskCompleted: true, result: "done text" }, field: "result", validStatus: "submitted", action: "submit" },
    { label: "Subtask + reviewNote", args: { subtaskId: "sub-1", subtaskCompleted: true, reviewNote: "note" }, field: "reviewNote", validStatus: "done", action: "complete" },
    { label: "Subtask + failureReason", args: { subtaskId: "sub-1", subtaskCompleted: true, failureReason: "why" }, field: "failureReason", validStatus: "failed", action: "fail" },
  ])("rejects $label before any client call", async ({ args, field, validStatus, action }) => {
    const client = createMockClient();
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", ...args });
    expect(raw.isError).toBe(true);
    expect(raw.content[0].text).toContain(field);
    expect(raw.content[0].text).toContain(`"${validStatus}"`);
    expect(raw.content[0].text).toContain(`action=${action}`);
    expectNoClientCalls(client);
  });

  it("rejects an empty-string result on a status-free update", async () => {
    const client = createMockClient();
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", result: "" });
    expect(raw.isError).toBe(true);
    expect(raw.content[0].text).toContain("result");
    expect(raw.content[0].text).toContain(`"submitted"`);
    expect(raw.content[0].text).toContain("action=submit");
    expectNoClientCalls(client);
  });

  it("reports an unsupported status before a status-bound field error", async () => {
    const client = createMockClient();
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", status: "bogus", result: "done text" });
    expect(raw.isError).toBe(true);
    expect(raw.content[0].text).toContain(`Invalid status "bogus"`);
    expectNoClientCalls(client);
  });

  it("names every owner when several status-bound fields are supplied together", async () => {
    const client = createMockClient();
    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "update", taskId: "task-1", result: "done text", failureReason: "why",
    });
    expect(raw.isError).toBe(true);
    for (const text of ["result", `"submitted"`, "action=submit", "failureReason", `"failed"`, "action=fail"]) {
      expect(raw.content[0].text).toContain(text);
    }
    expectNoClientCalls(client);
  });

  it("treats null status-bound fields as absent on a status-free update", async () => {
    const client = createMockClient();
    client.updateTask.mockResolvedValue({ task: { id: "task-1", assignedAgentId: null } });
    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "update", taskId: "task-1", title: "Renamed", result: null, reviewNote: null, failureReason: null,
    });
    expect(raw.isError).toBeUndefined();
    expect(client.updateTask).toHaveBeenCalledTimes(1);
  });

  it("still clears requiredCapabilities when sent alone", async () => {
    const client = createMockClient();
    client.updateTask.mockResolvedValue({ task: { id: "task-1", assignedAgentId: null } });
    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "update", taskId: "task-1", requiredCapabilities: [],
    });
    expect(raw.isError).toBeUndefined();
    expect(client.updateTask).toHaveBeenCalledTimes(1);
    expect(client.updateTask).toHaveBeenCalledWith(
      "task-1", expect.objectContaining({ requiredCapabilities: [] }),
    );
  });

  it.each([
    { fields: { title: "Renamed" }, callsTask: true, callsSubtask: false },
    { fields: { title: "Renamed", status: null }, callsTask: true, callsSubtask: false },
    { fields: { subtaskId: "sub-1", subtaskCompleted: true }, callsTask: false, callsSubtask: true },
    { fields: { subtaskId: "sub-1", subtaskTitle: "Step", title: "Renamed" }, callsTask: true, callsSubtask: true },
    { fields: { subtaskId: "sub-1", subtaskCompleted: false, deleteSubtask: false }, callsTask: false, callsSubtask: true },
    { fields: { subtaskId: "", title: "Renamed" }, callsTask: true, callsSubtask: false },
    { fields: { subtaskId: null, subtaskCompleted: null, title: "Renamed" }, callsTask: true, callsSubtask: false },
  ])("keeps status-free update %j working", async ({ fields, callsTask, callsSubtask }) => {
    const client = createMockClient();
    client.updateTask.mockResolvedValue({ task: { id: "task-1", assignedAgentId: null } });
    client.updateSubtask.mockResolvedValue({ subtask: { id: "sub-1" } });

    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", ...fields });

    expect(raw.isError).toBeUndefined();
    expect(client.updateTask).toHaveBeenCalledTimes(callsTask ? 1 : 0);
    expect(client.updateSubtask).toHaveBeenCalledTimes(callsSubtask ? 1 : 0);
  });
});

describe("task dispatch update — subtask operations", () => {
  /** One refused update: an error naming every fragment, and no client call at all. */
  const refusal = async (fields: Record<string, unknown>, ...fragments: string[]) => {
    const client = createMockClient();
    // Resolving writes: on the base tree these requests reported success.
    client.updateTask.mockResolvedValue({ task: { id: "task-1", assignedAgentId: null } });
    client.updateSubtask.mockResolvedValue({ subtask: { id: "sub-1" } });
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", ...fields });
    expect(raw.isError).toBe(true);
    for (const fragment of fragments) expect(raw.content[0].text, fragment).toContain(fragment);
    expectNoClientCalls(client);
  };

  // Every Subtask operation the update action honors, with the one request a
  // valid target makes. Only `subtaskId` and `subtaskCompleted` are advertised;
  // rename, reorder, reassign and delete are raw inputs the served descriptor omits.
  const OPERATIONS: Array<[string, Record<string, unknown>, Record<string, unknown> | "delete"]> = [
    ["subtaskTitle", { subtaskTitle: "Renamed" }, { title: "Renamed" }],
    ["subtaskOrder", { subtaskOrder: 2 }, { order: 2 }],
    ["subtaskAssigneeId", { subtaskAssigneeId: "agent-2" }, { assigneeId: "agent-2" }],
    ["subtaskAssigneeId", { subtaskAssigneeId: null }, { assigneeId: null }], // the explicit clear
    ["subtaskCompleted", { subtaskCompleted: true }, { completed: true }],
    ["subtaskCompleted", { subtaskCompleted: false }, { completed: false }],
    ["deleteSubtask", { deleteSubtask: true }, "delete"],
  ];
  const NO_TARGET = [
    ["missing", {}],
    ["empty", { subtaskId: "" }],
    ["whitespace", { subtaskId: "  " }],
    ["null", { subtaskId: null }],
    ["non-string", { subtaskId: 42 }],
  ] as const;

  it.each(
    OPERATIONS.flatMap(([name, operation]) =>
      NO_TARGET.map(([target, id]) => ({ name, operation, target, fields: { ...id, ...operation } })),
    ),
  )("refuses $name $operation with a subtaskId that is $target, before any client call: Task metadata not applied", async ({ name, operation, target, fields }) => {
    await refusal(
      { ...fields, title: "Renamed", version: 3 },
      `${name} without a nonblank subtaskId`,
      "Nothing was updated",
      "separate update call",
    );
  });

  it.each(OPERATIONS.map(([name, operation, request]) => ({ name, operation, request })))("applies $name $operation with a valid target as one request carrying only that operation", async ({ operation, request }) => {
    const client = createMockClient();
    client.updateSubtask.mockResolvedValue({ subtask: { id: "sub-1" } });
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", subtaskId: "sub-1", ...operation });

    expect(raw.isError).toBeUndefined();
    expect(JSON.parse(raw.content[0].text)).toEqual({ success: true });
    const method = request === "delete" ? "deleteSubtask" : "updateSubtask";
    expectNoClientCalls(client, [method]);
    expect(client[method].mock.calls).toStrictEqual([
      request === "delete" ? ["task-1", "sub-1"] : ["task-1", "sub-1", request],
    ]);
  });

  // A delete flag that is not the boolean `true` or `false` may never delete.
  const NOT_BOOLEAN = [
    ["string false", "false"],
    ["string true", "true"],
    ["string no", "no"],
    ["empty string", ""],
    ["number one", 1],
    ["number zero", 0],
    ["array", [false]],
    ["object", {}],
  ] as const;
  const beside = (deleteSubtask: unknown): Array<[string, Record<string, unknown>]> => [
    ["no target", { deleteSubtask }],
    ["a target", { subtaskId: "sub-1", deleteSubtask }],
    ["a target and Task metadata", { subtaskId: "sub-1", deleteSubtask, title: "Renamed" }],
    ["a target and a completion", { subtaskId: "sub-1", deleteSubtask, subtaskCompleted: true }],
    ["a status", { status: "done", deleteSubtask }],
  ];
  it.each(
    NOT_BOOLEAN.flatMap(([label, deleteSubtask]) =>
      beside(deleteSubtask).map(([shares, fields]) => ({ label, deleteSubtask, shares, fields })),
    ),
  )("refuses the $label delete flag $deleteSubtask with $shares before any client call", async ({ fields }) => {
    await refusal(fields, "deleteSubtask must be true or false", "Nothing was updated");
  });

  it.each([
    ["false", { deleteSubtask: false }],
    ["null", { deleteSubtask: null }],
  ])("treats a %s delete flag as absent: beside a bare target nothing is updated and nothing is deleted", async (_label, fields) => {
    await refusal({ subtaskId: "sub-1", ...fields }, "Nothing was updated");
  });

  it.each([false, null].map((deleteSubtask) => ({ deleteSubtask })))("applies a completion beside a $deleteSubtask delete flag without deleting", async ({ deleteSubtask }) => {
    const client = createMockClient();
    client.updateSubtask.mockResolvedValue({ subtask: { id: "sub-1" } });
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", subtaskId: "sub-1", subtaskCompleted: true, deleteSubtask });

    expect(raw.isError).toBeUndefined();
    expectNoClientCalls(client, ["updateSubtask"]);
    expect(client.updateSubtask.mock.calls).toStrictEqual([["task-1", "sub-1", { completed: true }]]);
  });

  // A null rename or order cannot be stored; every other off-type value is refused alike.
  // A raw value whose type the operation cannot carry, with the values its refusal names.
  const OFF_TYPE = [
    { name: "subtaskTitle", value: null, accepted: "a string" },
    { name: "subtaskTitle", value: ["Renamed"], accepted: "a string" },
    { name: "subtaskOrder", value: null, accepted: "a number" },
    { name: "subtaskOrder", value: "2", accepted: "a number" },
    { name: "subtaskAssigneeId", value: 7, accepted: "a string or null" },
    { name: "subtaskCompleted", value: 1, accepted: "true or false" },
  ] as const;
  it.each(OFF_TYPE)("refuses $name $value before any client call", async ({ name, value, accepted }) => {
    await refusal({ subtaskId: "sub-1", [name]: value, title: "Renamed" }, `${name} must be ${accepted}.`, "Nothing was updated");
  });

  const NOTHING = [
    ["all-absent request", {}],
    ["bare subtaskId", { subtaskId: "sub-1" }],
    ["whitespace subtaskId", { subtaskId: "  " }],
    ["null subtaskId", { subtaskId: null }],
    ["null completion beside a bare subtaskId", { subtaskId: "sub-1", subtaskCompleted: null }],
    ["false delete flag alone", { deleteSubtask: false }],
    ["false delete flag beside a bare subtaskId", { subtaskId: "sub-1", deleteSubtask: false }],
  ] as const;
  it.each(NOTHING.map(([label, fields]) => ({ label, fields })))("refuses a $label with nothing updated and no client call", async ({ fields }) => {
    await refusal(fields, "Nothing was updated", "Task metadata", "subtaskId");
  });

  // An advertised update input alone keeps main's answer, whatever its value:
  // whether it counts as a change is #1097's. The refusal above is
  // for requests made only of the Subtask target and its raw inputs.
  it.each([
    { label: "a version alone", fields: { version: 3 } },
    { label: "a version beside a bare subtaskId", fields: { subtaskId: "sub-1", version: 3 } },
    { label: "a null completion alone", fields: { subtaskCompleted: null } },
    { label: "a null status alone", fields: { status: null } },
  ])("keeps main's answer for $label: one Task request, no Subtask request", async ({ fields }) => {
    const client = createMockClient();
    client.updateTask.mockResolvedValue({ task: { id: "task-1", assignedAgentId: null } });
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", ...fields });

    expect(raw.isError).toBeUndefined();
    expect(client.updateTask).toHaveBeenCalledTimes(1);
    expect(client.updateSubtask).not.toHaveBeenCalled();
    expect(client.deleteSubtask).not.toHaveBeenCalled();
  });

  // The advertised update inputs the handler reads. Sent alone, each keeps
  // main's answer: this contract's refusal is for requests made only of the
  // Subtask target and its raw inputs, so it never reaches an advertised field.
  const ADVERTISED_UPDATE_INPUTS = [
    "title", "description", "priority", "requiredDomain", "requiredCapabilities", "estimatedMinutes",
    "version", "status", "failureReason", "result", "reviewNote", "executionToken", "subtaskCompleted",
  ].map((name) => ({ name }));

  it.each(ADVERTISED_UPDATE_INPUTS)("$name is a served input of orcy_habitat_task", ({ name }) => {
    expect(Object.keys(TASK_DISPATCH_TOOL.inputSchema.properties ?? {})).toContain(name);
  });

  it.each(ADVERTISED_UPDATE_INPUTS)("keeps main's answer for a null $name alone: never this contract's refusal", async ({ name }) => {
    const client = createMockClient();
    client.updateTask.mockResolvedValue({ task: { id: "task-1", assignedAgentId: null } });
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", [name]: null });

    expect(raw.content[0].text).not.toContain("Nothing was updated");
    expect(client.updateSubtask).not.toHaveBeenCalled();
    expect(client.deleteSubtask).not.toHaveBeenCalled();
  });

  it.each([["sub-1"], ["  "], [null]])("sends no Subtask request beside Task metadata when subtaskId is %j", async (subtaskId) => {
    const client = createMockClient();
    client.updateTask.mockResolvedValue({ task: { id: "task-1", assignedAgentId: null } });
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", subtaskId, title: "Renamed" });

    expect(raw.isError).toBeUndefined();
    expect(client.updateTask).toHaveBeenCalledTimes(1);
    expect(client.updateSubtask).not.toHaveBeenCalled();
    expect(client.deleteSubtask).not.toHaveBeenCalled();
  });

  // A null on an advertised input stays main's "absent" and never reaches the wire.
  it.each([
    ["subtaskCompleted", { subtaskCompleted: null }, { title: "Renamed" }],
    ["deleteSubtask", { deleteSubtask: null }, { title: "Renamed" }],
  ] as const)("never forwards a null $name beside a rename", async (_name, fields, body) => {
    const client = createMockClient();
    client.updateSubtask.mockResolvedValue({ subtask: { id: "sub-1" } });
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", subtaskId: "sub-1", subtaskTitle: "Renamed", ...fields });

    expect(raw.isError).toBeUndefined();
    expectNoClientCalls(client, ["updateSubtask"]);
    expect(client.updateSubtask.mock.calls).toStrictEqual([["task-1", "sub-1", body]]);
  });

  // Inputs that never reach the Task request. Alone they keep main's answer;
  // beside a Subtask ID they add no request, as on main.
  const OFF_WIRE = [
    ["a null status", { status: null }],
    ["an execution token", { executionToken: "token" }],
    ["a null result", { result: null }],
    ["a null review note", { reviewNote: null }],
    ["a null failure reason", { failureReason: null }],
    ["a null completion", { subtaskCompleted: null }],
  ] as const;

  it.each(OFF_WIRE.map(([label, fields]) => ({ label, fields })))("sends no Task request beside an applied operation for $label", async ({ fields }) => {
    const client = createMockClient();
    client.updateSubtask.mockResolvedValue({ subtask: { id: "sub-1" } });
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", subtaskId: "sub-1", subtaskTitle: "Renamed", ...fields });

    expect(raw.isError).toBeUndefined();
    expect(JSON.parse(raw.content[0].text)).toEqual({ success: true });
    expectNoClientCalls(client, ["updateSubtask"]);
    expect(client.updateSubtask.mock.calls).toStrictEqual([["task-1", "sub-1", { title: "Renamed" }]]);
  });

  it.each(OFF_WIRE.map(([label, fields]) => ({ label, fields })))("refuses a bare subtaskId beside $label: nothing is sent", async ({ fields }) => {
    await refusal({ subtaskId: "sub-1", ...fields }, "Nothing was updated");
  });

  // A Subtask ID that is no target (null, empty, whitespace, not a string)
  // counts as omitted for the Task request, as it does for the target check.
  // Beside an input that never reaches the Task wire the request is that input
  // alone and keeps main's answer; only a well-formed bare ID is refused (the
  // rows above).
  const NO_TARGET_ID = [
    ["null", null],
    ["empty", ""],
    ["whitespace", "  "],
    ["non-string", 42],
  ] as const;

  it.each(
    NO_TARGET_ID.flatMap(([id, subtaskId]) => OFF_WIRE.map(([label, fields]) => ({ id, subtaskId, label, fields }))),
  )("keeps main's answer for $label beside a $id subtaskId: one Task request, no Subtask request", async ({ subtaskId, fields }) => {
    const client = createMockClient();
    client.updateTask.mockResolvedValue({ task: { id: "task-1", assignedAgentId: null } });
    const raw = await TASK_DISPATCH_HANDLER(client, { action: "update", taskId: "task-1", subtaskId, ...fields });

    expect(raw.isError).toBeUndefined();
    expect(client.updateTask).toHaveBeenCalledTimes(1);
    expect(client.updateSubtask).not.toHaveBeenCalled();
    expect(client.deleteSubtask).not.toHaveBeenCalled();
  });

  // A deletion shares its call with no other Subtask operation: the delete
  // request cannot carry one, and success would report a change that never
  // happened.
  it.each([
    { operation: { subtaskTitle: "Renamed" }, error: "Cannot combine subtaskTitle with deleteSubtask" },
    { operation: { subtaskOrder: 2 }, error: "Cannot combine subtaskOrder with deleteSubtask" },
    { operation: { subtaskAssigneeId: "agent-2" }, error: "Cannot combine subtaskAssigneeId with deleteSubtask" },
    { operation: { subtaskAssigneeId: null }, error: "Cannot combine subtaskAssigneeId with deleteSubtask" },
    { operation: { subtaskTitle: "Renamed", subtaskOrder: 2 }, error: "Cannot combine subtaskTitle, subtaskOrder with deleteSubtask" },
    { operation: { subtaskCompleted: true }, error: "Cannot combine subtaskCompleted with deleteSubtask" },
  ])("refuses deleteSubtask together with $operation before any client call", async ({ operation, error }) => {
    await refusal({ subtaskId: "sub-1", ...operation, deleteSubtask: true, title: "Renamed" }, error, "Nothing was updated", "separate update calls");
  });

  it("names the missing target before the deletion combination", async () => {
    await refusal({ subtaskTitle: "Renamed", deleteSubtask: true }, "Cannot apply subtaskTitle, deleteSubtask without a nonblank subtaskId. Nothing was updated");
  });

  it("names every operation refused for a missing target: the specific refusal before the generic one", async () => {
    await refusal(
      { subtaskTitle: "Renamed", subtaskOrder: 2, deleteSubtask: true },
      "Cannot apply subtaskTitle, subtaskOrder, deleteSubtask without a nonblank subtaskId. Nothing was updated",
    );
  });

  it("sends one Subtask request carrying exactly the operations present", async () => {
    const client = createMockClient();
    client.updateSubtask.mockResolvedValue({ subtask: { id: "sub-1" } });
    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "update", taskId: "task-1", subtaskId: "sub-1",
      subtaskTitle: "Renamed", subtaskOrder: 2, subtaskAssigneeId: null, subtaskCompleted: true, deleteSubtask: false,
    });

    expect(raw.isError).toBeUndefined();
    expect(JSON.parse(raw.content[0].text)).toEqual({ success: true });
    expectNoClientCalls(client, ["updateSubtask"]);
    expect(client.updateSubtask.mock.calls).toStrictEqual([
      ["task-1", "sub-1", { title: "Renamed", order: 2, assigneeId: null, completed: true }],
    ]);
  });

  it("sends Task metadata beside that combined Subtask request, to the Subtask first", async () => {
    const client = createMockClient();
    client.updateSubtask.mockResolvedValue({ subtask: { id: "sub-1" } });
    client.updateTask.mockResolvedValue({ task: { id: "task-1", assignedAgentId: null } });
    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "update", taskId: "task-1", subtaskId: "sub-1",
      subtaskTitle: "Renamed", subtaskOrder: 2, subtaskAssigneeId: null, subtaskCompleted: true, deleteSubtask: false, title: "Task renamed",
    });

    expect(raw.isError).toBeUndefined();
    expect(client.updateSubtask.mock.calls).toStrictEqual([
      ["task-1", "sub-1", { title: "Renamed", order: 2, assigneeId: null, completed: true }],
    ]);
    expect(client.updateTask).toHaveBeenCalledTimes(1);
    expect(client.updateSubtask.mock.invocationCallOrder[0]).toBeLessThan(client.updateTask.mock.invocationCallOrder[0]!);
  });

  // A Subtask operation and Task metadata share one call: Subtask first, Task second.
  const WITH_METADATA = [
    ["subtaskCompleted", { subtaskCompleted: false }, { completed: false }],
    ["subtaskTitle", { subtaskTitle: "Step" }, { title: "Step" }],
  ] as const;
  const sharedCall = (operation: Record<string, unknown>) => ({ action: "update", taskId: "task-1", subtaskId: "sub-1", title: "Renamed", ...operation });

  it.each(WITH_METADATA.map(([name, operation, request]) => ({ name, operation, request })))("sends $name with Task metadata to the Subtask first, then the Task", async ({ operation, request }) => {
    const client = createMockClient();
    client.updateSubtask.mockResolvedValue({ subtask: { id: "sub-1" } });
    client.updateTask.mockResolvedValue({ task: { id: "task-1", assignedAgentId: null } });

    const raw = await TASK_DISPATCH_HANDLER(client, sharedCall(operation));

    expect(raw.isError).toBeUndefined();
    expect(client.updateSubtask.mock.calls).toStrictEqual([["task-1", "sub-1", request]]);
    expect(client.updateTask.mock.calls).toStrictEqual([
      ["task-1", { title: "Renamed", description: undefined, priority: undefined, requiredDomain: undefined, requiredCapabilities: undefined, version: undefined, estimatedMinutes: undefined }],
    ]);
    expect(client.updateSubtask.mock.invocationCallOrder[0]).toBeLessThan(client.updateTask.mock.invocationCallOrder[0]!);
  });

  it.each(WITH_METADATA.map(([name, operation, request]) => ({ name, operation, request })))("keeps the Task update error visible and the applied $name when the Task update fails: no rollback", async ({ operation, request }) => {
    const client = createMockClient();
    client.updateSubtask.mockResolvedValue({ subtask: { id: "sub-1" } });
    client.updateTask.mockRejectedValue(new Error("409 VERSION_CONFLICT"));

    const raw = await TASK_DISPATCH_HANDLER(client, sharedCall(operation));

    expect(raw.isError).toBe(true);
    expect(raw.content[0].text).toContain("409 VERSION_CONFLICT");
    expectNoClientCalls(client, ["updateSubtask", "updateTask"]);
    expect(client.updateSubtask.mock.calls).toStrictEqual([["task-1", "sub-1", request]]);
    expect(client.updateTask).toHaveBeenCalledTimes(1);
  });
});

describe("task dispatch review decisions (approve/reject)", () => {
  const mockTask = { id: "task-1", status: "approved" as const, assignedAgentId: null };

  it("approve calls client.approveTask (canonical POST) and returns the enriched task", async () => {
    const client = createMockClient();
    client.approveTask.mockResolvedValue({ task: mockTask });
    client.getAgentById.mockResolvedValue(null);

    const raw = await TASK_DISPATCH_HANDLER(client, { action: "approve", taskId: "task-1" });
    const result = JSON.parse(raw.content[0].text);

    expect(client.approveTask).toHaveBeenCalledWith("task-1");
    expect(result).toEqual({ success: true, task: { ...mockTask, assignedAgentName: null } });
  });

  it("reject calls client.rejectTask with the reason and returns the enriched task", async () => {
    const client = createMockClient();
    const rejected = { ...mockTask, status: "rejected" as const };
    client.rejectTask.mockResolvedValue({ task: rejected });
    client.getAgentById.mockResolvedValue(null);

    const raw = await TASK_DISPATCH_HANDLER(client, {
      action: "reject",
      taskId: "task-1",
      reason: "Tests are missing",
    });
    const result = JSON.parse(raw.content[0].text);

    expect(client.rejectTask).toHaveBeenCalledWith("task-1", "Tests are missing");
    expect(result).toEqual({ success: true, task: { ...rejected, assignedAgentName: null } });
  });

  it("reject without a reason is rejected by required-parameter validation", async () => {
    const client = createMockClient();

    const raw = await TASK_DISPATCH_HANDLER(client, { action: "reject", taskId: "task-1" });

    expect(raw.isError).toBe(true);
    expect(raw.content[0].text).toContain("missing required parameters: reason");
    expect(client.rejectTask).not.toHaveBeenCalled();
  });

  it("review actions never send an executionToken", async () => {
    const client = createMockClient();
    client.approveTask.mockResolvedValue({ task: mockTask });
    client.getAgentById.mockResolvedValue(null);

    await TASK_DISPATCH_HANDLER(client, {
      action: "approve",
      taskId: "task-1",
      executionToken: "should-be-ignored",
    });

    // Token-free by contract: the handler passes only taskId — admission is
    // reviewer-row-bound, not claim-epoch-bound.
    expect(client.approveTask).toHaveBeenCalledWith("task-1");
  });

  const assignedTask = (status: "submitted" | "approved") => ({
    id: "task-1",
    status,
    assignedAgentId: "agent-1",
  });

  it.each(["approve", "update"] as const)(
    "%s returns the committed partial receipt with a null name when the post-decision lookup fails",
    async (action) => {
      const client = createMockClient();
      const committed = assignedTask("submitted");
      client.approveTask.mockResolvedValue({ task: committed });
      client.getAgentById.mockRejectedValue(new ApiClientError(503, "lookup unavailable"));

      const raw =
        action === "approve"
          ? await TASK_DISPATCH_HANDLER(client, { action, taskId: "task-1" })
          : await TASK_DISPATCH_HANDLER(client, {
              action,
              taskId: "task-1",
              status: "approved",
            });

      expect(raw.isError).toBeFalsy();
      expect(JSON.parse(raw.content[0].text)).toEqual({
        success: true,
        task: { ...committed, assignedAgentName: null },
      });
      expect(client.approveTask).toHaveBeenCalledTimes(1);
      expect(client.getAgentById).toHaveBeenCalledWith("agent-1");
    },
  );

  it.each(["approve", "update"] as const)(
    "%s returns the committed final receipt with a null name when the post-decision lookup fails",
    async (action) => {
      const client = createMockClient();
      const committed = assignedTask("approved");
      client.approveTask.mockResolvedValue({ task: committed });
      client.getAgentById.mockRejectedValue(new ApiClientError(503, "lookup unavailable"));

      const raw =
        action === "approve"
          ? await TASK_DISPATCH_HANDLER(client, { action, taskId: "task-1" })
          : await TASK_DISPATCH_HANDLER(client, {
              action,
              taskId: "task-1",
              status: "approved",
            });

      expect(raw.isError).toBeFalsy();
      expect(JSON.parse(raw.content[0].text)).toEqual({
        success: true,
        task: { ...committed, assignedAgentName: null },
      });
      expect(client.approveTask).toHaveBeenCalledTimes(1);
      expect(client.getAgentById).toHaveBeenCalledWith("agent-1");
    },
  );

  it.each(["approve", "update"] as const)(
    "%s preserves the healthy display name and null for a missing name",
    async (action) => {
      const client = createMockClient();
      const committed = assignedTask("approved");
      client.approveTask.mockResolvedValue({ task: committed });
      client.getAgentById.mockResolvedValueOnce({
        agent: { id: "agent-1", name: "Reviewer Agent" },
      });

      const call = () =>
        action === "approve"
          ? TASK_DISPATCH_HANDLER(client, { action, taskId: "task-1" })
          : TASK_DISPATCH_HANDLER(client, { action, taskId: "task-1", status: "approved" });

      const healthy = await call();
      expect(healthy.isError).toBeFalsy();
      expect(JSON.parse(healthy.content[0].text)).toEqual({
        success: true,
        task: { ...committed, assignedAgentName: "Reviewer Agent" },
      });

      client.getAgentById.mockResolvedValueOnce(null);
      const absent = await call();
      expect(absent.isError).toBeFalsy();
      expect(JSON.parse(absent.content[0].text)).toEqual({
        success: true,
        task: { ...committed, assignedAgentName: null },
      });
      expect(client.approveTask).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["approve", "update"] as const)(
    "%s keeps a genuine decision refusal as an error and performs no lookup",
    async (action) => {
      const client = createMockClient();
      client.approveTask.mockRejectedValue(new ApiClientError(403, "Not a reviewer"));

      const raw =
        action === "approve"
          ? await TASK_DISPATCH_HANDLER(client, { action, taskId: "task-1" })
          : await TASK_DISPATCH_HANDLER(client, {
              action,
              taskId: "task-1",
              status: "approved",
            });

      expect(raw.isError).toBe(true);
      expect(raw.content[0].text).toContain("API 403");
      expect(client.approveTask).toHaveBeenCalledTimes(1);
      expect(client.getAgentById).not.toHaveBeenCalled();
    },
  );
});
