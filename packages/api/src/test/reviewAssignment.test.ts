import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getDb, closeDb, initTestDb } from '../db/index.js';
import * as habitatRepo from '../repositories/habitat.js';
import * as columnRepo from '../repositories/column.js';
import * as taskRepo from '../repositories/task.js';
import * as missionRepo from '../repositories/mission.js';
import * as reviewRuleRepo from '../repositories/reviewRule.js';
import * as taskReviewerRepo from '../repositories/taskReviewer.js';
import * as agentRepo from "../repositories/agent.js";
import * as taskStateMachine from "../repositories/taskStateMachine.js";
import * as taskService from "../services/tasks/index.js";
import { listReviewersWithToken, removeReviewerCommand } from "../services/reviewGovernance.js";
import { decisionsForGenerationWithClient, getRequirementWithClient } from "../repositories/reviewSafety.js";
import * as reviewSafety from "../repositories/reviewSafety.js";
import { tasks, columns as columnsTable, habitats, users, teamMembers, teams, organizations } from '../db/schema/index.js';
import { eq } from 'drizzle-orm';
import {
  matchRules,
  assignReviewers,
  hasAssignedReviewers,
  isAssignedReviewer,
  recordApproval,
  hasAllRequiredApprovals,
  resetRoundRobinCounter,
} from '../services/reviewAssignmentService.js';

let habitatId: string;
let columnId: string;
let missionId: string;

beforeEach(async () => {
  await initTestDb();
  const db = getDb();
  db.delete(tasks).run();
  db.delete(columnsTable).run();
  db.delete(habitats).run();
  resetRoundRobinCounter();

  const habitat = habitatRepo.createHabitat({ name: 'Test Habitat' });
  habitatId = habitat.id;

  const columns = columnRepo.createColumn({ habitatId, name: 'Backlog', order: 0, requiresClaim: false });
  columnId = columns.id;

  const mission = missionRepo.createMission({ habitatId, columnId, title: 'Test Mission', createdBy: 'test' });
  missionId = mission.id;
});

afterEach(() => {
  closeDb();
});

function createTestTask(options?: { requiredDomain?: string | null; priority?: string; labels?: string[] }) {
  return taskRepo.createTask({
    missionId,
    title: `Task-${Date.now()}`,
    createdBy: 'test',
    requiredDomain: options?.requiredDomain,
    priority: options?.priority as any,
    labels: options?.labels,
  });
}

/**
 * Review safety: finality queries evaluate the DURABLE requirement — a
 * never-claimed task stays `uncaptured` and can never finalize. Fixture
 * claims the task through the kernel so the live rule captures (genuine
 * generation + snapshot), then hands it back.
 */
function captureTestTask(task: ReturnType<typeof createTestTask>) {
  const { agent } = agentRepo.createAgent({
    name: `capture-${Math.random()}`,
    type: 'claude-code',
    domain: 'backend',
  });
  const res = taskStateMachine.claimTask(task.id, agent.id);
  if (!res.success) throw new Error(`fixture claim failed: ${res.reason}`);
  return res.task;
}

function setupTeamWithUsers(teamHabitatId: string, userNames: string[]) {
  const db = getDb();
  const ts = Date.now();
  const orgId = `org-${ts}`;
  db.insert(organizations).values({ id: orgId, name: `Org-${ts}`, slug: `org-${ts}` }).run();

  const teamId = `team-${ts}`;
  db.insert(teams).values({ id: teamId, organizationId: orgId, name: `Team-${ts}`, slug: `team-${ts}` }).run();
  db.update(habitats).set({ teamId }).where(eq(habitats.id, teamHabitatId)).run();

  const userIds: string[] = [];
  for (const name of userNames) {
    const uid = `user-${name}-${ts}-${userIds.length}`;
    db.insert(users).values({ id: uid, username: `${name}-${ts}-${userIds.length}`, passwordHash: 'hash', displayName: name, role: 'admin' }).run();
    db.insert(teamMembers).values({ id: `tm-${uid}`, teamId, userId: uid }).run();
    userIds.push(uid);
  }

  return { teamId, userIds };
}

