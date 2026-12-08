import { storedDeadlineEpochMs } from "../lib/storedDeadline.js";
import { validateAgentCapabilities } from "./tasks/helpers.js";
import {
  scoreTask,
  computeSlaUrgencyWeight,
  PRIORITY_WEIGHTS,
  computeCapabilityWeight,
} from "./taskScoring.js";
import * as taskRepo from "../repositories/task.js";
import * as missionRepo from "../repositories/mission.js";
import * as agentRepo from "../repositories/agent.js";
import { getDb } from "../db/index.js";
import { tasks } from "../db/schema/index.js";
import { eq, and, sql } from "drizzle-orm";
import type { Task, Agent, Mission } from "../models/index.js";
import { resolveRoadmapSettings } from "./roadmapSettingsService.js";
import { SCORING_STRATEGIES, type StrategyBonusEntry } from "./roadmapScoring.js";
import {
  getPrioritizationScoreBonuses,
  type PrioritizationScoreBonus,
} from "./prioritizationRules.js";

const MS_PER_DAY = 86_400_000;

/** Weighted components contributing to a task suggestion score, exposed for transparency and debugging. */
export interface SuggestionFactors {
  priorityWeight: number;
  urgencyWeight: number;
  slaUrgencyWeight: number;
  capabilityWeight: number;
  dependencyBonus: number;
  prioritizationBonus: number;
  specializationBonus: number;
  workloadPenalty: number;
  stalePickupBonus: number;
}

/** A single ranked task recommendation for an agent, including the computed score and human-readable reasons. */
export interface TaskSuggestion {
  taskId: string;
  taskTitle: string;
  missionId: string;
  missionTitle: string;
  score: number;
  reasons: string[];
  factors: SuggestionFactors;
}

/** An agent's current task load, used to penalize over-assigned agents and cap recommendations. */
export interface AgentWorkload {
  claimed: number;
  inProgress: number;
  maxRecommended: number;
}

/** Ranked task suggestions for an agent alongside the agent's current workload snapshot. */
export interface SuggestionResult {
  suggestions: TaskSuggestion[];
  agentWorkload: AgentWorkload;
}

/** Builds the roadmap-position bonus map for the candidate tasks via the habitat's selected scoring strategy (v0.25.4). Batched once per pass. */
function buildStrategyBonusMap(
  habitatId: string,
  candidateTasks: Task[],
  missionsById: Map<string, Mission>,
): Map<string, StrategyBonusEntry> {
  const { scoringAlgorithm } = resolveRoadmapSettings(habitatId);
  const strategy = SCORING_STRATEGIES[scoringAlgorithm];
  return strategy.buildBonusMap({ habitatId, candidateTasks, missionsById });
}

/** Scores pending tasks in a habitat for a specific agent and returns the top-ranked suggestions with workload-aware penalties applied. */
export function getSuggestionsForAgent(
  habitatId: string,
  agentId: string,
  limit: number = 5,
): SuggestionResult {
  const agent = agentRepo.getAgentById(agentId);
  if (!agent) {
    return { suggestions: [], agentWorkload: { claimed: 0, inProgress: 0, maxRecommended: 3 } };
  }

  const availableTasks = taskRepo.getAvailableTasksForAgent(habitatId, agent.domain, {
    status: "pending",
  }).filter(
    (task) =>
      validateAgentCapabilities(agent.capabilities ?? [], task.requiredCapabilities ?? []).length === 0,
  );

  const { claimed, inProgress } = getAgentWorkload(agentId);
  // One batched mission read serves the base score, roadmap strategy and
  // prioritization conditions for the whole pass.
  const missionsById = missionRepo.getMissionsByIds(
    availableTasks.map((task) => task.missionId),
  );
  const roadmapBonuses = buildStrategyBonusMap(habitatId, availableTasks, missionsById);
  const ruleBonuses = getPrioritizationScoreBonuses(habitatId, availableTasks, missionsById);

  const suggestions: TaskSuggestion[] = availableTasks
    .map((task) => scoreWithFactors(
      task,
      agent,
      claimed,
      inProgress,
      missionsById.get(task.missionId) ?? null,
      roadmapBonuses.get(task.id),
      ruleBonuses.get(task.id),
    ))
    .toSorted((a, b) => b.score - a.score)
    .slice(0, limit);

  return {
    suggestions,
    agentWorkload: { claimed, inProgress, maxRecommended: 3 },
  };
}

