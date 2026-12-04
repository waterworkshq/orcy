/**
 * RUN-SCOPED PREREQUISITE — builds the output API tests load from `dist/`
 * when it is absent, once per run and before any worker spawns.
 *
 * A fresh checkout has no compiled output. API tests resolve `@orcy/shared` and
 * `@orcy/daemon` through their built `dist/`, and two files import this
 * package's own `dist/` — the set CI builds ahead of the API shards
 * (`pnpm --filter '@orcy/api...' build`). Listed in build order: each package's
 * build resolves the ones before it through their output.
 *
 * Output that exists is left untouched; the run-scoped compiled artifact
 * (`compiledApiGlobalSetup.ts`) is a separate, private build of this package.
 */
import { resolve } from "node:path";
import type { TestProject } from "vitest/node";
import { ensureWorkspaceBuild } from "../../../../scripts/ensure-workspace-build.mjs";

export default function ensureApiTestBuild(project: TestProject): void {
  ensureWorkspaceBuild(resolve(project.config.root, "..", ".."), "shared", "daemon", "api");
}
