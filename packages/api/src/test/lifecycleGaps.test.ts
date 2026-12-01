import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { updateTaskFixtureForTests } from "./helpers/taskFixtures.js";
import { ATTACH_FAULT_MESSAGE, armAttachFault, disarmAttachFault } from './helpers/checklistAttachFault.js';
import { initTestDb, closeDb, getDb } from '../db/index.js';
import { qualityChecklistItems, taskEvents, taskReviewRequirements } from '../db/schema/index.js';
import { RepositoryError } from '../errors/repository.js';
import * as taskRepo from '../repositories/task.js';
import * as taskStateMachine from '../repositories/taskStateMachine.js';
import * as missionRepo from '../repositories/mission.js';
import * as habitatService from '../services/habitatService.js';
import * as columnRepo from '../repositories/column.js';
import * as agentRepo from '../repositories/agent.js';
import * as timeRepo from '../repositories/timeTracking.js';
import * as timeService from '../services/timeTrackingService.js';
import * as dependencyService from '../services/dependencyService.js';
import * as dependencyRepo from '../repositories/dependency.js';
import * as qualityRepo from '../repositories/qualityGate.js';
import * as qualityService from '../services/qualityGateService.js';
import { claimTask, startTask, submitTask } from '../services/tasks/task-lifecycle.js';

let habitatId: string;
let columnId: string;
let missionId: string;
let agentId: string;

