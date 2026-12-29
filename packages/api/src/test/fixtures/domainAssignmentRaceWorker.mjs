/**
 * domain_expert assignment race worker — REAL cross-process concurrency.
 *
 * Forked (own OS process, own better-sqlite3 file connection via production
 * `initDb`) by `domainAssignmentRace.test.ts` from the run-scoped compiled API
 * artifact (`useCompiledApi().distDir`) with `execArgv: []`. Two synchronous
 * better-sqlite3 connections cannot interleave on one event loop — only
 * separate processes produce genuine read/insert overlap on one DB file.
 *
 * Protocol (IPC):
 *   1. WORKER: loads the compiled service modules from `<distDir>` so the
 *      module graph loads BEFORE the race window (no import-time skew), then
 *      emits READY.
 *   2. PARENT: waits for every worker's READY, sends GO to each
 *      back-to-back.
 *   3. WORKER: on GO, runs `assignReviewers(taskId, habitatId)` and reports
 *      { ok, assignedCount, skipped, reason }.
 *
 * Usage: forked with argv [<distDir>, dbPath, taskId, habitatId].
 */
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const RECURSION_GUARD_ENV = "ORCY_DOMAIN_ASSIGN_RACE_WORKER_ACTIVE";
if (process.env[RECURSION_GUARD_ENV] === "1") {
  process.stderr.write("domainAssignmentRaceWorker: recursive worker invocation blocked\n");
  process.exit(125);
}
process.env[RECURSION_GUARD_ENV] = "1";

async function main() {
  const [distDir, dbPath, taskId, habitatId] = process.argv.slice(2);
  if (!dbPath || !taskId || !habitatId) {
    process.exitCode = 2;
    return;
  }

  // Load the compiled module graph (and run idempotent migrations) before
  // READY so the race window contains only the assignment call itself.
  const tImport = performance.now();
  const dbUrl = pathToFileURL(join(distDir, "db/index.js")).href;
  const [{ initDb, closeDb }, reviewAssignment] = await Promise.all([
    import(dbUrl),
    import(pathToFileURL(join(distDir, "services/reviewAssignmentService.js")).href),
  ]);
  const importMs = Math.round((performance.now() - tImport) * 100) / 100;
  const loadedDb = realpathSync(fileURLToPath(dbUrl));

  await initDb(dbPath);

  process.on("message", (msg) => {
    if (msg?.type !== "GO") return;
    // Test-only hang mode (ORCY_RACE_WORKER_HANG=1): swallow GO — never
    // reply, never exit — so the parent's bounded exit wait can prove its
    // timeout/kill path against a genuinely wedged child.
    if (process.env.ORCY_RACE_WORKER_HANG === "1") return;
    try {
      const result = reviewAssignment.assignReviewers(taskId, habitatId);
      report(
        {
          type: "RESULT",
          ok: true,
          assignedCount: result.assigned.length,
          skipped: result.skipped,
          reason: result.reason,
        },
        closeDb,
      );
    } catch (err) {
      report(
        {
          type: "RESULT",
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        },
        closeDb,
      );
    }
  });

  process.send?.({ type: "READY", importMs, loadedDb });
}

/** Closes this worker's DB and sends the outcome, exiting only from the send delivery callback (mirrors agentReviewDecisionRaceWorker.mjs). */
function report(m, done) {
  done();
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
