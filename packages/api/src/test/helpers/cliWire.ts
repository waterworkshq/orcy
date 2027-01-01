/**
 * Serves the assembled API on an OS-assigned loopback port for CLI wire tests,
 * and runs the child processes that talk to it.
 *
 * The runtime handle exposes no bound address, so the application binds
 * `127.0.0.1:0` itself and this reads the address back from Fastify's own
 * "Server listening at …" line, as `taskSuggestionCapabilitiesWire` and
 * `humanSessionRevocation` do. No port is probed and closed before the
 * application binds, so files starting together cannot choose one port.
 *
 * The app boots through `startRouteTestApp`, which opens the test DB once per
 * file and closes it with the app. Reading the address needs a logger, so the
 * application logs at `info`: `onLog` receives every line, and a line nobody
 * reads is dropped.
 *
 * `run()` builds nothing. Each test file names the entry it runs, because the
 * run-scoped build decides from a file's own text whether the entry is needed;
 * this module must stay free of that spelling or it hides the need.
 */
import { execFile, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRouteTestApp, type RouteTestAppHandle } from "./routeTestHarness.js";

const LISTENING = "Server listening at ";
/**
 * How long `close()` waits for an ended child's pipes. They usually close at
 * once, and `run()` reports for the child when they do; a grandchild that
 * inherited them can hold them indefinitely.
 */
const PIPES_GRACE_MS = 100;

/** Resolves when `child` emits `close` or `ms` passes, whichever comes first. Leaves no listener or timer behind. */
function withinClose(child: ChildProcess, ms: number): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return once(child, "close", { signal: controller.signal }).then(
    () => { clearTimeout(timer); },
    () => { clearTimeout(timer); },
  );
}

/** How one child ended and what it printed. */
export interface WireChild {
  /** Exit status. A child that died by signal rejects instead of resolving. */
  code: number;
  stdout: string;
  stderr: string;
}

export interface CliWireServer {
  /** The runtime handle: `inject` without a socket, `onClose`, `log`. */
  readonly app: RouteTestAppHandle["app"];
  /** Where the application listens: `http://127.0.0.1:<port>`. */
  readonly baseUrl: string;
  /**
   * Disposable `HOME` for children, removed on close. A client reads fallback
   * credentials from `$HOME/.orcy/.env`, so it must never see the real one.
   */
  readonly home: string;
  /**
   * Runs `command` once. `env` is merged over a minimal `PATH`, `HOME` and
   * `ORCY_API_URL`; `timeout` `SIGTERM`s the child; `stdin` is written and
   * closed; `onStderr` receives its output so far; `onExit` receives the
   * child's exit code and signal when the process exits, before inherited
   * pipes necessarily close.
   */
  run(command: string, args: readonly string[], options: {
    cwd: string;
    env?: Record<string, string>;
    timeout?: number;
    stdin?: string;
    onStderr?: (output: string) => void;
    onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  }): Promise<WireChild>;
  /**
   * Ends children still running and waits for each to exit, removes `home`,
   * then closes the app and the test DB. Every step runs even when an earlier
   * one fails, and `close()` then rejects with that first error. Safe to repeat.
   */
  close(): Promise<void>;
}

/**
 * Serves the assembled API on an OS-assigned loopback port for one CLI wire
 * test file. `home` is a directory the caller made to use as the disposable
 * `HOME` (`close()` removes it either way); by default one is created. `onLog`
 * receives every line the application logs.
 */
export async function startCliWireServer(
  options: { home?: string; onLog?: (line: string) => void } = {},
): Promise<CliWireServer> {
  let address: string | undefined;
  let handle: RouteTestAppHandle | undefined;
  const home = options.home ?? mkdtempSync(join(tmpdir(), "orcy-cli-wire-"));
  /** Each child that has not ended, with the promise its caller holds. */
  const running = new Map<ChildProcess, Promise<WireChild>>();

  // Every step runs even when an earlier one threw; the first error surfaces last.
  const close = async (): Promise<void> => {
    let firstError: unknown;
    for (const [child, ended] of running) {
      // `close()` ended this child; a caller that is not awaiting it must not see an unhandled rejection.
      ended.catch(() => {});
      // A child that failed to spawn never ran: `run()` reports that, and there is nothing to wait for.
      if (child.pid === undefined) continue;
      try {
        if (child.exitCode === null && child.signalCode === null) {
          // A child that ignores `SIGTERM` is killed five seconds later.
          const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
          try {
            child.kill();
            if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
          } finally {
            clearTimeout(kill);
          }
        }
        await withinClose(child, PIPES_GRACE_MS);
      } catch (error) {
        firstError ??= error;
      }
    }
    // The app is released even when `home` cannot be removed: one route-test app per file.
    for (const step of [() => rmSync(home, { recursive: true, force: true }), () => handle?.close()]) {
      try {
        await step();
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;
  };

  try {
    handle = await startRouteTestApp({
      appOptions: {
        logger: {
          level: "info",
          stream: {
            write(line: string) {
              options.onLog?.(line);
              const { msg } = JSON.parse(line) as { msg?: string };
              if (msg?.startsWith(LISTENING)) address = msg.slice(LISTENING.length);
            },
          },
        },
      },
    });
    await handle.app.listen({ port: 0, host: "127.0.0.1" });
    if (!address) throw new Error("Fastify did not report its listening address");
    return {
      app: handle.app,
      baseUrl: address,
      home,
      run(command, args, { cwd, env, timeout, stdin, onStderr, onExit }) {
        const { promise, resolve, reject } = Promise.withResolvers<WireChild>();
        const child = execFile(
          command,
          args,
          // Scrubbed: nothing inherited that points at a real home or server.
          { cwd, env: { PATH: process.env.PATH, HOME: home, ORCY_API_URL: address, ...env }, timeout },
          (error, stdout, stderr) => {
            running.delete(child);
            if (error && typeof error.code !== "number") reject(error);
            else resolve({ code: Number(error?.code ?? 0), stdout, stderr });
          },
        );
        running.set(child, promise);
        if (onExit) child.once("exit", onExit);
        if (onStderr) {
          let output = "";
          child.stderr?.on("data", (chunk: Buffer) => onStderr(output += chunk.toString()));
        }
        // A child that exits before reading its stdin answers the write with `EPIPE`; its exit status is what the caller reads.
        child.stdin?.on("error", () => {});
        child.stdin?.end(stdin);
        return promise;
      },
      close,
    };
  } catch (error) {
    // Cleanup is best effort here: the boot error is the one worth reporting.
    await close().catch(() => {});
    throw error;
  }
}