function setupHabitat() {
  const { habitat, columns } = habitatService.createHabitat({ name: 'Test Habitat', defaultColumns: true });
  habitatId = habitat.id;
  columnId = columns[0].id;

  const mission = missionRepo.createMission({
    habitatId,
    columnId,
    title: 'Test Mission',
    createdBy: 'test-user',
  });
  missionId = mission.id;

  const { agent } = agentRepo.createAgent({
    name: `test-agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    type: 'claude-code',
    domain: 'fullstack',
    capabilities: ['typescript'],
  });
  agentId = agent.id;
}

beforeEach(async () => {
  await initTestDb();
  setupHabitat();
});

afterEach(() => {
  closeDb();
});

describe('Time Tracking', () => {
  it('creates a time record for a task', () => {
    const task = taskRepo.createTask({
      missionId,
      title: 'Time-tracked task',
      createdBy: 'test-user',
    });

    const record = timeRepo.createTimeRecord({
      taskId: task.id,
      agentId,
      minutesSpent: 15,
      statusDuringWork: 'in_progress',
    });

    expect(record.taskId).toBe(task.id);
    expect(record.minutesSpent).toBe(15);
    expect(record.agentId).toBe(agentId);
  });

  it('calculates total minutes for a task', () => {
    const task = taskRepo.createTask({
      missionId,
      title: 'Total minutes task',
      createdBy: 'test-user',
    });

    timeRepo.createTimeRecord({ taskId: task.id, minutesSpent: 10, statusDuringWork: 'in_progress' });
    timeRepo.createTimeRecord({ taskId: task.id, minutesSpent: 20, statusDuringWork: 'in_progress' });

    const total = timeRepo.getTotalMinutesForTask(task.id);
    expect(total).toBe(30);
  });

  it('updates task time metrics', () => {
    const task = taskRepo.createTask({
      missionId,
      title: 'Metrics task',
      createdBy: 'test-user',
      estimatedMinutes: 60,
    });

    timeRepo.createTimeRecord({ taskId: task.id, minutesSpent: 30, statusDuringWork: 'in_progress' });
    timeRepo.updateTaskTimeMetrics(task.id);

    const updated = taskRepo.getTaskById(task.id);
    expect(updated?.actualMinutes).toBe(30);
  });

  it('returns task time report', () => {
    const task = taskRepo.createTask({
      missionId,
      title: 'Report task',
      createdBy: 'test-user',
      estimatedMinutes: 30,
    });

    timeRepo.createTimeRecord({ taskId: task.id, minutesSpent: 10, statusDuringWork: 'in_progress' });
    timeRepo.updateTaskTimeMetrics(task.id);

    const report = timeService.getTaskTimeReport(task.id);
    expect(report).not.toBeNull();
    expect(report!.estimatedMinutes).toBe(30);
    expect(report!.actualMinutes).toBe(10);
    expect(report!.heartbeatHistory).toHaveLength(1);
  });

  it('returns habitat metrics', () => {
    const task1 = taskRepo.createTask({
      missionId,
      title: 'Metrics task 1',
      createdBy: 'test-user',
      estimatedMinutes: 60,
    });

    timeRepo.createTimeRecord({ taskId: task1.id, minutesSpent: 30, statusDuringWork: 'in_progress' });
    updateTaskFixtureForTests(task1.id, { actualMinutes: 30, completedAt: new Date().toISOString() });

    const metrics = timeService.getHabitatMetrics(habitatId);
    expect(metrics).toBeDefined();
    expect(metrics.totalActualMinutes).toBeGreaterThanOrEqual(30);
  });

  it('calculates completion metrics', () => {
    const task = taskRepo.createTask({
      missionId,
      title: 'Completion task',
      createdBy: 'test-user',
      estimatedMinutes: 120,
    });

    const pastDate = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    updateTaskFixtureForTests(task.id, { status: 'claimed', assignedAgentId: agentId, claimedAt: pastDate });
    updateTaskFixtureForTests(task.id, { status: 'in_progress', startedAt: pastDate });

    timeRepo.createTimeRecord({ taskId: task.id, minutesSpent: 60, statusDuringWork: 'in_progress' });
    timeRepo.updateTaskTimeMetrics(task.id);

    timeService.calculateAndSetCompletionMetrics(task.id);

    const updated = taskRepo.getTaskById(task.id);
    expect(updated?.actualMinutes).toBe(60);
    expect(updated?.cycleTimeMinutes).toBeGreaterThanOrEqual(0);
    // Review safety: completedAt is a fenced lifecycle clock owned by the
    // guarded terminal writers (approveTask/markTaskDone/failTask) — this
    // fixture flow performed no terminal write, so it stays unstamped while
    // the metrics recalculate.
    expect(updated?.completedAt).toBeNull();
  });

  it('recalculates mission metrics', () => {
    const task = taskRepo.createTask({
      missionId,
      title: 'Mission metrics task',
      createdBy: 'test-user',
      estimatedMinutes: 60,
    });

    timeRepo.createTimeRecord({ taskId: task.id, minutesSpent: 30, statusDuringWork: 'in_progress' });
    timeRepo.updateTaskTimeMetrics(task.id);
    timeRepo.recalculateMissionMetrics(missionId);

    const mission = missionRepo.getMissionById(missionId);
    expect(mission?.plannedMinutes).toBe(60);
    expect(mission?.actualMinutes).toBe(30);
  });
});

describe('Dependency Validation', () => {
  it('adds a task dependency', () => {
    const task1 = taskRepo.createTask({ missionId, title: 'Task 1', createdBy: 'test-user' });
    const task2 = taskRepo.createTask({ missionId, title: 'Task 2', createdBy: 'test-user' });

    const result = dependencyService.addTaskDependency(task1.id, task2.id);
    expect(result.success).toBe(true);
  });

  it('prevents self-dependency', () => {
    const task = taskRepo.createTask({ missionId, title: 'Self dep task', createdBy: 'test-user' });

    const result = dependencyService.addTaskDependency(task.id, task.id);
    expect(result.success).toBe(false);
    expect(result.reason).toBe('self_dependency');
  });

  it('prevents circular dependencies', () => {
    const task1 = taskRepo.createTask({ missionId, title: 'Circular 1', createdBy: 'test-user' });
    const task2 = taskRepo.createTask({ missionId, title: 'Circular 2', createdBy: 'test-user' });

    dependencyService.addTaskDependency(task1.id, task2.id);

    const result = dependencyService.addTaskDependency(task2.id, task1.id);
    expect(result.success).toBe(false);
    expect(result.reason).toBe('circular_dependency');
  });

  it('removes a task dependency', () => {
    const task1 = taskRepo.createTask({ missionId, title: 'Remove dep 1', createdBy: 'test-user' });
    const task2 = taskRepo.createTask({ missionId, title: 'Remove dep 2', createdBy: 'test-user' });

    dependencyService.addTaskDependency(task1.id, task2.id);
    const removed = dependencyService.removeTaskDependency(task1.id, task2.id);
    expect(removed).toBe(true);
  });

  it('gets task dependencies', () => {
    const task1 = taskRepo.createTask({ missionId, title: 'Get dep 1', createdBy: 'test-user' });
    const task2 = taskRepo.createTask({ missionId, title: 'Get dep 2', createdBy: 'test-user' });

    dependencyService.addTaskDependency(task1.id, task2.id);

    const deps = dependencyService.getTaskDependencies(task1.id);
    expect(deps.dependsOn).toHaveLength(1);
    expect(deps.dependsOn[0].taskId).toBe(task2.id);
  });

  it('validates task completion with unmet deps', () => {
    const task1 = taskRepo.createTask({ missionId, title: 'Blocked task', createdBy: 'test-user' });
    const task2 = taskRepo.createTask({ missionId, title: 'Blocking task', createdBy: 'test-user' });

    dependencyService.addTaskDependency(task1.id, task2.id);

    const validation = dependencyService.validateTaskCompletion(task1.id);
    expect(validation.canComplete).toBe(false);
    expect(validation.reason).toBe('BLOCKED_BY_DEPENDENCIES');
    expect(validation.blockedBy).toHaveLength(1);
  });

  it('validates task completion with met deps', () => {
    const task1 = taskRepo.createTask({ missionId, title: 'Unblocked task', createdBy: 'test-user' });
    const task2 = taskRepo.createTask({ missionId, title: 'Done dep', createdBy: 'test-user' });

    dependencyService.addTaskDependency(task1.id, task2.id);
    updateTaskFixtureForTests(task2.id, { status: 'approved', completedAt: new Date().toISOString() });

    const validation = dependencyService.validateTaskCompletion(task1.id);
    expect(validation.canComplete).toBe(true);
  });

  it('gets dependency graph for a mission', () => {
    const feat2 = missionRepo.createMission({
      habitatId,
      columnId,
      title: 'Dep Mission',
      createdBy: 'test-user',
    });

    dependencyService.addMissionDependency(feat2.id, missionId);

    const graph = dependencyService.getDependencyGraph(feat2.id);
    expect(graph.nodes.length).toBeGreaterThanOrEqual(2);
    expect(graph.edges.length).toBeGreaterThanOrEqual(1);
  });

  it('prevents mission self-dependency', () => {
    const result = dependencyService.addMissionDependency(missionId, missionId);
    expect(result.success).toBe(false);
    expect(result.reason).toBe('self_dependency');
  });

  it('prevents circular mission dependencies across a 3-node chain', () => {
    const missionB = missionRepo.createMission({
      habitatId,
      columnId,
      title: 'Circular Mission B',
      createdBy: 'test-user',
    });
    const missionC = missionRepo.createMission({
      habitatId,
      columnId,
      title: 'Circular Mission C',
      createdBy: 'test-user',
    });

    // missionId (A) -> B -> C is the existing forward chain.
    expect(dependencyService.addMissionDependency(missionId, missionB.id).success).toBe(true);
    expect(dependencyService.addMissionDependency(missionB.id, missionC.id).success).toBe(true);

    // Closing the loop (C -> A) must be rejected by wouldCreateMissionCycle.
    const result = dependencyService.addMissionDependency(missionC.id, missionId);
    expect(result.success).toBe(false);
    expect(result.reason).toBe('circular_dependency');
  });

  it('validateMissionCompletion fails with INCOMPLETE_TASKS when mission has undone tasks', () => {
    taskRepo.createTask({ missionId, title: 'Undone task', createdBy: 'test-user' });

    const validation = dependencyService.validateMissionCompletion(missionId);
    expect(validation.canComplete).toBe(false);
    expect(validation.reason).toBe('INCOMPLETE_TASKS');
    expect(validation.incompleteTasks).toHaveLength(1);
    expect(validation.incompleteTasks![0].title).toBe('Undone task');
  });

  it('validateMissionCompletion fails with BLOCKED_BY_FEATURE_DEPENDENCIES when upstream mission not done', () => {
    const upstream = missionRepo.createMission({
      habitatId,
      columnId,
      title: 'Upstream Mission',
      createdBy: 'test-user',
    });

    dependencyService.addMissionDependency(missionId, upstream.id);

    // missionId has no tasks, so the INCOMPLETE_TASKS branch is skipped.
    // The upstream mission defaults to "not_started", which is not "done",
    // so the BLOCKED_BY_FEATURE_DEPENDENCIES branch must fire.
    const validation = dependencyService.validateMissionCompletion(missionId);
    expect(validation.canComplete).toBe(false);
    expect(validation.reason).toBe('BLOCKED_BY_FEATURE_DEPENDENCIES');
    expect(validation.blockedBy).toHaveLength(1);
    expect(validation.blockedBy![0].taskId).toBe(upstream.id);
  });

  it('removeMissionDependency reports absent pairs and removes existing ones exactly once', () => {
    const missionX = missionRepo.createMission({
      habitatId,
      columnId,
      title: 'No Dep X',
      createdBy: 'test-user',
    });
    const missionY = missionRepo.createMission({
      habitatId,
      columnId,
      title: 'No Dep Y',
      createdBy: 'test-user',
    });

    // No dependency was ever added between missionX and missionY, so the exact
    // ordered pair is absent: removal reports false (the route maps that to
    // 404) — the unified contract, matching the task dependency path. It is
    // never a benign success, and a DB fault propagates rather than collapsing
    // into the absent-pair answer.
    const absent = dependencyService.removeMissionDependency(missionX.id, missionY.id);
    expect(absent).toBe(false);

    dependencyRepo.addMissionDependency(missionX.id, missionY.id);
    expect(dependencyService.removeMissionDependency(missionX.id, missionY.id)).toBe(true);
    expect(dependencyService.removeMissionDependency(missionX.id, missionY.id)).toBe(false);
  });
});

describe('Quality Gates', () => {
  it('creates a quality checklist template', () => {
    const template = qualityRepo.createTemplate({
      name: 'Test Template',
      category: 'testing',
      items: [
        { title: 'Unit tests pass', required: true },
        { title: 'Coverage maintained', required: false },
      ],
    });

    expect(template.name).toBe('Test Template');
    expect(template.category).toBe('testing');

    const items = qualityRepo.getTemplateItems(template.id);
    expect(items).toHaveLength(2);
    expect(items[0].title).toBe('Unit tests pass');
    expect(items[0].required).toBe(true);
    expect(items[1].required).toBe(false);
  });

  it('lists templates', () => {
    qualityRepo.seedDefaultTemplates();
    const templates = qualityRepo.listTemplates();
    expect(templates.length).toBeGreaterThanOrEqual(4);
  });

  it('creates task checklists from template', () => {
    const template = qualityRepo.createTemplate({
      name: 'Test Checklist',
      category: 'testing',
      items: [{ title: 'Item 1', required: true }],
    });
    const task = taskRepo.createTask({ missionId, title: 'Quality task', createdBy: 'test-user' });

    const checklist = qualityRepo.createTaskChecklist(task.id, template.id);
    expect(checklist.taskId).toBe(task.id);
    expect(checklist.status).toBe('pending');

    const items = qualityRepo.getChecklistItems(checklist.id);
    expect(items.length).toBeGreaterThan(0);
  });

  it('updates checklist items', () => {
    const template = qualityRepo.createTemplate({
      name: 'Update Test',
      category: 'testing',
      items: [{ title: 'Check item', required: true }],
    });
    const task = taskRepo.createTask({ missionId, title: 'Update item task', createdBy: 'test-user' });
    const checklist = qualityRepo.createTaskChecklist(task.id, template.id);
    const items = qualityRepo.getChecklistItems(checklist.id);

    const updated = qualityService.updateChecklistItem(
      task.id,
      checklist.id,
      items[0].id,
      { isCompleted: true, evidenceUrl: 'https://ci.example.com/build/123', notes: 'All tests pass' }
    );

    expect(updated?.isCompleted).toBe(true);
    expect(updated?.evidenceUrl).toBe('https://ci.example.com/build/123');
  });

  it('updates checklist status to passed when all required items complete', () => {
    const template = qualityRepo.createTemplate({
      name: 'Status Test',
      category: 'testing',
      items: [{ title: 'Required item', required: true }, { title: 'Optional item', required: false }],
    });
    const task = taskRepo.createTask({ missionId, title: 'Status task', createdBy: 'test-user' });
    const checklist = qualityRepo.createTaskChecklist(task.id, template.id);
    const items = qualityRepo.getChecklistItems(checklist.id);

    const requiredItem = items.find(i => {
      const ti = qualityRepo.getTemplateItems(template.id);
      return ti.find(t => t.id === i.itemId)?.required;
    });

    if (requiredItem) {
      qualityRepo.updateChecklistItem(task.id, checklist.id, requiredItem.id, { isCompleted: true });
    }

    const status = qualityRepo.updateChecklistStatus(task.id, checklist.id);
    expect(status).toBe('passed');
    expect(qualityRepo.getTaskChecklistById(checklist.id)?.status).toBe('passed');
  });

  it('validates quality gates', () => {
    const template = qualityRepo.createTemplate({
      name: 'Test Validate',
      category: 'testing',
      isRequired: true,
      items: [{ title: 'Tests pass', required: true }],
    });
    const task = taskRepo.createTask({ missionId, title: 'Validate task', createdBy: 'test-user' });
    qualityRepo.createTaskChecklist(task.id, template.id);

    const validation = qualityService.validateQualityGates(task.id);
    expect(validation.passed).toBe(false);
    expect(validation.failures.length).toBeGreaterThan(0);
  });

  it('generates quality report', () => {
    const template = qualityRepo.createTemplate({
      name: 'Test Report',
      category: 'testing',
      isRequired: true,
      items: [{ title: 'Tests pass', required: true }],
    });
    const task = taskRepo.createTask({ missionId, title: 'Report task', createdBy: 'test-user' });
    qualityRepo.createTaskChecklist(task.id, template.id);

    const report = qualityService.getQualityReport(task.id);
    expect(report.taskId).toBe(task.id);
    expect(report.checklists.length).toBeGreaterThan(0);
    expect(report.overallStatus).toBe('blocked');
    expect(report.canApprove).toBe(false);
  });

  it('returns approval status', () => {
    const template = qualityRepo.createTemplate({
      name: 'Test Approval',
      category: 'testing',
      isRequired: true,
      items: [{ title: 'Tests pass', required: true }],
    });
    const task = taskRepo.createTask({ missionId, title: 'Approval task', createdBy: 'test-user' });
    qualityRepo.createTaskChecklist(task.id, template.id);

    const status = qualityService.getApprovalStatus(task.id);
    expect(status.canBeApproved).toBe(false);
    expect(status.reasons.length).toBeGreaterThan(0);
  });

  it('seeds default templates', () => {
    qualityRepo.seedDefaultTemplates();
    const templates = qualityRepo.listTemplates();
    const categories = templates.map(t => t.category);
    expect(categories).toContain('code_review');
    expect(categories).toContain('testing');
    expect(categories).toContain('documentation');
    expect(categories).toContain('deployment');
  });
});

describe('Submit Task Quality Gate Validation', () => {
  let localMissionId: string;
  let localAgentId: string;

  beforeEach(async () => {
    await initTestDb();

    const { habitat, columns } = habitatService.createHabitat({ name: 'Test Habitat', defaultColumns: true });
    const mission = missionRepo.createMission({
      habitatId: habitat.id,
      columnId: columns[0].id,
      title: 'Quality Submit Test',
      createdBy: 'test-user',
    });
    localMissionId = mission.id;

    const { agent } = agentRepo.createAgent({
      name: `submit-test-agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      type: 'claude-code',
      domain: 'fullstack',
      capabilities: ['typescript'],
    });
    localAgentId = agent.id;
  });

  afterEach(() => {
    closeDb();
  });

  function prepareTaskForSubmit() {
    const task = taskRepo.createTask({
      missionId: localMissionId,
      title: 'Submit test task',
      createdBy: 'test-user',
    });
    claimTask(task.id, localAgentId);
    startTask(task.id, localAgentId);
    return task;
  }

  it('submitTask returns error when quality gates are not met', () => {
    qualityRepo.seedDefaultTemplates();
    const task = prepareTaskForSubmit();

    const result = submitTask(task.id, localAgentId, 'Done', []);

    expect(result.task).toBeNull();
    expect(result.error).toBe('QUALITY_GATES_NOT_MET');
    expect(result.missingQualityItems).toBeDefined();
    expect(result.missingQualityItems!.length).toBeGreaterThan(0);
  });

  it('submitTask proceeds normally when all gates are complete', () => {
    qualityRepo.seedDefaultTemplates();
    const task = prepareTaskForSubmit();

    const checklists = qualityRepo.getTaskChecklists(task.id);
    for (const checklist of checklists) {
      const items = qualityRepo.getChecklistItems(checklist.id);
      for (const item of items) {
        qualityRepo.updateChecklistItem(task.id, checklist.id, item.id, { isCompleted: true });
      }
      qualityRepo.updateChecklistStatus(task.id, checklist.id);
    }

    const result = submitTask(task.id, localAgentId, 'Done', []);

    expect(result.task).not.toBeNull();
    expect(result.task!.status).toBe('submitted');
    expect(result.error).toBeUndefined();
  });

  it('submitTask proceeds when no checklists exist for the task', () => {
    const task = prepareTaskForSubmit();

    const result = submitTask(task.id, localAgentId, 'Done with no checklists', []);

    expect(result.task).not.toBeNull();
    expect(result.task!.status).toBe('submitted');
    expect(result.error).toBeUndefined();
  });

  it('integration: create task with checklists -> submit blocked -> complete checklists -> submit succeeds', () => {
    qualityRepo.seedDefaultTemplates();
    const task = prepareTaskForSubmit();

    const firstResult = submitTask(task.id, localAgentId, 'Attempt 1', []);
    expect(firstResult.task).toBeNull();
    expect(firstResult.error).toBe('QUALITY_GATES_NOT_MET');

    const checklists = qualityRepo.getTaskChecklists(task.id);
    for (const checklist of checklists) {
      const items = qualityRepo.getChecklistItems(checklist.id);
      for (const item of items) {
        qualityRepo.updateChecklistItem(task.id, checklist.id, item.id, { isCompleted: true });
      }
      qualityRepo.updateChecklistStatus(task.id, checklist.id);
    }

    const secondResult = submitTask(task.id, localAgentId, 'Attempt 2', []);
    expect(secondResult.task).not.toBeNull();
    expect(secondResult.task!.status).toBe('submitted');
    expect(secondResult.error).toBeUndefined();
  });
});

