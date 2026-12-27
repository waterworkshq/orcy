/**
 * Epoch mutation guard — S-6 contention worker fixture (forked OS process).
 *
 * Modes (argv after distDir, dbPath):
 *   mutate <taskId> <agentId> <start|submit|fail|release> <token>
 *     — READY, then on GO: run the REAL service-path mutation with the given
 *       expected execution token. Reports:
 *         { kind: "ok" }                     — the mutation landed
 *         { kind: "epoch_mismatch" }         — the typed epoch refusal
 *         { kind: "refused" }                — any other null-refusal
 *         { kind: "error", message }         — unexpected throw
 *
 * Forked with `execArgv: []` against `useCompiledApi().distDir` so workers
 * skip `tsx` startup while exercising compiled production code on a real
 * better-sqlite3 file DB (`initDb`).
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

if (process.env.ORCY_API_WORKER_CHILD_ACTIVE === "1") {
  throw new Error("Refusing recursive test worker execution");
}
process.env.ORCY_API_WORKER_CHILD_ACTIVE = "1";

const [distDir, dbPath, mode, ...args] = process.argv.slice(2);
if (!distDir || !statSync(distDir, { throwIfNoEntry: false })?.isDirectory()) {
  throw new Error(`Invalid compiled API distDir: ${String(distDir)}`);
}

const moduleAt = (rel) => import(pathToFileURL(join(distDir, rel)).href);
const send = typeof process.send === "function" ? process.send.bind(process) : null;

function done(payload) {
  send?.({ type: "RESULT", ...payload });
}

async function main() {
  const { initDb, closeDb } = await moduleAt("db/index.js");
  const taskService = await moduleAt("services/tasks/index.js");
  const { ExecutionEpochMismatchError } = await moduleAt("errors.js");

  await initDb(dbPath);
  const go = new Promise((resolve) => {
    const onMessage = (msg) => {
      if (msg?.type === "GO") {
        process.off("message", onMessage);
        resolve();
      }
    };
    process.on("message", onMessage);
  });
  send?.({ type: "READY" });
  await go;

  try {
    switch (mode) {
      case "mutate": {
        const [taskId, agentId, mutation, token] = args;
        const t = token === "-" ? null : token;
        let outcome = null;
        switch (mutation) {
          case "start":
            outcome = taskService.startTask(taskId, agentId, t);
            break;
          case "submit":
            outcome = taskService.submitTask(taskId, agentId, "ipc worker result", [], t);
            break;
          case "fail":
            outcome = taskService.failTask(taskId, agentId, "agent", "ipc worker failure", t);
            break;
          case "release":
            outcome = taskService.releaseTask(taskId, agentId, "ipc worker release", t);
            break;
          default:
            done({ kind: "error", message: `unknown-mutation:${mutation}` });
            return;
        }
        const landed =
          outcome === null || outcome === undefined
            ? false
            : Array.isArray(outcome.artifacts)
              ? true // a Task came back
              : outcome.task !== null && outcome.task !== undefined;
        done({ kind: landed ? "ok" : "refused" });
        break;
      }
      default:
        done({ kind: "error", message: `unknown-mode:${mode}` });
    }
  } catch (err) {
    if (err instanceof ExecutionEpochMismatchError) {
      done({ kind: "epoch_mismatch" });
    } else {
      done({ kind: "error", message: err instanceof Error ? err.message : String(err) });
    }
  } finally {
    closeDb();
    process.exit(0);
  }
}

void main().catch((err) => {
  send?.({ type: "ERROR", message: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
