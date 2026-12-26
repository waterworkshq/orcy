/**
 * Boots one Fastify route-test app on the in-memory test DB for `app.inject`.
 *
 * One handle at a time per test file: a second `startRouteTestApp()` while a
 * handle is open rejects, because hooks in one file share `process.env`, the
 * DB module singletons, and the driver state. `close()` is idempotent and
 * gives everything back: the app is closed, `closeDb()` has run, and every
 * env key `env` touched holds its exact prior set-or-unset state again.
 */
import { sql } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../../db/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../../httpApp.js";

type InjectOptions = Exclude<Parameters<HttpRuntimeHandle["inject"]>[0], string>;

/** What `startRouteTestApp` needs to know about the app under test. */
export interface StartRouteTestAppOptions {
  /** Env applied before boot; a key set to `undefined` is deleted. Restored exactly on close. */
  env?: Record<string, string | undefined>;
  /** Operational plugin route catalog installed before `finalize`. Default: none. */
  catalog?: Parameters<HttpRuntimeHandle["installPluginRoutes"]>[0];
  /** Extra `createHttpApplication` options; `logger` stays `false` unless set here. */
  appOptions?: Parameters<typeof createHttpApplication>[0];
  /**
   * Pins `PRAGMA foreign_keys` on the test connection. Default `true`.
   * `initTestDb()` leaves the pragma OFF after a cold first build and ON after
   * a `_snapshot` restore, so without the pin two handles in one file would
   * run under different foreign-key enforcement.
   */
  foreignKeys?: boolean;
}

/** One open route-test app and the way to give it back. */
export interface RouteTestAppHandle {
  /** The runtime handle: `inject` or `listen` directly. */
  readonly app: HttpRuntimeHandle;
  /** `app.inject` with positional arguments. */
  request(
    method: InjectOptions["method"],
    url: string,
    headers?: InjectOptions["headers"],
    payload?: InjectOptions["payload"],
  ): ReturnType<HttpRuntimeHandle["inject"]>;
  /** Idempotent. Every call awaits the one release: app shut, test DB shut, env restored. */
  close(): Promise<void>;
}

let active = false;

/** Assigns or deletes: assigning `undefined` would store the string `"undefined"`. */
function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

/** Boots one route-test app; await `close()` (in `finally`) before opening another in the same file. */
export async function startRouteTestApp(
  options: StartRouteTestAppOptions = {},
): Promise<RouteTestAppHandle> {
  if (active) {
    throw new Error("startRouteTestApp: another route test app is still open in this file; await its close() first");
  }
  active = true;

  // Every touched key with its exact prior set-or-unset state.
  const priorEnv = new Map<string, string | undefined>();
  let opened: HttpRuntimeHandle | undefined;
  // The one release, once started: repeated and concurrent close() calls await it.
  let closing: Promise<void> | undefined;
  const release = async (): Promise<void> => {
    try {
      let firstError: unknown;
      // Every step runs even when an earlier one threw; the first error surfaces last.
      for (const step of [() => opened?.close(), closeDb, () => priorEnv.forEach((prior, key) => setEnv(key, prior))]) {
        try {
          await step();
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== undefined) throw firstError;
    } finally {
      active = false;
    }
  };

  try {
    for (const [key, value] of Object.entries(options.env ?? {})) {
      priorEnv.set(key, process.env[key]);
      setEnv(key, value);
    }
    await initTestDb();
    const app = await createHttpApplication({ logger: false, ...options.appOptions });
    opened = app;
    await app.installPluginRoutes(options.catalog ?? []);
    await app.finalize();
    // Pinned and verified as the last boot step, so the handle starts from a
    // known pragma whether `initTestDb()` just built cold (OFF) or restored
    // a `_snapshot` (ON).
    const pragma = options.foreignKeys === false ? "OFF" : "ON";
    getDb().run(sql.raw("PRAGMA foreign_keys = " + pragma));
    const [row] = getDb().all<{ [column: string]: unknown }>(sql.raw("PRAGMA foreign_keys"));
    if (Number(Object.values(row)[0]) !== (pragma === "ON" ? 1 : 0)) {
      throw new Error(`startRouteTestApp: PRAGMA foreign_keys = ${pragma} did not take (read back ${JSON.stringify(row)})`);
    }
    return {
      app,
      request: (method, url, headers, payload) => app.inject({ method, url, headers, payload }),
      close() {
        closing ??= release();
        return closing;
      },
    };
  } catch (error) {
    try {
      await release();
    } catch {
      // Cleanup is best effort here: the boot error is the one worth reporting.
    }
    throw error;
  }
}
