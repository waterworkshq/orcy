import type { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

/** Tracked child whose exit must be proven before deleting its DB directory. */
export interface TrackedWorker {
  child: ChildProcess;
  exited: Promise<void>;
  label: string;
  hasExited(): boolean;
}

const GUARD_ENV_KEYS = ["NODE_OPTIONS", "ORCY_TEST_ANCESTORS", "ORCY_API_WORKER_CHILD_ACTIVE"] as const;

/**
 * Closed child environment rooted in `rootDir` (owned temp dir). Preserves
 * guard preload/ancestry (`NODE_OPTIONS`, `ORCY_TEST_ANCESTORS`) and any active
 * recursion marker (`ORCY_API_WORKER_CHILD_ACTIVE`) verbatim without letting
 * `options.extra` override or inject them, and without inheriting ambient
 * credentials, home directories, or DB paths.
 */
export function buildIsolatedWorkerEnv(
  rootDir: string,
  dbFile: string,
  options: { path?: string; extra?: Record<string, string> } = {},
): NodeJS.ProcessEnv {
  const childHome = join(rootDir, "child-home");
  const childTmp = join(rootDir, "child-tmp");
  mkdirSync(childHome, { recursive: true });
  mkdirSync(childTmp, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...options.extra,
    HOME: childHome,
    USERPROFILE: childHome,
    XDG_CONFIG_HOME: childHome,
    XDG_DATA_HOME: childHome,
    XDG_CACHE_HOME: childHome,
    ORCY_HOME: childHome,
    TMPDIR: childTmp,
    TMP: childTmp,
    TEMP: childTmp,
    DB_PATH: dbFile,
    PATH: options.path ?? "/usr/bin:/bin",
    NODE_ENV: "test",
  };
  for (const key of GUARD_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
    else delete env[key];
  }
  return env;
}

/** Tracks OS exit; only `"exit"` or pre-spawn `"error"` (`pid === undefined`) proves no process remains. */
export function trackWorkerExit(child: ChildProcess, label: string): TrackedWorker {
  let exitObserved = child.exitCode !== null || child.signalCode !== null;
  const exited = new Promise<void>((resolve) => {
    if (exitObserved) {
      resolve();
      return;
    }
    const finish = (): void => {
      exitObserved = true;
      resolve();
    };
    child.once("exit", finish);
    child.once("error", () => {
      if (child.pid === undefined) finish();
    });
  });
  return {
    child,
    exited,
    label,
    hasExited: () => exitObserved || child.exitCode !== null || child.signalCode !== null,
  };
}

/** Waits for a matching IPC message, rejecting on timeout, spawn/IPC error, early exit, or thrown `match`. */
export function waitForWorkerMessage<T>(
  child: ChildProcess,
  label: string,
  match: (message: unknown) => T | undefined,
  timeoutMs = 30_000,
): Promise<T> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.reject(new Error(`${label} already exited (code=${child.exitCode}, signal=${child.signalCode})`));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("error", onError);
      child.off("exit", onExit);
      fn();
    };
    const timer = setTimeout(
      () => settle(() => reject(new Error(`timeout (${timeoutMs}ms) waiting for ${label}`))),
      timeoutMs,
    );
    const onMessage = (msg: unknown): void => {
      try {
        const value = match(msg);
        if (value !== undefined) settle(() => resolve(value));
      } catch (error) {
        settle(() => reject(error));
      }
    };
    const onError = (error: Error): void => {
      settle(() => reject(new Error(`${label} error: ${error.message}`, { cause: error })));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      settle(() => reject(new Error(`${label} exited (code=${code}, signal=${signal})`)));
    };
    child.on("message", onMessage);
    child.on("error", onError);
    child.on("exit", onExit);
  });
}

/** Force-kills live workers and rejects if any exit is unproven within `timeoutMs`. */
export async function stopOwnedWorkers(workers: TrackedWorker[], timeoutMs = 5_000): Promise<void> {
  if (workers.length === 0) return;
  const settled = await Promise.allSettled(
    workers.map(async (worker) => {
      if (!worker.hasExited()) {
        try {
          worker.child.kill("SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      if (worker.hasExited()) return worker.exited;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          worker.exited,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Owned worker ${worker.label} (pid=${String(worker.child.pid)}) did not exit within ${timeoutMs}ms`)),
              timeoutMs,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  const failures = settled
    .filter((entry): entry is PromiseRejectedResult => entry.status === "rejected")
    .map((entry) => entry.reason);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, `${failures.length} owned worker(s) did not exit cleanly`);
  }
}
