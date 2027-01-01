import type { Artifact } from '../../models/index.js';

/**
 * In-memory Artifact struct builder (no DB insert; placeholder FK ids are not valid DB rows).
 */
export function makeArtifact(overrides: Partial<Artifact> = {}): Artifact {
  const defaults: Artifact = {
    type: 'file',
    url: 'https://example.com/file.txt',
    description: 'Test artifact',
    createdAt: new Date().toISOString(),
  };
  return { ...defaults, ...overrides };
}