describe('matchRules', () => {
  it('returns empty array when no rules exist', () => {
    const task = createTestTask();
    const rules = matchRules(task.id, habitatId);
    expect(rules).toHaveLength(0);
  });

  it('matches a rule with no filters', () => {
    const task = createTestTask();
    reviewRuleRepo.create(habitatId, { name: 'Catch-all', priority: 0 });

    const rules = matchRules(task.id, habitatId);
    expect(rules).toHaveLength(1);
    expect(rules[0].name).toBe('Catch-all');
  });

  it('matches rule by domain', () => {
    const task = createTestTask({ requiredDomain: 'backend' });
    reviewRuleRepo.create(habitatId, { name: 'Backend rule', matchDomain: 'backend' });
    reviewRuleRepo.create(habitatId, { name: 'Frontend rule', matchDomain: 'frontend' });

    const rules = matchRules(task.id, habitatId);
    expect(rules).toHaveLength(1);
    expect(rules[0].name).toBe('Backend rule');
  });

  it('matches rule by priority', () => {
    const task = createTestTask({ priority: 'critical' });
    reviewRuleRepo.create(habitatId, { name: 'Critical rule', matchPriority: 'critical' });
    reviewRuleRepo.create(habitatId, { name: 'Low rule', matchPriority: 'low' });

    const rules = matchRules(task.id, habitatId);
    expect(rules).toHaveLength(1);
    expect(rules[0].name).toBe('Critical rule');
  });

  it('matches rule by label overlap', () => {
    const task = createTestTask({ labels: ['bug', 'urgent'] });
    reviewRuleRepo.create(habitatId, { name: 'Bug rule', matchLabels: ['bug'] });
    reviewRuleRepo.create(habitatId, { name: 'Feature rule', matchLabels: ['feature'] });

    const rules = matchRules(task.id, habitatId);
    expect(rules).toHaveLength(1);
    expect(rules[0].name).toBe('Bug rule');
  });

  it('skips disabled rules', () => {
    const task = createTestTask();
    reviewRuleRepo.create(habitatId, { name: 'Disabled rule', enabled: 0 });

    const rules = matchRules(task.id, habitatId);
    expect(rules).toHaveLength(0);
  });

  it('combines multiple filters (domain AND priority)', () => {
    const task = createTestTask({ requiredDomain: 'backend', priority: 'high' });
    reviewRuleRepo.create(habitatId, { name: 'Backend+High', matchDomain: 'backend', matchPriority: 'high' });
    reviewRuleRepo.create(habitatId, { name: 'Backend only', matchDomain: 'backend' });

    reviewRuleRepo.create(habitatId, { name: 'Backend+Low', matchDomain: 'backend', matchPriority: 'low' });
    reviewRuleRepo.create(habitatId, { name: 'Frontend+High', matchDomain: 'frontend', matchPriority: 'high' });

    const rules = matchRules(task.id, habitatId);
    expect(rules.map((rule) => rule.name).sort()).toEqual(['Backend only', 'Backend+High']);
  });
});

describe('assignReviewers', () => {
  it('skips when no matching rules', () => {
    const task = createTestTask();
    const result = assignReviewers(task.id, habitatId);
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe('no_matching_rules');
  });

  it('skips when no eligible reviewers (no team)', () => {
    const task = createTestTask();
    reviewRuleRepo.create(habitatId, { name: 'Rule', assignmentStrategy: 'least_loaded', requiredReviews: 1 });

    const result = assignReviewers(task.id, habitatId);
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe('no_eligible_reviewers');
  });

  it('assigns a reviewer from the team', () => {
    const task = createTestTask();
    const { userIds } = setupTeamWithUsers(habitatId, ['alice']);
    reviewRuleRepo.create(habitatId, { name: 'Rule', assignmentStrategy: 'least_loaded', requiredReviews: 1 });

    const result = assignReviewers(task.id, habitatId);
    expect(result.skipped).toBe(false);
    expect(result.assigned).toHaveLength(1);
    expect(result.assigned[0].reviewerId).toBe(userIds[0]);

    const reviewers = taskReviewerRepo.getByTaskId(task.id);
    expect(reviewers).toHaveLength(1);
    expect(reviewers[0].reviewerId).toBe(userIds[0]);
    expect(reviewers[0].status).toBe('pending');
  });

  it('assigns multiple reviewers when requiredReviews > 1', () => {
    const task = createTestTask();
    setupTeamWithUsers(habitatId, ['alice', 'bob', 'charlie']);
    reviewRuleRepo.create(habitatId, { name: 'Rule', assignmentStrategy: 'least_loaded', requiredReviews: 2 });

    const result = assignReviewers(task.id, habitatId);
    expect(result.assigned).toHaveLength(2);

    const reviewers = taskReviewerRepo.getByTaskId(task.id);
    expect(reviewers).toHaveLength(2);
  });

  it('excludes specified reviewer', () => {
    const task = createTestTask();
    const { userIds } = setupTeamWithUsers(habitatId, ['alice', 'bob']);
    reviewRuleRepo.create(habitatId, { name: 'Rule', assignmentStrategy: 'least_loaded', requiredReviews: 1 });

    const result = assignReviewers(task.id, habitatId, userIds[0]);
    expect(result.assigned).toHaveLength(1);
    expect(result.assigned[0].reviewerId).not.toBe(userIds[0]);
  });
});

