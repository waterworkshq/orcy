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
import { fileURLToPath } from "node:url";
import { eq, desc } from "drizzle-orm";
import { closeDb, getDb, initDb } from "../db/index.js";
import { extractionWorkItems } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import { createPolicyWithClient, updatePolicyWithClient } from "../repositories/extraction/index.js";

const WORKER = join(import.meta.dirname, "fixtures", "extraction-rerun-worker.ts");
const RECURSION_GUARD_ENV = "ORCY_EXTRACTION_RERUN_WORKER";

/**
 * Watchdogs sized from evidence (11 hosted passes 2031-3447ms, median 2830ms;
 * local 2-worker run ~1450ms; production `initDb()` sets `busy_timeout = 5000`).
 */
const SETUP_VERIFY_BUDGET_MS = 1_500;
const READY_TIMEOUT_MS = 8_000;
const RESULT_TIMEOUT_MS = 6_500;
const EXIT_TIMEOUT_MS = 2_000;
const SIGTERM_GRACE_MS = 500;
const SIGKILL_GRACE_MS = 1_500;
const TEST_TIMEOUT_MS =
  SETUP_VERIFY_BUDGET_MS + READY_TIMEOUT_MS + RESULT_TIMEOUT_MS +
  EXIT_TIMEOUT_MS + SIGTERM_GRACE_MS + SIGKILL_GRACE_MS;

type WorkerReady = { type: "READY"; pid: number; importMs: number; initDbMs: number };
type WorkerResult = {
  type: "RESULT";
  pid: number;
  outcome: string;
  rerunGeneration: number | null;
  workItemId: string | null;
  supersedesWorkId: string | null;
  runMs: number;
};
type WorkerMsg = WorkerReady | WorkerResult | { type: "ERROR"; pid?: number; stage?: string; message: string };
type Stage = "ready" | "go" | "result" | "exit";

interface WorkerHandle {
  label: string;
  pid: number | undefined;
  info: () => string;
  waitReady: () => Promise<WorkerReady>;
  sendGo: () => Promise<void>;
  waitResult: () => Promise<WorkerResult>;
  waitExit: (timeoutMs: number) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  dispose: () => Promise<boolean>;
}

const roundMs = (ms: number): number => Math.round(ms * 100) / 100;
const tail = (prev: string, chunk: string): string => (prev + chunk).slice(-2048);

function resolveWorkerPath(): string {
  if (process.env[RECURSION_GUARD_ENV] === "1") {
    throw new Error(`Refusing recursive worker launch: ${RECURSION_GUARD_ENV}=1`);
  }
  const resolved = realpathSync(WORKER);
  const self = realpathSync(fileURLToPath(import.meta.url));
  if (!statSync(resolved).isFile() || resolved === self) {
    throw new Error(`Invalid worker target: ${resolved}`);
  }
  if (dirname(resolved) !== realpathSync(join(import.meta.dirname, "fixtures")) || basename(resolved) !== "extraction-rerun-worker.ts") {
    throw new Error(`Unexpected resolved worker path: ${resolved}`);
  }
  return resolved;
}

