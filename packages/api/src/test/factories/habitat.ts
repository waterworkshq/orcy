import type { Habitat } from '../../models/index.js';

function generateId(): string {
  return crypto.randomUUID();
}

/**
 * In-memory Habitat struct builder (no DB insert; placeholder FK ids are not valid DB rows).
 */
export function makeHabitat(overrides: Partial<Habitat> = {}): Habitat {
  const id = overrides.id ?? generateId();
  const now = new Date().toISOString();
  const defaults: Habitat = {
    id,
    name: 'Test Habitat',
    description: 'A test habitat description',
    teamId: null,
    ownerUserId: null,
    carryOverPolicy: 'backlog',
    retrySettings: null,
    anomalySettings: null,
    autoAssignSettings: null,
    codeReviewSettings: null,
    ciCdSettings: null,
    gitWorktreeSettings: null,
    prioritizationSettings: null,
    automationSettings: null,
    remoteGovernanceSettings: null,
    wikiSettings: null,
    triageSettings: null,
    releaseSettings: null,
    roadmapSettings: null,
    lifecycleSettings: null,
    eventRetentionDays: null,
    createdAt: now,
    updatedAt: now,
  };
  return { ...defaults, ...overrides };
}
