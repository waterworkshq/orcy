import { describe, it, expect, vi } from "vitest";
import { makeTask, toolProperties } from "../../test/builders.js";
import * as taskLifecycle from "../../tools/task-lifecycle.js";
import * as taskCrud from "../../tools/task-crud.js";
import * as taskDetail from "../../tools/task-detail.js";
import * as lifecycleGaps from "../../tools/lifecycle-gaps.js";
import * as subtask from "../../tools/subtask.js";
import * as mission from "../../tools/mission.js";
import * as audit from "../../tools/audit.js";
import { TASK_DISPATCH_TOOL, TASK_ACTIONS, TASK_DISPATCH_HANDLER } from "../../tools/task-dispatch.js";
import { createMockClient } from "../__fixtures__/mock-client.js";
import { ApiClientError, type Task } from "@orcy/shared";

const MISSION_ID = "00000000-0000-0000-0000-000000000001";

describe("TASK_DISPATCH_TOOL", () => {
  // The exact enum order is locked byte-for-byte by the firewall snapshot
  // (task-firewall.test.ts); here we only assert the derived set matches the
  // handler map, so the action list has a single source (`defineActions`).
  it("includes every action in the enum (derived from TASK_ACTIONS)", () => {
    const actionProp = toolProperties(TASK_DISPATCH_TOOL).action as {
      enum?: string[];
    };
    expect(actionProp.enum).toHaveLength(43);
    expect(new Set(actionProp.enum)).toEqual(new Set(Object.keys(TASK_ACTIONS)));
  });

  it("advertises limit, habitatId, and status only for supported actions", () => {
    const props = toolProperties(TASK_DISPATCH_TOOL) as Record<string, { description?: string }>;
    expect(props.limit.description).toMatch(/\(action=get-events, action=get-comments\)$/);
    expect(props.habitatId.description).toMatch(/\(action=batch-assign, action=batch-set-priority, action=batch-delete\)$/);
    expect(props.status.description).toMatch(/action=update[;)]/);
    for (const key of ["limit", "habitatId", "status", "offset"] as const) {
      expect(props[key].description).not.toContain("list-in-mission");
    }
    expect(props.status.description).not.toMatch(/filter/i);
    expect(props.offset.description).toContain("action=get-events, action=get-comments");
  });
});