function spawnWorker(workerPath: string, label: string, args: string[], registry: WorkerHandle[]): WorkerHandle {
  const child: ChildProcess = fork(workerPath, args, {
    execArgv: ["--import", "tsx"],
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    // Preserve guard preload (NODE_OPTIONS), ORCY_GUARDED, TMPDIR and isolated env paths.
    env: { ...process.env, ORCY_LEARNING_LOOP_ENABLED: "true" },
  });

  let stdout = "";
  let stderr = "";
  let exited = false;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let disconnected = false;
  let earlyError: Error | null = null;
  let bufferedReady: WorkerReady | null = null;
  let bufferedResult: WorkerResult | null = null;
  let wait: {
    stage: Stage;
    timer: NodeJS.Timeout | undefined;
    drain: NodeJS.Timeout | undefined;
    done: (val: unknown) => void;
    fail: (err: Error) => void;
  } | null = null;
  const exitWaiters: Array<() => void> = [];

  const status = (): string =>
    exited ? `exit=${exitCode}, signal=${signalCode}` : (disconnected ? "disconnected" : "running");
  const info = (): string =>
    `pid=${child.pid ?? "none"}, ${status()}${stderr ? `, stderr=${JSON.stringify(stderr)}` : ""}${stdout ? `, stdout=${JSON.stringify(stdout)}` : ""}`;
  const stageErr = (stage: Stage, detail: string): Error =>
    new Error(`worker ${label} failed at stage "${stage}": ${detail} (${info()})`);

  const clearWait = () => {
    if (!wait) return null;
    const active = wait;
    wait = null;
    if (active.timer) clearTimeout(active.timer);
    if (active.drain) clearTimeout(active.drain);
    return active;
  };
  const failActive = (detail: string, fallbackStage: Stage = "ready"): void => {
    if (wait) {
      const active = clearWait()!;
      active.fail(stageErr(active.stage, detail));
    } else if (!earlyError) {
      earlyError = stageErr(fallbackStage, detail);
    }
  };

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (d: string) => { stdout = tail(stdout, d); });
  child.stderr?.on("data", (d: string) => { stderr = tail(stderr, d); });

  child.on("message", (msg: WorkerMsg) => {
    if (msg?.type === "ERROR") {
      failActive(`worker stage "${msg.stage ?? "unknown"}" error: ${msg.message}`, bufferedReady ? "result" : "ready");
    } else if (msg?.type === "READY") {
      if (wait?.stage === "ready") clearWait()!.done(msg);
      else bufferedReady = msg;
    } else if (msg?.type === "RESULT") {
      if (wait?.stage === "result") clearWait()!.done(msg);
      else bufferedResult = msg;
    }
  });
  child.once("error", (err) => {
    if (child.pid === undefined) {
      exited = true;
      exitWaiters.splice(0).forEach((fn) => fn());
    }
    failActive(`spawn/IPC error: ${err.message}`);
  });
  child.once("disconnect", () => {
    disconnected = true;
    if (wait?.stage === "ready" || wait?.stage === "result") {
      failActive(`IPC disconnected before ${wait.stage.toUpperCase()}`);
    }
  });
  child.once("exit", (code, signal) => {
    exited = true;
    exitCode = code;
    signalCode = signal;
    exitWaiters.splice(0).forEach((fn) => fn());
    if (wait?.stage === "ready" || wait?.stage === "result") {
      // Allow a brief window so a flushed RESULT/ERROR wins a SIGCHLD race.
      if (!disconnected && child.connected) {
        if (!wait.drain) {
          wait.drain = setTimeout(
            () => failActive(`exited (code=${code}, signal=${signal}) before ${wait?.stage.toUpperCase()}`),
            100,
          );
        }
      } else {
        failActive(`exited (code=${code}, signal=${signal}) before ${wait.stage.toUpperCase()}`);
      }
    } else if (!bufferedResult) {
      earlyError ??= stageErr(bufferedReady ? "result" : "ready", `exited (code=${code}, signal=${signal})`);
    }
  });

  const awaitStage = <T>(stage: "ready" | "result", timeoutMs: number, cached: () => T | null): Promise<T> => {
    const hit = cached();
    if (hit) return Promise.resolve(hit);
    if (earlyError) return Promise.reject(earlyError);
    if (exited) return Promise.reject(stageErr(stage, `already exited before ${stage.toUpperCase()}`));
    if (disconnected) return Promise.reject(stageErr(stage, `IPC disconnected before ${stage.toUpperCase()}`));
    const start = performance.now();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const active = clearWait();
        active?.fail(stageErr(stage, `timed out after ${roundMs(performance.now() - start)}ms (budget=${timeoutMs}ms)`));
      }, timeoutMs);
      wait = { stage, timer, drain: undefined, done: (v) => resolve(v as T), fail: reject };
    });
  };

  const waitExit = (timeoutMs: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }> => {
    if (exited) return Promise.resolve({ code: exitCode, signal: signalCode });
    const start = performance.now();
    return new Promise((resolve, reject) => {
      const onDone = () => {
        clearTimeout(timer);
        resolve({ code: exitCode, signal: signalCode });
      };
      const timer = setTimeout(() => {
        const idx = exitWaiters.indexOf(onDone);
        if (idx >= 0) exitWaiters.splice(idx, 1);
        reject(stageErr("exit", `did not exit within ${roundMs(performance.now() - start)}ms (budget=${timeoutMs}ms)`));
      }, timeoutMs);
      exitWaiters.push(onDone);
    });
  };

  const sendGo = (): Promise<void> =>
    new Promise((resolve, reject) => {
      if (exited || !child.connected || disconnected) {
        reject(stageErr("go", "worker unavailable before GO"));
        return;
      }
      try {
        child.send({ type: "GO" }, (err) => (err ? reject(stageErr("go", `send failed: ${err.message}`)) : resolve()));
      } catch (err) {
        reject(stageErr("go", `sync send error: ${err instanceof Error ? err.message : String(err)}`));
      }
    });

  const handle: WorkerHandle = {
    label,
    pid: child.pid,
    info,
    waitReady: () => awaitStage("ready", READY_TIMEOUT_MS, () => bufferedReady),
    sendGo,
    waitResult: () => awaitStage("result", RESULT_TIMEOUT_MS, () => bufferedResult),
    waitExit,
    dispose: async () => {
      clearWait()?.fail(stageErr("exit", "cancelled during teardown"));
      if (!exited) {
        try { child.kill("SIGTERM"); } catch { /* raced exit */ }
        await Promise.allSettled([waitExit(SIGTERM_GRACE_MS)]);
      }
      if (!exited) {
        try { child.kill("SIGKILL"); } catch { /* raced exit */ }
        await Promise.allSettled([waitExit(SIGKILL_GRACE_MS)]);
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      return exited;
    },
  };
  registry.push(handle);
  return handle;
}

