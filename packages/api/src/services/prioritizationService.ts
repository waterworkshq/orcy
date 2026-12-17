import { getDb } from "../db/index.js";
import { tasks } from "../db/schema/index.js";
import { eq } from "drizzle-orm";
import * as habitatRepo from "../repositories/habitat.js";
import * as taskRepo from "../repositories/task.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import { scoreTask } from "./taskScoring.js";
import { logger } from "../lib/logger.js";
import { storedDeadlineEpochMs } from "../lib/storedDeadline.js";
import { evaluateRules, getDefaultPrioritizationSettings, getScoreBonus } from "./prioritizationRules.js";
import type { PrioritizationRuleAction, TaskPriority } from "../models/index.js";

export {
  buildEvaluationContext,
  evaluateCondition,
  evaluateRules,
  getDefaultPrioritizationSettings,
  getPrioritizationRules,
  type EvaluationContext,
  type RuleEvaluationResult,
} from "./prioritizationRules.js";

const PRIORITY_LEVELS: TaskPriority[] = ["low", "medium", "high", "critical"];

function applyAction(taskId: string, action: PrioritizationRuleAction): string | null {
  const db = getDb();
  const now = new Date().toISOString();

  switch (action.type) {
    case "set_priority": {
      const newPriority = action.value as TaskPriority;
      db.update(tasks)
        .set({ priority: newPriority, updatedAt: now })
        .where(eq(tasks.id, taskId))
        .run();
      return newPriority;
    }
    case "bump_priority": {
      const task = taskRepo.getTaskById(taskId);
      if (!task) return null;
      const currentIdx = PRIORITY_LEVELS.indexOf(task.priority);
      const newIdx = Math.min(currentIdx + action.value, PRIORITY_LEVELS.length - 1);
      const newPriority = PRIORITY_LEVELS[newIdx];
      db.update(tasks)
        .set({ priority: newPriority, updatedAt: now })
        .where(eq(tasks.id, taskId))
        .run();
      return newPriority;
    }
    case "add_label": {
      const task = taskRepo.getTaskById(taskId);
      if (!task) return null;
      const labels = [...task.labels];
      if (!labels.includes(action.value)) {
        labels.push(action.value);
        db.update(tasks).set({ labels, updatedAt: now }).where(eq(tasks.id, taskId)).run();
      }
      return null;
    }
    case "set_score_bonus":
      return `+${action.value}`;
  }
}

/** Aggregate outcome of {@link applyPrioritization}: evaluation and change counts plus per-task action and score details. */
export interface PrioritizationResult {
  habitatId: string;
  evaluatedTasks: number;
  changedTasks: number;
  results: Array<{
    taskId: string;
    ruleName: string;
    action: PrioritizationRuleAction;
    score: number;
  }>;
}

/** Evaluates rules for a habitat, applies each matched action to the database, recomputes scores via {@link scoreTask}, and publishes `task.priority_changed` SSE events whenever a task's priority actually changes; per-task apply failures are logged and skipped. */
export function applyPrioritization(habitatId: string): PrioritizationResult {
  const evaluations = evaluateRules(habitatId);

  const results: PrioritizationResult["results"] = [];
  let changedCount = 0;

  for (const evaluation of evaluations) {
    let oldPriority: string | null = null;
    try {
      const taskBefore = taskRepo.getTaskById(evaluation.taskId);
      oldPriority = taskBefore?.priority ?? null;

      applyAction(evaluation.taskId, evaluation.action);
    } catch (err) {
      logger.error(
        { err, taskId: evaluation.taskId, ruleName: evaluation.ruleName },
        "Failed to apply prioritization action for task",
      );
      continue;
    }

    const task = taskRepo.getTaskById(evaluation.taskId);
    if (!task) continue;

    const baseScore = scoreTask(task);
    const scoreBonus = getScoreBonus(evaluation.action);
    const finalScore = baseScore + scoreBonus;

    if (task.priority !== oldPriority) {
      sseBroadcaster.publish(habitatId, {
        type: "task.priority_changed",
        data: {
          taskId: evaluation.taskId,
          ruleName: evaluation.ruleName,
          oldPriority,
          newPriority: task.priority,
          score: finalScore,
        },
      });
    }

    results.push({
      taskId: evaluation.taskId,
      ruleName: evaluation.ruleName,
      action: evaluation.action,
      score: finalScore,
    });

    changedCount++;
  }

  return {
    habitatId,
    evaluatedTasks: evaluations.length,
    changedTasks: changedCount,
    results,
  };
}

/** Evaluates each selected habitat, returning results with evaluated tasks and logging failures without aborting the sweep. */
export function applyAllHabitats(
  shouldApply?: (habitat: habitatRepo.HabitatPrioritizationRow) => boolean,
): PrioritizationResult[] {
  const habitats = shouldApply
    ? habitatRepo.listHabitatPrioritizationRows()
    : habitatRepo.listHabitats();
  const results: PrioritizationResult[] = [];

  for (const habitat of habitats) {
    try {
      if (shouldApply && !shouldApply(habitat)) continue;
      const result = applyPrioritization(habitat.id);
      if (result.evaluatedTasks > 0) {
        results.push(result);
      }
    } catch (err) {
      logger.error({ err, habitatId: habitat.id }, "Failed to apply prioritization for habitat");
    }
  }

  return results;
}

const DUE_TOLERANCE_MS = 5_000;

/** Returns a sweep whose per-Habitat timing belongs to one scheduler instance. */
export function createScheduledPrioritizationSweep(): () => PrioritizationResult[] {
  const startedAt = Date.now();
  const defaultMinutes = getDefaultPrioritizationSettings().evaluateIntervalMinutes;
  const lastAttempt = new Map<string, number>();

  return () => {
    const now = Date.now();
    const activeIds = new Set<string>();
    const results = applyAllHabitats((habitat) => {
      const settings = habitat.prioritizationSettings;
      if (settings?.enabled === false) return false;
      activeIds.add(habitat.id);

      const minutes = settings?.evaluateIntervalMinutes ?? defaultMinutes;
      const interval = Number.isSafeInteger(minutes) && minutes >= 1 ? minutes : defaultMinutes;
      const createdAt = storedDeadlineEpochMs(habitat.createdAt);
      const firstAt = createdAt !== null ? Math.max(startedAt, createdAt) : startedAt;
      const previous = lastAttempt.get(habitat.id) ?? firstAt;
      // Tolerate a tick landing a few milliseconds early so a 1-minute interval
      // cannot slip to the next minute; a future timestamp is due now.
      if (previous <= now && now - previous < interval * 60_000 - DUE_TOLERANCE_MS) return false;

      // Anchor to this attempt, not the missed deadline: a late sweep runs only once.
      lastAttempt.set(habitat.id, now);
      return true;
    });
    for (const id of lastAttempt.keys()) {
      if (!activeIds.has(id)) lastAttempt.delete(id);
    }
    return results;
  };
}
