import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import { closeDb, initTestDb } from '../db/index.js';
import type { MissionStatus, TaskStatus } from '../models/index.js';
import { createColumn } from '../repositories/column.js';
import { createHabitat } from '../repositories/habitat.js';
import * as missionRepo from '../repositories/mission.js';
import * as taskRepo from '../repositories/task.js';
import type { CreateTaskInput } from '../repositories/taskCrud.js';
import { createMission, deriveMissionStatus, recalculateMissionStatus, resolveTargetColumn } from '../services/missionService.js';
import type { CreateMissionInput } from '../services/missionService.js';
import { validateTransition, VALID_TRANSITIONS } from '../services/tasks/index.js';
import { updateTaskFixtureForTests } from './helpers/taskFixtures.js';

beforeEach(async () => { await initTestDb(); });
afterEach(() => { closeDb(); });

function createBoard(names: string[], terminalIndex = -1) {
  const habitat = createHabitat({ name: 'Mission status board' });
  const columns = names.map((name, order) =>
    createColumn({ habitatId: habitat.id, name, order, isTerminal: order === terminalIndex }),
  );
  return { habitat, columns };
}

function seedTasks(missionId: string, statuses: TaskStatus[]) {
  statuses.forEach((status, index) => {
    const task = taskRepo.createTask({ missionId, title: `Task ${index + 1}`, createdBy: 'tester' });
    updateTaskFixtureForTests(task.id, { status });
  });
}

function deriveFromPersistedTasks(statuses: TaskStatus[]) {
  const { habitat, columns } = createBoard(['Todo']);
  const input = { habitatId: habitat.id, columnId: columns[0].id, createdBy: 'tester' };
  const mission = missionRepo.createMission({ ...input, title: 'Target Mission' });
  const sibling = missionRepo.createMission({ ...input, title: 'Sibling Mission' });
  seedTasks(mission.id, statuses);
  seedTasks(sibling.id, ['claimed', 'pending']);
  return deriveMissionStatus(mission.id);
}

describe('Mission Status Derivation', () => {
  describe('deriveMissionStatus - all pending tasks', () => {
    it('returns not_started when all tasks are pending', () => {
      expect(deriveFromPersistedTasks(['pending', 'pending'])).toBe('not_started');
    });
  });

  describe('deriveMissionStatus - all done', () => {
    it('returns done when all tasks are done', () => {
      expect(deriveFromPersistedTasks(['done', 'done'])).toBe('done');
    });
  });

  describe('deriveMissionStatus - all submitted', () => {
    it('returns review when all tasks are submitted', () => {
      expect(deriveFromPersistedTasks(['submitted', 'submitted'])).toBe('review');
    });
  });

  describe('deriveMissionStatus - mixed with failed', () => {
    it('returns failed when tasks failed and none active', () => {
      expect(deriveFromPersistedTasks(['failed', 'pending'])).toBe('failed');
    });
  });
});

describe('Task State Machine - Mission-Aware', () => {
  it('valid transitions remain unchanged', () => {
    expect(validateTransition('pending', 'claimed')).toBe(true);
    expect(validateTransition('claimed', 'in_progress')).toBe(true);
    expect(validateTransition('in_progress', 'submitted')).toBe(true);
    expect(validateTransition('submitted', 'approved')).toBe(true);
    expect(validateTransition('approved', 'done')).toBe(true);
    expect(validateTransition('submitted', 'rejected')).toBe(true);
    expect(validateTransition('rejected', 'in_progress')).toBe(true);
    expect(validateTransition('failed', 'pending')).toBe(true);
  });

  it('invalid transitions remain blocked', () => {
    expect(validateTransition('pending', 'in_progress')).toBe(false);
    expect(validateTransition('pending', 'done')).toBe(false);
    expect(validateTransition('done', 'pending')).toBe(false);
    expect(validateTransition('done', 'claimed')).toBe(false);
  });

  it('VALID_TRANSITIONS contains all statuses', () => {
    const allStatuses: TaskStatus[] = ['pending', 'claimed', 'in_progress', 'submitted', 'approved', 'rejected', 'done', 'failed'];
    for (const status of allStatuses) {
      expect(VALID_TRANSITIONS[status]).toBeDefined();
    }
  });
});

