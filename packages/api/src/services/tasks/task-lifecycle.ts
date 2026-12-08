import * as taskRepo from "../../repositories/task.js";
import * as agentRepo from "../../repositories/agent.js";
import { sseBroadcaster } from "../../sse/broadcaster.js";
import * as pluginManager from "../../plugins/pluginManager.js";
import * as timeTrackingService from "../timeTrackingService.js";
import * as effortRepo from "../../repositories/effortEntry.js";
import * as qualityGateService from "../qualityGateService.js";
import * as dependencyService from "../dependencyService.js";
import type { Task, Artifact } from "../../models/index.js";
import { validateTransition, mergeArtifacts, validateAgentCapabilities } from "./helpers.js";
import { getDb } from "../../db/index.js";
import { sql } from "drizzle-orm";
import * as taskReviewerRepo from "../../repositories/taskReviewer.js";
import { logger } from "../../lib/logger.js";
import { InterceptorVetoError } from "../../errors.js";
import * as reviewAssignment from "../reviewAssignmentService.js";
import {
  approveWithReservation,
  completeWithReservation,
} from "../reviewFinalityService.js";
import {
  appendReviewDecisionWithClient,
  getRequirementWithClient,
  projectReviewersWithClient,
} from "../../repositories/reviewSafety.js";
import { emitTransition, emitTransitionNonRequired } from "./transition-emitter.js";
import { createReviewAttemptEvent } from "../../repositories/events/review-attempt-event.js";
import { guardTransitionTop, habitatIdForTaskWithClient } from "./transitionBudget.js";
import { failTaskWithEffects } from "../effects/failureEffects.js";
import { requestEffectDeliveryPass } from "../effects/effectDeliverer.js";

/**
 * Secret-free chat provenance for review decisions made through a verified
 * chat ingress by a mapped local human. Merged into the transition metadata
 * (and thus the persisted `task_events` row) under the `chat` key; optional
 * and backward compatible — HTTP callers pass nothing and are unchanged.
 */
export interface ChatReviewProvenance {
  chatIntegrationId: string;
  provider: "slack" | "discord";
  providerWorkspaceId: string;
  providerSpeakerId: string;
}

function withChatProvenance(
  metadata: Record<string, unknown> | undefined,
  provenance?: ChatReviewProvenance,
): Record<string, unknown> | undefined {
  if (!provenance) return metadata;
  return { ...metadata, chat: provenance };
}

/** Arguments passed to every registered {@link TaskEventHook} when a task lifecycle event fires. */
export interface TaskEventOpts {
  taskId: string;
  habitatId: string;
  event: string;
  actorType: string;
  actorId: string;
  metadata?: Record<string, unknown>;
}

/** Subscriber callback fired by {@link onTaskEvent} for each task lifecycle event; receives a {@link TaskEventOpts}. */
export type TaskEventHook = (opts: TaskEventOpts) => void;
const taskEventHooks: TaskEventHook[] = [];

/** Registers a {@link TaskEventHook} to fire on task lifecycle events and returns an unsubscribe function; side effect: mutates the internal hook list. */
export function onTaskEvent(hook: TaskEventHook): () => void {
  taskEventHooks.push(hook);
  return () => {
    const idx = taskEventHooks.indexOf(hook);
    if (idx >= 0) taskEventHooks.splice(idx, 1);
  };
}

/**
 * Fires the task-event hook bus for a lifecycle event. Exported for the
 * merge-as-approval webhook path (REC-06), which reaches a canonical
 * `approved` transition outside the HTTP routes and must fire the same
 * 4-action hook set (`NOTIFY_TASK_EVENT_ACTIONS`) as the service path.
 */
export function notifyTaskEvent(opts: TaskEventOpts): void {
  for (const hook of taskEventHooks) {
    try {
      hook(opts);
    } catch (err) {
      logger.error({ err }, "Task event hook failed");
    }
  }
}

function getHabitatId(task: Task): string {
  const habitatId = taskRepo.getHabitatIdForTask(task.id);
  if (!habitatId) {
    logger.warn({ taskId: task.id }, "Task has no associated habitat");
    return "";
  }
  return habitatId;
}

