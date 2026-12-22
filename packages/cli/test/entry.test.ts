import { execFileSync, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SKILL_CATEGORIES } from "@orcy/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// V8 quotes the first ten body characters in its JSON parse error, so the marker fits.
const MARKER = "BODY-MARK";

describe("built CLI entry", () => {
  let home: string;
  let server: Server;
  let apiUrl: string;
  const requests: Array<{ method: string | undefined; url: string | undefined; body: unknown }> = [];

  beforeAll(async () => {
    execFileSync("corepack", ["pnpm", "--filter", "@orcy/cli...", "build"], {
      cwd: resolve(import.meta.dirname, "../../.."),
      stdio: "inherit",
    });
    home = mkdtempSync(join(tmpdir(), "orcy-cli-entry-"));
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : undefined });
        // A write the API applied but answered with a body that is not JSON.
        if (req.url === "/api/tasks/unreadable") {
          res.writeHead(200, { "content-type": "text/html" }).end(`${MARKER}<html></html>`);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test server address");
    apiUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    if (home) rmSync(home, { recursive: true, force: true });
  });

  function run(...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [resolveEntry(), ...args], {
        cwd: home,
        env: { PATH: process.env.PATH, HOME: home, ORCY_API_URL: apiUrl, ORCY_API_KEY: "synthetic" },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (data) => { stdout += data; });
      child.stderr.on("data", (data) => { stderr += data; });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  }

  function resolveEntry() { return resolve(import.meta.dirname, "../dist/index.js"); }

  it("requires explicit human account selection for a Habitat settings write", async () => {
    requests.length = 0;
    const result = await run("habitat", "update-settings", "habitat-test", "--name", "Changed");
    expect(requests).toEqual([]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("--as <username>");
    const help = await run("habitat", "--help");
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("update-settings");
  });

  it("keeps the five Habitat read commands available through the built CLI", async () => {
    requests.length = 0;
    const cases = [
      [["list"], "/api/habitats"],
      [["find", "sprint one"], "/api/habitats?name=sprint%20one"],
      [["get-settings", "habitat-test"], "/api/habitats/habitat-test"],
      [["summary", "habitat-test"], "/api/habitats/habitat-test/summary?since=7d&maxTasks=20"],
      [["metrics", "habitat-test"], "/api/habitats/habitat-test/metrics"],
    ] as const;
    for (const [args, url] of cases) {
      const result = await run("habitat", ...args);
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ ok: true });
      expect(requests.at(-1)).toEqual({ method: "GET", url, body: undefined });
    }
    expect(requests).toHaveLength(cases.length);
    requests.length = 0;
  });

  it("handles root help, version, and unrelated command help", async () => {
    for (const [args, expected] of [
      [["--help"], "Orcy — orchestrate your AI fleet"],
      [["--version"], "1.0.0"],
      [["task", "--help"], "Usage: orcy task"],
      [["skill", "contribute", "--help"], "--category <category>"],
    ] as const) {
      const result = await run(...args);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain(expected);
    }
  });

  it("gives a subcommand its own --version while the root flag still reports the CLI version", async () => {
    requests.length = 0;
    const update = await run("task", "update", "task-1", "--description", "d", "--version", "3");
    expect(update.code, update.stderr).toBe(0);
    expect(requests.at(-1)).toEqual({
      method: "PATCH",
      url: "/api/tasks/task-1",
      body: { description: "d", version: 3 },
    });

    const trigger = await run("triage", "release-trigger", "habitat-test", "--version", "v0.24.0");
    expect(trigger.code, trigger.stderr).toBe(0);
    expect(requests.at(-1)).toEqual({
      method: "POST",
      url: "/api/triage/release-trigger",
      body: { habitatId: "habitat-test", version: "v0.24.0" },
    });

    requests.length = 0;
    const root = await run("--version");
    expect(root.code).toBe(0);
    expect(root.stdout.trim()).toBe("1.0.0");

    // Positional options bind a flag to the command it follows, so a root
    // --version after a subcommand that has none of its own still answers.
    const afterSubcommand = await run("habitat", "list", "--version");
    expect(afterSubcommand.code, afterSubcommand.stderr).toBe(0);
    expect(afterSubcommand.stdout.trim()).toBe("1.0.0");
    // The version answers before the command runs, so it calls nothing.
    expect(requests).toEqual([]);

    // The short form belongs to the root until a command defines it itself,
    // and `task update` defines only the long `--version <n>`.
    const shortAfterSubcommand = await run("task", "update", "task-1", "-V");
    expect(shortAfterSubcommand.code, shortAfterSubcommand.stderr).toBe(0);
    expect(shortAfterSubcommand.stdout.trim()).toBe("1.0.0");
    expect(requests).toEqual([]);

    // `--` ends the options, so a version flag after it is operand text.
    const operand = await run("task", "add-comment", "task-1", "--", "--version");
    expect(operand.code, operand.stderr).toBe(0);
    expect(operand.stdout).not.toContain("1.0.0");
    expect(requests).toEqual([
      { method: "POST", url: "/api/tasks/task-1/comments", body: { content: "--version" } },
    ]);

    requests.length = 0;
  });

  it("runs an unrelated command through argument handling", async () => {
    const result = await run("task", "list-in-mission", "mission-test");
    expect(result.code, result.stderr).toBe(0);
    expect(requests).toEqual([{ method: "GET", url: "/api/missions/mission-test/tasks", body: undefined }]);
    requests.length = 0;
  });

  it("sends each supported category and rejects an invalid one before a request", async () => {
    for (const category of SKILL_CATEGORIES) {
      const result = await run("skill", "contribute", "habitat-test", "--insight", "test insight", "--category", category);
      expect(result.code, result.stderr).toBe(0);
      expect(requests.at(-1)).toEqual({ method: "POST", url: "/api/habitats/habitat-test/skill/contribute", body: { insight: "test insight", skillCategory: category } });
    }
    expect(requests).toHaveLength(SKILL_CATEGORIES.length);
    const omitted = await run("skill", "contribute", "habitat-test", "--insight", "test insight");
    expect(omitted.code, omitted.stderr).toBe(0);
    expect(requests.at(-1)).toEqual({ method: "POST", url: "/api/habitats/habitat-test/skill/contribute", body: { insight: "test insight" } });
    const result = await run("skill", "contribute", "habitat-test", "--insight", "test insight", "--category", "unsupported-category");
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("unsupported-category");
    expect(requests).toHaveLength(SKILL_CATEGORIES.length + 1);
  });

  it("reports an uncertain write when a task update succeeds with a body that is not JSON", async () => {
    requests.length = 0;
    const update = (taskId: string) => run("task", "update", taskId, "--title", "renamed");
    const unreadable = await update("unreadable");
    expect(unreadable.code).toBe(1);
    expect(unreadable.stdout).toBe("");
    expect(unreadable.stderr).toBe(
      "The Orcy API response body could not be read.\nThe write outcome is uncertain. Check Orcy for the result before retrying.\n",
    );

    const healthy = await update("task-1");
    expect(healthy.code, healthy.stderr).toBe(0);
    expect(JSON.parse(healthy.stdout)).toEqual({ ok: true });
    // Each command sent its PATCH once, and both carried the same payload.
    expect(requests).toEqual([
      { method: "PATCH", url: "/api/tasks/unreadable", body: { title: "renamed" } },
      { method: "PATCH", url: "/api/tasks/task-1", body: { title: "renamed" } },
    ]);
    requests.length = 0;
  });
});
