/**
 * LL-TEST-1 — Multi-process fresh-rerun concurrency proof for the Learning Loop.
 *
 * Proves that two concurrent child processes requesting fresh-reruns on the same
 * policy allocate distinct, strictly monotonic generation numbers (Generation 1
 * and Generation 2) via `behavior: "immediate"` SQLite transactions without
 * collisions, deadlocks, or `SQLITE_BUSY` crashes.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { fork, type ChildProcess } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { eq, desc } from "drizzle-orm";
import { closeDb, getDb, initDb } from "../db/index.js";
import { extractionWorkItems } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import { createPolicyWithClient, updatePolicyWithClient } from "../repositories/extraction/index.js";

const WORKER = join(import.meta.dirname, "fixtures", "extraction-rerun-worker.ts");
const RECURSION_GUARD_ENV = "ORCY_EXTRACTION_RERUN_WORKER";
const OUTPUT_TAIL_LIMIT = 4096;
const IPC_EXIT_DRAIN_MS = 100;

/**
 * Phase watchdogs derived from measured evidence (no blind timeout bump):
 * - 11 passing hosted CI runs took 2031-3447ms total (median 2830ms); local single-worker
 *   smoke measured setup 236ms, READY 1016ms (import 924ms + initDb 20ms), GO->RESULT 30ms,
 *   exit 10ms, verify 7ms.
 * - Production `initDb()` sets `PRAGMA busy_timeout = 5000`, so RESULT must cover 5000ms
 *   plus execution/close/IPC flush overhead.
 * - The outer Vitest timeout equals the sum of phase budgets so Vitest does not preempt
 *   stage-specific watchdogs or bounded teardown.
 */
const SETUP_VERIFY_BUDGET_MS = 1_500;
const READY_TIMEOUT_MS = 8_000;
const RESULT_TIMEOUT_MS = 6_500;
const EXIT_TIMEOUT_MS = 2_000;
const CLEANUP_SIGTERM_GRACE_MS = 500;
const CLEANUP_SIGKILL_GRACE_MS = 1_500;
const TEST_TIMEOUT_MS =
  SETUP_VERIFY_BUDGET_MS +
  READY_TIMEOUT_MS +
  RESULT_TIMEOUT_MS +
  EXIT_TIMEOUT_MS +
  CLEANUP_SIGTERM_GRACE_MS +
  CLEANUP_SIGKILL_GRACE_MS;

type WaitStage = "ready" | "go" | "result" | "exit";

interface WorkerReadyTimings {
  importMs: number;
  initDbMs: number;
  policyLookupMs: number;
  totalMs: number;
}

interface WorkerResultTimings {
  goWaitMs: number;
  runMs: number;
  closeDbMs: number;
  totalMs: number;
}

interface WorkerReadyMessage {
  type: "READY";
  pid: number;
  timings: WorkerReadyTimings;
}

interface WorkerResultMessage {
  type: "RESULT";
  pid: number;
  outcome: string;
  rerunGeneration: number | null;
  workItemId: string | null;
  supersedesWorkId: string | null;
  timings: WorkerResultTimings;
}

interface WorkerErrorMessage {
  type: "ERROR";
  pid?: number;
  stage?: string;
  message: string;
}

type WorkerMessage = WorkerReadyMessage | WorkerResultMessage | WorkerErrorMessage;

interface WorkerTimingRecord {
  pid?: number;
  readyMs?: number;
  goToResultMs?: number;
  exitMs?: number;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  workerReady?: WorkerReadyTimings;
  workerResult?: WorkerResultTimings;
}

interface PhaseTimings {
  setupMs: number;
  launchMs: number;
  readyMs: number;
  goToResultMs: number;
  exitMs: number;
  verifyMs: number;
  cleanupMs: number;
  totalMs: number;
  workers: Record<string, WorkerTimingRecord>;
}

interface WaitHandle<T> {
  readonly promise: Promise<T>;
  readonly startTimer: () => void;
  readonly cancel: (reason: string) => void;
}