/** Runs `fn` and logs+swallows any error it throws, returning its value on success or `undefined` on failure; side effect: writes an error log entry on failure. */
export function withMissionRecalc<T>(
  taskId: string,
  missionId: string,
  fn: () => T,
): T | undefined {
  try {
    return fn();
  } catch (err) {
    logger.error({ err, taskId, missionId }, "Mission recalculation failed");
  }
}

/**
 * Atomically claims the {@link Task} for the given agent when capability
 * requirements are met; side effect: emits a `claimed` transition via
 * {@link emitTransition} on success.
 *
 * `onClaimCommitted` (T1, api-internal): optional in-transaction success hook —
 * the daemon claim+session atomic join runs inside the authority's tx, BEFORE
 * this function's post-commit effects (event emit + post-interceptors). A hook
 * throw rolls back the claim AND skips every success effect. Undefined for every
 * other caller = today's behavior exactly.
 */
export function claimTask(
  taskId: string,
  agentId: string,
  onClaimCommitted?: (
    tx: import("../../repositories/taskPublication.js").TaskPublicationDbClient,
    task: Task,
  ) => void,
):
  | { success: true; task: Task }
  | { success: false; reason: string; message?: string; missingCapabilities?: string[] } {
  const current = taskRepo.getTaskById(taskId);
  if (!current) return { success: false, reason: "not_found" };

  if (current.requiredCapabilities && current.requiredCapabilities.length > 0) {
    const agent = agentRepo.getAgentById(agentId);
    if (!agent) return { success: false, reason: "not_found" };

    const missing = validateAgentCapabilities(
      agent.capabilities || [],
      current.requiredCapabilities as string[],
    );

    if (missing.length > 0) {
      return {
        success: false,
        reason: "capability_mismatch",
        message: `Agent lacks required capabilities: ${missing.join(", ")}`,
        missingCapabilities: missing,
      };
    }
  }

  // Pre-interceptor seam (ADR-0014): gates run BEFORE the DB write so a veto
  // leaves the task row untouched. The hook sees the pre-claim task state.
  const preHabitatId = getHabitatId(current);
  const veto = pluginManager.runPreInterceptors(taskId, "taskClaimed", preHabitatId, {
    actorType: "agent",
    actorId: agentId,
    oldStatus: current.status,
    newStatus: "claimed",
    assignedAgentId: agentId,
    task: current,
  });
  if (veto) throw new InterceptorVetoError(veto);

  const result = taskRepo.claimTask(taskId, agentId, onClaimCommitted);

  if (result.success) {
    const habitatId = getHabitatId(result.task);

    emitTransition(taskId, "claimed", habitatId, {
      actorType: "agent",
      actorId: agentId,
      oldStatus: "pending",
      newStatus: "claimed",
      assignedAgentId: agentId,
      task: result.task,
    });

    // Post-interceptor seam (ADR-0014): fire-and-forget after the transition.
    pluginManager.runPostInterceptors(taskId, "taskClaimed", habitatId, {
      actorType: "agent",
      actorId: agentId,
      oldStatus: "pending",
      newStatus: "claimed",
      assignedAgentId: agentId,
      task: result.task,
    });
  }

  return result;
}

/**
 * Transitions a claimed — or rejected (owner rework continuation) —
 * {@link Task} to `in_progress` for its assigned agent; side effect:
 * attaches the required quality checklist snapshots and emits a `started`
 * transition.
 *
 * A failed required attachment throws and leaves the Task in its prior
 * status with its token unchanged and nothing partial published: retrying
 * the start attaches the snapshots then.
 */
export function startTask(
  taskId: string,
  agentId: string,
  expectedExecutionToken?: string | null,
): Task | null {
  const current = taskRepo.getTaskById(taskId);
  if (!current) return null;

  if (current.assignedAgentId !== agentId) return null;

  if (!validateTransition(current.status, "in_progress")) return null;

  // The required checklist snapshots attach on the start's own transaction,
  // so a Task only reaches `in_progress` together with every one of them
  // written in full. An attachment failure refuses the whole start and
  // propagates — it is never logged-and-continued, because a started Task
  // whose required checklists are missing reads as gate-passed.
  //
  // Epoch-mutation guard: the agent wire's expected token rides the
  // authority tx (undefined = system caller, predicate absent).
  const task = taskRepo.startTask(taskId, agentId, expectedExecutionToken, (tx) => {
    qualityGateService.ensureTaskChecklistsWithClient(tx, taskId);
  });
  if (!task) return null;

  const habitatId = getHabitatId(task);

  emitTransition(taskId, "started", habitatId, {
    actorType: "agent",
    actorId: agentId,
    oldStatus: current.status,
    newStatus: "in_progress",
    task,
  });

  return task;
}

