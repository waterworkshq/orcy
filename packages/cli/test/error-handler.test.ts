import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/error-handler-exit.mjs", import.meta.url));
const cliEntry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const bigBody = "x".repeat(1024 * 1024);
let server: Server;
let apiUrl = "";

beforeAll(async () => {
  execFileSync("corepack", ["pnpm", "--filter", "@orcy/cli...", "build"], { cwd: repo, stdio: "inherit" });
  server = createServer((_req, res) => { res.writeHead(400, { "content-type": "text/plain" }); res.end(bigBody); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server address");
  apiUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterAll(() => { server.close(); });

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

async function runCliFailure(args: string[], wedged = false) {
  const child = spawn(process.execPath, [cliEntry, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ORCY_API_URL: apiUrl, ORCY_API_KEY: "synthetic" },
  });
  const closed = once(child, "close");
  const out: Buffer[] = []; const err: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  child.stderr.pause();
  await delay(300);
  if (!wedged) child.stderr.resume();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("CLI child did not exit within 5s")); }, 5_000); });
  try {
    const [code] = (await Promise.race([closed, timeout])) as [number | null];
    return { code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") };
  } finally {
    clearTimeout(timer!);
    if (wedged) child.stderr.resume();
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

test("pulse list flushes a ~1 MiB failure to a delayed stderr pipe and exits 1", async () => {
  const result = await runCliFailure(["pulse", "list", "mission-test"]);
  const expected = `Failed to list signals: API 400: ${bigBody}\n`;
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(Buffer.byteLength(result.stderr)).toBe(Buffer.byteLength(expected));
  expect(result.stderr).toBe(expected);
}, 10_000);

test("skill get flushes a ~1 MiB failure to a delayed stderr pipe and exits 1", async () => {
  const result = await runCliFailure(["skill", "get", "habitat-test"]);
  const expected = `Failed to get skill: API 400: ${bigBody}\n`;
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(Buffer.byteLength(result.stderr)).toBe(Buffer.byteLength(expected));
  expect(result.stderr).toBe(expected);
}, 10_000);

test("habitat list flushes a ~1 MiB wrapper failure to a delayed stderr pipe and exits 1", async () => {
  const result = await runCliFailure(["habitat", "list"]);
  const expected = `Client error: ${bigBody}\n`;
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(Buffer.byteLength(result.stderr)).toBe(Buffer.byteLength(expected));
  expect(result.stderr).toBe(expected);
}, 10_000);

test("pulse list exits 1 when the stderr reader never reads", async () => {
  const result = await runCliFailure(["pulse", "list", "mission-test"], true);
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
}, 10_000);