describe("TASK_ACTIONS", () => {
  describe("lifecycle actions", () => {
    it("routes claim to habitatClaimTask", () => {
      expect(TASK_ACTIONS["claim"]).toBe(taskLifecycle.habitatClaimTask);
    });

    it("routes start to habitatStartTask", () => {
      expect(TASK_ACTIONS["start"]).toBe(taskLifecycle.habitatStartTask);
    });

    it("routes submit to habitatSubmitTask", () => {
      expect(TASK_ACTIONS["submit"]).toBe(taskLifecycle.habitatSubmitTask);
    });

    it("routes complete to habitatCompleteTask", () => {
      expect(TASK_ACTIONS["complete"]).toBe(taskLifecycle.habitatCompleteTask);
    });

    it("routes approve to habitatApproveTask", () => {
      expect(TASK_ACTIONS["approve"]).toBe(taskLifecycle.habitatApproveTask);
    });

    it("routes reject to habitatRejectTask", () => {
      expect(TASK_ACTIONS["reject"]).toBe(taskLifecycle.habitatRejectTask);
    });

    it("routes release to habitatReleaseTask", () => {
      expect(TASK_ACTIONS["release"]).toBe(taskLifecycle.habitatReleaseTask);
    });

    it("routes retry to habitatRetryTask", () => {
      expect(TASK_ACTIONS["retry"]).toBe(taskLifecycle.habitatRetryTask);
    });

    it("routes fail to habitatFailTask", () => {
      expect(TASK_ACTIONS["fail"]).toBe(taskLifecycle.habitatFailTask);
    });
  });

  describe("CRUD actions", () => {
    it("routes list-in-mission to missionListTasks", () => {
      expect(TASK_ACTIONS["list-in-mission"]).toBe(mission.missionListTasks);
    });

    it("routes create-in-mission to missionCreateTask", () => {
      expect(TASK_ACTIONS["create-in-mission"]).toBe(mission.missionCreateTask);
    });

    it("publishes create-in-mission and preserves the legacy task response shape", async () => {
      const client = createMockClient();
      const publishedTask = { id: "task-published", title: "Published task" } as Task;
      vi.mocked(client.publishTaskInMission).mockResolvedValue({
        outcome: "created",
        attemptId: "attempt-1",
        taskId: publishedTask.id,
      });
      vi.mocked(client.getTask).mockResolvedValue({ task: publishedTask });
      vi.mocked(client.createTaskInMission).mockResolvedValue({
        task: { id: "task-legacy", title: "Legacy task" } as Task,
      });

      const result = await TASK_ACTIONS["create-in-mission"](client, {
        missionId: MISSION_ID,
        title: publishedTask.title,
      });

      expect(client.publishTaskInMission).toHaveBeenCalledWith(
        MISSION_ID,
        expect.objectContaining({
          attemptKey: expect.any(String),
          title: publishedTask.title,
        }),
      );
      expect(client.getTask).toHaveBeenCalledWith(publishedTask.id);
      expect(client.createTaskInMission).not.toHaveBeenCalled();
      expect(result).toEqual({ task: publishedTask });
    });

    it("does not bypass publication failures", async () => {
      const client = createMockClient();
      const conflict = new ApiClientError(409, "Publication vetoed");
      vi.mocked(client.publishTaskInMission).mockRejectedValue(conflict);

      await expect(
        TASK_ACTIONS["create-in-mission"](client, {
          missionId: MISSION_ID,
          title: "Governed task",
        }),
      ).rejects.toBe(conflict);

      expect(client.createTaskInMission).not.toHaveBeenCalled();
      expect(client.getTask).not.toHaveBeenCalled();
    });

    it("returns the committed-publication receipt through TASK_DISPATCH_HANDLER when getTask rejects", async () => {
      const client = createMockClient();
      const reloadError = new ApiClientError(503, "Service Unavailable");
      vi.mocked(client.publishTaskInMission).mockResolvedValue({
        outcome: "created",
        attemptId: "attempt-recovering",
        taskId: "task-recovering",
        recovering: true,
        recoveringState: "published_pending_observation",
      });
      vi.mocked(client.getTask).mockRejectedValue(reloadError);

      const raw = await TASK_DISPATCH_HANDLER(client, {
        action: "create-in-mission",
        missionId: MISSION_ID,
        title: "Recovering task",
      });

      expect(raw.isError).toBeUndefined();
      expect(client.publishTaskInMission).toHaveBeenCalledTimes(1);
      const sentAttemptKey = vi.mocked(client.publishTaskInMission).mock.calls[0][1].attemptKey;
      expect(sentAttemptKey).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(client.getTask).toHaveBeenCalledTimes(1);
      expect(client.getTask).toHaveBeenCalledWith("task-recovering");
      expect(client.createTaskInMission).not.toHaveBeenCalled();
      const parsed = JSON.parse(raw.content[0].text) as Record<string, unknown>;
      expect(parsed).toEqual({
        outcome: "created",
        attemptId: "attempt-recovering",
        taskId: "task-recovering",
        attemptKey: sentAttemptKey,
        recovering: true,
        recoveringState: "published_pending_observation",
        message: expect.stringMatching(/recovering.*lookup failed/i),
      });
      expect(parsed.message).toMatch(/do not retry create-in-mission/i);
    });

    it("omits recovery fields when absent on a committed publication whose follow-up read rejects", async () => {
      const client = createMockClient();
      vi.mocked(client.publishTaskInMission).mockResolvedValue({
        outcome: "created",
        attemptId: "attempt-settled",
        taskId: "task-settled",
      });
      vi.mocked(client.getTask).mockRejectedValue(new ApiClientError(503, "Service Unavailable"));

      const raw = await TASK_DISPATCH_HANDLER(client, {
        action: "create-in-mission",
        missionId: MISSION_ID,
        title: "Settled task",
      });

      expect(raw.isError).toBeUndefined();
      expect(client.publishTaskInMission).toHaveBeenCalledTimes(1);
      const sentAttemptKey = vi.mocked(client.publishTaskInMission).mock.calls[0][1].attemptKey;
      const parsed = JSON.parse(raw.content[0].text) as Record<string, unknown>;
      expect(parsed).toEqual({
        outcome: "created",
        attemptId: "attempt-settled",
        taskId: "task-settled",
        attemptKey: sentAttemptKey,
        message: expect.stringMatching(/committed.*lookup failed/i),
      });
      expect(parsed.message).not.toMatch(/recovering/i);
      expect(parsed.message).toMatch(/do not retry create-in-mission/i);
      expect("recovering" in parsed).toBe(false);
      expect("recoveringState" in parsed).toBe(false);
    });

    it("returns the reloaded task in the existing shape through TASK_DISPATCH_HANDLER on healthy reload", async () => {
      const client = createMockClient();
      const publishedTask = { id: "task-healthy", title: "Healthy task" } as Task;
      vi.mocked(client.publishTaskInMission).mockResolvedValue({
        outcome: "created",
        attemptId: "attempt-healthy",
        taskId: publishedTask.id,
      });
      vi.mocked(client.getTask).mockResolvedValue({ task: publishedTask });

      const raw = await TASK_DISPATCH_HANDLER(client, {
        action: "create-in-mission",
        missionId: MISSION_ID,
        title: publishedTask.title,
      });

      expect(raw.isError).toBeUndefined();
      expect(client.publishTaskInMission).toHaveBeenCalledTimes(1);
      expect(client.getTask).toHaveBeenCalledTimes(1);
      expect(client.getTask).toHaveBeenCalledWith(publishedTask.id);
      expect(JSON.parse(raw.content[0].text)).toEqual({ task: publishedTask });
    });

    it("keeps a pre-commitment publication failure as a tool error through TASK_DISPATCH_HANDLER", async () => {
      const client = createMockClient();
      vi.mocked(client.publishTaskInMission).mockRejectedValue(
        new ApiClientError(409, "Publication vetoed"),
      );

      const raw = await TASK_DISPATCH_HANDLER(client, {
        action: "create-in-mission",
        missionId: MISSION_ID,
        title: "Blocked task",
      });

      expect(raw.isError).toBe(true);
      expect(raw.content[0].text).toContain("Publication vetoed");
      expect(client.getTask).not.toHaveBeenCalled();
      expect(client.createTaskInMission).not.toHaveBeenCalled();
    });

    it("keeps a committed-shape outcome without a taskId as a tool error through TASK_DISPATCH_HANDLER", async () => {
      const client = createMockClient();
      vi.mocked(client.publishTaskInMission).mockResolvedValue({
        outcome: "created",
        attemptId: "attempt-no-id",
      });

      const raw = await TASK_DISPATCH_HANDLER(client, {
        action: "create-in-mission",
        missionId: MISSION_ID,
        title: "Missing task id",
      });

      expect(raw.isError).toBe(true);
      expect(raw.content[0].text).toContain("attempt-no-id");
      expect(raw.content[0].text).toContain("without a task id");
      expect(client.getTask).not.toHaveBeenCalled();
    });

    it("routes update to habitatUpdateTask", () => {
      expect(TASK_ACTIONS["update"]).toBe(taskCrud.habitatUpdateTask);
    });

    it("routes delete to habitatDeleteTask", () => {
      expect(TASK_ACTIONS["delete"]).toBe(taskCrud.habitatDeleteTask);
    });
  });

  describe("detail actions", () => {
    it("routes get-context to habitatGetTaskContext", () => {
      expect(TASK_ACTIONS["get-context"]).toBe(taskDetail.habitatGetTaskContext);
    });

    it("routes get-events to habitatGetTaskEvents", () => {
      expect(TASK_ACTIONS["get-events"]).toBe(taskDetail.habitatGetTaskEvents);
    });

    it("routes get-comments to habitatGetTaskComments", () => {
      expect(TASK_ACTIONS["get-comments"]).toBe(taskDetail.habitatGetTaskComments);
    });

    it("routes add-comment to habitatAddTaskComment", () => {
      expect(TASK_ACTIONS["add-comment"]).toBe(taskDetail.habitatAddTaskComment);
    });
  });

  describe("query actions", () => {
    it("routes get-time-report to habitatGetTaskTimeReport", () => {
      expect(TASK_ACTIONS["get-time-report"]).toBe(lifecycleGaps.habitatGetTaskTimeReport);
    });

    it("routes get-blocked-status to habitatGetTaskBlockedStatus", () => {
      expect(TASK_ACTIONS["get-blocked-status"]).toBe(lifecycleGaps.habitatGetTaskBlockedStatus);
    });

    it("routes get-approval-status to habitatGetTaskApprovalStatus", () => {
      expect(TASK_ACTIONS["get-approval-status"]).toBe(lifecycleGaps.habitatGetTaskApprovalStatus);
    });
  });

  describe("dependency actions", () => {
    it("routes add-dependency to habitatAddTaskDependency", () => {
      expect(TASK_ACTIONS["add-dependency"]).toBe(lifecycleGaps.habitatAddTaskDependency);
    });

    it("routes remove-dependency to habitatRemoveTaskDependency", () => {
      expect(TASK_ACTIONS["remove-dependency"]).toBe(lifecycleGaps.habitatRemoveTaskDependency);
    });
  });

  describe("quality checklist actions", () => {
    it("routes get-quality-checklist to habitatGetTaskQualityChecklist", () => {
      expect(TASK_ACTIONS["get-quality-checklist"]).toBe(
        lifecycleGaps.habitatGetTaskQualityChecklist,
      );
    });

    it("routes update-quality-checklist-item to habitatUpdateQualityChecklistItem", () => {
      expect(TASK_ACTIONS["update-quality-checklist-item"]).toBe(
        lifecycleGaps.habitatUpdateQualityChecklistItem,
      );
    });

    it("routes validate-quality-gates to habitatValidateQualityGates", () => {
      expect(TASK_ACTIONS["validate-quality-gates"]).toBe(
        lifecycleGaps.habitatValidateQualityGates,
      );
    });
  });

  describe("subtask actions", () => {
    it("routes list-subtasks to habitatListTaskSubtasks", () => {
      expect(TASK_ACTIONS["list-subtasks"]).toBe(subtask.habitatListTaskSubtasks);
    });

    it("routes create-subtask to habitatCreateTaskSubtask", () => {
      expect(TASK_ACTIONS["create-subtask"]).toBe(subtask.habitatCreateTaskSubtask);
    });

    it("routes delete-subtask to habitatDeleteTaskSubtask", () => {
      expect(TASK_ACTIONS["delete-subtask"]).toBe(subtask.habitatDeleteTaskSubtask);
    });
  });

  describe("audit actions", () => {
    it("routes get-audit-bundle to habitatGetTaskAuditBundle", () => {
      expect(TASK_ACTIONS["get-audit-bundle"]).toBe(audit.habitatGetTaskAuditBundle);
    });
  });

  it("has exactly 43 actions", () => {
    expect(Object.keys(TASK_ACTIONS)).toHaveLength(43);
  });

  it("every action maps to a function", () => {
    for (const handler of Object.values(TASK_ACTIONS)) {
      expect(typeof handler).toBe("function");
    }
  });

  it("reports the exported task registry's actions when dispatch rejects an unknown action", async () => {
    const result = await TASK_DISPATCH_HANDLER(createMockClient(), { action: "new-action" });

    expect(result).toEqual({
      isError: true,
      content: [{
        type: "text",
        text: `Unknown action: new-action. Valid actions: ${Object.keys(TASK_ACTIONS).join(", ")}`,
      }],
    });
  });

  it.each([
    { action: "list-in-mission", args: { missionId: MISSION_ID, limit: 1 }, method: "listTasksInMission" as const, expectedCall: [MISSION_ID],
      mock: (client: ReturnType<typeof createMockClient>) => client.listTasksInMission.mockResolvedValue({ tasks: [makeTask({ id: "t-1" }), makeTask({ id: "t-2" })], total: 2 }) },
    { action: "get-comments", args: { taskId: "t-1", limit: 1, offset: 2 }, method: "getTaskComments" as const, expectedCall: ["t-1", { limit: 1, offset: 2 }],
      mock: (client: ReturnType<typeof createMockClient>) => client.getTaskComments.mockResolvedValue({ comments: [], total: 0 }) },
  ])("dispatch $action paging contract", async ({ action, args, method, expectedCall, mock }) => {
    const client = createMockClient();
    mock(client);
    const raw = await TASK_DISPATCH_HANDLER(client, { action, ...args });
    expect(raw.isError).toBeUndefined();
    expect(client[method]).toHaveBeenCalledWith(...expectedCall);
    if (action === "list-in-mission") expect(JSON.parse(raw.content[0].text).tasks).toHaveLength(2);
  });
});
