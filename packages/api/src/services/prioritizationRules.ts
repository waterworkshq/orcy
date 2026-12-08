import { storedDeadlineEpochMs } from "../lib/storedDeadline.js";
import { getDb } from "../db/index.js";
import { agents, taskDependencies } from "../db/schema/index.js";
import { inArray, count } from "drizzle-orm";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import type {
  PrioritizationSettings,
  PrioritizationRule,
  PrioritizationRuleCondition,
  PrioritizationRuleAction,
  Task,
  Mission,
} from "../models/index.js";

const TERMINAL_STATUSES: Task["status"][] = ["done", "approved", "failed"];
const EVALUATION_ID_CHUNK_SIZE = 500;

const DEFAULT_RULES: PrioritizationRule[] = [
  {
    id: "default-overdue",
    name: "Overdue tasks → critical",
    enabled: true,
    condition: { type: "overdue" },
    action: { type: "set_priority", value: "critical" },
    priority: 1,
  },
  {
    id: "default-sla-approaching",
    name: "SLA approaching → high",
    enabled: true,
    condition: { type: "sla_approaching", withinHours: 4 },
    action: { type: "set_priority", value: "high" },
    priority: 2,
  },
  {
    id: "default-due-soon",
    name: "Due within 1 day → high",
    enabled: true,
    condition: { type: "due_soon", withinDays: 1 },
    action: { type: "set_priority", value: "high" },
    priority: 3,
  },
  {
    id: "default-pending-age",
    name: "Pending >72h → bump priority",
    enabled: true,
    condition: { type: "pending_duration", greaterThanHours: 72 },
    action: { type: "bump_priority", value: 1 },
    priority: 4,
  },
  {
    id: "default-blocking-many",
    name: "Blocking 3+ tasks → score bonus",
    enabled: true,
    condition: { type: "dependency_count", greaterThan: 3, direction: "blocking" },
    action: { type: "set_score_bonus", value: 15 },
    priority: 5,
  },
];

const DEFAULT_SETTINGS: PrioritizationSettings = {
  enabled: true,
  evaluateIntervalMinutes: 5,
  rules: DEFAULT_RULES,
  fallbackToManual: true,
};

/** Returns a deep-cloned copy of the default {@link PrioritizationSettings} with independent rule objects, safe to mutate as a fallback when a habitat has no stored configuration. */
export function getDefaultPrioritizationSettings(): PrioritizationSettings {
  return {
    ...DEFAULT_SETTINGS,
    rules: DEFAULT_SETTINGS.rules.map((r) => ({ ...r })),
  };
}

/** Returns the {@link PrioritizationSettings} for a habitat, falling back to {@link getDefaultPrioritizationSettings} when the habitat is missing or has no `prioritizationSettings` field stored. */
export function getPrioritizationRules(habitatId: string): PrioritizationSettings {
  const habitat = habitatRepo.getHabitatById(habitatId);
  if (!habitat) return getDefaultPrioritizationSettings();
  return habitat.prioritizationSettings ?? getDefaultPrioritizationSettings();
}

/** Pre-hydrated lookup tables built by {@link buildEvaluationContext} so rule conditions can evaluate tasks without per-task database reads. */
export interface EvaluationContext {
  missionMap: ReadonlyMap<string, Mission | null>;
  agentHeartbeatMap: Map<string, string>;
  blockingCountMap: Map<string, number>;
  blockedByCountMap: Map<string, number>;
}

/** Hydrates the rule conditions' lookups in batches, reusing missions already read by the caller. */
export function buildEvaluationContext(
  habitatTasks: Task[],
  missionsById?: ReadonlyMap<string, Mission>,
): EvaluationContext {
  const db = getDb();
  const missionMap = missionsById ?? new Map(
    [...new Set(habitatTasks.map((task) => task.missionId))]
      .map((id) => [id, missionRepo.getMissionById(id)] as const),
  );

  const agentIds = [
    ...new Set(
      habitatTasks.map((t) => t.assignedAgentId).filter((id): id is string => id !== null),
    ),
  ];
  const taskIds = habitatTasks.map((t) => t.id);

  const agentHeartbeatMap = new Map<string, string>();
  for (let i = 0; i < agentIds.length; i += EVALUATION_ID_CHUNK_SIZE) {
    const agentRows = db
      .select({ id: agents.id, lastHeartbeat: agents.lastHeartbeat })
      .from(agents)
      .where(inArray(agents.id, agentIds.slice(i, i + EVALUATION_ID_CHUNK_SIZE)))
      .all();
    for (const row of agentRows) {
      agentHeartbeatMap.set(row.id, row.lastHeartbeat);
    }
  }

  const blockingCountMap = new Map<string, number>();
  const blockedByCountMap = new Map<string, number>();

  for (let i = 0; i < taskIds.length; i += EVALUATION_ID_CHUNK_SIZE) {
    const ids = taskIds.slice(i, i + EVALUATION_ID_CHUNK_SIZE);
    const blockingRows = db
      .select({
        dependsOnId: taskDependencies.dependsOnId,
        cnt: count(),
      })
      .from(taskDependencies)
      .where(inArray(taskDependencies.dependsOnId, ids))
      .groupBy(taskDependencies.dependsOnId)
      .all();
    for (const row of blockingRows) {
      blockingCountMap.set(row.dependsOnId, row.cnt);
    }

    const blockedByRows = db
      .select({
        taskId: taskDependencies.taskId,
        cnt: count(),
      })
      .from(taskDependencies)
      .where(inArray(taskDependencies.taskId, ids))
      .groupBy(taskDependencies.taskId)
      .all();
    for (const row of blockedByRows) {
      blockedByCountMap.set(row.taskId, row.cnt);
    }
  }

  return { missionMap, agentHeartbeatMap, blockingCountMap, blockedByCountMap };
}