describe('human reviewer allocation on resubmit', () => {
  it.each(['fixed', 'round_robin'] as const)(
    'keeps the original %s reviewer and lets their fresh approval finalize',
    (assignmentStrategy) => {
      const { userIds } = setupTeamWithUsers(habitatId, ['alice', 'bob']);
      const rule = reviewRuleRepo.create(habitatId, {
        name: 'One human review',
        assignmentStrategy,
        fixedReviewerIds: userIds,
        requiredReviews: 1,
      });
      const task = captureTestTask(createTestTask());
      const owner = task.assignedAgentId!;

      expect(taskService.startTask(task.id, owner)?.status).toBe('in_progress');
      expect(taskService.submitTask(task.id, owner, 'first pass', []).task?.status).toBe('submitted');
      const roster = taskReviewerRepo.getByTaskId(task.id);
      expect(roster).toHaveLength(1);
      const [original] = roster;
      expect(taskService.rejectTask(task.id, original.reviewerId, 'redo', 'human')?.status).toBe('rejected');

      // Live policy edits apply to future claims only.
      reviewRuleRepo.update(rule.id, { requiredReviews: 2 });

      expect(taskService.startTask(task.id, owner)?.status).toBe('in_progress');
      expect(taskService.submitTask(task.id, owner, 'second pass', []).task?.status).toBe('submitted');
      expect(taskReviewerRepo.getByTaskId(task.id).map((row) => row.id)).toEqual([original.id]);
      expect(taskService.approveTask(task.id, original.reviewerId, 'human')?.status).toBe('approved');
    },
  );

  it('fills one vacancy after governed removal and carries the other approval through rework', () => {
    const { userIds } = setupTeamWithUsers(habitatId, ['alice', 'bob', 'carol']);
    reviewRuleRepo.create(habitatId, {
      name: 'Two human reviews',
      assignmentStrategy: 'fixed',
      fixedReviewerIds: userIds,
      requiredReviews: 2,
    });
    const task = captureTestTask(createTestTask());
    const owner = task.assignedAgentId!;

    expect(taskService.startTask(task.id, owner)?.status).toBe('in_progress');
    expect(taskService.submitTask(task.id, owner, 'first pass', []).task?.status).toBe('submitted');
    const initial = listReviewersWithToken(task.id, habitatId).reviewers;
    expect(initial).toHaveLength(2);
    const [approver, rejector] = initial;
    const admin = userIds.find((id) => initial.every((row) => row.reviewerId !== id))!;
    expect(taskService.approveTask(task.id, approver.reviewerId, 'human')?.status).toBe('submitted');
    expect(taskService.rejectTask(task.id, rejector.reviewerId, 'redo', 'human')?.status).toBe('rejected');
    expect(taskService.startTask(task.id, owner)?.status).toBe('in_progress');

    removeReviewerCommand({ taskId: task.id, reviewerId: rejector.reviewerId, actor: { type: 'human', id: admin } });
    expect(taskReviewerRepo.getByTaskId(task.id).map((row) => row.id)).toEqual([approver.id]);
    expect(taskService.submitTask(task.id, owner, 'second pass', []).task?.status).toBe('submitted');

    const roster = listReviewersWithToken(task.id, habitatId).reviewers;
    expect(roster).toHaveLength(2);
    expect(roster).toContainEqual(expect.objectContaining({ id: approver.id, projectedStatus: 'approved' }));
    const added = roster.find((row) => row.id !== approver.id)!;
    expect(added).toMatchObject({ reviewerType: 'human', projectedStatus: 'pending' });
    expect(added.id).not.toBe(rejector.id);
    const requirement = getRequirementWithClient(getDb(), task.id)!;
    expect(requirement.effectiveCount).toBe(2);
    expect(decisionsForGenerationWithClient(getDb(), task.id, requirement.reviewGeneration)).toEqual(
      expect.arrayContaining([expect.objectContaining({ reviewerId: rejector.reviewerId, decision: 'rejected' })]),
    );
    expect(taskService.approveTask(task.id, approver.reviewerId, 'human')?.status).toBe('submitted');
    expect(taskService.approveTask(task.id, added.reviewerId, 'human')?.status).toBe('approved');
  });

  it('keeps a legacy human assignment occupied without crediting its raw approval', () => {
    const { userIds } = setupTeamWithUsers(habitatId, ['alice', 'bob']);
    reviewRuleRepo.create(habitatId, {
      name: 'One human review',
      assignmentStrategy: 'fixed',
      fixedReviewerIds: userIds,
      requiredReviews: 1,
    });
    const seeded = createTestTask();
    const row = taskReviewerRepo.create(seeded.id, 'human', userIds[0]);
    taskReviewerRepo.updateStatus(row.id, 'approved');
    const task = captureTestTask(seeded);
    const owner = task.assignedAgentId!;

    expect(taskService.startTask(task.id, owner)?.status).toBe('in_progress');
    expect(taskService.submitTask(task.id, owner, 'work', []).task?.status).toBe('submitted');
    const { reviewers } = listReviewersWithToken(task.id, habitatId);
    expect(reviewers).toEqual([expect.objectContaining({ id: row.id, projectedStatus: 'pending' })]);
    expect(hasAllRequiredApprovals(task.id)).toBe(false);
    expect(taskService.approveTask(task.id, row.reviewerId, 'human')?.status).toBe('approved');
  });

  it('fills a human slot around an agent assignment with a colliding ID', () => {
    const { userIds } = setupTeamWithUsers(habitatId, ['alice', 'bob']);
    reviewRuleRepo.create(habitatId, {
      name: 'One human review',
      assignmentStrategy: 'fixed',
      fixedReviewerIds: userIds,
      requiredReviews: 1,
    });
    const task = captureTestTask(createTestTask());
    const agentRow = taskReviewerRepo.create(task.id, 'agent', userIds[0]);

    expect(assignReviewers(task.id, habitatId).assigned).toEqual([
      expect.objectContaining({ reviewerId: userIds[1], reviewerType: 'human' }),
    ]);
    expect(taskReviewerRepo.getByTaskId(task.id)).toContainEqual(agentRow);
  });
});

