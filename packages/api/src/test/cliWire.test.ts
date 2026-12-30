/**
 * Self-tests for `helpers/cliWire.ts`: the address the server reports, the
 * environment a child runs in, and what teardown ends.
 *
 * Every child is the Node binary running an inline script, so no child can
 * re-enter this file. Each is bounded by `timeout` or ended by `close()`, and
 * the one grandchild by its own timer; every server is closed before its test
 * returns. Two cases make a directory read-only to make its removal fail,
 * which root is allowed to ignore.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { startCliWireServer, type WireChild } from "./helpers/cliWire.js";

/** A child that never ends on its own. */
const FOREVER = "setInterval(() => {}, 1_000)";
/** A child that exits at once, leaves a grandchild holding its stdio for three seconds, and says so in a file. */
const PIPES_HELD = `
  const { spawn } = require("node:child_process");
  const { writeFileSync } = require("node:fs");
  spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], { stdio: "inherit" }).unref();
  writeFileSync("exited", "");
`;
/** A directory whose removal fails for everyone but root: read-only, holding one subdirectory. */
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
      await expect(server.run(process.execPath, ["-e", FOREVER], { cwd: server.home, timeout: 200 }))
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
      // `close()` waits for the child's exit; its rejection arrives with the later `close`, so give that time to surface.
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
      expect(existsSync(server.home)).toBe(false);
      expect(unhandled).not.toHaveBeenCalled();
      await expect(running).rejects.toMatchObject({ killed: true, signal: "SIGTERM" });
    } finally {
      process.off("unhandledRejection", unhandled);
      await server.close();
    }
  }, 20_000);

  it.skipIf(process.getuid?.() === 0)("closes the app even when home cannot be removed, and reports that", async () => {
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

  it.skipIf(process.getuid?.() === 0)("reports a failed boot, not the cleanup failure behind it", async () => {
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

  it("waits for a child's exit, not for a grandchild that keeps its pipes open", async () => {
    const server = await startCliWireServer();
    try {
      const held: Promise<WireChild> = server.run(process.execPath, ["-e", PIPES_HELD], { cwd: server.home, timeout: 10_000 });
      await vi.waitFor(() => expect(existsSync(join(server.home, "exited"))).toBe(true), { timeout: 5_000 });
      let settled = false;
      held.then(() => { settled = true; }, () => { settled = true; });
      // The child has exited; `run` still waits on its `close`, which the grandchild holds.
      await server.close();
      expect(settled).toBe(false);
      expect(await held).toMatchObject({ code: 0 });
    } finally {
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
});