function scoreWithFactors(
  task: Task,
  agent: Omit<Agent, "apiKeyHash">,
  claimedCount: number,
  inProgressCount: number,
  mission: Mission | null,
  roadmapBonus: StrategyBonusEntry | undefined,
  ruleBonus: PrioritizationScoreBonus | undefined,
): TaskSuggestion {
  const reasons: string[] = [];
  // One batched per-pass mission read feeds the base score (dueAt/SLA weights)
  // AND the SLA reason below — no per-task repository lookup.
  const baseScore = scoreTask(task, undefined, agent.capabilities, mission);

  const dependencyBonus = roadmapBonus?.bonus ?? 0;
  const prioritizationBonus = ruleBonus?.bonus ?? 0;

  const factors: SuggestionFactors = {
    priorityWeight: PRIORITY_WEIGHTS[task.priority] ?? 20,
    urgencyWeight: 0,
    slaUrgencyWeight: 0,
    capabilityWeight: computeCapabilityWeight(task, undefined, agent.capabilities),
    dependencyBonus,
    prioritizationBonus,
    specializationBonus: 0,
    workloadPenalty: 0,
    stalePickupBonus: 0,
  };

  let totalScore = baseScore;

  if (roadmapBonus && dependencyBonus > 0) {
    totalScore += dependencyBonus;
    reasons.push(roadmapBonus.reason);
  }
  if (ruleBonus) {
    totalScore += prioritizationBonus;
    const signedBonus = prioritizationBonus > 0 ? `+${prioritizationBonus}` : prioritizationBonus;
    reasons.push(`Prioritization rule: ${ruleBonus.ruleName} (${signedBonus})`);
  }

  const slaDeadline = mission?.slaDeadlineAt ?? null;
  const slaWeight = computeSlaUrgencyWeight(slaDeadline);
  const slaDeadlineMs = slaDeadline ? storedDeadlineEpochMs(slaDeadline) : null;
  if (slaWeight > 0 && slaDeadlineMs !== null) {
    factors.slaUrgencyWeight = slaWeight;
    const ms = slaDeadlineMs - Date.now();
    if (ms < 0) {
      reasons.push("SLA breached");
    } else if (ms < MS_PER_DAY) {
      reasons.push("SLA deadline within 24h");
    } else if (ms < 3 * MS_PER_DAY) {
      reasons.push("SLA deadline within 3 days");
    } else {
      reasons.push("SLA deadline within 7 days");
    }
  }

  const workloadTotal = claimedCount + inProgressCount;
  if (workloadTotal > 1) {
    const penalty = (workloadTotal - 1) * 10;
    factors.workloadPenalty = -penalty;
    totalScore -= penalty;
    reasons.push(`Agent has ${workloadTotal} active tasks`);
  }

  if (task.requiredDomain && task.requiredDomain === agent.domain) {
    factors.specializationBonus = 20;
    totalScore += 20;
    reasons.push(`Domain match: ${agent.domain}`);
  }

  const staleBonus = computeStalePickupBonus(task);
  if (staleBonus > 0) {
    factors.stalePickupBonus = staleBonus;
    totalScore += staleBonus;
    reasons.push("Task pending >24h without claims");
  }

  if (task.priority === "critical") reasons.push("Critical priority");
  else if (task.priority === "high") reasons.push("High priority");

  if (reasons.length === 0) reasons.push("Available task matching criteria");

  return {
    taskId: task.id,
    taskTitle: task.title,
    missionId: task.missionId,
    missionTitle: mission?.title ?? "Unknown mission",
    score: Math.round(totalScore),
    reasons,
    factors,
  };
}

function computeStalePickupBonus(task: Task): number {
  const ageMs = Date.now() - new Date(task.createdAt).getTime();
  if (ageMs > MS_PER_DAY && !task.assignedAgentId && task.status === "pending") return 5;
  return 0;
}

function getAgentWorkload(agentId: string): { claimed: number; inProgress: number } {
  const db = getDb();
  const claimedRow = db
    .select({ count: sql<number>`count(*)` })
    .from(tasks)
    .where(and(eq(tasks.assignedAgentId, agentId), eq(tasks.status, "claimed")))
    .get();

  const inProgressRow = db
    .select({ count: sql<number>`count(*)` })
    .from(tasks)
    .where(and(eq(tasks.assignedAgentId, agentId), eq(tasks.status, "in_progress")))
    .get();

  return { claimed: claimedRow?.count ?? 0, inProgress: inProgressRow?.count ?? 0 };
}
