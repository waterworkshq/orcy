/**
 * Agent review decision race worker — REAL cross-process concurrency.
 *
 * Forked (as its own OS process, own better-sqlite3 file connection via the
 * production `initDb`) by `agentReviewDecisionRace.test.ts` from the run-scoped
 * compiled API artifact (`useCompiledApi().distDir`) with `execArgv: []`.
 * Two synchronous better-sqlite3 connections on ONE event loop serialize by
 * construction — only separate processes produce genuine overlapping
 * write-lock ownership (f4BusyTimeout / lifecycle-route-worker precedents).
 *
 * Protocol (IPC):
 *   1. WORKER: loads the compiled service modules from `<distDir>` so the
 *      module graph loads BEFORE the race window (no import-time skew), then
 *      emits READY.
 *   2. PARENT: waits for every worker's READY, sends GO to each
 *      back-to-back.
 *   3. WORKER: on GO, runs `taskService.approveTask` / `rejectTask` for its
 *      reviewer and reports { outcome, mode, ok, error? }.
 *
 * Usage: forked with argv [<distDir>, dbPath, mode, taskId, reviewerId, reason?].
 */

import { realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const RECURSION_GUARD_ENV = "ORCY_AGENT_REVIEW_RACE_WORKER_ACTIVE";
if (process.env[RECURSION_GUARD_ENV] === "1") {
  process.stderr.write("agentReviewDecisionRaceWorker: recursive worker invocation blocked\n");
  process.exit(125);
}
process.env[RECURSION_GUARD_ENV] = "1";

async function main() {
  const [distDir, dbPath, mode, taskId, reviewerId, reason = "race reject"] = process.argv.slice(2);
  if (!dbPath || !mode || !taskId || !reviewerId) {
    process.exitCode = 2;
    return;
  }

  // Load the compiled module graph (and run idempotent migrations) before
  // READY so the race window contains only the decision call itself.
  const tImport = performance.now();
  const dbUrl = pathToFileURL(join(distDir, "db/index.js")).href;
  const [{ initDb, closeDb }, taskService] = await Promise.all([
    import(dbUrl),
    import(pathToFileURL(join(distDir, "services/tasks/index.js")).href),
  ]);
  const importMs = Math.round((performance.now() - tImport) * 100) / 100;
  const loadedDb = realpathSync(fileURLToPath(dbUrl));

  // Production init against the shared file: own better-sqlite3 connection,
  // migrations already applied by the seeding parent (idempotent no-op here).
  await initDb(dbPath);

  process.on("message", (msg) => {
    if (msg?.type !== "GO") return;
    // Harness-cleanup hook: wedge mode swallows GO — no result, no exit.
    // Used by the bounded-cleanup tests to prove the parent kills wedged racers.
    if (process.env.ORCY_RACE_WORKER_HANG === "1") return;
    try {
      const result =
        mode === "reject"
          ? taskService.rejectTask(taskId, reviewerId, reason, "agent")
          : taskService.approveTask(taskId, reviewerId, "agent");
      // `ok` is not renamed "terminal": a winning approve may be a non-terminal
      // partial approval. A null result is a normal return, so it reports
      // `refused` and carries no error payload.
      report(
        {
          type: "RESULT",
          outcome: result !== null ? "ok" : "refused",
          mode,
          ok: result !== null,
        },
        closeDb,
      );
    } catch (err) {
      report(
        {
          type: "RESULT",
          outcome: "error",
          mode,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
        closeDb,
      );
    }
  });

  process.send?.({ type: "READY", importMs, loadedDb });
}

/** Sends the outcome and exits from the send callback — process.send is NOT
 *  guaranteed synchronous (platform-dependent IPC flush), so the exit rides
 *  the delivery confirmation. The boolean return value is BACKPRESSURE
 *  (message still queued), never a failure signal — only the callback's err
 *  is. Exit code stays 0 on every outcome path (failure semantics travel in
 *  the message; the racing parent never asserts the code) except a send
 *  error or synchronous throw (1). */
function report(m, done) {
  done();
  // The open IPC channel holds the event loop alive — the racing parent
  // awaits process exit — so exit explicitly once delivery is confirmed.
  if (process.send) {
    try {
      process.send(m, (err) => process.exit(err ? 1 : 0));
    } catch {
      process.exit(1);
    }
  } else {
    process.exit(0);
  }
}

void main();
