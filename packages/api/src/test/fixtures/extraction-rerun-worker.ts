/**
 * Worker fixture for the Learning Loop fresh-rerun concurrency test (LL-TEST-1).
 *
 * Forked twice as separate OS processes so concurrent fresh-reruns contend via
 * `behavior: "immediate"` transactions against the same habitat + policy.
 *
 * Run via `child_process.fork(..., { execArgv: ["--import", "tsx"] })`.
 */
const RECURSION_GUARD_ENV = "ORCY_EXTRACTION_RERUN_WORKER";
const GO_WAIT_TIMEOUT_MS = 10_000;
const IPC_FLUSH_TIMEOUT_MS = 1_000;

type WorkerStage =
  | "guard" | "args" | "import" | "initDb" | "policyLookup"
  | "ready" | "waitGo" | "runExtraction" | "closeDb" | "ipc";

type WorkerMessage =
  | { type: "READY"; pid: number; importMs: number; initDbMs: number }
  | {
      type: "RESULT";
      pid: number;
      outcome: string;
      rerunGeneration: number | null;
      workItemId: string | null;
      supersedesWorkId: string | null;
      runMs: number;
    }
  | { type: "ERROR"; pid: number; stage: WorkerStage; message: string };

const send = typeof process.send === "function" ? process.send.bind(process) : null;
const roundMs = (ms: number): number => Math.round(ms * 100) / 100;
const formatErr = (err: unknown): string => (err instanceof Error ? (err.stack ?? err.message) : String(err));

function sendMsg(msg: WorkerMessage, cb?: (err: Error | null) => void): void {
  if (!send || process.connected === false) {
    cb?.(process.connected === false ? new Error("IPC channel disconnected") : null);
    return;
  }
  try {
    // Boolean return is backpressure, not failure; delivery reports via callback.
    send(msg, (err) => cb?.(err ?? null));
  } catch (err) {
    cb?.(err instanceof Error ? err : new Error(String(err)));
  }
}

function finish(msg: WorkerMessage, exitCode: number): Promise<never> {
  let wroteStderr = false;
  const logOnce = (): void => {
    if (wroteStderr || msg.type !== "ERROR") return;
    wroteStderr = true;
    process.stderr.write(`[extraction-rerun-worker:${msg.stage}] ${msg.message}\n`);
  };
  if (!send || process.connected === false) logOnce();
  return new Promise(() => {
    let done = false;
    const exitNow = (code: number): void => {
      if (done) return;
      done = true;
      process.exit(code);
    };
    const timer = setTimeout(() => exitNow(exitCode || 1), IPC_FLUSH_TIMEOUT_MS);
    timer.unref();
    sendMsg(msg, (err) => {
      clearTimeout(timer);
      if (err) logOnce();
      exitNow(err ? (exitCode || 1) : exitCode);
    });
  });
}

function createGoWait(): { promise: Promise<void>; fail: (err: Error) => void } {
  let settled = false;
  let failFn = (_err: Error): void => {};
  const promise = new Promise<void>((resolve, reject) => {
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.off("message", onMessage);
      process.off("disconnect", onDisconnect);
      fn();
    };
    const onMessage = (msg: { type?: string }): void => {
      if (msg?.type === "GO") settle(resolve);
    };
    const onDisconnect = (): void => settle(() => reject(new Error("parent disconnected IPC before GO")));
    const timer = setTimeout(
      () => settle(() => reject(new Error(`timed out waiting for GO after ${GO_WAIT_TIMEOUT_MS}ms`))),
      GO_WAIT_TIMEOUT_MS,
    );
    failFn = (err: Error) => settle(() => reject(err));
    process.on("message", onMessage);
    process.once("disconnect", onDisconnect);
  });
  return { promise, fail: (err) => failFn(err) };
}

async function runWorker(): Promise<void> {
  let stage: WorkerStage = "guard";
  let closeDbRef: (() => void) | null = null;
  let dbOpened = false;
  const closeOwned = (): void => {
    if (!dbOpened || !closeDbRef) return;
    dbOpened = false;
    closeDbRef();
  };

  try {
    if (process.env[RECURSION_GUARD_ENV] === "1") {
      await finish({ type: "ERROR", pid: process.pid, stage, message: "recursive worker invocation blocked" }, 125);
      return;
    }
    process.env[RECURSION_GUARD_ENV] = "1";

    stage = "args";
    const [dbPath, habitatId, policyId, freshReason] = process.argv.slice(2);
    if (!dbPath || !habitatId || !policyId) {
      await finish({ type: "ERROR", pid: process.pid, stage, message: "expected argv [dbPath, habitatId, policyId, freshReason?]" }, 2);
      return;
    }

    // Dynamic imports keep recursive/invalid calls off SQLite and service modules.
    stage = "import";
    let t = performance.now();
    const [{ closeDb, getDb, initDb }, { runExtraction }, { getPolicyByIdWithClient }] =
      await Promise.all([
        import("../../db/index.js"),
        import("../../services/extractionRunLifecycle.js"),
        import("../../repositories/extraction/index.js"),
      ]);
    const importMs = roundMs(performance.now() - t);
    closeDbRef = closeDb;
    process.env.ORCY_LEARNING_LOOP_ENABLED = "true";

    stage = "initDb";
    t = performance.now();
    await initDb(dbPath);
    dbOpened = true;
    const initDbMs = roundMs(performance.now() - t);

    stage = "policyLookup";
    const policy = getPolicyByIdWithClient(getDb(), policyId);
    if (!policy) throw new Error(`Worker could not find policy ${policyId}`);

    // Register GO/disconnect handlers before READY so an immediate GO cannot be missed.
    const goWait = createGoWait();
    stage = "ready";
    sendMsg({ type: "READY", pid: process.pid, importMs, initDbMs }, (err) => {
      if (err) goWait.fail(new Error(`failed to send READY: ${err.message}`));
    });

    stage = "waitGo";
    await goWait.promise;

    stage = "runExtraction";
    t = performance.now();
    const result = runExtraction({
      habitatId,
      policy,
      deliveryMode: "manual",
      actorType: "human",
      actorId: "u1",
      isFreshRerun: true,
      freshReason: freshReason || "concurrency test",
    });
    const runMs = roundMs(performance.now() - t);
    const workItem = "workItem" in result ? result.workItem : null;

    stage = "closeDb";
    closeOwned();

    stage = "ipc";
    await finish({
      type: "RESULT",
      pid: process.pid,
      outcome: result.kind,
      rerunGeneration: workItem?.rerunGeneration ?? null,
      workItemId: workItem?.id ?? null,
      supersedesWorkId: workItem?.supersedesWorkId ?? null,
      runMs,
    }, 0);
  } catch (err) {
    try { closeOwned(); } catch { /* preserve original stage error */ }
    await finish({ type: "ERROR", pid: process.pid, stage, message: formatErr(err) }, 1);
  }
}

runWorker().catch((err) => finish({ type: "ERROR", pid: process.pid, stage: "ipc", message: formatErr(err) }, 1));

export const WORKER_MODULE_MARKER = true;
