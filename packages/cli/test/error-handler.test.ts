import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, test } from "vitest";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/error-handler-exit.mjs", import.meta.url));

beforeAll(() => {
  execFileSync("corepack", ["pnpm", "--filter", "@orcy/cli...", "build"], { cwd: repo, stdio: "inherit" });
}, 60_000);

async function runFailure(mode: "large" | "small") {
  const child = spawn(process.execPath, [fixture, mode], { stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  const chunks: Buffer[] = [];
  child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
  // Leave the pipe unread past the 64 KiB kernel buffer before draining it.
  child.stderr.pause();
  await delay(300);
  child.stderr.resume();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("CLI failure child did not exit within 5s"));
    }, 5_000);
  });
  try {
    const [code] = (await Promise.race([closed, timeout])) as [number | null];
    return { code, stderr: Buffer.concat(chunks).toString("utf8") };
  } finally {
    clearTimeout(timer!);
  }
}

test("flushes a ~1 MiB failure to a delayed stderr pipe and exits 1", async () => {
  const result = await runFailure("large");
  expect(result.code).toBe(1);
  expect(Buffer.byteLength(result.stderr)).toBe(1024 * 1024 + 1);
  expect(result.stderr).toBe(`${"x".repeat(1024 * 1024)}\n`);
}, 10_000);

test("prints a small failure unchanged and exits 1", async () => {
  expect(await runFailure("small")).toEqual({ code: 1, stderr: "fixture boom\n" });
}, 10_000);