/** Submits an in-progress {@link Task} for review after validating quality gates; side effect: recalculates effort metrics, emits a `submitted` transition, and triggers reviewer assignment with `task.review_assigned` SSE events. */
export function submitTask(
  taskId: string,
  agentId: string,
  result: string,
  artifacts: Artifact[],
  expectedExecutionToken?: string | null,
): {
  task: Task | null;
  error?: string;
  missingQualityItems?: { category: string; missingItems: string[] }[];
  budgetExhausted?: { count: number; ceiling: number };
} {
  const current = taskRepo.getTaskById(taskId);
  if (!current) return { task: null };

  if (current.assignedAgentId !== agentId) return { task: null };

  if (!validateTransition(current.status, "submitted")) return { task: null };

  // Pre-interceptor seam (ADR-0014): veto before the quality gate check and
  // DB write. A blocking interceptor stops the submission from committing.
  {
    const preHabitatId = getHabitatId(current);
    const veto = pluginManager.runPreInterceptors(taskId, "taskSubmitted", preHabitatId, {
      actorType: "agent",
      actorId: agentId,
      oldStatus: current.status,
      newStatus: "submitted",
      metadata: { result },
      task: current,
    });
    if (veto) throw new InterceptorVetoError(veto);
  }

  const qualityValidation = qualityGateService.validateQualityGates(taskId);
  if (!qualityValidation.passed) {
    return {
      task: null,
      error: "QUALITY_GATES_NOT_MET",
      missingQualityItems: qualityValidation.failures,
    };
  }

  // Transition budget (plan §5): submit is metered and the actor here is the
  // assigned agent. Refusal follows this function's typed-error convention;
  // budgetExhausted carries the operator-actionable diagnostics (plan §6).
  const budget = guardTransitionTop(taskId, getHabitatId(current), "agent", "submitted");
  if (budget.outcome === "refused") {
    return {
      task: null,
      error: "TRANSITION_BUDGET_EXHAUSTED",
      budgetExhausted: { count: budget.count, ceiling: budget.ceiling },
    };
  }

  let eventId: string | undefined;
  const task = taskRepo.submitTask(
    taskId, agentId, result, artifacts, expectedExecutionToken,
    (tx, submitted) => {
      eventId = createReviewAttemptEvent(
        tx,
        {
          taskId,
          action: "submitted",
          actorType: "agent",
          actorId: agentId,
          fromStatus: "in_progress",
          toStatus: "submitted",
          metadata: { result },
        },
        getRequirementWithClient(tx, taskId),
        habitatIdForTaskWithClient(tx, taskId),
        submitted.submittedAt,
      ).id;
    },
  );
  if (!task) return { task: null };

  const habitatId = getHabitatId(task);

  try {
    effortRepo.recalculateTaskEffortMetrics(taskId);
  } catch (err) {
    logger.warn({ err, taskId }, "Failed to recalculate effort metrics on submit");
  }

  emitTransition(taskId, "submitted", habitatId, {
    existingEventId: eventId,
    actorType: "agent",
    actorId: agentId,
    oldStatus: current.status,
    newStatus: "submitted",
    metadata: { result },
    task,
  });

  // Post-interceptor seam (ADR-0014): fire-and-forget after the transition.
  pluginManager.runPostInterceptors(taskId, "taskSubmitted", habitatId, {
    actorType: "agent",
    actorId: agentId,
    oldStatus: current.status,
    newStatus: "submitted",
    metadata: { result },
    task,
  });

  try {
    const reviewResult = reviewAssignment.assignReviewers(taskId, habitatId, agentId);
    if (!reviewResult.skipped) {
      for (const reviewer of reviewResult.assigned) {
        sseBroadcaster.publish(habitatId, {
          type: "task.review_assigned",
          data: {
            taskId,
            reviewerId: reviewer.reviewerId,
            // Actual reviewer row type — an agent-typed row must not be
            // mislabeled as a human assignment on the wire.
            reviewerType: reviewer.reviewerType,
            actorId: agentId,
          },
        });
      }
    }
  } catch (err) {
    logger.warn({ err, taskId }, "Failed to assign reviewers — task still submitted");
  }

  return { task };
}