describe("Learning Loop fresh-rerun multi-process concurrency (LL-TEST-1)", () => {
  const workers: WorkerHandle[] = [];
  let tempDir: string | null = null;
  let dbPath = "";
  let envSaved = false;
  let hadEnv = false;
  let savedEnv: string | undefined;
  let cleanupAttempted = false;

  async function cleanupAll(): Promise<Error | null> {
    const errors: Error[] = [];
    const unexited: string[] = [];

    const settled = await Promise.allSettled(workers.map((w) => w.dispose()));
    const survivors: WorkerHandle[] = [];
    workers.forEach((w, i) => {
      const outcome = settled[i];
      if (outcome.status === "rejected") {
        survivors.push(w);
        unexited.push(`${w.label}: disposal threw (${String(outcome.reason)}) [${w.info()}]`);
      } else if (!outcome.value) {
        survivors.push(w);
        unexited.push(`${w.label}: exit unconfirmed [${w.info()}]`);
      }
    });
    workers.length = 0;
    workers.push(...survivors);

    try {
      closeDb();
    } catch (err) {
      errors.push(err instanceof Error ? err : new Error(String(err)));
    }

    if (survivors.length > 0) {
      errors.push(
        new Error(
          `Retaining temp DB directory ${tempDir ?? "(none)"}; unexited worker(s): ${unexited.join("; ")}`,
        ),
      );
    } else if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
        tempDir = null;
      } catch (err) {
        errors.push(
          new Error(`Failed to remove temp DB directory ${tempDir}: ${err instanceof Error ? err.message : String(err)}`),
        );
      }
    }

    if (envSaved) {
      if (hadEnv) process.env.ORCY_LEARNING_LOOP_ENABLED = savedEnv;
      else delete process.env.ORCY_LEARNING_LOOP_ENABLED;
      envSaved = false;
    }

    if (errors.length === 0) return null;
    if (errors.length === 1) return errors[0];
    return new AggregateError(errors, errors.map((e) => e.message).join(" | "));
  }

  beforeEach(() => {
    if (workers.length > 0 || tempDir !== null) {
      throw new Error(`Previous run left uncleaned state (workers=${workers.length}, tempDir=${tempDir ?? "none"})`);
    }
    hadEnv = Object.prototype.hasOwnProperty.call(process.env, "ORCY_LEARNING_LOOP_ENABLED");
    savedEnv = process.env.ORCY_LEARNING_LOOP_ENABLED;
    envSaved = true;
    process.env.ORCY_LEARNING_LOOP_ENABLED = "true";
    tempDir = mkdtempSync(join(tmpdir(), "orcy-extraction-rerun-"));
    dbPath = join(tempDir, "rerun-concurrency.db");
    cleanupAttempted = false;
    closeDb();
  });

  afterEach(async () => {
    if (cleanupAttempted) return;
    cleanupAttempted = true;
    const err = await cleanupAll();
    if (err) throw err;
  });

  it("two concurrent worker processes allocate distinct monotonic rerun generations", async () => {
    const start = performance.now();
    const phases: Record<string, unknown> = {};
    let testErr: unknown = null;
    let failed = false;

    try {
      let t = performance.now();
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
      if (policyResult.outcome !== "created") throw new Error("Failed to create policy in test setup");
      const policyId = policyResult.policy.id;
      // Policies default to enabled: false per ADR-0044.
      if (updatePolicyWithClient(db, { policyId, expectedVersion: 1, enabled: true }).outcome !== "updated") {
        throw new Error("Failed to enable policy in test setup");
      }
      closeDb();
      phases.setupMs = roundMs(performance.now() - t);

      const workerPath = resolveWorkerPath();
      const w1 = spawnWorker(workerPath, "1", [dbPath, habitat.id, policyId, "rerun from worker 1"], workers);
      const w2 = spawnWorker(workerPath, "2", [dbPath, habitat.id, policyId, "rerun from worker 2"], workers);
      expect(w1.pid).toBeDefined();
      expect(w2.pid).toBeDefined();
      expect(w1.pid).not.toBe(w2.pid);

      t = performance.now();
      const [ready1, ready2] = await Promise.all([w1.waitReady(), w2.waitReady()]);
      phases.readyMs = roundMs(performance.now() - t);
      phases.w1Init = { pid: ready1.pid, importMs: ready1.importMs, initDbMs: ready1.initDbMs };
      phases.w2Init = { pid: ready2.pid, importMs: ready2.importMs, initDbMs: ready2.initDbMs };
      expect(ready1.pid).not.toBe(ready2.pid);

      t = performance.now();
      const resultsP = Promise.all([w1.waitResult(), w2.waitResult()]);
      const goP = Promise.all([w1.sendGo(), w2.sendGo()]);
      goP.catch(() => {});
      const [, [r1, r2]] = await Promise.all([goP, resultsP]);
      phases.goToResultMs = roundMs(performance.now() - t);
      phases.w1RunMs = r1.runMs;
      phases.w2RunMs = r2.runMs;

      expect(r1.type).toBe("RESULT");
      expect(r2.type).toBe("RESULT");
      expect(["executed", "deduplicated"]).toContain(r1.outcome);
      expect(["executed", "deduplicated"]).toContain(r2.outcome);
      expect(r1.rerunGeneration).not.toBeNull();
      expect(r2.rerunGeneration).not.toBeNull();
      expect(r1.rerunGeneration).not.toEqual(r2.rerunGeneration);
      expect([r1.rerunGeneration!, r2.rerunGeneration!].sort((a, b) => a - b)).toEqual([1, 2]);

      t = performance.now();
      const [exit1, exit2] = await Promise.all([w1.waitExit(EXIT_TIMEOUT_MS), w2.waitExit(EXIT_TIMEOUT_MS)]);
      phases.exitMs = roundMs(performance.now() - t);
      expect(exit1).toEqual({ code: 0, signal: null });
      expect(exit2).toEqual({ code: 0, signal: null });

      t = performance.now();
      await initDb(dbPath);
      const items = getDb()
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
      phases.verifyMs = roundMs(performance.now() - t);
    } catch (err) {
      failed = true;
      testErr = err;
    }

    cleanupAttempted = true;
    const tCleanup = performance.now();
    const cleanupErr = await cleanupAll();
    phases.cleanupMs = roundMs(performance.now() - tCleanup);
    phases.totalMs = roundMs(performance.now() - start);
    process.stdout.write(
      `[extraction-rerun-concurrency${failed || cleanupErr ? ":failed" : ""}] ${JSON.stringify(phases)}\n`,
    );

    if (failed && cleanupErr) {
      const testMsg = testErr instanceof Error ? testErr.message : String(testErr);
      throw new AggregateError([testErr, cleanupErr], `${testMsg} | cleanup failed: ${cleanupErr.message}`);
    }
    if (failed) throw testErr;
    if (cleanupErr) throw cleanupErr;
  }, TEST_TIMEOUT_MS);
});
