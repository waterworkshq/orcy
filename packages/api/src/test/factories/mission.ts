import type { Mission } from '../../models/index.js';

function generateId(): string {
  return crypto.randomUUID();
}

/**
 * In-memory Mission struct builder (no DB insert; placeholder FK ids are not valid DB rows).
 */
export function makeMission(overrides: Partial<Mission> = {}): Mission {
  const id = overrides.id ?? generateId();
  const now = new Date().toISOString();
  const defaults: Mission = {
    id,
    habitatId: 'habitat-1',
    columnId: 'col-1',
    title: 'Test Mission',
    description: 'A test mission description',
    acceptanceCriteria: '',
    priority: 'medium',
    labels: [],
    status: 'not_started',
    displayOrder: 0,
    dependsOn: [],
    blocks: [],
    dueAt: null,
    slaMinutes: null,
    slaDeadlineAt: null,
    createdBy: 'test',
    createdAt: now,
    updatedAt: now,
    version: 1,
    actualMinutes: null,
    plannedMinutes: null,
    planningAccuracy: null,
    completedAt: null,
    isArchived: false,
    sprintId: null,
    releaseGateType: null,
    releaseGateVersion: null,
    releaseDeadlineType: null,
    releaseDeadlineVersion: null,
  };
  return { ...defaults, ...overrides };
}
