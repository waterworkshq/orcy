/**
 * Self-tests for `helpers/cliWire.ts`: the address the server reports, the
 * environment a child runs in, and what teardown ends.
 *
 * Every child is the Node binary running an inline script, so no child can
 * re-enter this file. Each is bounded by `timeout` or ended by `close()`, and
 * every server is closed before its test returns.
 */
import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { startCliWireServer, type WireChild } from "./helpers/cliWire.js";

/** A child that never ends on its own. */
const FOREVER = "setInterval(() => {}, 1_000)";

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
      // A rejection nobody handles is reported only once the event loop turns past it.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(existsSync(server.home)).toBe(false);
      expect(unhandled).not.toHaveBeenCalled();
      await expect(running).rejects.toMatchObject({ killed: true, signal: "SIGTERM" });
    } finally {
      process.off("unhandledRejection", unhandled);
      await server.close();
    }
  }, 20_000);
});