describe('Status Derivation Algorithm', () => {
  describe('not_started', () => {
    it('all pending', () => expect(deriveFromPersistedTasks(['pending', 'pending'])).toBe('not_started'));
    it('empty tasks', () => expect(deriveFromPersistedTasks([])).toBe('not_started'));
  });

  describe('in_progress', () => {
    it('one claimed, rest pending', () => expect(deriveFromPersistedTasks(['claimed', 'pending'])).toBe('in_progress'));
    it('one in_progress', () => expect(deriveFromPersistedTasks(['in_progress', 'pending'])).toBe('in_progress'));
    it('one submitted, one pending', () => expect(deriveFromPersistedTasks(['submitted', 'pending'])).toBe('in_progress'));
    it('one approved, one pending', () => expect(deriveFromPersistedTasks(['approved', 'pending'])).toBe('in_progress'));
    it('one rejected', () => expect(deriveFromPersistedTasks(['rejected', 'pending'])).toBe('in_progress'));
    it('mixed active states', () => expect(deriveFromPersistedTasks(['claimed', 'in_progress', 'submitted'])).toBe('in_progress'));
  });

  describe('review', () => {
    it('all submitted', () => expect(deriveFromPersistedTasks(['submitted', 'submitted'])).toBe('review'));
    it('submitted and approved', () => expect(deriveFromPersistedTasks(['submitted', 'approved'])).toBe('review'));
    it('submitted, approved, done', () => expect(deriveFromPersistedTasks(['submitted', 'approved', 'done'])).toBe('review'));
    it('all approved (no done)', () => expect(deriveFromPersistedTasks(['approved', 'approved'])).toBe('review'));
  });

  describe('done', () => {
    it('all done', () => expect(deriveFromPersistedTasks(['done', 'done'])).toBe('done'));
    it('done and approved', () => expect(deriveFromPersistedTasks(['done', 'approved'])).toBe('done'));
    it('all approved with one done', () => expect(deriveFromPersistedTasks(['approved', 'done'])).toBe('done'));
  });

  describe('failed', () => {
    it('all failed', () => expect(deriveFromPersistedTasks(['failed', 'failed'])).toBe('failed'));
    it('failed and pending', () => expect(deriveFromPersistedTasks(['failed', 'pending'])).toBe('failed'));
    it('failed and approved', () => expect(deriveFromPersistedTasks(['failed', 'approved'])).toBe('failed'));
    it('NOT failed when has active tasks', () => expect(deriveFromPersistedTasks(['failed', 'in_progress'])).toBe('in_progress'));
    it('NOT failed when has submitted', () => expect(deriveFromPersistedTasks(['failed', 'submitted'])).toBe('in_progress'));
    it('NOT failed when has claimed', () => expect(deriveFromPersistedTasks(['failed', 'claimed'])).toBe('in_progress'));
  });

  describe('edge cases', () => {
    it('single pending task', () => expect(deriveFromPersistedTasks(['pending'])).toBe('not_started'));
    it('single done task', () => expect(deriveFromPersistedTasks(['done'])).toBe('done'));
    it('single approved task (no done)', () => expect(deriveFromPersistedTasks(['approved'])).toBe('review'));
    it('single submitted task', () => expect(deriveFromPersistedTasks(['submitted'])).toBe('review'));
    it('single failed task', () => expect(deriveFromPersistedTasks(['failed'])).toBe('failed'));
    it('single claimed task', () => expect(deriveFromPersistedTasks(['claimed'])).toBe('in_progress'));
  });
});

