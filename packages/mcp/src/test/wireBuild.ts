/**
 * Shared build seam and fail-closed readiness guard for the real-stdio MCP wire tests.
 *
 * The wire tests boot the COMPILED api/mcp servers, so the workspace targets
 * must be built before they spawn. The run-scoped coordinator
 * (`wireGlobalSetup.ts`) performs the build once per run before any worker
 * starts and signals completion through the environment. Each consumer calls
 * `assertWireBuildReady()` before `buildWireTargets` in `beforeAll` so that after
 * a failed watch rebuild both compiled wire consumers fail in `beforeAll` before
 * spawning servers or running fallback builds, until a later rebuild succeeds;
 * outside watch failures, a wire file reaching this seam without the environment
 * handshake builds inline instead.
 */
import { execSync } from "node:child_process";
import { inject } from "vitest";

/** Env handshake set when the workspace wire targets are already built. */
export const WIRE_BUILD_DONE_ENV = "ORCY_MCP_WIRE_BUILD_DONE";

/** Provided error string when the latest coordinator (watch) build failed, else null. */
export const WIRE_BUILD_ERROR_KEY = "orcyMcpWireBuildError" as const;

declare module "vitest" {
  interface ProvidedContext {
    [WIRE_BUILD_ERROR_KEY]: string | null;
  }
}

/** Combined stdout+stderr of a failed execSync build — tsc writes type diagnostics to stdout. */
export function formatBuildFailureDetail(error: unknown): string {
  const e = error as { stdout?: Buffer | string; stderr?: Buffer | string } | null;
  return (
    [e?.stdout, e?.stderr]
      .map((s) => (s == null ? "" : typeof s === "string" ? s : s.toString()).trim())
      .filter(Boolean)
      .join("\n") || String(error)
  );
}

/** Throw the provided failed-watch-build message (if any) before a compiled wire consumer spawns or rebuilds. */
export function assertWireBuildReady(): void {
  const error = inject(WIRE_BUILD_ERROR_KEY);
  if (error) throw new Error(error);
}

export function buildWireTargets(packageDir: string): void {
  if (process.env[WIRE_BUILD_DONE_ENV] === "1") return;
  // --noEmitOnError suppresses emit on diagnostics for the failing tsc
  // invocation only — earlier packages in this build can already have written
  // dist (no atomic publish or cross-package rollback, and interruptions can
  // still leave partial files). Both compiled wire consumers fail closed via
  // assertWireBuildReady after a failed watch build instead of running prior
  // dist. (No `--` separator — pnpm forwards it literally and tsc rejects it.)
  execSync(
    "corepack pnpm --filter @orcy/shared --filter @orcy/daemon --filter @orcy/api --filter @orcy/mcp build --noEmitOnError",
    {
      cwd: packageDir,
      stdio: "pipe",
    },
  );
  process.env[WIRE_BUILD_DONE_ENV] = "1";
}
