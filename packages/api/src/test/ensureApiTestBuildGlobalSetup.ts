/**
 * RUN-SCOPED PREREQUISITE — builds the output API tests load from `dist/`
 * when required entry files are missing, once per run and before workers spawn.
 *
 * A fresh checkout has no compiled output. API tests resolve `@orcy/shared` and
 * `@orcy/daemon` through their built `dist/`, and two files import this
 * package's own `dist/` — the set CI builds ahead of the API shards
 * (`pnpm --filter '@orcy/api...' build`). Listed in build order: each package's
 * build resolves the ones before it through their output.
 *
 * The helper skips builds when the expected compiled output exists. The run-scoped
 * compiled artifact (`compiledApiGlobalSetup.ts`) is a separate API build.
 */
import { resolve } from "node:path";
import type { TestProject } from "vitest/node";
import { ensureWorkspaceBuild } from "../../../../scripts/ensure-workspace-build.mjs";

export default function ensureApiTestBuild(project: TestProject): void {
  ensureWorkspaceBuild(resolve(project.config.root, "..", ".."), "shared", "daemon", "api");
}
