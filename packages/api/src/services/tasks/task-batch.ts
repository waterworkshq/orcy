import * as taskRepo from "../../repositories/task.js";
import * as agentRepo from "../../repositories/agent.js";
import * as missionRepo from "../../repositories/mission.js";
import {
  deriveMissionStatus,
  reconcileCommittedMissionTransition,
} from "../missionService.js";
import { runWithFallbackAuditActor } from "../auditProvenanceContext.js";
import { logger } from "../../lib/logger.js";
import { checkClaimability } from "../../repositories/taskQueries.js";
import { claimTask } from "../../repositories/taskStateMachine.js";
import type { Task, TaskStatus, TaskPriority, MissionStatus } from "../../models/index.js";
import { updateTask, deleteTask } from "./task-crud.js";

/**
 * Returns an error message if the agent cannot be assigned to the task due to
 * status, domain, or capability constraints, otherwise `null`.
 */
function validateBatchAssignTarget(task: Task, agentId: string): string | null {
  const agent = agentRepo.getAgentById(agentId);
  if (!agent) return "Agent not found";
  if (["approved", "done", "failed"].includes(task.status))
    return `Task in status '${task.status}' cannot be assigned`;
  if (task.requiredDomain && agent.domain !== task.requiredDomain)
    return "Agent domain does not match task requirement";

  const missingCapabilities = task.requiredCapabilities.filter(
    (cap) => !(agent.capabilities || []).map((c) => c.toLowerCase()).includes(cap.toLowerCase()),
  );
  if (missingCapabilities.length > 0) {
    return `Agent lacks required capabilities: ${missingCapabilities.join(", ")}`;
  }

  return null;
}

export { validateBatchAssignTarget };

/**
 * Returns {@link Task}s available in a habitat that match the agent's domain and
 * required capabilities.
 */
export function getAvailableTasksForAgent(
  habitatId: string,
  agentDomain: string,
  agentCapabilities: string[],
  filters?: { status?: TaskStatus; priority?: TaskPriority; limit?: number },
): Task[] {
  const availableTasks = taskRepo.getAvailableTasksForAgent(habitatId, agentDomain, filters);
  const agentCapSet = new Set(agentCapabilities.map((c) => c.toLowerCase()));
  return availableTasks.filter((task) => {
    if (!task.requiredCapabilities || task.requiredCapabilities.length === 0) return true;
    return (task.requiredCapabilities as string[]).every((cap) =>
      agentCapSet.has(cap.toLowerCase()),
    );
  });
}

/**
 * Applies a priority, assignment, or deletion operation to a set of tasks in a
 * habitat, collecting per-task success or failure results.
 */
export function batchOperateTasks(
  habitatId: string,
  input: import("../../models/schemas.js").BatchTaskInput,
  actorId: string,
  actorType: "human" | "agent" = "human",
): import("../../models/index.js").BatchTaskResponse {
  const { taskIds, operation, payload } = input;
  const results: import("../../models/index.js").BatchTaskResult[] = [];
  const affectedMissions = new Map<
    string,
    {
      missionId: string;
      statusTransition: { fromStatus: MissionStatus; toStatus: MissionStatus } | null;
      triggeringClaimantId: string;
    }
  >();
  let successCount = 0;
  let failureCount = 0;

  for (const taskId of taskIds) {
    const task = taskRepo.getTaskById(taskId);
    const taskHabitatId = task ? taskRepo.getHabitatIdForTask(taskId) : null;
    if (!task || taskHabitatId !== habitatId) {
      results.push({ taskId, success: false, error: "Task not found on this habitat" });
      failureCount++;
      continue;
    }

    if (operation === "priority") {
      const updated = updateTask(
        task.id,
        { priority: (payload as { priority: TaskPriority }).priority },
        actorId,
      );
      if (!updated.success) {
        results.push({ taskId: task.id, success: false, error: "Priority update failed" });
        failureCount++;
      } else {
        results.push({ taskId: task.id, success: true, task: updated.task });
        successCount++;
      }
      continue;
    }

    if (operation === "assign") {
      const assignPayload = payload as { assignedAgentId: string };
      const assignError = validateBatchAssignTarget(task, assignPayload.assignedAgentId);
      if (assignError) {
        results.push({ taskId: task.id, success: false, error: assignError });
        failureCount++;
        continue;
      }

      const claimability = checkClaimability(task.id);
      if (!claimability.claimable) {
        results.push({ taskId: task.id, success: false, error: claimability.reason! });
        failureCount++;
        continue;
      }

      let committedMissionId: string | null = null;
      let pendingTransition: { fromStatus: MissionStatus; toStatus: MissionStatus } | null = null;

      // Keep the claim and its stored Mission status atomic inside the tx;
      // post-commit Mission history, auto-advance, and SSE refresh run once per
      // affected Mission after the batch loop completes.
      const claimed = claimTask(task.id, assignPayload.assignedAgentId, (tx, claimedTask) => {
        const mission = missionRepo.getMissionById(claimedTask.missionId);
        if (!mission) throw new Error("Claimed task's mission not found");
        committedMissionId = mission.id;
        // A claimed child makes the derived status in_progress. Only skip the
        // scan when the derivation's exact Mission ID includes this child;
        // legacy lookup aliases must still use the canonical derivation.
        if (mission.status === "in_progress" && claimedTask.missionId === mission.id) return;
        const status = deriveMissionStatus(mission.id);
        if (status !== mission.status) {
          const updated = missionRepo.updateMissionWithClient(tx, mission.id, { status });
          if (!updated.success) throw new Error("Claimed task's mission could not be updated");
          pendingTransition = { fromStatus: mission.status, toStatus: status };
        }
      });
      if (!claimed.success) {
        results.push({ taskId: task.id, success: false, error: claimed.reason });
        failureCount++;
      } else {
        const missionId = committedMissionId ?? claimed.task.missionId;
        if (missionId) {
          const existing = affectedMissions.get(missionId);
          if (!existing) {
            affectedMissions.set(missionId, {
              missionId,
              statusTransition: pendingTransition,
              triggeringClaimantId: assignPayload.assignedAgentId,
            });
          } else if (!existing.statusTransition && pendingTransition) {
            existing.statusTransition = pendingTransition;
            existing.triggeringClaimantId = assignPayload.assignedAgentId;
          }
        }
        results.push({ taskId: task.id, success: true, task: claimed.task });
        successCount++;
      }
      continue;
    }

    if (operation === "delete") {
      const deleted = deleteTask(task.id, {
        actorType: actorType,
        actorId: actorId,
      });
      if (!deleted.success) {
        results.push({
          taskId: task.id,
          success: false,
          error:
            deleted.reason === "has_dependents"
              ? `Task has ${deleted.dependentCount} dependent task(s)`
              : "Task not found",
        });
        failureCount++;
      } else {
        results.push({ taskId: task.id, success: true });
        successCount++;
      }
      continue;
    }

    results.push({ taskId: task.id, success: false, error: `Unknown operation: ${operation}` });
    failureCount++;
  }

  for (const effect of affectedMissions.values()) {
    try {
      runWithFallbackAuditActor(actorType, actorId, () => {
        reconcileCommittedMissionTransition(effect.missionId, effect.statusTransition, {
          actorType: "agent",
          actorId: effect.triggeringClaimantId,
        });
      });
    } catch (err) {
      logger.error({ err, missionId: effect.missionId }, "Batch mission reconciliation failed");
    }
  }

  return { successCount, failureCount, results };
}