function evaluateOverdue(
  task: Task,
  condition: Extract<PrioritizationRuleCondition, { type: "overdue" }>,
  context: EvaluationContext,
): boolean {
  const mission = context.missionMap.get(task.missionId);
  if (!mission?.dueAt) return false;
  const dueMs = storedDeadlineEpochMs(mission.dueAt);
  if (dueMs === null) return false;
  const byDays = condition.byDays ?? 0;
  const threshold = dueMs + byDays * 86_400_000;
  return Date.now() > threshold;
}

function evaluateSlaApproaching(
  task: Task,
  condition: Extract<PrioritizationRuleCondition, { type: "sla_approaching" }>,
  context: EvaluationContext,
): boolean {
  const mission = context.missionMap.get(task.missionId);
  if (!mission?.slaDeadlineAt) return false;
  const deadlineMs = storedDeadlineEpochMs(mission.slaDeadlineAt);
  if (deadlineMs === null) return false;
  const msRemaining = deadlineMs - Date.now();
  return msRemaining > 0 && msRemaining <= condition.withinHours * 3_600_000;
}

function evaluateDueSoon(
  task: Task,
  condition: Extract<PrioritizationRuleCondition, { type: "due_soon" }>,
  context: EvaluationContext,
): boolean {
  const mission = context.missionMap.get(task.missionId);
  if (!mission?.dueAt) return false;
  const deadlineMs = storedDeadlineEpochMs(mission.dueAt);
  if (deadlineMs === null) return false;
  const msRemaining = deadlineMs - Date.now();
  return msRemaining > 0 && msRemaining <= condition.withinDays * 86_400_000;
}

function evaluatePendingDuration(
  task: Task,
  condition: Extract<PrioritizationRuleCondition, { type: "pending_duration" }>,
): boolean {
  if (task.status !== "pending") return false;
  const msElapsed = Date.now() - new Date(task.createdAt).getTime();
  return msElapsed > condition.greaterThanHours * 3_600_000;
}

function evaluateDependencyCount(
  task: Task,
  condition: Extract<PrioritizationRuleCondition, { type: "dependency_count" }>,
  context: EvaluationContext,
): boolean {
  const map =
    condition.direction === "blocking" ? context.blockingCountMap : context.blockedByCountMap;
  const cnt = map.get(task.id) ?? 0;
  return cnt > condition.greaterThan;
}

function evaluateRejectionCount(
  task: Task,
  condition: Extract<PrioritizationRuleCondition, { type: "rejection_count" }>,
): boolean {
  return task.rejectedCount > condition.greaterThan;
}

function evaluateMissionStatus(
  task: Task,
  condition: Extract<PrioritizationRuleCondition, { type: "mission_status" }>,
  context: EvaluationContext,
): boolean {
  const mission = context.missionMap.get(task.missionId);
  if (!mission) return false;
  return mission.status === condition.status;
}

function evaluateAgentIdle(
  task: Task,
  condition: Extract<PrioritizationRuleCondition, { type: "agent_idle" }>,
  context: EvaluationContext,
): boolean {
  if (!task.assignedAgentId) return false;
  const lastHeartbeat = context.agentHeartbeatMap.get(task.assignedAgentId);
  if (!lastHeartbeat) return false;
  const msSinceHeartbeat = Date.now() - new Date(lastHeartbeat).getTime();
  return msSinceHeartbeat > condition.greaterThanMinutes * 60_000;
}

function evaluateLabelMatch(
  task: Task,
  condition: Extract<PrioritizationRuleCondition, { type: "label_match" }>,
): boolean {
  const taskLabels = task.labels ?? [];
  return condition.labels.some((label) => taskLabels.includes(label));
}

