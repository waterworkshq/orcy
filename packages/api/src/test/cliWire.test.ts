/**
 * Self-tests for `helpers/cliWire.ts`: the address the server reports, the
 * environment a child runs in, and what teardown ends.
 *
 * Every child is the Node binary running an inline script, so no child can
 * re-enter this file, and the pipe-holder scripts check an explicit role marker
 * even when `env` is scrubbed. Each is bounded by `timeout` or ended by
 * `close()`, and the one grandchild by a release file and its own watchdog.
 * Every server is closed before its test returns. Two cases make a
 * directory read-only to make its removal fail; root and Windows skip those.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { startCliWireServer, type WireChild } from "./helpers/cliWire.js";

const TEST_FILE = realpathSync(import.meta.filename);
const NODE_BIN = realpathSync(process.execPath);
if (NODE_BIN === TEST_FILE || /\.(test|spec)\.[cm]?[jt]sx?$/.test(NODE_BIN)) {
  throw new Error(`Refusing unsafe child target: ${NODE_BIN}`);
}

const ROLE_ENV = "ORCY_CLI_WIRE_SELFTEST_ROLE";
/** A child that never ends on its own. */
const FOREVER = "setInterval(() => {}, 1_000)";
/** The grandchild's script: signal readiness, hold inherited stdio until `release` exists, five seconds at most. */
const PIPE_HOLDER = `
  if (process.env.${ROLE_ENV} !== "holder") process.exit(125);
  const { existsSync, writeFileSync } = require("node:fs");
  const watchdog = setTimeout(() => { writeFileSync("watchdog", ""); process.exit(0); }, 5000);
  const wait = () => {
    if (existsSync("release")) { clearTimeout(watchdog); writeFileSync("released", ""); process.exit(0); }
    setTimeout(wait, 10);
  };
  writeFileSync("holder-ready", "");
  wait();
`;
/** A child that leaves a grandchild running `PIPE_HOLDER` on inherited stdio, waits until it is ready, then exits 0. */
const PIPES_HELD = `
  if (process.env.${ROLE_ENV} !== "child") process.exit(125);
  const { spawn } = require("node:child_process");
  const { existsSync } = require("node:fs");
  const holder = spawn(process.execPath, ["-e", ${JSON.stringify(PIPE_HOLDER)}], {
    stdio: "inherit",
    env: { ...process.env, ${ROLE_ENV}: "holder" },
  });
  holder.on("error", (error) => { process.stderr.write("holder spawn failed: " + String(error)); process.exit(2); });
  holder.unref();
  const wait = () => { if (existsSync("holder-ready")) process.exit(0); setTimeout(wait, 10); };
  setTimeout(() => { process.stderr.write("holder readiness timed out"); process.exit(3); }, 5000);
  wait();
`;
/** A directory whose removal fails everywhere but on Windows and for root: read-only, holding one subdirectory. */
function lock(directory: string): void {
  mkdirSync(join(directory, "kept"));
  chmodSync(directory, 0o500);
}
const unlock = (directory: string) => chmodSync(directory, 0o700);

