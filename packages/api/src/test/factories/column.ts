import type { Column } from '../../models/index.js';

function generateId(): string {
  return crypto.randomUUID();
}

/**
 * In-memory Column struct builder (no DB insert; placeholder FK ids are not valid DB rows).
 */
export function makeColumn(overrides: Partial<Column> = {}): Column {
  const id = overrides.id ?? generateId();
  const defaults: Column = {
    id,
    habitatId: 'habitat-1',
    name: 'Test Column',
    order: 0,
    wipLimit: null,
    autoAdvance: false,
    requiresClaim: false,
    nextColumnId: null,
    isTerminal: false,
  };
  return { ...defaults, ...overrides };
}