interface OwnedWorker {
  readonly label: string;
  readonly child: ChildProcess;
  readonly ready: WaitHandle<WorkerReadyMessage>;
  readonly result: WaitHandle<WorkerResultMessage>;
  readonly status: () => string;
  readonly hasExited: () => boolean;
  readonly diagnostics: () => string;
  readonly waitForExit: (timeoutMs: number) => WaitHandle<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>;
  readonly sendGo: () => Promise<void>;
  readonly cancelPending: (reason: string) => void;
  readonly dispose: () => Promise<boolean>;
}

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

function appendTail(current: string, chunk: string): string {
  const combined = current + chunk;
  return combined.length > OUTPUT_TAIL_LIMIT
    ? combined.slice(-OUTPUT_TAIL_LIMIT)
    : combined;
}

function resolveWorkerPath(): string {
  if (process.env[RECURSION_GUARD_ENV] === "1") {
    throw new Error(`Refusing recursive worker launch: ${RECURSION_GUARD_ENV}=1 is already set`);
  }
  const testPath = realpathSync(fileURLToPath(import.meta.url));
  const expectedFixturesDir = realpathSync(join(import.meta.dirname, "fixtures"));
  const resolvedWorker = realpathSync(WORKER);
  if (!statSync(resolvedWorker).isFile()) {
    throw new Error(`Worker target is not a regular file: ${resolvedWorker}`);
  }
  if (resolvedWorker === testPath) {
    throw new Error(`Refusing self-targeted worker fork: ${resolvedWorker}`);
  }
  if (
    dirname(resolvedWorker) !== expectedFixturesDir ||
    basename(resolvedWorker) !== "extraction-rerun-worker.ts"
  ) {
    throw new Error(`Unexpected resolved worker path: ${resolvedWorker}`);
  }
  return resolvedWorker;
}

