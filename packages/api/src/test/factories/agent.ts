import type { Agent } from '../../models/index.js';

function generateId(): string {
  return crypto.randomUUID();
}

/**
 * In-memory Agent struct builder (no DB insert; placeholder FK ids are not valid DB rows).
 */
export function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const id = overrides.id ?? generateId();
  const now = new Date().toISOString();
  const defaults: Agent = {
    id,
    name: 'Test Agent',
    type: 'claude-code',
    domain: 'backend',
    capabilities: [],
    status: 'idle',
    currentTaskId: null,
    apiKeyHash: 'hash',
    rateLimitPerMinute: null,
    createdAt: now,
    lastHeartbeat: now,
    metadata: {},
  };
  return { ...defaults, ...overrides };
}