describe('human workload projection', () => {
  const humanCalls = (spy: { mock: { calls: readonly unknown[][] } }) => spy.mock.calls.filter((c) => c[2] === 'human').length;
  it.each(['fixed', 'round_robin', 'random'] as const)('skips workload for %s and selects as before', (strategy) => {
    const { userIds } = setupTeamWithUsers(habitatId, ['alice', 'bob', 'carol']);
    reviewRuleRepo.create(habitatId, { name: 'Rule', assignmentStrategy: strategy, requiredReviews: strategy === 'fixed' ? 2 : 1, fixedReviewerIds: strategy === 'fixed' ? userIds : [] });
    resetRoundRobinCounter();
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    const spy = vi.spyOn(reviewSafety, 'projectedPendingCountByReviewer');
    try {
      const result = assignReviewers(createTestTask().id, habitatId);
      expect(humanCalls(spy)).toBe(0);
      if (strategy === 'fixed') expect(new Set(result.assigned.map((r) => r.reviewerId)).size).toBe(2);
      else expect(result.assigned).toEqual([expect.objectContaining({ reviewerId: userIds[0] })]);
    } finally { randomSpy.mockRestore(); spy.mockRestore(); }
  });
  it('requests workload for least_loaded and picks the least loaded', () => {
    const { userIds } = setupTeamWithUsers(habitatId, ['alice', 'bob', 'carol']);
    reviewRuleRepo.create(habitatId, { name: 'Rule', assignmentStrategy: 'least_loaded', requiredReviews: 1 });
    taskReviewerRepo.create(captureTestTask(createTestTask()).id, 'human', userIds[0]);
    const spy = vi.spyOn(reviewSafety, 'projectedPendingCountByReviewer');
    const result = assignReviewers(createTestTask().id, habitatId);
    expect(result.assigned[0].reviewerId).toBe(userIds[1]);
    expect(humanCalls(spy)).toBe(3);
    spy.mockRestore();
  });
  it('never selects creator or excluded reviewer; a full roster skips with no projection', () => {
    const { userIds } = setupTeamWithUsers(habitatId, ['alice', 'bob', 'carol']);
    reviewRuleRepo.create(habitatId, { name: 'Rule', assignmentStrategy: 'fixed', fixedReviewerIds: userIds, requiredReviews: 1 });
    const task = taskRepo.createTask({ missionId, title: 'self-review', createdBy: userIds[0] });
    const spy = vi.spyOn(reviewSafety, 'projectedPendingCountByReviewer');
    expect(assignReviewers(task.id, habitatId, userIds[1]).assigned[0].reviewerId).toBe(userIds[2]);
    expect(humanCalls(spy)).toBe(0);
    spy.mockClear();
    expect(assignReviewers(task.id, habitatId, userIds[1])).toMatchObject({ skipped: true, reason: 'no_reviewer_selected' });
    expect(humanCalls(spy)).toBe(0);
    spy.mockRestore();
  });
});

