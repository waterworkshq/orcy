import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { KanbanApiClient } from "../api.js";
import { enrichTaskWithAgentName, enrichTaskWithOptionalAgentName } from "./enrichment.js";
import { PRIORITY_LEVELS, TASK_UPDATE_STATUSES } from "./constants.js";

/**
 * @requires TaskClient
 */
export const BOARD_UPDATE_TASK_TOOL: Tool = {
  name: "board_update_task",
  description:
    "Update a task's METADATA fields only (title, description, priority, requiredDomain, " +
    "requiredCapabilities, estimatedMinutes, version). " +
    "Artifacts are not accepted here — send them with action=submit or action=complete. " +
    "Lifecycle status transitions are NOT available here — use dedicated lifecycle tools instead: " +
    "board_claim_task (claim), board_submit_task (submit for review), board_complete_task (mark done), " +
    "board_retry_task (retry), or board_fail_task (fail). " +
    "SUBTASKS: Provide subtaskId to update/delete a specific subtask. " +
    "set subtaskCompleted=true/false to toggle completion, subtaskTitle to rename, " +
    "subtaskAssigneeId to reassign, subtaskOrder to reorder. " +
    "deleteSubtask=true to delete a subtask. " +
    "Supports optimistic locking — include version from your last read to prevent lost updates.",
  inputSchema: {
    type: "object",
    properties: {
      taskId: {
        type: "string",
        description: "The UUID of the task to update",
      },
      title: {
        type: "string",
        description: "Updated task title (clear, actionable imperative)",
        minLength: 1,
        maxLength: 200,
      },
      description: {
        type: "string",
        description: "Updated detailed description",
        maxLength: 5000,
      },
      priority: {
        type: "string",
        enum: [...PRIORITY_LEVELS],
        description: "Updated priority",
      },
      requiredDomain: {
        type: "string",
        description: "Required agent domain (e.g., frontend, backend, devops)",
      },
      requiredCapabilities: {
        type: "array",
        items: { type: "string" },
        description: 'Required agent capabilities (e.g., ["typescript", "react"])',
      },
      version: {
        type: "number",
        description:
          "Expected version for optimistic locking. If the task has been modified since you last read it, the update will fail.",
      },
      estimatedMinutes: {
        type: "number",
        description: "Optional estimated time to complete the task in minutes",
      },
      status: {
        type: "string",
        enum: [...TASK_UPDATE_STATUSES],
        description:
          'Transition task status. Use "in_progress" after claiming. "submitted" to submit work for review. "approved" to approve a submitted task. "done" to mark an approved task as done. "failed" when the task cannot be completed.',
      },
      failureReason: {
        type: "string",
        description:
          'Required when status="failed". Describes why the task could not be completed.',
      },
      result: {
        type: "string",
        description: 'Summary of what was accomplished. Used with status="submitted".',
      },
      reviewNote: {
        type: "string",
        description: 'Review note when status="done".',
      },
      subtaskId: {
        type: "string",
        description: "Operate on a specific subtask (required for subtask updates)",
      },
      subtaskTitle: {
        type: "string",
        description: "Rename a subtask",
      },
      subtaskCompleted: {
        type: "boolean",
        description: "Mark a subtask as completed (true) or reopen it (false)",
      },
      subtaskOrder: {
        type: "number",
        description: "Change a subtask's sort order",
      },
      subtaskAssigneeId: {
        type: "string",
        description: "Reassign a subtask to a different agent (provide agent UUID)",
      },
      deleteSubtask: {
        type: "boolean",
        description: "Set true to permanently delete a subtask (requires subtaskId)",
      },
      executionToken: {
        type: "string",
        description:
          "executionToken from your claim response, or from your successful rework start response after rejection (task.executionToken); never a fresh task GET. Required for status transitions (in_progress/submitted/failed) on tokened tasks; omitted or wrong token returns 409 EPOCH_MISMATCH.",
      },
    },
    required: ["taskId"],
  },
};

/**
 * @requires TaskClient
 */