describe("cliWire server", () => {
  it("serves at the address it reports and runs a child in a scrubbed environment", async () => {
    const server = await startCliWireServer();
    try {
      expect((await fetch(`${server.baseUrl}/health`)).status).toBe(200);
      const child = await server.run(process.execPath, ["-e", `
        process.stderr.write("diagnostic");
        process.stdout.write(JSON.stringify(process.env));
        process.exitCode = 3;
      `], { cwd: server.home, env: { ORCY_API_KEY: "synthetic" }, timeout: 10_000 });
      expect(child).toMatchObject({ code: 3, stderr: "diagnostic" });
      // Only what the helper supplies and what the caller names: nothing of this process reaches the child.
      expect(JSON.parse(child.stdout)).toEqual({
        HOME: server.home, ORCY_API_URL: server.baseUrl, PATH: process.env.PATH, ORCY_API_KEY: "synthetic",
      });
    } finally {
      await server.close();
    }
    expect(existsSync(server.home)).toBe(false);
    await expect(fetch(`${server.baseUrl}/health`)).rejects.toThrow();
    await server.close();
  }, 20_000);

  it("ends a child that overruns its timeout", async () => {
    const server = await startCliWireServer();
    try {
      await expect(server.run(process.execPath, ["-e", FOREVER], { cwd: server.home, timeout: 100 }))
        .rejects.toMatchObject({ killed: true });
    } finally {
      await server.close();
    }
  }, 20_000);

  it("ends a child that is still running at close, then removes home, without an unhandled rejection", async () => {
    const server = await startCliWireServer();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      // Nobody awaits this child: `close()` is what ends it and what takes responsibility for it.
      const running: Promise<WireChild> = server.run(process.execPath, ["-e", FOREVER], { cwd: server.home });
      await server.close();
      // One turn and no timer: `close()` waited for the child's pipes, so a rejection nobody took is reported by now.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(existsSync(server.home)).toBe(false);
      expect(unhandled).not.toHaveBeenCalled();
      await expect(running).rejects.toMatchObject({ killed: true, signal: "SIGTERM" });
    } finally {
      process.off("unhandledRejection", unhandled);
      await server.close();
    }
  }, 20_000);

  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")("closes the app even when home cannot be removed, and reports that", async () => {
    const server = await startCliWireServer();
    lock(server.home);
    try {
      await expect(server.close()).rejects.toThrow();
      expect(existsSync(join(server.home, "kept"))).toBe(true);
      // The app and the test DB were given back all the same.
      expect(server.app.state).toBe("closed");
    } finally {
      unlock(server.home);
      rmSync(server.home, { recursive: true, force: true });
      await server.close();
    }
  }, 20_000);

  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")("reports a failed boot, not the cleanup failure behind it", async () => {
    const open = await startCliWireServer();
    // A second open fails in `startRouteTestApp`; removing this `home` then fails too.
    const locked = mkdtempSync(join(tmpdir(), "orcy-cli-wire-locked-"));
    lock(locked);
    try {
      await expect(startCliWireServer({ home: locked })).rejects.toThrow(/still open/);
    } finally {
      unlock(locked);
      rmSync(locked, { recursive: true, force: true });
      await open.close();
    }
  }, 20_000);

  it("does not wait on a grandchild that keeps a child's pipes open", async () => {
    const server = await startCliWireServer();
    const signals = mkdtempSync(join(tmpdir(), "orcy-cli-wire-pipes-"));
    let held: Promise<WireChild> | undefined;
    let settled = false;
    const childExit = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
    const early = Promise.withResolvers<never>();
    early.promise.catch(() => {});
    try {
      // Keep the child's timeout strictly above the holder's 5s watchdog so an unguarded pipe wait hits the watchdog first.
      held = server.run(NODE_BIN, ["-e", PIPES_HELD], {
        cwd: signals,
        env: { [ROLE_ENV]: "child" },
        timeout: 10_000,
        onExit: (code, signal) => childExit.resolve({ code, signal }),
      });
      held.then(
        (result) => {
          settled = true;
          early.reject(new Error(`Child settled early with code ${result.code}${result.stderr ? `: ${result.stderr}` : ""}`));
        },
        (error) => {
          settled = true;
          early.reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const holderReady = new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 5_000;
        const poll = () => {
          if (cancelled) return;
          if (existsSync(join(signals, "holder-ready"))) { resolve(); return; }
          if (Date.now() >= deadline) { reject(new Error("Timed out waiting for holder readiness")); return; }
          timer = setTimeout(poll, 10);
        };
        poll();
      });
      try {
        await Promise.race([holderReady, early.promise]);
        expect(await Promise.race([childExit.promise, early.promise])).toEqual({ code: 0, signal: null });
      } finally {
        cancelled = true;
        clearTimeout(timer);
      }
      // The child has actually exited and its pipes are still held, so `run` has not reported yet.
      await server.close();
      expect(settled).toBe(false);
      expect(existsSync(join(signals, "released"))).toBe(false);
      expect(existsSync(join(signals, "watchdog"))).toBe(false);
      expect(existsSync(server.home)).toBe(false);
      expect(server.app.state).toBe("closed");
      // Let the grandchild go: `run` reports once the inherited pipes close.
      writeFileSync(join(signals, "release"), "");
      expect(await held).toMatchObject({ code: 0, stdout: "", stderr: "" });
      expect(existsSync(join(signals, "released"))).toBe(true);
      expect(existsSync(join(signals, "watchdog"))).toBe(false);
    } finally {
      // The holder is released even on early failure, and pipe closure confirms exit before its directory goes.
      try {
        writeFileSync(join(signals, "release"), "");
        await held?.catch(() => {});
      } finally {
        try {
          rmSync(signals, { recursive: true, force: true });
        } finally {
          await server.close();
        }
      }
    }
    expect(existsSync(signals)).toBe(false);
  }, 20_000);

  it("answers a child that exits before reading its stdin with its exit status, not a crash", async () => {
    const server = await startCliWireServer();
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    try {
      // More than a pipe buffer holds, for a child that never reads it.
      const child = await server.run(process.execPath, ["-e", "process.exit(0)"], {
        cwd: server.home, stdin: "x".repeat(1 << 20), timeout: 10_000,
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(child.code).toBe(0);
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.off("uncaughtException", uncaught);
      await server.close();
    }
  }, 20_000);

  it("leaves a child that failed to spawn to run(), and closes without waiting on it", async () => {
    const server = await startCliWireServer();
    try {
      // Not awaited first: `close()` runs while the failed spawn is still tracked.
      const failed = server.run(join(server.home, "no-such-binary"), [], { cwd: server.home });
      await expect(server.close()).resolves.toBeUndefined();
      await expect(failed).rejects.toThrow(/ENOENT/);
    } finally {
      await server.close();
    }
  }, 20_000);
});