/** Marks a submitted or approved {@link Task} as `done` after dependency and quality-gate checks; side effect: merges supplied {@link Artifact}s, persists any review note, recalculates time/effort metrics, emits a `completed` transition, and notifies the task-event hook bus. */
export function completeTask(
  taskId: string,
  agentId: string,
  reviewNote?: string,
  artifacts?: Artifact[],
  skipQualityGates?: boolean,
): {
  task: Task | null;
  error?: string;
  blockedBy?: { taskId: string; title: string; status: string }[];
  missingQualityItems?: { category: string; missingItems: string[] }[];
} {
  const current = taskRepo.getTaskById(taskId);
  if (!current) return { task: null };

  if (current.assignedAgentId !== agentId) return { task: null };

  if (current.status !== "submitted" && current.status !== "approved") return { task: null };

  if (current.status === "submitted") {
    if (reviewAssignment.hasAssignedReviewers(taskId)) {
      return { task: null, error: "REVIEW_REQUIRED" };
    }
  }

  const depValidation = dependencyService.validateTaskCompletion(taskId);
  if (!depValidation.canComplete) {
    return {
      task: null,
      error: "TASK_BLOCKED_BY_DEPENDENCIES",
      blockedBy: depValidation.blockedBy,
    };
  }

  if (!skipQualityGates) {
    const qualityValidation = qualityGateService.validateQualityGates(taskId);
    if (!qualityValidation.passed) {
      return {
        task: null,
        error: "QUALITY_GATES_NOT_MET",
        missingQualityItems: qualityValidation.failures,
      };
    }
  }

  // Pre-interceptor seam (ADR-0014): veto BEFORE any completion DB writes.
  // Event is `taskApproved` because completeTask intentionally shares the taskApproved
  // interceptor event with approveTask — both reach a terminal "done-ish" state.
  {
    const preHabitatId = getHabitatId(current);
    const veto = pluginManager.runPreInterceptors(taskId, "taskApproved", preHabitatId, {
      actorType: "agent",
      actorId: agentId,
      oldStatus: current.status,
      newStatus: "done",
      metadata: { reviewNote },
      task: current,
    });
    if (veto) throw new InterceptorVetoError(veto);
  }

  // Evidence preparation is independent of later finality: effort is best-effort,
  // supplied artifacts and review notes may persist on a late refusal.
  // Completion timing belongs to completeWithReservation's terminal transaction.
  try {
    effortRepo.recalculateTaskEffortMetrics(taskId);
  } catch (err) {
    logger.warn({ err, taskId }, "Failed to recalculate effort metrics on complete");
  }

  mergeArtifacts(taskId, current, artifacts);

  if (reviewNote) {
    const existingResult = current.result || "";
    const separator = existingResult ? "\n\n---\n\nReview: " : "Review: ";
    taskRepo.updateTask(taskId, { result: existingResult + separator + reviewNote });
  }

  // Review-safety cutover: the terminal `done` write runs under its own
  // fresh immediate reservation — submitted→done only on genuine explicit
  // known-zero with no unresolved assignment projection; approved→done only
  // with committed proof equal to the current generation.
  const completion = completeWithReservation(taskId);
  if (completion.outcome !== "done") {
    return {
      task: null,
      error:
        completion.reason === "review_required" ||
        completion.reason === "requirement_unknown" ||
        completion.reason === "proof_invalid"
          ? "REVIEW_REQUIRED"
          : undefined,
    };
  }
  const task = completion.task;

  const habitatId = getHabitatId(task);
  const metadata = {
    reviewNote,
    isSelfApproval: !reviewAssignment.hasAssignedReviewers(taskId),
  };

  emitTransition(taskId, "completed", habitatId, {
    actorType: "agent",
    actorId: agentId,
    oldStatus: current.status,
    newStatus: "done",
    metadata,
    task,
  });

  // Post-interceptor seam (ADR-0014): fire-and-forget after the transition.
  // Event is `taskApproved` (shared with approveTask — both reach a terminal state).
  pluginManager.runPostInterceptors(taskId, "taskApproved", habitatId, {
    actorType: "agent",
    actorId: agentId,
    oldStatus: current.status,
    newStatus: "done",
    metadata,
    task,
  });

  if (habitatId) {
    notifyTaskEvent({
      habitatId,
      taskId,
      event: "completed",
      actorType: "agent",
      actorId: agentId,
    });
  }

  return { task };
}

