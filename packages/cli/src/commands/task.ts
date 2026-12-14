import { randomUUID } from "node:crypto";
import { api } from "../client.js";
import { ApiClientError, normalizeTaskId } from "@orcy/shared";
import { withErrorHandling } from "../error-handler.js";

/** Publication refusals that the SAME attempt key resumes; every other refusal is terminal. */
const RESUMABLE_OUTCOMES = new Set(["guard_mismatch", "governance_denied"]);

/**
 * The CLI failure for a refusal served by `POST /missions/:missionId/task-publications`.
 * The served body is kept verbatim so its veto, errors or reasons stay readable.
 */
function refusalError(body: Record<string, unknown>, attemptKey: string): Error {
  const retry = RESUMABLE_OUTCOMES.has(String(body.outcome))
    ? `Retry with --attempt-key ${attemptKey}.`
    : "Send corrected input under a new key: omit --attempt-key.";
  return new Error(
    `Task publication refused (${body.outcome}); this request created no Task. ${retry}\n${JSON.stringify(body)}`,
  );
}

/** The JSON body an API error carried, or `null` when it is not JSON. */
function errorBody(err: unknown): Record<string, unknown> | null {
  if (!(err instanceof ApiClientError)) return null;
  try {
    const body = JSON.parse(err.message.replace(/^API \d+: /, ""));
    return body !== null && typeof body === "object" ? body : null;
  } catch {
    return null;
  }
}

/** The publication body a non-2xx error carried, or `null` for any other failure. */
function refusedPublication(err: unknown): Record<string, unknown> | null {
  const body = errorBody(err);
  return typeof body?.outcome === "string" && typeof body?.attemptId === "string" ? body : null;
}

/**
 * Whether the API answered that the request was invalid. Its schema refusing
 * the input (an unknown priority) and a database constraint refusing the
 * request are both served as `VALIDATION_ERROR`.
 */
function inputRejected(err: unknown): boolean {
  return errorBody(err)?.code === "VALIDATION_ERROR";
}

/**
 * What to print after the request failed without a publication refusal. The
 * client reports only its last attempt, so a refusal cannot show that an
 * earlier attempt published nothing. Either way the key resends the same
 * input without publishing it twice.
 */
function failureNote(err: unknown, attemptKey: string): string {
  const resend = `rerun the same command with --attempt-key ${attemptKey}.`;
  if (inputRejected(err)) {
    return `The API rejected this request as invalid; correct the reported problem before rerunning. To resend it exactly as given, ${resend}`;
  }
  return answeredWithRefusal(err)
    ? `To resend this exact input without creating a second Task, ${resend}`
    : `The request failed before its outcome was known. Rerun the same command with --attempt-key ${attemptKey} to resume it; a new key can create a second Task.`;
}

/**
 * Whether the server's last answer refused the request itself (a 4xx other
 * than a timeout). The shared client reports only its last attempt, which says
 * nothing about an earlier one. Any other failure — a lost answer, a timeout,
 * a server error, a success body that cannot be read — leaves the outcome
 * unknown.
 */
function answeredWithRefusal(err: unknown): boolean {
  return err instanceof ApiClientError && err.status >= 400 && err.status < 500 && err.status !== 408;
}

