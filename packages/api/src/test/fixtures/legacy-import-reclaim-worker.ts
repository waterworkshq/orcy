/**
 * Legacy import reclaim worker for the cross-process at-most-one-outcome proof.
 *
 * Forked TWICE (as two separate OS processes) by
 * `legacyImportAttemptIdentity.production.test.ts`. Each worker opens its OWN
 * better-sqlite3 file connection, assembles the registered application in its
 * own process, and submits the same exact legacy retry through the import
 * route. Two requests on ONE event loop serialize by construction, so only
 * separate processes race the lease CAS for real.
 *
 * The worker wraps its connection's `prepare` and parks inside the kernel's
 * expired-lease claim (the native statement boundary, as
 * `reserved-occurrence-native-worker.mjs` does) until the parent writes the
 * release file. The parent releases only once BOTH workers have parked there,
 * so the two claims start together instead of arriving one after the other's
 * commit.
 *
 * Run via `child_process.fork(..., { execArgv: ["--import", "tsx"] })`.
 *
 * Protocol (IPC): `{ type: "READY" }` → waits for `{ type: "GO" }` →
 * `{ type: "RESULT", pid, statusCode, body }` or `{ type: "ERROR", message }`.
 *
 * Usage: forked with argv `[dbPath, optionsJsonPath]`, where the options file
 * holds `{ payload, targetHabitatId, authorization, markerDir, release }`.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Sqlite = { prepare: (source: string) => Statement };
type Statement = import("better-sqlite3").Statement;

const [dbPath, optionsPath] = process.argv.slice(2);
const options = JSON.parse(readFileSync(optionsPath, "utf8")) as {
  payload: Record<string, unknown>;
  targetHabitatId: string | null;
  authorization: string;
  markerDir: string;
  release: string;
};

const send = typeof process.send === "function" ? process.send.bind(process) : null;

type Message =
  | { type: "RESULT"; pid: number; statusCode: number; body: unknown }
  | { type: "ERROR"; message: string };

async function main(): Promise<Message> {
  const database = await import("../../db/index.js");
  await database.initDb(dbPath);
  const sqlite = (database.getDb() as unknown as { $client: Sqlite }).$client;
  const prepare = sqlite.prepare.bind(sqlite);
  let parked = false;
  sqlite.prepare = (source) => {
    const statement = prepare(source);
    // The kernel's expired-lease reclaim: one UPDATE whose WHERE clause is the CAS
    // (`id`, `state = 'publishing'`, `lease_expires_at < now`). Drizzle binds the
    // comparison values, so the statement is recognised by its shape.
    if (
      !parked &&
      /^update\s+"import_attempts"\s+set\s+"lease_owner"\s*=\s*\?/.test(source) &&
      /"lease_expires_at"\s*<\s*\?/.test(source)
    ) {
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        if (parked) return run(...args);
        parked = true;
        writeFileSync(join(options.markerDir, `at-cas.${process.pid}`), JSON.stringify({ sql: source, params: args }));
        const deadline = Date.now() + 30_000;
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(options.release)) {
          if (Date.now() > deadline) throw new Error("Timed out parked at the import lease CAS");
          Atomics.wait(sleeper, 0, 0, 5);
        }
        return run(...args);
      };
    }
    return statement;
  };

  const { createHttpApplication } = await import("../../httpApp.js");
  const app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();

  if (send) send({ type: "READY" });
  await new Promise<void>((resolve) => {
    process.on("message", function onGo(message: { type?: string }) {
      if (message?.type !== "GO") return;
      process.off("message", onGo);
      resolve();
    });
  });

  const response = await app.inject({
    method: "POST",
    url: options.targetHabitatId ? `/api/habitats/${options.targetHabitatId}/import` : "/api/habitats/import",
    headers: { authorization: options.authorization },
    payload: options.payload,
  });
  await app.close();
  database.closeDb();
  return { type: "RESULT", pid: process.pid, statusCode: response.statusCode, body: response.json() };
}

main()
  .catch((error: { stack?: string } | undefined): Message => ({ type: "ERROR", message: String(error?.stack ?? error) }))
  .then((message) => {
    // Product imports can retain background timers: exit once the reply is delivered.
    const exit = (code: number): void => process.exit(code);
    if (send) {
      try {
        send(message, (error) => exit(error ? 1 : message.type === "RESULT" ? 0 : 1));
      } catch {
        exit(1);
      }
    } else {
      exit(message.type === "RESULT" ? 0 : 1);
    }
  });