export async function habitatUpdateTask(
  client: KanbanApiClient,
  args: {
    taskId: string;
    title?: string;
    description?: string;
    priority?: "low" | "medium" | "high" | "critical";
    requiredDomain?: string | null;
    requiredCapabilities?: string[];
    version?: number;
    estimatedMinutes?: number;
    status?: "in_progress" | "submitted" | "approved" | "done" | "failed";
    failureReason?: string;
    result?: string;
    reviewNote?: string;
    subtaskId?: string;
    subtaskTitle?: string;
    subtaskCompleted?: boolean;
    subtaskOrder?: number;
    subtaskAssigneeId?: string;
    deleteSubtask?: boolean;
    executionToken?: string | null;
  },
) {
  const suppliedArtifacts = (args as { artifacts?: unknown }).artifacts;
  if (suppliedArtifacts !== undefined && suppliedArtifacts !== null) {
    throw new Error(
      "Cannot supply artifacts with action=update; send artifacts with action=submit or action=complete to link them.",
    );
  }
  if (
    args.status !== undefined &&
    args.status !== null &&
    !TASK_UPDATE_STATUSES.includes(args.status)
  ) {
    throw new Error(
      `Invalid status ${JSON.stringify(args.status)}. Valid status transitions: ${TASK_UPDATE_STATUSES.join(", ")}.`,
    );
  }
  const STATUS_BOUND_FIELDS = [
    { field: "result", status: "submitted", action: "submit" },
    { field: "reviewNote", status: "done", action: "complete" },
    { field: "failureReason", status: "failed", action: "fail" },
  ] as const;
  const unconsumedFields = STATUS_BOUND_FIELDS.filter(({ field, status }) => {
    const value: unknown = args[field];
    return value !== undefined && value !== null && args.status !== status;
  });
  if (unconsumedFields.length === 1) {
    const { field, status, action } = unconsumedFields[0];
    throw new Error(
      `Cannot supply ${field} unless status is "${status}"; send it with status: "${status}" or action=${action}.`,
    );
  }
  if (unconsumedFields.length > 1) {
    const owners = unconsumedFields
      .map(({ field, status, action }) => `${field} only with status "${status}" (action=${action})`)
      .join(" and ");
    throw new Error(
      `Cannot supply ${unconsumedFields.map(({ field }) => field).join(", ")} together; ${owners}. Send only the field your chosen transition consumes.`,
    );
  }
  if (
    args.subtaskId &&
    Array.isArray(args.requiredCapabilities) &&
    args.requiredCapabilities.length === 0
  ) {
    throw new Error(
      "Cannot combine an empty requiredCapabilities clear with a Subtask operation; send the Task clear and the Subtask changes as separate update calls.",
    );
  }

  const STATUS_HANDLERS = {
    in_progress: async () => {
      const result = await client.startTask(args.taskId, args.executionToken ?? null);
      const enrichedTask = await enrichTaskWithOptionalAgentName(client, result.task);
      return { success: true, task: enrichedTask };
    },
    submitted: async () => {
      await client.submitTask(args.taskId, args.result ?? "", [], args.executionToken ?? null);
      return { success: true };
    },
    approved: async () => {
      // Canonical review decision (POST /approve) — never a status-direct
      // PATCH (the update schema is strict and carries no `status`).
      const result = await client.approveTask(args.taskId);
      // The decision has committed: the display-name lookup is optional and
      // must not hide the acknowledged receipt (partial or final).
      const enrichedTask = await enrichTaskWithOptionalAgentName(client, result.task);
      return { success: true, task: enrichedTask };
    },
    done: async () => {
      await client.completeTask(args.taskId, args.reviewNote, []);
      return { success: true };
    },
    failed: async () => {
      const result = await client.failTask(
        args.taskId,
        args.failureReason ?? "Task failed",
        args.executionToken ?? null,
      );
      const enrichedTask = await enrichTaskWithAgentName(client, result.task);
      return { success: true, task: enrichedTask };
    },
  } satisfies Record<
    (typeof TASK_UPDATE_STATUSES)[number],
    () => Promise<{ success: true; task?: any } | { success: true }>
  >;

  const hasTaskLevelFields =
    args.title !== undefined ||
    args.description !== undefined ||
    args.priority !== undefined ||
    args.requiredDomain !== undefined ||
    (args.requiredCapabilities !== undefined && args.requiredCapabilities.length > 0) ||
    args.estimatedMinutes !== undefined ||
    args.version !== undefined;

  if (args.status !== undefined && args.status !== null) {
    const hasSubtaskFields =
      args.subtaskId !== undefined ||
      args.subtaskTitle !== undefined ||
      args.subtaskCompleted != null ||
      args.subtaskOrder !== undefined ||
      args.subtaskAssigneeId !== undefined ||
      (args.deleteSubtask !== undefined && args.deleteSubtask !== false);
    if (hasTaskLevelFields || args.requiredCapabilities !== undefined || hasSubtaskFields) {
      throw new Error(
        "Cannot combine status with Task metadata, version, or Subtask fields; send the status transition and the other changes as separate update calls.",
      );
    }
    // Sound: the early guard admits only TASK_UPDATE_STATUSES members.
    return STATUS_HANDLERS[args.status as (typeof TASK_UPDATE_STATUSES)[number]]();
  }

  // Any explicit value is a completion request: it must be a boolean, must name
  // its Subtask and cannot share the call with a deletion (same truthiness as
  // the delete branch below). A null is absent, like a null status. A status
  // transition alongside it never reaches here — the status branch above
  // refuses that combination first.
  if (args.subtaskCompleted !== undefined && args.subtaskCompleted !== null) {
    if (typeof args.subtaskCompleted !== "boolean") {
      throw new Error(
        "subtaskCompleted must be true or false. Nothing was updated; resend with subtaskCompleted as true or false, or omit it.",
      );
    }
    if (typeof args.subtaskId !== "string" || args.subtaskId.trim() === "") {
      throw new Error(
        "Cannot apply subtaskCompleted without a nonblank subtaskId. Nothing was updated; resend with the Subtask's subtaskId, or send Task metadata alone as a separate update call.",
      );
    }
    if (args.deleteSubtask) {
      throw new Error(
        "Cannot combine subtaskCompleted with deleteSubtask. Nothing was updated; send the Subtask completion and the Subtask deletion as separate update calls.",
      );
    }
  }

  if (args.subtaskId) {
    if (args.deleteSubtask) {
      await client.deleteSubtask(args.taskId, args.subtaskId);
    } else {
      await client.updateSubtask(args.taskId, args.subtaskId, {
        title: args.subtaskTitle,
        completed: args.subtaskCompleted ?? undefined,
        order: args.subtaskOrder,
        assigneeId: args.subtaskAssigneeId,
      });
    }
  }

  if (!hasTaskLevelFields && args.subtaskId) {
    return { success: true };
  }

  const result = await client.updateTask(args.taskId, {
    title: args.title,
    description: args.description,
    priority: args.priority,
    requiredDomain: args.requiredDomain,
    requiredCapabilities: args.requiredCapabilities,
    version: args.version,
    estimatedMinutes: args.estimatedMinutes,
  });
  const enrichedTask = await enrichTaskWithOptionalAgentName(client, result.task);
  return { success: true, task: enrichedTask };
}

/**
 * @requires TaskClient
 */
export const BOARD_DELETE_TASK_TOOL: Tool = {
  name: "board_delete_task",
  description:
    "Delete a task from a feature. Only tasks with no dependents (no other tasks depend on this one) can be deleted. " +
    "This action is permanent and cannot be undone. Use with caution.",
  inputSchema: {
    type: "object",
    properties: {
      taskId: {
        type: "string",
        description: "The UUID of the task to delete",
      },
    },
    required: ["taskId"],
  },
};

/**
 * @requires TaskClient
 */
export async function habitatDeleteTask(client: KanbanApiClient, args: { taskId: string }) {
  await client.deleteTask(args.taskId);
  return { success: true, taskId: args.taskId, message: `Task ${args.taskId} deleted` };
}
