import type { TestProject } from "vitest/node";

/** Builds each named package's `dist/`, in order, when its `dist/index.js` is absent. */
export function ensureWorkspaceBuild(repoRoot: string, ...packages: string[]): void;

/** Vitest `globalSetup`: builds `@orcy/shared` for the consuming package's tests. */
export default function ensureSharedBuild(project: TestProject): void;