/** Registers the `orcy task` subcommands (list, create, claim, submit, quality gates) on the given {@link Command}. */
export function registerTaskCommands(program: any) {
  const task = program.command("task").description("Task operations");

  task
    .command("list-in-mission")
    .description("List all tasks within a mission")
    .argument("<missionId>", "Mission UUID")
    .action(
      withErrorHandling(async (missionId: string) => {
        const result = await api.get<any>(`/api/missions/${missionId}/tasks`);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("create-in-mission")
    .description("Create a task within a mission")
    .argument("<missionId>", "Mission UUID")
    .argument("<title>", "Task title")
    .option("--description <desc>", "Task description")
    .option("--priority <priority>", "Priority (low, medium, high, critical)")
    .option(
      "--domain <domain>",
      "Required agent domain (frontend, backend, devops, testing, fullstack)",
    )
    .option("--capabilities <caps>", "Comma-separated required capabilities")
    .option("--estimated-minutes <n>", "Estimated time in minutes")
    .option(
      "--attempt-key <key>",
      "Key of an earlier identical request to resend (default: a new key per invocation)",
    )
    .action(
      withErrorHandling(async (missionId: string, title: string, options: any) => {
        // One key per invocation: the shared client's own retries resend this
        // body, and the route resumes the attempt instead of publishing twice.
        // Trimmed once: the server matches the key verbatim, so a padded copy
        // of a printed key would name a new attempt and publish a second Task.
        const attemptKey = (options.attemptKey ?? randomUUID()).trim();
        if (attemptKey === "") throw new Error("--attempt-key must not be blank.");
        const body: Record<string, any> = { attemptKey, title };
        if (options.description) body.description = options.description;
        if (options.priority) body.priority = options.priority;
        if (options.domain) body.requiredDomain = options.domain;
        if (options.capabilities)
          body.requiredCapabilities = options.capabilities.split(",").map((s: string) => s.trim());
        if (options.estimatedMinutes !== undefined) {
          const minutes = Number(options.estimatedMinutes);
          // The route accepts a null estimate, so an unparsable value would
          // otherwise create the Task without one.
          if (!Number.isInteger(minutes) || minutes <= 0) {
            throw new Error("--estimated-minutes must be a positive whole number of minutes.");
          }
          body.estimatedMinutes = minutes;
        }
        let publication: any;
        try {
          publication = await api.post<any>(
            `/api/missions/${encodeURIComponent(missionId)}/task-publications`,
            body,
            "replay-safe",
          );
        } catch (err) {
          const refused = refusedPublication(err);
          if (refused) throw refusalError(refused, attemptKey);
          console.error(failureNote(err, attemptKey));
          throw err;
        }
        // A replayed refusal is served as HTTP 200 with the stored veto or
        // errors and no Task; only a Task id marks a publication as successful.
        if (typeof publication.taskId !== "string") throw refusalError(publication, attemptKey);
        console.log(JSON.stringify(publication, null, 2));
        if (publication.recovering) {
          console.error(
            `Task committed and still settling (${publication.recoveringState}). ` +
              `Rerun the same command with --attempt-key ${attemptKey} to read the settled outcome.`,
          );
        }
      }),
    );

  task
    .command("update")
    .description("Update task fields")
    .argument("<taskId>", "Task UUID")
    .option("--title <title>", "New title")
    .option("--description <desc>", "New description (an empty value clears it)")
    .option("--priority <priority>", "New priority")
    .option("--domain <domain>", "New required domain")
    .option(
      "--capabilities <caps>",
      "New comma-separated required capabilities (an empty value clears them)",
    )
    .option("--estimated-minutes <n>", "New estimated minutes")
    .option("--version <n>", "Optimistic locking version")
    .action(
      withErrorHandling(async (taskId: string, options: any) => {
        // A null estimate is accepted by the update schema and would clear the
        // stored value; a null version is rejected by the server. Refuse an
        // unparsable value here either way, as create-in-mission does.
        const estimatedMinutes =
          options.estimatedMinutes === undefined ? undefined : Number(options.estimatedMinutes);
        if (
          estimatedMinutes !== undefined &&
          (!Number.isInteger(estimatedMinutes) || estimatedMinutes <= 0)
        ) {
          throw new Error("--estimated-minutes must be a positive whole number of minutes.");
        }
        const version = options.version === undefined ? undefined : Number(options.version);
        if (
          version !== undefined &&
          (options.version.trim() === "" || !Number.isInteger(version))
        ) {
          throw new Error("--version must be a whole number.");
        }
        const body: Record<string, any> = {};
        if (options.title) body.title = options.title;
        // An option passed with an empty value is an explicit clear, not an
        // omission: only `undefined` (option not given) leaves the field alone.
        if (options.description !== undefined) body.description = options.description;
        if (options.priority) body.priority = options.priority;
        if (options.domain !== undefined) body.requiredDomain = options.domain;
        if (options.capabilities !== undefined)
          body.requiredCapabilities =
            options.capabilities.trim() === ""
              ? []
              : options.capabilities.split(",").map((s: string) => s.trim());
        if (estimatedMinutes !== undefined) body.estimatedMinutes = estimatedMinutes;
        if (version !== undefined) body.version = version;
        const normId = normalizeTaskId(taskId);
        const result = await api.patch<any>(`/api/tasks/${normId}`, body);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("delete")
    .description("Delete a task")
    .argument("<taskId>", "Task UUID")
    .action(
      withErrorHandling(async (taskId: string) => {
        const normId = normalizeTaskId(taskId);
        await api.delete(`/api/tasks/${normId}`);
        console.log(JSON.stringify({ success: true, taskId }, null, 2));
      }),
    );

  task
    .command("claim")
    .description("Claim a task atomically")
    .argument("<taskId>", "Task UUID")
    .action(
      withErrorHandling(async (taskId: string) => {
        const normId = normalizeTaskId(taskId);
        const result = await api.post<any>(`/api/tasks/${normId}/claim`);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("start")
    .description("Start working on a claimed task")
    .argument("<taskId>", "Task UUID")
    .option(
      "--execution-token <token>",
      "Execution token from your claim output, or your rework start output after rejection (task.executionToken); required on tokened tasks",
    )
    .action(
      withErrorHandling(async (taskId: string, options: { executionToken?: string }) => {
        const normId = normalizeTaskId(taskId);
        // No token given → NO body at all (the route's historical no-body
        // shape); token given verbatim as the sole field.
        const body =
          options.executionToken !== undefined
            ? { executionToken: options.executionToken }
            : undefined;
        const result = await api.post<any>(`/api/tasks/${normId}/start`, body);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("submit")
    .description("Submit task for review")
    .argument("<taskId>", "Task UUID")
    .option("--result <result>", "Summary of what was accomplished")
    .option("--artifact-type <type>", "Artifact type (pr, commit, file, screenshot, log)")
    .option("--artifact-url <url>", "Artifact URL")
    .option("--artifact-desc <desc>", "Artifact description")
    .option(
      "--execution-token <token>",
      "Execution token from your claim output, or your rework start output after rejection (task.executionToken); required on tokened tasks",
    )
    .action(
      withErrorHandling(async (taskId: string, options: any) => {
        const normId = normalizeTaskId(taskId);
        const artifacts: any[] = [];
        if (options.artifactType || options.artifactUrl) {
          artifacts.push({
            type: options.artifactType ?? "file",
            url: options.artifactUrl ?? "",
            description: options.artifactDesc ?? "",
          });
        }
        const body: Record<string, any> = {
          result: options.result ?? "",
          artifacts,
        };
        if (options.executionToken !== undefined) body.executionToken = options.executionToken;
        const result = await api.post<any>(`/api/tasks/${normId}/submit`, body);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("complete")
    .description("Self-approve a submitted task (gated completion)")
    .argument("<taskId>", "Task UUID")
    .option("--review-note <note>", "Review note")
    .option("--artifact-type <type>", "Artifact type")
    .option("--artifact-url <url>", "Artifact URL")
    .option("--artifact-desc <desc>", "Artifact description")
    .action(
      withErrorHandling(async (taskId: string, options: any) => {
        const normId = normalizeTaskId(taskId);
        const artifacts: any[] = [];
        if (options.artifactType || options.artifactUrl) {
          artifacts.push({
            type: options.artifactType ?? "file",
            url: options.artifactUrl ?? "",
            description: options.artifactDesc ?? "",
          });
        }
        const result = await api.post<any>(`/api/tasks/${normId}/complete`, {
          reviewNote: options.reviewNote,
          artifacts,
        });
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("approve")
    .description("Approve a submitted task (review authorization)")
    .argument("<taskId>", "Task UUID")
    .action(
      withErrorHandling(async (taskId: string) => {
        const normId = normalizeTaskId(taskId);
        // Empty-object body: the approve schema is an object, so a missing
        // body is a 400 validation error, not an empty decision.
        const result = await api.post<any>(`/api/tasks/${normId}/approve`, {});
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("reject")
    .description("Reject a submitted task back for rework (review authorization)")
    .argument("<taskId>", "Task UUID")
    .requiredOption("--reason <reason>", "Why the task is rejected (1-1000 chars)")
    .action(
      withErrorHandling(async (taskId: string, options: { reason: string }) => {
        const normId = normalizeTaskId(taskId);
        const result = await api.post<any>(`/api/tasks/${normId}/reject`, {
          reason: options.reason,
        });
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("release")
    .description("Release a claimed task back to the pool")
    .argument("<taskId>", "Task UUID")
    .option("--reason <reason>", "Why the task is being released")
    .option(
      "--execution-token <token>",
      "Execution token from your claim output, or your rework start output after rejection (task.executionToken); required on tokened tasks",
    )
    .action(
      withErrorHandling(
        async (taskId: string, options: { reason?: string; executionToken?: string }) => {
          const normId = normalizeTaskId(taskId);
          const body: Record<string, any> = { reason: options.reason ?? "" };
          if (options.executionToken !== undefined) body.executionToken = options.executionToken;
          const result = await api.post<any>(`/api/tasks/${normId}/release`, body);
          console.log(JSON.stringify(result, null, 2));
        },
      ),
    );

  task
    .command("retry")
    .description("Retry a failed task")
    .argument("<taskId>", "Task UUID")
    .action(
      withErrorHandling(async (taskId: string) => {
        const normId = normalizeTaskId(taskId);
        const result = await api.post<any>(`/api/tasks/${normId}/retry`);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("fail")
    .description("Mark a task as failed")
    .argument("<taskId>", "Task UUID")
    .argument("<reason>", "Why the task failed")
    .option(
      "--execution-token <token>",
      "Execution token from your claim output, or your rework start output after rejection (task.executionToken); required on tokened tasks",
    )
    .action(
      withErrorHandling(
        async (taskId: string, reason: string, options: { executionToken?: string }) => {
          const normId = normalizeTaskId(taskId);
          const body: Record<string, any> = { reason };
          if (options.executionToken !== undefined) body.executionToken = options.executionToken;
          const result = await api.post<any>(`/api/tasks/${normId}/fail`, body);
          console.log(JSON.stringify(result, null, 2));
        },
      ),
    );

  task
    .command("get-context")
    .description("Get full task context with feature and siblings")
    .argument("<taskId>", "Task UUID")
    .action(
      withErrorHandling(async (taskId: string) => {
        const normId = normalizeTaskId(taskId);
        const result = await api.get<any>(`/api/tasks/${normId}`);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("get-events")
    .description("Get task event history")
    .argument("<taskId>", "Task UUID")
    .option("--limit <n>", "Max events", "20")
    .option("--offset <n>", "Events to skip", "0")
    .action(
      withErrorHandling(async (taskId: string, options: { limit: string; offset: string }) => {
        const normId = normalizeTaskId(taskId);
        const result = await api.get<any>(
          `/api/tasks/${normId}/events?limit=${options.limit}&offset=${options.offset}`,
        );
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("get-comments")
    .description("Get comments on a task")
    .argument("<taskId>", "Task UUID")
    .option("--limit <n>", "Max comments", "50")
    .option("--offset <n>", "Comments to skip", "0")
    .action(
      withErrorHandling(async (taskId: string, options: { limit: string; offset: string }) => {
        const normId = normalizeTaskId(taskId);
        const result = await api.get<any>(
          `/api/tasks/${normId}/comments?limit=${options.limit}&offset=${options.offset}`,
        );
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("add-comment")
    .description("Add a comment to a task")
    .argument("<taskId>", "Task UUID")
    .argument("<content>", "Comment text")
    .option("--parent-id <id>", "Parent comment UUID to reply to")
    .action(
      withErrorHandling(async (taskId: string, content: string, options: { parentId?: string }) => {
        const normId = normalizeTaskId(taskId);
        const body: Record<string, any> = { content };
        if (options.parentId) body.parentId = options.parentId;
        const result = await api.post<any>(`/api/tasks/${normId}/comments`, body);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("get-time-report")
    .description("Get time tracking report for a task")
    .argument("<taskId>", "Task UUID")
    .action(
      withErrorHandling(async (taskId: string) => {
        const normId = normalizeTaskId(taskId);
        const result = await api.get<any>(`/api/tasks/${normId}/time-report`);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("get-blocked-status")
    .description("Check if a task is blocked by dependencies")
    .argument("<taskId>", "Task UUID")
    .action(
      withErrorHandling(async (taskId: string) => {
        const normId = normalizeTaskId(taskId);
        const result = await api.get<any>(`/api/tasks/${normId}/blocked-status`);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("get-approval-status")
    .description("Check if a task can be approved")
    .argument("<taskId>", "Task UUID")
    .action(
      withErrorHandling(async (taskId: string) => {
        const normId = normalizeTaskId(taskId);
        const result = await api.get<any>(`/api/tasks/${normId}/approval-status`);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("add-dependency")
    .description("Add a task dependency")
    .argument("<taskId>", "Task UUID")
    .argument("<dependsOnTaskId>", "UUID of the task that must be completed first")
    .action(
      withErrorHandling(async (taskId: string, dependsOnTaskId: string) => {
        const normId = normalizeTaskId(taskId);
        const result = await api.post<any>(`/api/tasks/${normId}/dependencies`, {
          dependsOnTaskId,
        });
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("remove-dependency")
    .description("Remove a task dependency")
    .argument("<taskId>", "Task UUID")
    .argument("<dependencyTaskId>", "UUID of the dependency to remove")
    .action(
      withErrorHandling(async (taskId: string, dependencyTaskId: string) => {
        const normId = normalizeTaskId(taskId);
        const result = await api.delete<any>(
          `/api/tasks/${normId}/dependencies/${dependencyTaskId}`,
        );
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("get-quality-checklist")
    .description("Get quality checklist for a task")
    .argument("<taskId>", "Task UUID")
    .action(
      withErrorHandling(async (taskId: string) => {
        const normId = normalizeTaskId(taskId);
        const result = await api.get<any>(`/api/tasks/${normId}/quality-checklist`);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("update-quality-checklist-item")
    .description("Update a quality checklist item")
    .argument("<taskId>", "Task UUID")
    .argument("<checklistId>", "Checklist UUID")
    .argument("<itemId>", "Item UUID")
    .option("--is-completed", "Mark as completed")
    .option("--evidence-url <url>", "Evidence URL")
    .option("--notes <notes>", "Notes")
    .action(
      withErrorHandling(
        async (taskId: string, checklistId: string, itemId: string, options: any) => {
          const normId = normalizeTaskId(taskId);
          const body: Record<string, any> = {};
          if (options.isCompleted !== undefined) body.isCompleted = true;
          if (options.evidenceUrl) body.evidenceUrl = options.evidenceUrl;
          if (options.notes) body.notes = options.notes;
          const result = await api.put<any>(
            `/api/tasks/${normId}/quality-checklist/${checklistId}/items/${itemId}`,
            body,
          );
          console.log(JSON.stringify(result, null, 2));
        },
      ),
    );

  task
    .command("validate-quality-gates")
    .description("Validate all quality gates for a task")
    .argument("<taskId>", "Task UUID")
    .action(
      withErrorHandling(async (taskId: string) => {
        const normId = normalizeTaskId(taskId);
        const result = await api.post<any>(
          `/api/tasks/${encodeURIComponent(normId)}/quality-checklist/validate`,
          undefined,
          "replay-safe",
        );
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("list-subtasks")
    .description("List all subtasks for a task")
    .argument("<taskId>", "Task UUID")
    .action(
      withErrorHandling(async (taskId: string) => {
        const normId = normalizeTaskId(taskId);
        const result = await api.get<any>(`/api/tasks/${normId}/subtasks`);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("create-subtask")
    .description("Create a subtask")
    .argument("<taskId>", "Task UUID")
    .argument("<title>", "Subtask title")
    .option("--assignee-id <id>", "Agent UUID to assign to")
    .action(
      withErrorHandling(async (taskId: string, title: string, options: { assigneeId?: string }) => {
        const normId = normalizeTaskId(taskId);
        const body: Record<string, any> = { title };
        if (options.assigneeId) body.assigneeId = options.assigneeId;
        const result = await api.post<any>(`/api/tasks/${normId}/subtasks`, body);
        console.log(JSON.stringify(result, null, 2));
      }),
    );

  task
    .command("delete-subtask")
    .description("Delete a subtask")
    .argument("<taskId>", "Task UUID")
    .argument("<subtaskId>", "Subtask UUID")
    .action(
      withErrorHandling(async (taskId: string, subtaskId: string) => {
        const normId = normalizeTaskId(taskId);
        await api.delete(`/api/tasks/${normId}/subtasks/${subtaskId}`);
        console.log(JSON.stringify({ success: true }, null, 2));
      }),
    );
}
