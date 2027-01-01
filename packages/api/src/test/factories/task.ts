import type { Task } from '../../models/index.js';

function generateId(): string {
  return crypto.randomUUID();
}

/**
 * In-memory Task struct builder (no DB insert; placeholder FK ids are not valid DB rows).
 */
export function makeTask(overrides: Partial<Task> = {}): Task {
  const id = overrides.id ?? generateId();
  const now = new Date().toISOString();
  const defaults: Task = {
    id,
    missionId: 'mission-1',
    title: 'Test task',
    description: 'A test task description',
    priority: 'medium',
    assignedAgentId: null,
    delegatedToAgentId: null,
    requiredDomain: null,
    requiredCapabilities: [],
    status: 'pending',
    claimedAt: null,
    startedAt: null,
    submittedAt: null,
    completedAt: null,
    rejectedCount: 0,
    rejectionReason: null,
    result: null,
    artifacts: [],
    order: 0,
    createdBy: 'test',
    createdAt: now,
    updatedAt: now,
    lastActivityAt: null,
    version: 1,
    estimatedMinutes: null,
    retryPolicy: null,
    retryCount: 0,
    nextRetryAt: null,
    actualMinutes: null,
    cycleTimeMinutes: null,
    leadTimeMinutes: null,
    estimationAccuracy: null,
    labels: [],
  };
  return { ...defaults, ...overrides };
}
