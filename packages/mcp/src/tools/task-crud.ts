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
    "Null contract: null is treated as omitted for status, executionToken, reviewNote, failureReason, artifacts, subtaskId and subtaskCompleted; null explicitly clears requiredDomain and estimatedMinutes ([] clears requiredCapabilities); null is invalid for title, description, priority, version, requiredCapabilities and result, refused before any request. A request that would change nothing is refused with Nothing was updated. " +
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
        description:
          "Updated task title (clear, actionable imperative). Null is invalid and refused before any request; omit to leave unchanged.",
        minLength: 1,
        maxLength: 200,
      },
      description: {
        type: "string",
        description:
          "Updated detailed description. Null is invalid and refused before any request; omit to leave unchanged.",
        maxLength: 5000,
      },
      priority: {
        type: "string",
        enum: [...PRIORITY_LEVELS],
        description:
          "Updated priority. Null is invalid and refused before any request; omit to leave unchanged.",
      },
      requiredDomain: {
        type: "string",
        description:
          "Required agent domain (e.g., frontend, backend, devops). Null explicitly clears it; omit to leave unchanged.",
      },
      requiredCapabilities: {
        type: "array",
        items: { type: "string" },
        description:
          'Required agent capabilities (e.g., ["typescript", "react"]). [] explicitly clears them, null is invalid and refused before any request, and omitting leaves them unchanged.',
      },
      version: {
        type: "number",
        description:
          "Expected version for optimistic locking. If the task has been modified since you last read it, the update will fail. Null is invalid and refused before any request; a version alone counts as no change.",
      },
      estimatedMinutes: {
        type: "number",
        description:
          "Optional estimated time to complete the task in minutes. Null explicitly clears it; omit to leave unchanged.",
      },
      status: {
        type: "string",
        enum: [...TASK_UPDATE_STATUSES],
        description:
          'Transition task status. Use "in_progress" after claiming. "submitted" to submit work for review. "approved" to approve a submitted task. "done" to mark an approved task as done. "failed" when the task cannot be completed. Null is treated as omitted.',
      },
      failureReason: {
        type: "string",
        description:
          'Required when status="failed". Describes why the task could not be completed. Null is treated as omitted.',
      },
      result: {
        type: "string",
        description:
          'Summary of what was accomplished. Used with status="submitted". Null is invalid and refused before any request.',
      },
      reviewNote: {
        type: "string",
        description: 'Review note when status="done". Null is treated as omitted.',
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

type SubtaskPatch = Parameters<KanbanApiClient["updateSubtask"]>[2];
type TaskPatch = Parameters<KanbanApiClient["updateTask"]>[1];

/**
 * Task-level update inputs: one null policy per field, applied once before
 * any client call. `omitted` ignores null like undefined, `clear` forwards an
 * explicit null as a change, and `invalid` refuses null before any request.
 * `is` validates a non-null value against what the field can store.
 */
const TASK_INPUTS = {
  title: { null: "invalid", accepted: "a string", is: (v: unknown) => typeof v === "string" },
  description: { null: "invalid", accepted: "a string", is: (v: unknown) => typeof v === "string" },
  priority: {
    null: "invalid",
    accepted: `one of ${PRIORITY_LEVELS.join(", ")}`,
    is: (v: unknown) =>
      typeof v === "string" && (PRIORITY_LEVELS as readonly string[]).includes(v),
  },
  requiredDomain: {
    null: "clear",
    accepted: "a string or null (null clears it)",
    is: (v: unknown) => typeof v === "string",
  },
  requiredCapabilities: {
    null: "invalid",
    accepted: "an array of strings (use [] to clear)",
    is: (v: unknown) =>
      Array.isArray(v) && v.every((capability) => typeof capability === "string"),
  },
  version: {
    null: "invalid",
    accepted: "an integer",
    is: (v: unknown) => typeof v === "number" && Number.isInteger(v),
  },
  estimatedMinutes: {
    null: "clear",
    accepted: "a positive integer or null (null clears it)",
    is: (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 1,
  },
  result: { null: "invalid", accepted: "a string", is: (v: unknown) => typeof v === "string" },
  reviewNote: { null: "omitted", accepted: "a string", is: (v: unknown) => typeof v === "string" },
  failureReason: {
    null: "omitted",
    accepted: "a string",
    is: (v: unknown) => typeof v === "string",
  },
  executionToken: {
    null: "omitted",
    accepted: "a string",
    is: (v: unknown) => typeof v === "string",
  },
} as const;
type TaskInput = keyof typeof TASK_INPUTS;
const TASK_INPUT_NAMES = Object.keys(TASK_INPUTS) as TaskInput[];

/**
 * Classifies each Task-level update input exactly once, before any client
 * call, as omitted, an effective Task change (present value or explicit
 * clear), or invalid. Every later check — status composition, status-bound
 * ownership, the no-change refusal and the forwarded Task request — reads
 * this one view. `version` is forwarded only alongside an effective metadata
 * change and never counts as one by itself.
 */
function classifyTaskInputs(args: Record<string, unknown>): {
  invalid: { field: TaskInput; accepted: string } | undefined;
  patch: TaskPatch;
  version: number | undefined;
  statusBound: { result?: string; reviewNote?: string; failureReason?: string };
  executionToken: string | undefined;
} {
  const patch: Record<string, unknown> = {};
  const statusBound: { result?: string; reviewNote?: string; failureReason?: string } = {};
  let version: number | undefined;
  let executionToken: string | undefined;
  for (const name of TASK_INPUT_NAMES) {
    const value = args[name];
    if (value === undefined) continue;
    const policy = TASK_INPUTS[name];
    if (value === null) {
      if (policy.null === "omitted") continue;
      if (policy.null === "invalid") return { invalid: { field: name, accepted: policy.accepted }, patch: {}, version: undefined, statusBound: {}, executionToken: undefined };
    } else if (!policy.is(value)) {
      return { invalid: { field: name, accepted: policy.accepted }, patch: {}, version: undefined, statusBound: {}, executionToken: undefined };
    }
    if (name === "version") version = value as number;
    else if (name === "executionToken") executionToken = value as string;
    else if (name === "result" || name === "reviewNote" || name === "failureReason") {
      statusBound[name] = value as string;
    } else patch[name] = value;
  }
  return {
    invalid: undefined,
    patch: patch as TaskPatch,
    version,
    statusBound,
    executionToken,
  };
}

/** One raw Subtask operation input: the values its refusal names, and the types that are that operation. */
const SUBTASK_OPERATIONS = {
  subtaskTitle: { accepted: "a string", is: (v: unknown) => typeof v === "string" },
  subtaskOrder: { accepted: "a number", is: (v: unknown) => typeof v === "number" },
  // A null assignee is the explicit clear.
  subtaskAssigneeId: { accepted: "a string or null", is: (v: unknown) => typeof v === "string" || v === null },
  subtaskCompleted: { accepted: "true or false", is: (v: unknown) => typeof v === "boolean" },
  deleteSubtask: { accepted: "true or false", is: (v: unknown) => typeof v === "boolean" },
} as const;
type SubtaskOperation = keyof typeof SUBTASK_OPERATIONS;
const SUBTASK_INPUTS = Object.keys(SUBTASK_OPERATIONS) as SubtaskOperation[];

/**
 * The raw values that are no operation: an omitted input; a null completion
 * and a null delete flag; a false flag, which changes nothing. A null rename
 * or order is invalid instead (it cannot be stored), a null assignee is the
 * explicit clear.
 */
const isAbsent = (name: SubtaskOperation, value: unknown): boolean =>
  value === undefined ||
  (value === null && (name === "subtaskCompleted" || name === "deleteSubtask")) ||
  (name === "deleteSubtask" && value === false);

/**
 * Classifies each raw Subtask operation input of the Task update action
 * exactly once, before any client call, as applied, absent or invalid. Only
 * `subtaskId` and `subtaskCompleted` are advertised; rename, reorder, reassign
 * and delete are honored raw inputs with the same contract. Every later check
 * reads this one classification: admission, the composition checks, whether a
 * Subtask request is sent, and exactly what it carries. A Subtask ID names a
 * target and is never an operation by itself.
 *
 * @returns the first input of an invalid type, and the operations to apply.
 */
function classifySubtaskInputs(args: Record<string, unknown>): {
  invalid: SubtaskOperation | undefined;
  applied: SubtaskOperation[];
} {
  const applied: SubtaskOperation[] = [];
  let invalid: SubtaskOperation | undefined;
  for (const name of SUBTASK_INPUTS) {
    const value = args[name];
    if (isAbsent(name, value)) continue;
    if (SUBTASK_OPERATIONS[name].is(value)) applied.push(name);
    else invalid ??= name;
  }
  return { invalid, applied };
}

/** The Subtask PATCH body: each applied input only as the field its operation supplies. */
function subtaskPatch(args: Record<string, unknown>): SubtaskPatch {
  const { subtaskTitle, subtaskOrder, subtaskAssigneeId } = args;
  return {
    ...(typeof subtaskTitle === "string" && { title: subtaskTitle }),
    ...(typeof args.subtaskCompleted === "boolean" && { completed: args.subtaskCompleted }),
    ...(typeof subtaskOrder === "number" && { order: subtaskOrder }),
    ...((typeof subtaskAssigneeId === "string" || subtaskAssigneeId === null) && {
      assigneeId: subtaskAssigneeId,
    }),
  };
}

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
    subtaskAssigneeId?: string | null;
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
  const status = args.status === null ? undefined : args.status;
  const classified = classifyTaskInputs(args as Record<string, unknown>);
  if (classified.invalid) {
    const { field, accepted } = classified.invalid;
    throw new Error(
      `${field} must be ${accepted}. Nothing was updated; resend with ${field} as ${accepted}, or omit it.`,
    );
  }

  const STATUS_BOUND_FIELDS = [
    { field: "result", status: "submitted", action: "submit" },
    { field: "reviewNote", status: "done", action: "complete" },
    { field: "failureReason", status: "failed", action: "fail" },
  ] as const;
  const unconsumedFields = STATUS_BOUND_FIELDS.filter(({ field, status: ownerStatus }) => {
    const value = classified.statusBound[field];
    return value !== undefined && status !== ownerStatus;
  });
  if (unconsumedFields.length === 1) {
    const { field, status: ownerStatus, action } = unconsumedFields[0];
    throw new Error(
      `Cannot supply ${field} unless status is "${ownerStatus}"; send it with status: "${ownerStatus}" or action=${action}.`,
    );
  }
  if (unconsumedFields.length > 1) {
    const owners = unconsumedFields
      .map(({ field, status: ownerStatus, action }) => `${field} only with status "${ownerStatus}" (action=${action})`)
      .join(" and ");
    throw new Error(
      `Cannot supply ${unconsumedFields.map(({ field }) => field).join(", ")} together; ${owners}. Send only the field your chosen transition consumes.`,
    );
  }
  // Each raw Subtask input is classified once, before any client call, and
  // every later check reads that classification. An invalid type is refused
  // first: it must not read as merely untargeted, nor be weighed as a
  // combination.
  const { invalid, applied } = classifySubtaskInputs(args);
  if (invalid) {
    const { accepted } = SUBTASK_OPERATIONS[invalid];
    throw new Error(
      `${invalid} must be ${accepted}. Nothing was updated; resend with ${invalid} as ${accepted}, or omit it.`,
    );
  }

  // A Subtask ID names a target only as a nonblank string. Any other value —
  // missing, null, blank, not a string — is no target: it never causes a
  // Subtask request and counts as omitted for the Task request.
  const target =
    typeof args.subtaskId === "string" && args.subtaskId.trim() !== "" ? args.subtaskId : undefined;

  if (
    target !== undefined &&
    Array.isArray(classified.patch.requiredCapabilities) &&
    classified.patch.requiredCapabilities.length === 0
  ) {
    throw new Error(
      "Cannot combine an empty requiredCapabilities clear with a Subtask operation; send the Task clear and the Subtask changes as separate update calls.",
    );
  }

  const STATUS_HANDLERS = {
    in_progress: async () => {
      const result = await client.startTask(args.taskId, classified.executionToken ?? null);
      const enrichedTask = await enrichTaskWithOptionalAgentName(client, result.task);
      return { success: true, task: enrichedTask };
    },
    submitted: async () => {
      await client.submitTask(args.taskId, classified.statusBound.result ?? "", [], classified.executionToken ?? null);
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
      await client.completeTask(args.taskId, classified.statusBound.reviewNote, []);
      return { success: true };
    },
    failed: async () => {
      const result = await client.failTask(
        args.taskId,
        classified.statusBound.failureReason ?? "Task failed",
        classified.executionToken ?? null,
      );
      const enrichedTask = await enrichTaskWithAgentName(client, result.task);
      return { success: true, task: enrichedTask };
    },
  } satisfies Record<
    (typeof TASK_UPDATE_STATUSES)[number],
    () => Promise<{ success: true; task?: any } | { success: true }>
  >;

  const hasTaskMetadataChange = Object.keys(classified.patch).length > 0;
  // Present Task metadata (including an explicit clear), version, or a
  // Subtask target/operation share no call with a status transition.
  const hasPresentTaskInput = hasTaskMetadataChange || classified.version !== undefined;
  const hasPresentSubtaskInput = target !== undefined || applied.length > 0;

  if (status !== undefined) {
    if (hasPresentTaskInput || hasPresentSubtaskInput) {
      throw new Error(
        "Cannot combine status with Task metadata, version, or Subtask fields; send the status transition and the other changes as separate update calls.",
      );
    }
    // Sound: the early guard admits only TASK_UPDATE_STATUSES members.
    return STATUS_HANDLERS[status as (typeof TASK_UPDATE_STATUSES)[number]]();
  }

  if (applied.length > 0) {
    // An operation needs a nonblank target. This refusal is specific, so it
    // comes before the generic one below.
    if (target === undefined) {
      throw new Error(
        `Cannot apply ${applied.join(", ")} without a nonblank subtaskId. Nothing was updated; resend with the Subtask's subtaskId, or send Task metadata alone as a separate update call.`,
      );
    }
    // A deletion shares its call with no other Subtask operation: the delete
    // request cannot carry one, and answering success would report a change
    // that never happened.
    const besideDelete = applied.filter((name) => name !== "deleteSubtask");
    if (applied.includes("deleteSubtask") && besideDelete.length > 0) {
      throw new Error(
        besideDelete.length === 1 && besideDelete[0] === "subtaskCompleted"
          ? "Cannot combine subtaskCompleted with deleteSubtask. Nothing was updated; send the Subtask completion and the Subtask deletion as separate update calls."
          : `Cannot combine ${besideDelete.join(", ")} with deleteSubtask. Nothing was updated; send the Subtask changes and the Subtask deletion as separate update calls.`,
      );
    }
    if (applied.includes("deleteSubtask")) await client.deleteSubtask(args.taskId, target);
    else await client.updateSubtask(args.taskId, target, subtaskPatch(args));
  }

  // A request with no effective change is refused before any client call:
  // a version alone, a bare Subtask ID, a false or null delete flag, an
  // omitted/null-only request, or any combination of those. Only a real
  // status transition, present Task metadata (including an explicit clear),
  // or a Subtask operation counts.
  if (!hasTaskMetadataChange) {
    if (applied.length > 0) return { success: true };
    throw new Error(
      "Nothing was updated: send Task metadata, a status transition, or a Subtask operation with its subtaskId.",
    );
  }

  const taskRequest: TaskPatch = {
    ...classified.patch,
    ...(classified.version !== undefined && { version: classified.version }),
  };
  const result = await client.updateTask(args.taskId, taskRequest);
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
