/**
 * CLI Task updates cross the production HTTP/auth chain through the served
 * `PATCH /tasks/:id` route.
 *
 * `orcy task update` used truthiness checks when building the PATCH body, so
 * an explicitly empty `--description ''` or `--capabilities ''` produced `{}`
 * and the stored values survived a "successful" clear. The served schema and
 * repository already accept an empty description and an empty capabilities
 * array. Each case below runs the built CLI entry as a child process against
 * the REAL assembled API on a TCP socket (no mocks), then reads the persisted
 * row: a clear form empties the stored field and advances the version once,
 * an omitted option leaves the stored value alone, and a nonempty
 * comma-separated replacement still arrives as a list.
 */
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { tasks } from "../db/schema/index.js";
import * as agentRepo from "../repositories/agent.js";
import * as columnRepo from "../repositories/column.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/taskCrud.js";

const repoRoot = join(import.meta.dirname, "../../../..");
const CLI_ENTRY = join(repoRoot, "packages/cli/dist/index.js");
const CLI_GUIDE = join(
  repoRoot,
  "packages/installer/skills/orcy-cli-usage/SKILL.md",
);

let app: HttpRuntimeHandle;
let baseUrl: string;
let home: string;
let apiKey: string;
let missionId: string;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

type Run = { code: number | null; stdout: string; stderr: string };

/** Runs one `orcy` invocation through the built CLI entry against the live API. */
function cli(args: string[]): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd: repoRoot,
      // Disposable home: the CLI reads fallback credentials from $HOME/.orcy/.env.
      env: {
        PATH: process.env.PATH,
        HOME: home,
        ORCY_API_URL: baseUrl,
        ORCY_API_KEY: apiKey,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => {
      stdout += data;
    });
    child.stderr.on("data", (data) => {
      stderr += data;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Seeds one pending Task with the given stored description and capabilities. */
function seedTask(title: string, description: string, requiredCapabilities: string[]) {
  return taskRepo.createTask({
    missionId,
    title,
    description,
    requiredCapabilities,
    createdBy: "cli-update-wire",
  });
}

const storedTask = (id: string) =>
  getDb().select().from(tasks).where(eq(tasks.id, id)).get();

beforeAll(async () => {
  // The wire cases drive the built entry, so build it from the current source
  // first (the CLI suite's entry test does the same on a fresh checkout).
  await promisify(execFile)("corepack", ["pnpm", "--filter", "@orcy/cli", "build"], {
    cwd: repoRoot,
  });

  await initTestDb();
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  const port = await freePort();
  await app.listen({ port, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${port}`;
  home = mkdtempSync(join(tmpdir(), "orcy-cli-task-update-"));

  apiKey = agentRepo.createAgent({
    name: "task-update-cli",
    type: "claude-code",
    domain: "fullstack",
    capabilities: [],
  }).plainApiKey;
  const habitatId = habitatRepo.createHabitat({ name: "cli task updates" }).id;
  const columnId = columnRepo.createColumn({ habitatId, name: "todo" }).id;
  missionId = missionRepo.createMission({
    habitatId,
    columnId,
    title: "update mission",
    createdBy: "cli-update-wire",
  }).id;
}, 180_000);

afterAll(async () => {
  await app?.close();
  await closeDb();
  if (home) rmSync(home, { recursive: true, force: true });
});

describe("orcy task update through the served PATCH route", () => {
  it("persists an explicit description clear and advances the version once", async () => {
    const seeded = seedTask("Clear description", "clear me", ["typescript"]);

    const result = await cli(["task", "update", seeded.id, "--description", ""]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).task).toMatchObject({ description: "" });

    const stored = storedTask(seeded.id);
    expect(stored?.description).toBe("");
    expect(stored?.requiredCapabilities).toEqual(["typescript"]);
    expect(stored?.version).toBe(seeded.version + 1);
  }, 60_000);

  it("persists an explicit capabilities clear and advances the version once", async () => {
    const seeded = seedTask("Clear capabilities", "keep me", ["typescript", "postgresql"]);

    const result = await cli(["task", "update", seeded.id, "--capabilities", ""]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).task).toMatchObject({ requiredCapabilities: [] });

    const stored = storedTask(seeded.id);
    expect(stored?.requiredCapabilities).toEqual([]);
    expect(stored?.description).toBe("keep me");
    expect(stored?.version).toBe(seeded.version + 1);
  }, 60_000);

  it("leaves the stored values alone when their options are omitted", async () => {
    const seeded = seedTask("Omit the clear options", "keep me", ["typescript"]);

    const result = await cli(["task", "update", seeded.id, "--title", "Renamed task"]);
    expect(result.code, result.stderr).toBe(0);

    const stored = storedTask(seeded.id);
    expect(stored?.title).toBe("Renamed task");
    expect(stored?.description).toBe("keep me");
    expect(stored?.requiredCapabilities).toEqual(["typescript"]);
    // The version advances exactly once, for the title change — the omitted
    // options contribute no field of their own to the update.
    expect(stored?.version).toBe(seeded.version + 1);
  }, 60_000);

  it("persists a nonempty replacement and comma-separated capabilities as a list", async () => {
    const seeded = seedTask("Replace values", "old description", ["typescript"]);

    const result = await cli([
      "task",
      "update",
      seeded.id,
      "--description",
      "New description",
      "--capabilities",
      "backend, postgresql",
    ]);
    expect(result.code, result.stderr).toBe(0);

    const stored = storedTask(seeded.id);
    expect(stored?.description).toBe("New description");
    expect(stored?.requiredCapabilities).toEqual(["backend", "postgresql"]);
    expect(stored?.version).toBe(seeded.version + 1);
  }, 60_000);

  it("documents exactly the flags the update command serves", async () => {
    const help = await cli(["task", "update", "--help"]);
    expect(help.code, help.stderr).toBe(0);
    const served = new Set(
      [...help.stdout.matchAll(/^\s+(?:-[a-z], )?(--[a-z-]+) /gm)].map((match) => match[1]),
    );
    served.delete("--help");
    const section = readFileSync(CLI_GUIDE, "utf8").split("### Update Task")[1].split("\n### ")[0];
    expect(new Set(section.match(/--[a-z-]+/g))).toEqual(served);
  }, 60_000);
});