describe('Task start checklist attachment', () => {
  // Three items, so the armed snapshot-item fault lands on the SECOND one.
  const ATTACH_ITEMS = [
    { title: 'attach::required-1', required: true },
    { title: 'attach::required-2', required: true },
    { title: 'attach::optional', required: false },
  ];
  const requiredTemplate = (name: string) =>
    qualityRepo.createTemplate({ name, category: 'testing', isRequired: true, items: ATTACH_ITEMS });
  const startedEvents = (taskId: string) =>
    getDb().select().from(taskEvents).where(eq(taskEvents.taskId, taskId)).all()
      .filter(e => e.action === 'started').length;
  const reviewRound = (taskId: string) =>
    getDb().select().from(taskReviewRequirements)
      .where(eq(taskReviewRequirements.taskId, taskId)).get()!.reviewRound;
  /** Snapshot item rows and template items as sorted id sets, for a set comparison. */
  const itemIds = (rows: Array<{ itemId: string }>) => rows.map(r => r.itemId).sort();
  const templateItemIds = (templateId: string) => qualityRepo.getTemplateItems(templateId).map(i => i.id).sort();

  it('startTask refuses while a required snapshot cannot be written, then attaches exactly one complete snapshot on retry that blocks submit until its required items are complete', () => {
    const template = requiredTemplate('Required at start');
    const task = taskRepo.createTask({ missionId, title: 'Start under a snapshot fault', createdBy: 'test-user' });
    claimTask(task.id, agentId);
    const claimed = taskRepo.getTaskById(task.id)!;

    armAttachFault();
    let thrown: unknown;
    try {
      startTask(task.id, agentId);
    } catch (err) {
      thrown = err;
    }
    // State before error identity: the lifecycle must not have proceeded.
    expect(taskRepo.getTaskById(task.id)).toEqual(claimed);
    expect(qualityRepo.getTaskChecklists(task.id)).toEqual([]);
    expect(startedEvents(task.id)).toBe(0);
    expect(thrown).toBeInstanceOf(RepositoryError);
    expect((thrown as RepositoryError).cause?.message).toContain(ATTACH_FAULT_MESSAGE);
    disarmAttachFault();

    // Between the refusal and the retry the gate fails closed on the ABSENT
    // required snapshot: it does not pass because nothing was copied.
    const pending = { category: 'testing', missingItems: [qualityRepo.REQUIRED_CHECKLIST_NOT_ATTACHED] };
    expect(qualityService.validateQualityGates(task.id)).toEqual({ passed: false, failures: [pending] });
    expect(qualityService.getQualityReport(task.id)).toMatchObject({ overallStatus: 'blocked', canApprove: false });

    expect(startTask(task.id, agentId)?.status).toBe('in_progress');
    expect(startedEvents(task.id)).toBe(1);
    const [snapshot, ...extra] = qualityRepo.getTaskChecklists(task.id);
    expect(extra).toEqual([]);
    expect(snapshot!.templateId).toBe(template.id);
    const items = qualityRepo.getChecklistItems(snapshot!.id);
    expect(itemIds(items)).toEqual(templateItemIds(template.id));
    // Attached and still open: blocked by the snapshot's OWN items, not pending.
    expect(qualityService.validateQualityGates(task.id)).toEqual({
      passed: false,
      failures: [{ category: 'testing', missingItems: ['attach::required-1', 'attach::required-2'] }],
    });

    expect(submitTask(task.id, agentId, 'Done', [])).toMatchObject({
      task: null,
      error: 'QUALITY_GATES_NOT_MET',
    });
    for (const item of items) {
      const required = qualityRepo.getTemplateItems(template.id).find(t => t.id === item.itemId)!.required;
      if (required) qualityRepo.updateChecklistItem(task.id, snapshot!.id, item.id, { isCompleted: true });
    }
    expect(qualityService.validateQualityGates(task.id).passed).toBe(true);
    expect(submitTask(task.id, agentId, 'Done', []).task?.status).toBe('submitted');
  });

  it('a start with no applicable required template never reaches the snapshot write: no template, then an optional one only', () => {
    armAttachFault();
    try {
      const bare = taskRepo.createTask({ missionId, title: 'Start with no template', createdBy: 'test-user' });
      claimTask(bare.id, agentId);
      // Nothing is pending: the claimed Task's gate reads passed before the start.
      expect(qualityService.validateQualityGates(bare.id)).toEqual({ passed: true, failures: [] });
      expect(startTask(bare.id, agentId)?.status).toBe('in_progress');
      expect(qualityRepo.getTaskChecklists(bare.id)).toEqual([]);

      qualityRepo.createTemplate({ name: 'Optional only', category: 'testing', isRequired: false, items: ATTACH_ITEMS });
      const optional = taskRepo.createTask({ missionId, title: 'Start with an optional template', createdBy: 'test-user' });
      claimTask(optional.id, agentId);
      expect(qualityService.validateQualityGates(optional.id)).toEqual({ passed: true, failures: [] });
      expect(startTask(optional.id, agentId)?.status).toBe('in_progress');
      expect(qualityRepo.getTaskChecklists(optional.id)).toEqual([]);
      expect(submitTask(optional.id, agentId, 'Done', []).task?.status).toBe('submitted');
    } finally {
      disarmAttachFault();
    }
  });

  it('a refused rework start leaves the rejected row, its continuation token, review round and existing snapshot untouched; the retry attaches the new template once', () => {
    const attachedBefore = requiredTemplate('Required before the review');
    const task = taskRepo.createTask({ missionId, title: 'Rework start', createdBy: 'test-user' });
    claimTask(task.id, agentId);
    startTask(task.id, agentId);
    const snapshot = qualityRepo.getTaskChecklists(task.id)[0]!;
    expect(snapshot.templateId).toBe(attachedBefore.id);
    // Work already done on the healthy snapshot: its required items complete.
    // State a refused start must preserve.
    for (const item of qualityRepo.getChecklistItems(snapshot.id)) {
      const required = qualityRepo.getTemplateItems(attachedBefore.id).find(t => t.id === item.itemId)!.required;
      if (required) qualityRepo.updateChecklistItem(task.id, snapshot.id, item.id, { isCompleted: true });
    }
    const itemsBefore = qualityRepo.getChecklistItems(snapshot.id);
    const checklistBefore = qualityRepo.getTaskChecklistById(snapshot.id);
    expect(qualityService.validateQualityGates(task.id)).toEqual({ passed: true, failures: [] });

    // Rejected-for-rework row (owner continuation): only the status moves; the
    // claim token X stays as the rejected-continuation token.
    updateTaskFixtureForTests(task.id, { status: 'rejected' });
    const rejected = taskRepo.getTaskById(task.id)!;
    const continuationToken = rejected.executionToken!;
    const roundBefore = reviewRound(task.id);
    // The existing successful snapshot is enough: the rejected Task still reads passed.
    expect(qualityService.validateQualityGates(task.id)).toEqual({ passed: true, failures: [] });
    const requiredSince = requiredTemplate('Required since the review');
    // A required template with no snapshot on the Task is pending until the
    // rework start attaches it.
    const pending = { category: 'testing', missingItems: [qualityRepo.REQUIRED_CHECKLIST_NOT_ATTACHED] };
    expect(qualityService.validateQualityGates(task.id)).toEqual({ passed: false, failures: [pending] });

    armAttachFault();
    let thrown: unknown;
    try {
      startTask(task.id, agentId, continuationToken);
    } catch (err) {
      thrown = err;
    }
    // State before error identity: the rework start must not have happened.
    expect(taskRepo.getTaskById(task.id)).toEqual(rejected);
    expect(reviewRound(task.id)).toBe(roundBefore);
    expect(qualityRepo.getTaskChecklistById(snapshot.id)).toEqual(checklistBefore);
    expect(qualityRepo.getChecklistItems(snapshot.id)).toEqual(itemsBefore);
    expect(qualityRepo.getTaskChecklists(task.id).map(c => c.templateId)).toEqual([attachedBefore.id]);
    expect(startedEvents(task.id)).toBe(1);
    expect(qualityService.validateQualityGates(task.id)).toEqual({ passed: false, failures: [pending] });
    expect(thrown).toBeInstanceOf(RepositoryError);
    expect((thrown as RepositoryError).cause?.message).toContain(ATTACH_FAULT_MESSAGE);
    disarmAttachFault();

    const restarted = startTask(task.id, agentId, continuationToken)!;
    expect(restarted.status).toBe('in_progress');
    expect(restarted.executionToken).not.toBe(continuationToken);
    expect(reviewRound(task.id)).toBe(roundBefore + 1);
    expect(startedEvents(task.id)).toBe(2);
    // Attached: no longer pending — blocked by the new snapshot's own items.
    expect(qualityService.validateQualityGates(task.id)).toEqual({
      passed: false,
      failures: [{ category: 'testing', missingItems: ['attach::required-1', 'attach::required-2'] }],
    });
    const snapshots = qualityRepo.getTaskChecklists(task.id);
    expect(snapshots.map(c => c.templateId).sort()).toEqual([attachedBefore.id, requiredSince.id].sort());
    // The existing snapshot is the same row with its completed item intact.
    expect(qualityRepo.getTaskChecklistById(snapshot.id)).toEqual(checklistBefore);
    expect(qualityRepo.getChecklistItems(snapshot.id)).toEqual(itemsBefore);
    const added = snapshots.find(c => c.templateId === requiredSince.id)!;
    expect(itemIds(qualityRepo.getChecklistItems(added.id))).toEqual(templateItemIds(requiredSince.id));
  });

  it('a remote participant start attaches nothing, with the snapshot-item fault armed or not, and a remote claim is never read as pending', () => {
    requiredTemplate('Required for the remote control');
    const task = taskRepo.createTask({ missionId, title: 'Remote start', createdBy: 'test-user' });
    expect(taskStateMachine.claimTaskByRemoteParticipant(task.id, 'attach-remote').success).toBe(true);
    // No start attaches to a remote claim, so the absent snapshot is not pending.
    expect(qualityService.validateQualityGates(task.id)).toEqual({ passed: true, failures: [] });
    expect(qualityService.getQualityReport(task.id).canApprove).toBe(true);

    armAttachFault();
    try {
      expect(taskStateMachine.startTaskByRemoteParticipant(task.id, 'attach-remote')?.status).toBe('in_progress');
      expect(qualityRepo.getTaskChecklists(task.id)).toEqual([]);
      expect(qualityService.validateQualityGates(task.id).passed).toBe(true);
    } finally {
      disarmAttachFault();
    }
  });

  it('a snapshot that exists is judged on its own items: an item the template gained afterwards is not demanded, and the snapshot never reads as absent', () => {
    const template = requiredTemplate('Edited after the attach');
    const task = taskRepo.createTask({ missionId, title: 'Snapshot before a template edit', createdBy: 'test-user' });
    claimTask(task.id, agentId);
    startTask(task.id, agentId);
    const snapshot = qualityRepo.getTaskChecklists(task.id)[0]!;
    for (const item of qualityRepo.getChecklistItems(snapshot.id)) {
      const required = qualityRepo.getTemplateItems(template.id).find(t => t.id === item.itemId)!.required;
      if (required) qualityRepo.updateChecklistItem(task.id, snapshot.id, item.id, { isCompleted: true });
    }
    // Start-eligible again (rework), with the template having gained a
    // required item since the snapshot was taken (no authoring route exists).
    updateTaskFixtureForTests(task.id, { status: 'rejected' });
    getDb().insert(qualityChecklistItems).values({
      id: 'attach-late-item',
      templateId: template.id,
      title: 'attach::added-later',
      description: '',
      required: true,
      orderIndex: 3,
      createdAt: new Date().toISOString(),
    }).run();

    expect(qualityService.validateQualityGates(task.id)).toEqual({ passed: true, failures: [] });
  });

  it('the report reads the Task status before its snapshots: a start committing between the two reads is never read as started with no checklist', () => {
    const template = requiredTemplate('Read order');
    const task = taskRepo.createTask({ missionId, title: 'Report across a committing start', createdBy: 'test-user' });
    claimTask(task.id, agentId);

    // SEAM: inside getQualityReport the Task-status read is the one `select`
    // that takes a column projection; the snapshot enumeration is the first
    // one that takes none. A start "commits on another connection" right
    // before the LATER of the two. The same connection runs it here, between
    // the two reads, as real SQL — in-read instrumentation, not overlapping
    // connections.
    const db = getDb();
    const realSelect = db.select.bind(db) as (...args: unknown[]) => unknown;
    let sawStatusRead = false;
    let sawEnumeration = false;
    let firing = false;
    let fired = false;
    const selectSpy = vi.spyOn(db, 'select').mockImplementation(((...args: unknown[]) => {
      const isStatusRead = args.length === 1;
      const laterRead = isStatusRead ? sawEnumeration : sawStatusRead;
      if (!firing && !fired && laterRead) {
        fired = true;
        firing = true;
        try {
          expect(startTask(task.id, agentId)?.status).toBe('in_progress');
        } finally {
          firing = false;
        }
      }
      if (isStatusRead) sawStatusRead = true;
      else sawEnumeration = true;
      return realSelect(...args);
    }) as never);
    const report = (() => {
      try {
        return qualityService.getQualityReport(task.id);
      } finally {
        selectSpy.mockRestore();
      }
    })();

    // The start committed between the two reads; the report must answer on
    // the snapshot it can now see, not pass on the earlier empty enumeration.
    expect(fired).toBe(true);
    expect(taskRepo.getTaskById(task.id)?.status).toBe('in_progress');
    expect(report.checklists.map(c => c.templateId)).toEqual([template.id]);
    expect(report).toMatchObject({ overallStatus: 'blocked', canApprove: false });
    expect(report.missingRequirements).toEqual([
      { category: 'testing', missingItems: ['attach::required-1', 'attach::required-2'] },
    ]);
  });
});