/** Approves a submitted {@link Task}, recording each assigned reviewer's approval until all required approvals are gathered; side effect: broadcasts `task.review_completed` over SSE, recalculates time/effort metrics, emits an `approved` transition, and notifies the task-event hook bus. */
export function approveTask(
  taskId: string,
  reviewerId: string,
  reviewerType: "human" | "agent" = "human",
  chatProvenance?: ChatReviewProvenance,
): Task | null {
  const current = taskRepo.getTaskById(taskId);
  if (!current) return null;

  if (!validateTransition(current.status, "approved")) return null;

  const currentHabitatId = getHabitatId(current);

  // Q10 + review-safety cutover: ONE BEGIN IMMEDIATE writer reservation now
  // spans fresh task/requirement/assignment reads, projection-aware
  // admission, prospective finality, the (single, final-only) pre-veto, the
  // append-only decision, the submitted→approved CAS and the
  // approved_generation proof stamp. A veto commits plugin telemetry ONLY;
  // a lost terminal race rolls decision+proof back together.
  const result = approveWithReservation({
    taskId,
    reviewerId,
    reviewerType,
    provenance: chatProvenance ? { chat: chatProvenance } : null,
  });

  if (result.outcome === "vetoed") throw new InterceptorVetoError(result.veto);
  if (result.outcome === "refused") return null;

  if (result.outcome === "recorded_partial") {
    // Deferred `task.review_completed` publication for the ACCEPTED partial
    // write only — a losing or refused transition never announces completion.
    sseBroadcaster.publish(currentHabitatId, {
      type: "task.review_completed",
      data: { taskId, reviewerId, status: "approved" },
    });
    return result.task;
  }

  const task = result.task;

  sseBroadcaster.publish(currentHabitatId, {
    type: "task.review_completed",
    data: { taskId, reviewerId, status: "approved" },
  });

  try {
    timeTrackingService.calculateAndSetCompletionMetrics(taskId);
  } catch (err) {
    logger.warn({ err, taskId }, "Failed to calculate completion metrics");
  }

  try {
    effortRepo.recalculateTaskEffortMetrics(taskId);
  } catch (err) {
    logger.warn({ err, taskId }, "Failed to recalculate effort metrics on approve");
  }

  const habitatId = getHabitatId(task);

  emitTransition(taskId, "approved", habitatId, {
    existingEventId: result.eventId,
    actorType: reviewerType,
    actorId: reviewerId,
    reviewerId,
    oldStatus: current.status,
    newStatus: "approved",
    metadata: withChatProvenance(undefined, chatProvenance),
    task,
  });

  // Post-interceptor seam (ADR-0014): fire-and-forget after the transition.
  pluginManager.runPostInterceptors(taskId, "taskApproved", habitatId, {
    actorType: reviewerType,
    actorId: reviewerId,
    reviewerId,
    oldStatus: current.status,
    newStatus: "approved",
    metadata: withChatProvenance(undefined, chatProvenance),
    task,
  });

  if (habitatId) {
    notifyTaskEvent({
      habitatId,
      taskId,
      event: "approved",
      actorType: reviewerType,
      actorId: reviewerId,
    });
  }

  return task;
}

