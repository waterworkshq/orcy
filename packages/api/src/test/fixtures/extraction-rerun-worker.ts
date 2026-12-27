/**
 * Worker fixture for the Learning Loop fresh-rerun concurrency test (LL-TEST-1).
 *
 * Forked twice as separate OS processes to prove that concurrent fresh-reruns
 * against the same habitat + policy allocate distinct, monotonically increasing
 * `rerun_generation` numbers via `behavior: "immediate"` transactions without
 * collisions, deadlocks, or `SQLITE_BUSY` crashes.
 *
 * Run via `child_process.fork(..., { execArgv: ["--import", "tsx"] })`.
 */
export const RECURSION_GUARD_ENV = "ORCY_EXTRACTION_RERUN_WORKER";
const GO_WAIT_TIMEOUT_MS = 10_000;
const IPC_FLUSH_TIMEOUT_MS = 1_000;

type WorkerStage =
  | "guard"
  | "args"
  | "import"
  | "initDb"
  | "policyLookup"
  | "ready"
  | "waitGo"
  | "runExtraction"
  | "closeDb"
  | "ipc";

interface ExtractionRerunReadyMessage {
  type: "READY";
  pid: number;
  timings: {
    importMs: number;
    initDbMs: number;
    policyLookupMs: number;
    totalMs: number;
  };
}

interface ExtractionRerunResultMessage {
  type: "RESULT";
  pid: number;
  outcome: string;
  rerunGeneration: number | null;
  workItemId: string | null;
  supersedesWorkId: string | null;
  timings: {
    goWaitMs: number;
    runMs: number;
    closeDbMs: number;
    totalMs: number;
  };
}

interface ExtractionRerunErrorMessage {
  type: "ERROR";
  pid: number;
  stage: WorkerStage;
  message: string;
}

type WorkerMessage =
  | ExtractionRerunReadyMessage
  | ExtractionRerunResultMessage
  | ExtractionRerunErrorMessage;

const send = typeof process.send === "function" ? process.send.bind(process) : null;

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.stack ?? err.message;
  return String(err);
}

function sendMessage(msg: WorkerMessage, onFlushed?: (err: Error | null) => void): void {
  if (!send || process.connected === false) {
    onFlushed?.(process.connected === false ? new Error("IPC channel disconnected") : null);
    return;
  }
  try {
    // Boolean return is backpressure, not failure; delivery reports via callback.
    send(msg, (err) => onFlushed?.(err ?? null));
  } catch (err) {
    onFlushed?.(err instanceof Error ? err : new Error(String(err)));
  }
}

function finishWithMessage(msg: WorkerMessage, exitCode: number): Promise<never> {
  let stderrWritten = false;
  const writeStderrOnce = (): void => {
    if (stderrWritten || msg.type !== "ERROR") return;
    stderrWritten = true;
    process.stderr.write(`[extraction-rerun-worker:${msg.stage}] ${msg.message}\n`);
  };
  if (!send || process.connected === false) {
    writeStderrOnce();
  }
  return new Promise(() => {
    let settled = false;
    const done = (code: number): void => {
      if (settled) return;
      settled = true;
      process.exit(code);
    };
    const timer = setTimeout(() => done(exitCode || 1), IPC_FLUSH_TIMEOUT_MS);
    timer.unref();
    sendMessage(msg, (err) => {
      clearTimeout(timer);
      if (err) {
        writeStderrOnce();
      }
      done(err ? (exitCode || 1) : exitCode);
    });
  });
}

function createGoWait(): {
  promise: Promise<void>;
  fail: (err: Error) => void;
} {
  let settled = false;
  let rejectFn!: (err: Error) => void;

  const promise = new Promise<void>((resolve, reject) => {
    rejectFn = reject;
    let timer: NodeJS.Timeout | undefined;

    const detach = (): void => {
      if (timer) clearTimeout(timer);
      process.off("message", onMessage);
      process.off("disconnect", onDisconnect);
    };

    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      detach();
      finish();
    };

    const onMessage = (msg: { type?: string }): void => {
      if (msg?.type === "GO") {
        settle(resolve);
      }
    };

    const onDisconnect = (): void => {
      settle(() => reject(new Error("parent disconnected IPC before GO")));
    };

    timer = setTimeout(() => {
      settle(() => reject(new Error(`timed out waiting for GO after ${GO_WAIT_TIMEOUT_MS}ms`)));
    }, GO_WAIT_TIMEOUT_MS);

    rejectFn = (err: Error) => settle(() => reject(err));

    process.on("message", onMessage);
    process.once("disconnect", onDisconnect);
  });

  return { promise, fail: (err: Error) => rejectFn(err) };
}

