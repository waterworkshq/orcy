import type { TestProject } from "vitest/node";

/** Builds the named packages in order when required output is missing. Defaults to `@orcy/shared`. */
export function ensureWorkspaceBuild(repoRoot: string, ...packages: string[]): void;

/** Vitest `globalSetup`: builds `@orcy/shared` for the consuming package's tests. */
export default function ensureSharedBuild(project: TestProject): void;