describe('Column Auto-Advancement', () => {
  const standard = ['Todo', 'In Progress', 'Review', 'Done'];
  const statusTasks = {
    not_started: 'pending',
    in_progress: 'claimed',
    review: 'submitted',
    done: 'done',
    failed: 'failed',
  } as const satisfies Record<MissionStatus, TaskStatus>;

  function expectPlacement(
    board: ReturnType<typeof createBoard>,
    status: MissionStatus,
    target: number | null,
  ) {
    const { habitat, columns } = board;
    const initialColumn = columns[target === 0 && columns.length > 1 ? 1 : 0];
    const mission = missionRepo.createMission({
      habitatId: habitat.id,
      columnId: initialColumn.id,
      title: `Mission deriving ${status}`,
      createdBy: 'tester',
    });
    seedTasks(mission.id, [statusTasks[status]]);

    const targetId = target === null ? null : columns[target].id;
    expect(resolveTargetColumn(habitat.id, status)).toBe(targetId);
    const columnId = targetId ?? initialColumn.id;
    expect(recalculateMissionStatus(mission.id)).toMatchObject({
      mission: { id: mission.id, status, columnId },
      statusChanged: status !== 'not_started',
      columnChanged: columnId !== initialColumn.id,
    });
    expect(missionRepo.getMissionById(mission.id)).toMatchObject({ status, columnId });
  }

  it('not_started → first column (Todo)', () => {
    expectPlacement(createBoard(standard, 3), 'not_started', 0);
  });

  it('in_progress → second column (In Progress)', () => {
    expectPlacement(createBoard(standard, 3), 'in_progress', 1);
  });

  it('review → last non-terminal (Review)', () => {
    expectPlacement(createBoard(standard, 3), 'review', 2);
  });

  it('done → terminal column (Done)', () => {
    expectPlacement(createBoard(standard, 3), 'done', 3);
    expectPlacement(createBoard([...standard, 'Follow-up'], 3), 'done', 3);
  });

  it('failed → stays in current column (null = no move)', () => {
    expectPlacement(createBoard(standard, 3), 'failed', null);
  });

  it('handles 3-column habitat (Backlog, In Progress, Done)', () => {
    const board = createBoard(['Backlog', 'In Progress', 'Done'], 2);
    expectPlacement(board, 'not_started', 0);
    expectPlacement(board, 'in_progress', 1);
    expectPlacement(board, 'review', null);
    expectPlacement(board, 'done', 2);
  });

  it('handles 2-column habitat (Todo, Done) — skips in_progress and review', () => {
    const board = createBoard(['Todo', 'Done'], 1);
    expectPlacement(board, 'not_started', 0);
    expectPlacement(board, 'in_progress', null);
    expectPlacement(board, 'review', null);
    expectPlacement(board, 'done', 1);
  });

  it('handles 5-column habitat', () => {
    const board = createBoard(['Backlog', 'Ready', 'In Progress', 'Review', 'Done'], 4);
    expectPlacement(board, 'not_started', 0);
    expectPlacement(board, 'in_progress', 1);
    expectPlacement(board, 'review', 3);
    expectPlacement(board, 'done', 4);
  });

  it('handles 1-column habitat — done falls back to the only column', () => {
    const board = createBoard(['Todo']);
    expectPlacement(board, 'not_started', 0);
    expectPlacement(board, 'in_progress', null);
    expectPlacement(board, 'review', null);
    expectPlacement(board, 'done', 0);
  });
});

describe('Mission Repository Interface', () => {
  it('CreateMissionInput has required fields', () => {
    expectTypeOf<Pick<CreateMissionInput, 'habitatId' | 'title' | 'createdBy'>>()
      .toEqualTypeOf<{ habitatId: string; title: string; createdBy: string }>();
    const { habitat } = createBoard(['Todo']);
    const input = { habitatId: habitat.id, title: 'Test Mission', createdBy: 'user-1' };
    const mission = createMission(input);
    expect(missionRepo.getMissionById(mission.id)).toMatchObject(input);
  });

  it('CreateTaskInput uses missionId not habitatId', () => {
    expectTypeOf<Pick<CreateTaskInput, 'missionId'>>().toEqualTypeOf<{ missionId: string }>();
    expectTypeOf<Extract<keyof CreateTaskInput, 'habitatId' | 'columnId'>>().toBeNever();
    const { habitat, columns } = createBoard(['Todo']);
    const mission = missionRepo.createMission({
      habitatId: habitat.id, columnId: columns[0].id, title: 'Test Mission', createdBy: 'user-1',
    });
    const input = { missionId: mission.id, title: 'Test Task', createdBy: 'user-1' };
    const task = taskRepo.createTask(input);
    expect(taskRepo.getTasksByMissionId(mission.id)).toEqual([expect.objectContaining({ ...input, id: task.id })]);
  });
});