describe('approval tracking', () => {
  it('tracks assigned reviewers', () => {
    const task = createTestTask();
    expect(hasAssignedReviewers(task.id)).toBe(false);

    setupTeamWithUsers(habitatId, ['alice']);
    reviewRuleRepo.create(habitatId, { name: 'Rule', assignmentStrategy: 'least_loaded', requiredReviews: 1 });
    assignReviewers(task.id, habitatId);

    expect(hasAssignedReviewers(task.id)).toBe(true);
  });

  it('checks if user is assigned reviewer', () => {
    const task = createTestTask();
    const { userIds } = setupTeamWithUsers(habitatId, ['alice']);
    reviewRuleRepo.create(habitatId, { name: 'Rule', assignmentStrategy: 'least_loaded', requiredReviews: 1 });
    assignReviewers(task.id, habitatId);

    expect(isAssignedReviewer(task.id, userIds[0])).toBe(true);
    expect(isAssignedReviewer(task.id, 'random-user')).toBe(false);
  });

  it('records approval and tracks completion', () => {
    // Review safety: the rule must exist BEFORE the claim so the kernel
    // captures it (frozen snapshot); post-claim rule edits are future-facing.
    const seeded = createTestTask();
    const { userIds } = setupTeamWithUsers(habitatId, ['alice']);
    reviewRuleRepo.create(habitatId, { name: 'Rule', assignmentStrategy: 'least_loaded', requiredReviews: 1 });
    const task = captureTestTask(seeded);
    assignReviewers(task.id, habitatId);

    expect(hasAllRequiredApprovals(task.id)).toBe(false);

    recordApproval(task.id, userIds[0]);
    expect(hasAllRequiredApprovals(task.id)).toBe(true);
  });

  it('requires all reviewers to approve', () => {
    const seeded = createTestTask();
    const { userIds } = setupTeamWithUsers(habitatId, ['alice', 'bob']);
    reviewRuleRepo.create(habitatId, { name: 'Rule', assignmentStrategy: 'least_loaded', requiredReviews: 2 });
    const task = captureTestTask(seeded);
    assignReviewers(task.id, habitatId);

    recordApproval(task.id, userIds[0]);
    expect(hasAllRequiredApprovals(task.id)).toBe(false);

    recordApproval(task.id, userIds[1]);
    expect(hasAllRequiredApprovals(task.id)).toBe(true);
  });
});