/** Rejects a submitted {@link Task} with the supplied reason from an assigned reviewer; side effect: persists the reason, emits a `rejected` transition, and notifies the task-event hook bus. */
export function rejectTask(
  taskId: string,
  reviewerId: string,
  reason: string,
  reviewerType: "human" | "agent" = "human",
  chatProvenance?: ChatReviewProvenance,
): Task | null {
  const current = taskRepo.getTaskById(taskId);
  if (!current) return null;

  if (!validateTransition(current.status, "rejected")) return null;

  if (reviewAssignment.hasAssignedReviewers(taskId)) {
    if (!reviewAssignment.isAssignedReviewer(taskId, reviewerId, reviewerType)) {
      return null;
    }
  }

  // Transition budget (plan §5): rejection by an AGENT reviewer is metered;
  // human reviewers are exempt (the brake exists to stop autonomous spend —
  // the human resolving an exhausted task must never be blocked by it).
  const budget = guardTransitionTop(taskId, getHabitatId(current), reviewerType, "rejected");
  if (budget.outcome === "refused") return null;

  // Pre-interceptor seam (ADR-0014): veto before the rejection DB write.
  {
    const preHabitatId = getHabitatId(current);
    const veto = pluginManager.runPreInterceptors(taskId, "taskRejected", preHabitatId, {
      actorType: reviewerType,
      actorId: reviewerId,
      reviewerId,
      oldStatus: current.status,
      newStatus: "rejected",
      reason,
      metadata: withChatProvenance({ reason }, chatProvenance),
      task: current,
    });
    if (veto) throw new InterceptorVetoError(veto);
  }

  // Decision-time revalidation and the terminal write share one write-reserved
  // transaction: the typed anti-self and agent pending-row checks read the
  // CURRENT task/row state under the same lock that performs the rejection,
  // so a release/reclaim racing the prechecks cannot produce a rejection
  // decided on stale state. The conditional UPDATE's CAS outcome (null on
  // zero matched rows) is the terminal-loss signal.
  const db = getDb();
  let task: Task | null = null;
  let eventId: string | undefined;
  db.run(sql`BEGIN IMMEDIATE`);
  try {
    const now = taskRepo.getTaskById(taskId);
    if (!now || now.status !== "submitted") {
      db.run(sql`COMMIT`);
      return null;
    }
    // Review safety (B5): admission uses the EFFECTIVE current-generation
    // projection under this reservation — never raw row status. Agents are
    // admitted on a pending projection (an old-generation approved/rejected
    // row projects pending and admits a fresh decision); a current-round
    // rejection, a still-current legacy veto (generation 0) and the typed
    // claimant's own slot do not admit. Humans keep existence-based
    // admission (typed row present).
    const rejectionRequirement = getRequirementWithClient(db, taskId);
    const projected = rejectionRequirement
      ? projectReviewersWithClient(db, taskId, rejectionRequirement).find(
          (p) => p.reviewerType === reviewerType && p.reviewerId === reviewerId,
        )
      : undefined;
    const hasRow = taskReviewerRepo.findByTaskAndReviewer(taskId, reviewerId, reviewerType);
    const anyRows = taskReviewerRepo.getByTaskId(taskId).length > 0;
    // Admission parity: with NO assignment rows at all, a human rejection is
    // admitted (the requirement gate governs finality, not rejection); with
    // rows present the typed row must exist, and agents additionally demand
    // a pending projection (typed anti-self included).
    if (anyRows && !hasRow) {
      db.run(sql`COMMIT`);
      return null;
    }
    if (reviewerType === "agent") {
      if (now.assignedAgentId === reviewerId) {
        db.run(sql`COMMIT`);
        return null;
      }
      if (anyRows && projected?.projected !== "pending") {
        db.run(sql`COMMIT`);
        return null;
      }
    }
    // B5: the decision is appended ONLY after the rejection CAS commits —
    // a lost CAS rolls the whole reservation back (no orphan decision).
    task = taskRepo.rejectTask(taskId, reason);
    if (!task) {
      db.run(sql`ROLLBACK`);
      return null;
    }
    if (rejectionRequirement) {
      appendReviewDecisionWithClient(db, {
        taskId,
        reviewGeneration: rejectionRequirement.reviewGeneration,
        reviewRound: rejectionRequirement.reviewRound,
        reviewerType,
        reviewerId,
        decision: "rejected",
        actorType: reviewerType,
        actorId: reviewerId,
        provenance: chatProvenance ? { chat: chatProvenance } : null,
      });
    }
    eventId = createReviewAttemptEvent(
      db,
      {
        taskId,
        action: "rejected",
        actorType: reviewerType,
        actorId: reviewerId,
        fromStatus: "submitted",
        toStatus: "rejected",
        metadata: withChatProvenance({ reason }, chatProvenance),
      },
      rejectionRequirement,
      habitatIdForTaskWithClient(db, taskId),
    ).id;
    db.run(sql`COMMIT`);
  } catch (err) {
    try {
      db.run(sql`ROLLBACK`);
    } catch {
      // Not in a transaction or already rolled back.
    }
    throw err;
  }
  if (!task) return null;

  const habitatId = getHabitatId(task);

  emitTransition(taskId, "rejected", habitatId, {
    existingEventId: eventId,
    actorType: reviewerType,
    actorId: reviewerId,
    reviewerId,
    oldStatus: current.status,
    newStatus: "rejected",
    reason,
    metadata: withChatProvenance({ reason }, chatProvenance),
    task,
  });

  // Post-interceptor seam (ADR-0014): fire-and-forget after the transition.
  pluginManager.runPostInterceptors(taskId, "taskRejected", habitatId, {
    actorType: reviewerType,
    actorId: reviewerId,
    reviewerId,
    oldStatus: current.status,
    newStatus: "rejected",
    reason,
    metadata: withChatProvenance({ reason }, chatProvenance),
    task,
  });

  if (habitatId) {
    notifyTaskEvent({
      taskId,
      habitatId,
      event: "rejected",
      actorType: reviewerType,
      actorId: reviewerId,
      metadata: { reason },
    });
  }

  return task;
}

