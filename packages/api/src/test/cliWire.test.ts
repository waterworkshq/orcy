/**
 * Self-tests for `helpers/cliWire.ts`: the address the server reports, the
 * environment a child runs in, and what teardown ends.
 *
 * Every child is the Node binary running an inline script, so no child can
 * re-enter this file. Each is bounded by `timeout` or ended by `close()`, and
 * the one grandchild by a release file and its own watchdog. Every server is
 * closed before its test returns. Two cases make a directory read-only to make
 * its removal fail; root and Windows skip those.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { startCliWireServer, type WireChild } from "./helpers/cliWire.js";

/** A child that never ends on its own. */
const FOREVER = "setInterval(() => {}, 1_000)";
/** The grandchild's script: hold the inherited stdio until `release` exists, five seconds at most. */
const PIPE_HOLDER = `
  const { existsSync } = require("node:fs");
  const wait = () => { if (existsSync("release")) process.exit(0); setTimeout(wait, 10); };
  setTimeout(() => process.exit(0), 5000);
  wait();
`;
/** A child that exits at once and leaves a grandchild running `PIPE_HOLDER` on its stdio, then says so in a file. */
const PIPES_HELD = `
  const { spawn } = require("node:child_process");
  const { writeFileSync } = require("node:fs");
  spawn(process.execPath, ["-e", ${JSON.stringify(PIPE_HOLDER)}], { stdio: "inherit" }).unref();
  writeFileSync("exited", "");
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
    try {
      held = server.run(process.execPath, ["-e", PIPES_HELD], { cwd: signals, timeout: 10_000 });
      await vi.waitFor(() => expect(existsSync(join(signals, "exited"))).toBe(true), { timeout: 5_000, interval: 10 });
      let settled = false;
      held.then(() => { settled = true; }, () => { settled = true; });
      // The child has exited and its pipes are still held, so `run` has not reported yet.
      await server.close();
      expect(settled).toBe(false);
      // Let the grandchild go: `run` reports once the pipes close.
      writeFileSync(join(signals, "release"), "");
      expect(await held).toMatchObject({ code: 0 });
    } finally {
      // The holder is released even when an assertion failed, and waited for before its directory goes.
      writeFileSync(join(signals, "release"), "");
      await held?.catch(() => {});
      rmSync(signals, { recursive: true, force: true });
      await server.close();
    }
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