function evaluatePriorityIs(
  task: Task,
  condition: Extract<PrioritizationRuleCondition, { type: "priority_is" }>,
): boolean {
  return task.priority === condition.priority;
}

/** Recursively evaluates a {@link PrioritizationRuleCondition} against a {@link Task} using the provided {@link EvaluationContext}, composing `and`/`or` conditions short-circuit-style. */
export function evaluateCondition(
  task: Task,
  condition: PrioritizationRuleCondition,
  context: EvaluationContext,
): boolean {
  switch (condition.type) {
    case "overdue":
      return evaluateOverdue(task, condition, context);
    case "sla_approaching":
      return evaluateSlaApproaching(task, condition, context);
    case "due_soon":
      return evaluateDueSoon(task, condition, context);
    case "pending_duration":
      return evaluatePendingDuration(task, condition);
    case "dependency_count":
      return evaluateDependencyCount(task, condition, context);
    case "rejection_count":
      return evaluateRejectionCount(task, condition);
    case "mission_status":
      return evaluateMissionStatus(task, condition, context);
    case "agent_idle":
      return evaluateAgentIdle(task, condition, context);
    case "label_match":
      return evaluateLabelMatch(task, condition);
    case "priority_is":
      return evaluatePriorityIs(task, condition);
    case "and":
      return condition.conditions.every((c) => evaluateCondition(task, c, context));
    case "or":
      return condition.conditions.some((c) => evaluateCondition(task, c, context));
    default:
      return false;
  }
}

/** Single task/rule match produced by {@link evaluateRules}, describing the rule that fired and the action it prescribes. */
export interface RuleEvaluationResult {
  taskId: string;
  ruleId: string;
  ruleName: string;
  action: PrioritizationRuleAction;
  matched: boolean;
}

/** Evaluates every enabled {@link PrioritizationRule} in ascending priority order against the habitat's active tasks and returns one {@link RuleEvaluationResult} per matched task, ensuring each task is matched by at most one rule. */
export function evaluateRules(habitatId: string): RuleEvaluationResult[] {
  const settings = getPrioritizationRules(habitatId);
  if (!settings.enabled) return [];

  const { tasks: habitatTasks } = taskRepo.getTasksByHabitatId(habitatId);
  if (habitatTasks.length === 0) return [];

  const activeTasks = habitatTasks.filter((t) => !TERMINAL_STATUSES.includes(t.status));
  if (activeTasks.length === 0) return [];

  return matchRules(activeTasks, settings.rules, buildEvaluationContext(activeTasks));
}

function matchRules(
  tasks: Task[],
  rules: PrioritizationRule[],
  context: EvaluationContext,
): RuleEvaluationResult[] {
  const sortedRules = rules
    .filter((r) => r.enabled)
    .toSorted((a, b) => a.priority - b.priority);

  const matchedTaskIds = new Set<string>();
  const results: RuleEvaluationResult[] = [];

  for (const rule of sortedRules) {
    for (const task of tasks) {
      if (matchedTaskIds.has(task.id)) continue;

      const matched = evaluateCondition(task, rule.condition, context);
      if (matched) {
        matchedTaskIds.add(task.id);
        results.push({
          taskId: task.id,
          ruleId: rule.id,
          ruleName: rule.name,
          action: rule.action,
          matched: true,
        });
      }
    }
  }

  return results;
}

/** Returns the signed score contribution of a winning action. */
export function getScoreBonus(action: PrioritizationRuleAction): number {
  return action.type === "set_score_bonus" ? action.value : 0;
}

export interface PrioritizationScoreBonus {
  bonus: number;
  ruleName: string;
}

/** Computes the winning rule's score contribution for each supplied candidate without applying actions. */
export function getPrioritizationScoreBonuses(
  habitatId: string,
  candidates: Task[],
  missionsById: ReadonlyMap<string, Mission>,
): Map<string, PrioritizationScoreBonus> {
  const bonuses = new Map<string, PrioritizationScoreBonus>();
  if (candidates.length === 0) return bonuses;
  const settings = getPrioritizationRules(habitatId);
  if (
    !settings.enabled ||
    !settings.rules.some((rule) => rule.enabled && getScoreBonus(rule.action) !== 0)
  ) {
    return bonuses;
  }

  const context = buildEvaluationContext(candidates, missionsById);
  // Other actions can win precedence in evaluation, so match all enabled rules.
  for (const match of matchRules(candidates, settings.rules, context)) {
    const bonus = getScoreBonus(match.action);
    if (bonus !== 0) bonuses.set(match.taskId, { bonus, ruleName: match.ruleName });
  }
  return bonuses;
}
