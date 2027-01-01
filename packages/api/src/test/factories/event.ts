import type { TaskEvent } from '../../models/index.js';

function generateId(): string {
  return crypto.randomUUID();
}

/**
 * In-memory TaskEvent struct builder (no DB insert; placeholder FK ids are not valid DB rows).
 */
export function makeTaskEvent(overrides: Partial<TaskEvent> = {}): TaskEvent {
  const id = overrides.id ?? generateId();
  const defaults: TaskEvent = {
    id,
    taskId: 'task-1',
    actorType: 'system',
    actorId: 'system',
    action: 'created',
    fromColumnId: null,
    toColumnId: null,
    fromStatus: null,
    toStatus: null,
    metadata: {},
    timestamp: new Date().toISOString(),
  };
  return { ...defaults, ...overrides };
}