/** Releases a claimed or in-progress {@link Task} back to `pending` for the given actor; side effect: emits a `released` transition with the supplied reason. */
export function releaseTask(
  taskId: string,
  actorId: string,
  reason: string,
  expectedExecutionToken?: string | null,
): Task | null {
  const current = taskRepo.getTaskById(taskId);
  if (!current) return null;

  if (current.status !== "claimed" && current.status !== "in_progress") return null;

  if (current.assignedAgentId && current.assignedAgentId !== actorId) return null;

  // Transition budget (plan §5): release by the assigned agent is metered; a
  // human releasing an unassigned task is exempt. The derived actor matches
  // the one emitTransition records below, so guard and meter agree.
  const releaseActorType = current.assignedAgentId ? "agent" : "human";
  const budget = guardTransitionTop(taskId, getHabitatId(current), releaseActorType, "released");
  if (budget.outcome === "refused") return null;

  const task = taskRepo.releaseTask(taskId, reason, expectedExecutionToken);
  if (!task) return null;

  const habitatId = getHabitatId(task);

  emitTransition(taskId, "released", habitatId, {
    actorType: current.assignedAgentId ? "agent" : "human",
    actorId,
    oldStatus: current.status,
    newStatus: "pending",
    reason,
    metadata: { reason },
    task,
  });

  return task;
}

/**
 * Transitions a {@link Task} to `failed` for the given actor with a reason.
 *
 * T2 restored slice: the failure lands through the effect act-tx — one
 * `BEGIN IMMEDIATE` owns the epoch-validated state write, the stamped
 * `failed` event, the provenance pointer, and the five required-effect
 * receipts with the frozen detector target list (receipt-owned from birth).
 * Post-commit, ONLY the non-required effect mask runs (SSE, watchers, pulse,
 * recalc); required effects (gates, failure context, retry ladder, detector
 * dispatch, skill ingestion) flow exclusively through receipt consumers, and
 * the eager drain pass is scheduled immediately.
 */
export function failTask(
  taskId: string,
  actorId: string,
  actorType: "agent" | "system",
  reason: string,
  expectedExecutionToken?: string | null,
): Task | null {
  const current = taskRepo.getTaskById(taskId);
  if (!current) return null;

  if (!validateTransition(current.status, "failed")) return null;

  if (actorType === "agent" && current.assignedAgentId !== actorId) return null;

  // Transition budget (plan §5): both failTask actor kinds (agent / system)
  // are metered — there is no human actor on this path.
  const budget = guardTransitionTop(taskId, getHabitatId(current), actorType, "failed");
  if (budget.outcome === "refused") return null;

  const result = failTaskWithEffects({
    taskId,
    actorId,
    actorType,
    reason,
    preImage: current,
    expectedExecutionToken,
  });
  if (!result) return null;

  const habitatId = getHabitatId(result.task);

  emitTransitionNonRequired(taskId, "failed", habitatId, {
    actorType,
    actorId,
    oldStatus: current.status,
    newStatus: "failed",
    reason,
    metadata: { reason },
    task: result.task,
    existingEventId: result.eventId,
  });

  requestEffectDeliveryPass();

  return result.task;
}