async function runWorker(): Promise<void> {
  const start = performance.now();
  let stage: WorkerStage = "guard";
  let closeDbRef: (() => void) | null = null;
  let dbOpened = false;

  const closeOwnedDb = (): void => {
    if (!dbOpened || !closeDbRef) return;
    dbOpened = false;
    closeDbRef();
  };

  try {
    if (process.env[RECURSION_GUARD_ENV] === "1") {
      await finishWithMessage(
        {
          type: "ERROR",
          pid: process.pid,
          stage: "guard",
          message: `recursive worker invocation blocked (${RECURSION_GUARD_ENV}=1)`,
        },
        125,
      );
      return;
    }
    process.env[RECURSION_GUARD_ENV] = "1";

    stage = "args";
    const [dbPath, habitatId, policyId, freshReason] = process.argv.slice(2);
    if (!dbPath || !habitatId || !policyId) {
      await finishWithMessage(
        {
          type: "ERROR",
          pid: process.pid,
          stage: "args",
          message: "expected argv [dbPath, habitatId, policyId, freshReason?]",
        },
        2,
      );
      return;
    }

    // Dynamic imports keep recursive/invalid launches off SQLite and service modules.
    stage = "import";
    const importStart = performance.now();
    const [{ closeDb, getDb, initDb }, { runExtraction }, { getPolicyByIdWithClient }] =
      await Promise.all([
        import("../../db/index.js"),
        import("../../services/extractionRunLifecycle.js"),
        import("../../repositories/extraction/index.js"),
      ]);
    const importMs = roundMs(performance.now() - importStart);
    closeDbRef = closeDb;

    process.env.ORCY_LEARNING_LOOP_ENABLED = "true";

    stage = "initDb";
    const initDbStart = performance.now();
    await initDb(dbPath);
    dbOpened = true;
    const initDbMs = roundMs(performance.now() - initDbStart);

    stage = "policyLookup";
    const policyStart = performance.now();
    const db = getDb();
    const policy = getPolicyByIdWithClient(db, policyId);
    if (!policy) {
      throw new Error(`Worker could not find policy ${policyId}`);
    }
    const policyLookupMs = roundMs(performance.now() - policyStart);

    // Attach GO/disconnect listeners before READY so an immediate GO cannot be missed.
    const goWait = createGoWait();
    const goWaitStart = performance.now();

    stage = "ready";
    sendMessage(
      {
        type: "READY",
        pid: process.pid,
        timings: {
          importMs,
          initDbMs,
          policyLookupMs,
          totalMs: roundMs(performance.now() - start),
        },
      },
      (err) => {
        if (err) goWait.fail(new Error(`failed to send READY: ${err.message}`));
      },
    );

    stage = "waitGo";
    await goWait.promise;
    const goWaitMs = roundMs(performance.now() - goWaitStart);

    stage = "runExtraction";
    const runStart = performance.now();
    const result = runExtraction({
      habitatId,
      policy,
      deliveryMode: "manual",
      actorType: "human",
      actorId: "u1",
      isFreshRerun: true,
      freshReason: freshReason || "concurrency test",
    });
    const runMs = roundMs(performance.now() - runStart);

    const workItem = "workItem" in result ? result.workItem : null;

    stage = "closeDb";
    const closeStart = performance.now();
    closeOwnedDb();
    const closeDbMs = roundMs(performance.now() - closeStart);

    stage = "ipc";
    await finishWithMessage(
      {
        type: "RESULT",
        pid: process.pid,
        outcome: result.kind,
        rerunGeneration: workItem?.rerunGeneration ?? null,
        workItemId: workItem?.id ?? null,
        supersedesWorkId: workItem?.supersedesWorkId ?? null,
        timings: {
          goWaitMs,
          runMs,
          closeDbMs,
          totalMs: roundMs(performance.now() - start),
        },
      },
      0,
    );
  } catch (err) {
    try {
      closeOwnedDb();
    } catch {
      // Preserve the original stage error.
    }
    await finishWithMessage(
      {
        type: "ERROR",
        pid: process.pid,
        stage,
        message: formatError(err),
      },
      1,
    );
  }
}

runWorker().catch(async (err) => {
  await finishWithMessage(
    {
      type: "ERROR",
      pid: process.pid,
      stage: "ipc",
      message: `worker unhandled: ${formatError(err)}`,
    },
    1,
  );
});

export const WORKER_MODULE_MARKER = true;