function createOwnedWorker(
  workerPath: string,
  label: string,
  args: string[],
  timings: PhaseTimings,
  registry: OwnedWorker[],
): OwnedWorker {
  const forkStart = performance.now();
  const child = fork(workerPath, args, {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    // Preserve guard preload (NODE_OPTIONS), ORCY_GUARDED, TMPDIR and isolated env paths.
    env: { ...process.env, ORCY_LEARNING_LOOP_ENABLED: "true" },
  });

  const record: WorkerTimingRecord = { pid: child.pid };
  timings.workers[label] = record;

  let stdoutTail = "";
  let stderrTail = "";
  let exited = false;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let disconnected = false;
  let spawnError: Error | null = null;

  const status = (): string => {
    if (exited) return `exit=${exitCode}, signal=${signalCode}`;
    if (child.exitCode !== null || child.signalCode !== null) {
      return `exit=${child.exitCode}, signal=${child.signalCode}`;
    }
    if (spawnError) return `error=${spawnError.message}`;
    return "running";
  };

  const hasExited = (): boolean =>
    exited ||
    child.exitCode !== null ||
    child.signalCode !== null ||
    (spawnError !== null && child.pid === undefined);

  const diagnostics = (): string => {
    const parts: string[] = [`status=${status()}`, `pid=${child.pid ?? "none"}`];
    if (stderrTail) parts.push(`stderr=${JSON.stringify(stderrTail)}`);
    if (stdoutTail) parts.push(`stdout=${JSON.stringify(stdoutTail)}`);
    return parts.join(", ");
  };

  const formatStageError = (stage: WaitStage, detail: string): Error =>
    new Error(
      `worker ${label} failed at stage "${stage}": ${detail} (${diagnostics()}) [timings=${JSON.stringify(timings)}]`,
    );

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdoutTail = appendTail(stdoutTail, chunk);
  });
  child.stderr?.on("data", (chunk: string) => {
    stderrTail = appendTail(stderrTail, chunk);
  });

  child.once("error", (err: Error) => {
    spawnError = err;
    if (child.pid === undefined) {
      exited = true;
    }
  });
  child.once("disconnect", () => {
    disconnected = true;
  });
  child.once("exit", (code, signal) => {
    exited = true;
    exitCode = code;
    signalCode = signal;
    record.exitCode = code;
    record.signalCode = signal;
  });

  const pendingCancels: Array<(reason: string) => void> = [];

  const waitForMessage = <T extends WorkerMessage>(
    stage: "ready" | "result",
    match: (msg: WorkerMessage) => msg is T,
    timeoutMs: number,
    autoStartTimer: boolean,
  ): WaitHandle<T> => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let exitDrainTimer: NodeJS.Timeout | undefined;
    let detach = (): void => {};
    let forceSettle: ((reason: string) => void) | null = null;
    let startedAt = forkStart;

    const startTimer = (): void => {
      if (settled || timer) return;
      startedAt = performance.now();
      timer = setTimeout(() => {
        const elapsed = roundMs(performance.now() - startedAt);
        settle(() =>
          rejectFn(formatStageError(stage, `timed out after ${elapsed}ms (budget=${timeoutMs}ms)`)),
        );
      }, timeoutMs);
    };

    let rejectFn!: (err: Error) => void;
    let settle!: (finish: () => void) => void;

    const promise = new Promise<T>((resolve, reject) => {
      rejectFn = reject;
      settle = (finish: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (exitDrainTimer) clearTimeout(exitDrainTimer);
        detach();
        finish();
      };

      forceSettle = (reason: string) => {
        settle(() => reject(formatStageError(stage, `cancelled (${reason})`)));
      };

      if (spawnError) {
        settle(() => reject(formatStageError(stage, `spawn/IPC error: ${spawnError?.message}`)));
        return;
      }
      if (hasExited()) {
        settle(() => reject(formatStageError(stage, `already exited before ${stage.toUpperCase()}`)));
        return;
      }
      if (disconnected) {
        settle(() =>
          reject(formatStageError(stage, `IPC disconnected before ${stage.toUpperCase()}`)),
        );
        return;
      }

      const onMessage = (msg: WorkerMessage): void => {
        if (msg?.type === "ERROR") {
          settle(() =>
            reject(
              formatStageError(
                stage,
                `worker stage "${msg.stage ?? "unknown"}" error: ${msg.message}`,
              ),
            ),
          );
          return;
        }
        if (match(msg)) {
          settle(() => resolve(msg));
        }
      };

      const onError = (err: Error): void => {
        settle(() => reject(formatStageError(stage, `spawn/IPC error: ${err.message}`)));
      };

      const onDisconnect = (): void => {
        settle(() =>
          reject(formatStageError(stage, `IPC disconnected before ${stage.toUpperCase()}`)),
        );
      };

      const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        // SIGCHLD can race the final IPC socket read on a flushed RESULT/ERROR.
        // Give the already-open IPC pipe a brief drain window before failing on exit.
        if (!disconnected && child.connected && !exitDrainTimer) {
          exitDrainTimer = setTimeout(() => {
            settle(() =>
              reject(
                formatStageError(
                  stage,
                  `exited (code=${code}, signal=${signal}) before ${stage.toUpperCase()}`,
                ),
              ),
            );
          }, IPC_EXIT_DRAIN_MS);
          return;
        }
        settle(() =>
          reject(
            formatStageError(
              stage,
              `exited (code=${code}, signal=${signal}) before ${stage.toUpperCase()}`,
            ),
          ),
        );
      };

      detach = () => {
        child.off("message", onMessage);
        child.off("error", onError);
        child.off("disconnect", onDisconnect);
        child.off("exit", onExit);
      };

      child.on("message", onMessage);
      child.on("error", onError);
      child.on("disconnect", onDisconnect);
      child.on("exit", onExit);

      if (autoStartTimer) startTimer();
    });

    // Prevent unhandled rejections if a sibling fails while this handle settles.
    promise.catch(() => {});

    const handle: WaitHandle<T> = {
      promise,
      startTimer,
      cancel: (reason: string) => forceSettle?.(reason),
    };
    pendingCancels.push(handle.cancel);
    return handle;
  };

  const waitForExit = (
    timeoutMs: number,
  ): WaitHandle<{ code: number | null; signal: NodeJS.Signals | null }> => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let detach = (): void => {};
    let forceSettle: ((reason: string) => void) | null = null;
    const waitStart = performance.now();

    const promise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        const settle = (finish: () => void): void => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          detach();
          finish();
        };

        forceSettle = (reason: string) => {
          settle(() => reject(formatStageError("exit", `cancelled (${reason})`)));
        };

        if (hasExited()) {
          settle(() =>
            resolve({
              code: exited ? exitCode : child.exitCode,
              signal: exited ? signalCode : child.signalCode,
            }),
          );
          return;
        }

        const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
          settle(() => resolve({ code, signal }));
        };
        const onError = (err: Error): void => {
          if (child.pid === undefined) {
            settle(() => resolve({ code: null, signal: null }));
            return;
          }
          settle(() => reject(formatStageError("exit", `error while awaiting exit: ${err.message}`)));
        };

        detach = () => {
          child.off("exit", onExit);
          child.off("error", onError);
        };

        timer = setTimeout(() => {
          const elapsed = roundMs(performance.now() - waitStart);
          settle(() =>
            reject(
              formatStageError(
                "exit",
                `did not exit within ${elapsed}ms (budget=${timeoutMs}ms)`,
              ),
            ),
          );
        }, timeoutMs);

        child.once("exit", onExit);
        child.once("error", onError);
      },
    );

    promise.catch(() => {});

    return {
      promise,
      startTimer: () => {},
      cancel: (reason: string) => forceSettle?.(reason),
    };
  };

  const ready = waitForMessage(
    "ready",
    (msg): msg is WorkerReadyMessage => msg?.type === "READY",
    READY_TIMEOUT_MS,
    true,
  );
  // Listeners attach immediately so post-READY exits/errors are captured; timer starts at GO.
  const result = waitForMessage(
    "result",
    (msg): msg is WorkerResultMessage => msg?.type === "RESULT",
    RESULT_TIMEOUT_MS,
    false,
  );

  const sendGo = (): Promise<void> =>
    new Promise((resolve, reject) => {
      if (hasExited()) {
        reject(formatStageError("go", "worker already exited before GO"));
        return;
      }
      if (!child.connected || disconnected) {
        reject(formatStageError("go", "IPC disconnected before GO"));
        return;
      }
      try {
        child.send({ type: "GO" }, (err) => {
          if (err) reject(formatStageError("go", `failed to send GO: ${err.message}`));
          else resolve();
        });
      } catch (err) {
        reject(
          formatStageError(
            "go",
            `synchronous send error: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });

  const cancelPending = (reason: string): void => {
    for (const cancel of pendingCancels) cancel(reason);
  };

  let disposed = false;
  const dispose = async (): Promise<boolean> => {
    if (disposed) return hasExited();
    disposed = true;
    cancelPending("teardown");
    if (!hasExited()) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already gone between check and kill.
      }
      await Promise.allSettled([waitForExit(CLEANUP_SIGTERM_GRACE_MS).promise]);
    }
    if (!hasExited()) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone between check and kill.
      }
      await Promise.allSettled([waitForExit(CLEANUP_SIGKILL_GRACE_MS).promise]);
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
    return hasExited();
  };

  const worker: OwnedWorker = {
    label,
    child,
    ready,
    result,
    status,
    hasExited,
    diagnostics,
    waitForExit,
    sendGo,
    cancelPending,
    dispose,
  };
  // Track immediately after fork so a subsequent launch failure still reaps this worker.
  registry.push(worker);
  return worker;
}

describe("Learning Loop fresh-rerun multi-process concurrency (LL-TEST-1)", () => {
  let tempDir: string | null = null;
  let dbPath: string;
  let hadLearningLoopEnv = false;
  let previousLearningLoopEnv: string | undefined;
  let activeWorkers: OwnedWorker[] = [];

  beforeEach(() => {
    hadLearningLoopEnv = Object.prototype.hasOwnProperty.call(
      process.env,
      "ORCY_LEARNING_LOOP_ENABLED",
    );
    previousLearningLoopEnv = process.env.ORCY_LEARNING_LOOP_ENABLED;
    process.env.ORCY_LEARNING_LOOP_ENABLED = "true";

    tempDir = mkdtempSync(join(tmpdir(), "orcy-extraction-rerun-"));
    dbPath = join(tempDir, "rerun-concurrency.db");
    activeWorkers = [];
    closeDb();
  });

  afterEach(async () => {
    const unexited: string[] = [];
    try {
      const workersToClean = activeWorkers.splice(0);
      const exitedFlags = await Promise.all(workersToClean.map((worker) => worker.dispose()));
      workersToClean.forEach((worker, idx) => {
        if (!exitedFlags[idx]) {
          unexited.push(`${worker.label}(${worker.diagnostics()})`);
        }
      });
    } finally {
      closeDb();
      if (tempDir) {
        rmSync(tempDir, { recursive: true, force: true });
        tempDir = null;
      }
      if (hadLearningLoopEnv) {
        process.env.ORCY_LEARNING_LOOP_ENABLED = previousLearningLoopEnv;
      } else {
        delete process.env.ORCY_LEARNING_LOOP_ENABLED;
      }
    }
    if (unexited.length > 0) {
      throw new Error(`Owned worker(s) did not confirm exit before cleanup: ${unexited.join("; ")}`);
    }
  });

  it(
    "two concurrent worker processes allocate distinct monotonic rerun generations",
    async () => {
      const totalStart = performance.now();
      const timings: PhaseTimings = {
        setupMs: 0,
        launchMs: 0,
        readyMs: 0,
        goToResultMs: 0,
        exitMs: 0,
        verifyMs: 0,
        cleanupMs: 0,
        totalMs: 0,
        workers: {},
      };
      const owned: OwnedWorker[] = [];
      const unexited: string[] = [];
      let failed = false;

      try {
        // 1. Parent setup: init file DB + create habitat + enabled policy
        const setupStart = performance.now();
        await initDb(dbPath);
        const db = getDb();

        const habitat = habitatRepo.createHabitat({ name: "LL Concurrency Habitat" });
        const policyResult = createPolicyWithClient(db, {
          habitatId: habitat.id,
          extractorKey: "builtin:pattern_v1",
          sourceTypes: ["task_lifecycle_audit"],
          schedule: "*/5 * * * *",
          windowSeconds: 3600,
          lookbackSeconds: 86400,
          minConfidence: 0.7,
          minSampleSize: 5,
        });

        if (policyResult.outcome !== "created") {
          throw new Error("Failed to create policy in test setup");
        }
        const policyId = policyResult.policy.id;

        // Policies default to enabled: false per ADR-0044.
        const updateResult = updatePolicyWithClient(db, {
          policyId,
          expectedVersion: 1,
          enabled: true,
        });
        if (updateResult.outcome !== "updated") {
          throw new Error("Failed to enable policy in test setup");
        }

        // Close parent DB before forking so child processes start clean.
        closeDb();
        timings.setupMs = roundMs(performance.now() - setupStart);

        // 2. Resolve worker target and launch both workers inside try/finally ownership.
        const workerPath = resolveWorkerPath();
        const launchStart = performance.now();
        const w1 = createOwnedWorker(
          workerPath,
          "1",
          [dbPath, habitat.id, policyId, "rerun from worker 1"],
          timings,
          owned,
        );
        activeWorkers.push(w1);
        const w2 = createOwnedWorker(
          workerPath,
          "2",
          [dbPath, habitat.id, policyId, "rerun from worker 2"],
          timings,
          owned,
        );
        activeWorkers.push(w2);
        timings.launchMs = roundMs(performance.now() - launchStart);

        expect(w1.child.pid).toBeDefined();
        expect(w2.child.pid).toBeDefined();
        expect(w1.child.pid).not.toBe(w2.child.pid);

        // 3. Wait for both workers to be ready before sending GO to either.
        const readyStart = performance.now();
        const [ready1, ready2] = await Promise.all([
          w1.ready.promise.then((msg) => {
            timings.workers["1"].readyMs = roundMs(performance.now() - readyStart);
            timings.workers["1"].workerReady = msg.timings;
            return msg;
          }),
          w2.ready.promise.then((msg) => {
            timings.workers["2"].readyMs = roundMs(performance.now() - readyStart);
            timings.workers["2"].workerReady = msg.timings;
            return msg;
          }),
        ]);
        timings.readyMs = roundMs(performance.now() - readyStart);
        expect(ready1.pid).not.toBe(ready2.pid);

        // 4. Trigger simultaneous execution and start RESULT watchdogs at GO.
        const goStart = performance.now();
        w1.result.startTimer();
        w2.result.startTimer();
        const goSent = Promise.all([w1.sendGo(), w2.sendGo()]);
        goSent.catch(() => {});
        const resultsPromise = Promise.all([
          w1.result.promise.then((msg) => {
            timings.workers["1"].goToResultMs = roundMs(performance.now() - goStart);
            timings.workers["1"].workerResult = msg.timings;
            return msg;
          }),
          w2.result.promise.then((msg) => {
            timings.workers["2"].goToResultMs = roundMs(performance.now() - goStart);
            timings.workers["2"].workerResult = msg.timings;
            return msg;
          }),
        ]);
        const [, [r1, r2]] = await Promise.all([goSent, resultsPromise]);
        timings.goToResultMs = roundMs(performance.now() - goStart);

        expect(r1.type).toBe("RESULT");
        expect(r2.type).toBe("RESULT");

        expect(["executed", "deduplicated"]).toContain(r1.outcome);
        expect(["executed", "deduplicated"]).toContain(r2.outcome);

        const gen1 = r1.rerunGeneration;
        const gen2 = r2.rerunGeneration;

        expect(gen1).not.toBeNull();
        expect(gen2).not.toBeNull();
        expect(gen1).not.toEqual(gen2);

        const generations = [gen1!, gen2!].sort((a, b) => a - b);
        expect(generations).toEqual([1, 2]);

        // 5. Require clean exit from both workers before re-opening DB for verification.
        const exitStart = performance.now();
        const [exit1, exit2] = await Promise.all([
          w1.waitForExit(EXIT_TIMEOUT_MS).promise.then((status) => {
            timings.workers["1"].exitMs = roundMs(performance.now() - exitStart);
            return status;
          }),
          w2.waitForExit(EXIT_TIMEOUT_MS).promise.then((status) => {
            timings.workers["2"].exitMs = roundMs(performance.now() - exitStart);
            return status;
          }),
        ]);
        timings.exitMs = roundMs(performance.now() - exitStart);
        expect(exit1).toEqual({ code: 0, signal: null });
        expect(exit2).toEqual({ code: 0, signal: null });

        // 6. Re-open DB in parent to verify persisted database state.
        const verifyStart = performance.now();
        await initDb(dbPath);
        const verifyDb = getDb();

        const items = verifyDb
          .select()
          .from(extractionWorkItems)
          .where(eq(extractionWorkItems.policyId, policyId))
          .orderBy(desc(extractionWorkItems.rerunGeneration))
          .all();

        expect(items).toHaveLength(2);
        expect(items[0].rerunGeneration).toBe(2);
        expect(items[1].rerunGeneration).toBe(1);
        expect(items[0].supersedesWorkId).toBe(items[1].id);
        closeDb();
        timings.verifyMs = roundMs(performance.now() - verifyStart);
      } catch (err) {
        failed = true;
        throw err;
      } finally {
        const cleanupStart = performance.now();
        try {
          const exitedFlags = await Promise.all(owned.map((worker) => worker.dispose()));
          owned.forEach((worker, idx) => {
            if (!exitedFlags[idx]) {
              unexited.push(`${worker.label}(${worker.diagnostics()})`);
            }
            const activeIdx = activeWorkers.indexOf(worker);
            if (activeIdx >= 0) activeWorkers.splice(activeIdx, 1);
          });
        } finally {
          timings.cleanupMs = roundMs(performance.now() - cleanupStart);
          timings.totalMs = roundMs(performance.now() - totalStart);
          const tag = failed ? "extraction-rerun-concurrency:failed" : "extraction-rerun-concurrency";
          process.stdout.write(`[${tag}] ${JSON.stringify(timings)}\n`);
        }
      }
      if (!failed && unexited.length > 0) {
        throw new Error(
          `Owned worker(s) did not confirm exit before DB cleanup: ${unexited.join("; ")}`,
        );
      }
    },
    TEST_TIMEOUT_MS,
  );
});
