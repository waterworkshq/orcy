/**
 * CLI Task creation crosses the production HTTP/auth chain through the served
 * publication route (#237).
 *
 * `orcy task create-in-mission` had stayed on the retired
 * `POST /missions/:missionId/tasks`, so every call 404'd for a valid agent. The
 * served route is `POST /missions/:missionId/task-publications`, which answers
 * 202 while a committed Task is still settling and answers 200 both for a
 * replayed Task and for a replayed refusal. Each case runs the full CLI entry as
 * a child process against the REAL assembled API on a TCP socket (no mocks) and
 * then reads the persisted rows.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { taskCreationAttempts, tasks } from "../db/schema/index.js";
import * as agentRepo from "../repositories/agent.js";
import * as columnRepo from "../repositories/column.js";
import * as enrollmentRepo from "../repositories/pluginEnrollment.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import * as pluginManager from "../plugins/pluginManager.js";
import { runDispatchWorkerPass } from "../services/creationDispatchWorker.js";
import { registerCreationDispatchAdapters } from "../services/taskCreationDispatchAdapters.js";

const CLI_ROOT = join(import.meta.dirname, "..", "..", "..", "cli");
const CLI_GUIDE = join(import.meta.dirname, "..", "..", "..", "installer", "skills", "orcy-cli-usage", "SKILL.md");
const MISSING_MISSION = "00000000-0000-4000-8000-000000000000";

let app: HttpRuntimeHandle;
let baseUrl: string;
let home: string;
let pluginDir: string;
let apiKey: string;
let missionId: string;
let mappedMissionId: string;
let reusedKeyMissionId: string;
let archivedMissionId: string;
let validationMissionId: string;
let vetoMissionId: string;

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

/** Runs one `orcy` invocation; `key` omitted means no credential, `url` omitted means the live API. */
function cli(args: string[], options: { key?: string; url?: string } = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", join(CLI_ROOT, "src", "index.ts"), ...args], {
      cwd: CLI_ROOT,
      // Disposable home: the CLI reads fallback credentials from $HOME/.orcy/.env.
      env: {
        PATH: process.env.PATH,
        HOME: home,
        ORCY_API_URL: options.url ?? baseUrl,
        ...(options.key ? { ORCY_API_KEY: options.key } : {}),
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

type Answer = "pass" | "drop" | "corrupt";

/**
 * Relays requests to the live API. `answerFor` runs when the API answers each
 * request (counted from 1) and decides what the caller gets back: the answer,
 * nothing (a lost response), or a 200 whose body is not JSON.
 */
async function relayRequests(answerFor: (request: number) => Answer): Promise<{
  url: string;
  requests: () => number;
  close: () => Promise<void>;
}> {
  let requests = 0;
  const server = net.createServer((client) => {
    client.on("error", () => {});
    const request = ++requests;
    const upstream = net.connect(Number(new URL(baseUrl).port), "127.0.0.1");
    upstream.on("error", () => client.destroy());
    client.pipe(upstream);
    client.on("close", () => upstream.destroy());
    let answer: Answer | undefined;
    upstream.on("data", (chunk) => {
      answer ??= answerFor(request);
      if (answer === "pass") {
        client.write(chunk);
        return;
      }
      upstream.destroy();
      if (answer === "drop") client.destroy();
      else client.end("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 8\r\nConnection: close\r\n\r\nnot json");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    requests: () => requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** What the served route answers the same agent for one publication. */
async function publish(mission: string, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}/api/missions/${mission}/task-publications`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-agent-api-key": apiKey },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const tasksOf = (mission: string) => getDb().select().from(tasks).where(eq(tasks.missionId, mission)).all();
const statesForKey = (key: string) =>
  getDb()
    .select({ state: taskCreationAttempts.state })
    .from(taskCreationAttempts)
    .where(eq(taskCreationAttempts.attemptKey, key))
    .all()
    .map((attempt) => attempt.state);

function mission(habitatId: string, columnId: string, title: string): string {
  return missionRepo.createMission({ habitatId, columnId, title, createdBy: "cli-wire" }).id;
}

beforeAll(async () => {
  await initTestDb();
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
  const port = await freePort();
  await app.listen({ port, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${port}`;
  home = mkdtempSync(join(tmpdir(), "orcy-cli-publication-"));

  apiKey = agentRepo.createAgent({
    name: "task-publication-cli",
    type: "claude-code",
    domain: "fullstack",
    capabilities: [],
  }).plainApiKey;
  const habitatId = habitatRepo.createHabitat({ name: "cli publications" }).id;
  const columnId = columnRepo.createColumn({ habitatId, name: "todo" }).id;
  missionId = mission(habitatId, columnId, "resumed mission");
  mappedMissionId = mission(habitatId, columnId, "mapped options mission");
  reusedKeyMissionId = mission(habitatId, columnId, "reused key mission");
  archivedMissionId = mission(habitatId, columnId, "archived mission");
  missionRepo.updateMission(archivedMissionId, { isArchived: true });
  // The schema accepts a done Mission; the kernel's validation refuses it.
  validationMissionId = mission(habitatId, columnId, "inactive mission");
  missionRepo.updateMission(validationMissionId, { status: "done" });

  // A pre-`taskCreated` interceptor enrolled only in the second habitat vetoes
  // every publication there through the real governance path.
  const vetoHabitatId = habitatRepo.createHabitat({ name: "vetoing habitat" }).id;
  vetoMissionId = mission(vetoHabitatId, columnRepo.createColumn({ habitatId: vetoHabitatId, name: "todo" }).id, "vetoed mission");
  pluginDir = mkdtempSync(join(tmpdir(), "orcy-cli-publication-plugin-"));
  writeFileSync(
    join(pluginDir, "cli-veto-plugin.mjs"),
    `export default {
      manifest: {
        id: "cli-veto-plugin", version: "1.0.0", description: "vetoes Task creation in its enrolled habitat",
        contributions: [
          { kind: "lifecycleInterceptor", scope: "habitat", interceptorId: "veto-on-create", phase: "pre", event: "taskCreated", priority: 1, requires: [] },
        ],
      },
      interceptors: { "veto-on-create": () => ({ allow: false, reason: "cli test veto" }) },
    };`,
  );
  pluginManager.setPluginDirectory(pluginDir);
  await pluginManager.loadPlugins();
  enrollmentRepo.create({
    habitatId: vetoHabitatId,
    pluginId: "cli-veto-plugin",
    contributionId: "veto-on-create",
    contributionKind: "lifecycleInterceptor",
    enrolledBy: "test",
    enabled: 1,
  });
  pluginManager.invalidateEnrollmentCache(vetoHabitatId);
});

afterAll(async () => {
  await app?.close();
  await closeDb();
  for (const dir of [home, pluginDir]) if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("orcy task create-in-mission through the served publication route", () => {
  it("creates one persisted Task with the mapped options, and a new one per invocation", async () => {
    const args = [
      "task", "create-in-mission", mappedMissionId, "Add login endpoint",
      "--description", "POST /api/login",
      "--priority", "high",
      "--domain", "backend",
      "--capabilities", "typescript, postgresql",
      "--estimated-minutes", "120",
    ];

    const first = await cli(args, { key: apiKey });
    expect(first.code, first.stderr).toBe(0);
    const created = JSON.parse(first.stdout);
    expect(created).toMatchObject({
      outcome: "created",
      recovering: true,
      recoveringState: "published_pending_observation",
    });
    expect(typeof created.taskId).toBe("string");
    expect(typeof created.attemptId).toBe("string");
    expect(tasksOf(mappedMissionId)).toEqual([
      expect.objectContaining({
        id: created.taskId,
        title: "Add login endpoint",
        description: "POST /api/login",
        priority: "high",
        requiredDomain: "backend",
        requiredCapabilities: ["typescript", "postgresql"],
        estimatedMinutes: 120,
      }),
    ]);

    // The key reported for the settling Task resumes it: same Task, no duplicate.
    const key = /--attempt-key (\S+)/.exec(first.stderr)?.[1] ?? "";
    expect(key).toMatch(/^[\da-f-]{36}$/);
    expect(statesForKey(key)).toEqual(["published_pending_observation"]);
    const resumed = await cli([...args, "--attempt-key", key], { key: apiKey });
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout)).toEqual(created);
    expect(tasksOf(mappedMissionId)).toHaveLength(1);

    // An invocation without a key is its own publication.
    const next = await cli(args, { key: apiKey });
    expect(next.code, next.stderr).toBe(0);
    expect(JSON.parse(next.stdout).taskId).not.toBe(created.taskId);
    expect(tasksOf(mappedMissionId)).toHaveLength(2);
  }, 60_000);

  it("resumes one input under --attempt-key and reports the settled Task once observed", async () => {
    const key = "resume-settling-input";
    const args = ["task", "create-in-mission", missionId, "Resume this input", "--attempt-key", key];

    const first = await cli(args, { key: apiKey });
    expect(first.code, first.stderr).toBe(0);
    const recovering = JSON.parse(first.stdout);
    expect(recovering).toMatchObject({ outcome: "created", recovering: true });

    // Same key while the Task is still settling: the committed publication is
    // returned again, not published a second time.
    const second = await cli(args, { key: apiKey });
    expect(second.code, second.stderr).toBe(0);
    expect(JSON.parse(second.stdout)).toEqual(recovering);

    // The creation dispatch worker owns the settling state; one real pass
    // observes the Task and settles the attempt.
    registerCreationDispatchAdapters();
    await runDispatchWorkerPass();
    expect(statesForKey(key)).toEqual(["created"]);

    const settled = await cli(args, { key: apiKey });
    expect(settled.code, settled.stderr).toBe(0);
    expect(settled.stderr).toBe("");
    expect(JSON.parse(settled.stdout)).toMatchObject({ outcome: "replayed", taskId: recovering.taskId });
    expect(JSON.parse(settled.stdout)).toEqual(
      (await publish(missionId, { attemptKey: key, title: "Resume this input" })).body,
    );

    // A copy of the key with stray padding still names the same attempt.
    const padded = await cli(
      ["task", "create-in-mission", missionId, "Resume this input", "--attempt-key", ` ${key} `],
      { key: apiKey },
    );
    expect(padded.code, padded.stderr).toBe(0);
    expect(JSON.parse(padded.stdout)).toMatchObject({ outcome: "replayed", taskId: recovering.taskId });
    expect(tasksOf(missionId).filter((task) => task.title === "Resume this input")).toHaveLength(1);
  }, 60_000);

  it("reports a veto, and its replay, as refusals that created no Task", async () => {
    const args = ["task", "create-in-mission", vetoMissionId, "Will be vetoed", "--attempt-key", "vetoed-input"];

    const vetoed = await cli(args, { key: apiKey });
    expect(vetoed.code).toBe(1);
    expect(vetoed.stdout).toBe("");
    expect(vetoed.stderr).toContain('"outcome":"vetoed"');
    expect(vetoed.stderr).toContain("cli test veto");
    expect(vetoed.stderr).toContain("omit --attempt-key");
    expect(vetoed.stderr).not.toContain("Permission denied.");
    expect(tasksOf(vetoMissionId)).toEqual([]);

    // The replay arrives as HTTP 200: only the missing Task marks it a refusal.
    const replay = await publish(vetoMissionId, { attemptKey: "vetoed-input", title: "Will be vetoed" });
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ outcome: "replayed", veto: { reason: "cli test veto" } });
    expect(replay.body.taskId).toBeUndefined();

    const replayed = await cli(args, { key: apiKey });
    expect(replayed.code).toBe(1);
    expect(replayed.stdout).toBe("");
    expect(replayed.stderr).toContain('"outcome":"replayed"');
    expect(replayed.stderr).toContain("cli test veto");
    expect(tasksOf(vetoMissionId)).toEqual([]);
  }, 60_000);

  it("reports a validation refusal and its replay", async () => {
    const args = [
      "task", "create-in-mission", validationMissionId, "Inactive mission", "--attempt-key", "inactive-input",
    ];

    for (const result of [await cli(args, { key: apiKey }), await cli(args, { key: apiKey })]) {
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("mission_inactive");
    }
    expect(tasksOf(validationMissionId)).toEqual([]);
  }, 60_000);

  it("points at the reported problem the API rejected, and still names the key", async () => {
    const rejected = await cli(
      ["task", "create-in-mission", missionId, "Invalid priority", "--priority", "urgent"],
      { key: apiKey },
    );
    expect(rejected.code).toBe(1);
    expect(rejected.stdout).toBe("");
    expect(rejected.stderr).toContain(
      "The API rejected this request as invalid; correct the reported problem before rerunning.",
    );
    expect(rejected.stderr).toContain("VALIDATION_ERROR");
    expect(rejected.stderr).toMatch(/--attempt-key [\da-f-]{36}\./);
    expect(tasksOf(missionId).filter((task) => task.title === "Invalid priority")).toEqual([]);
  }, 60_000);

  it("refuses a key that already holds different input", async () => {
    const original = [
      "task", "create-in-mission", reusedKeyMissionId, "Original title", "--attempt-key", "reused-key",
    ];
    expect((await cli(original, { key: apiKey })).code).toBe(0);

    const changed = await cli(
      ["task", "create-in-mission", reusedKeyMissionId, "Corrected title", "--attempt-key", "reused-key"],
      { key: apiKey },
    );
    expect(changed.code).toBe(1);
    expect(changed.stdout).toBe("");
    expect(changed.stderr).toContain('"outcome":"rejected_fingerprint"');
    expect(changed.stderr).toContain("omit --attempt-key");
    expect(tasksOf(reusedKeyMissionId).map((task) => task.title)).toEqual(["Original title"]);
  }, 60_000);

  it("validates the publication input before any request", async () => {
    // Nothing listens here, so a request would surface as a connection failure.
    const unreachable = `http://127.0.0.1:${await freePort()}`;
    const target = ["task", "create-in-mission", missionId, "Validated before the request"];

    const refusals: Array<[string[], string]> = [
      [["--attempt-key", ""], "--attempt-key must not be blank"],
      [["--attempt-key", "  "], "--attempt-key must not be blank"],
      [["--estimated-minutes", "abc"], "--estimated-minutes must be a positive whole number"],
      [["--estimated-minutes", ""], "--estimated-minutes must be a positive whole number"],
    ];
    for (const [flags, message] of refusals) {
      const result = await cli([...target, ...flags], { key: apiKey, url: unreachable });
      expect(result.code, result.stderr).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(message);
      expect(result.stderr).not.toContain("Cannot connect");
    }

    // Control: the same command does reach the network once the input is valid.
    const control = await cli(target, { key: apiKey, url: unreachable });
    expect(control.code).toBe(1);
    expect(control.stderr).toContain("Cannot connect to the Orcy API");
  }, 60_000);

  it("names the key that resumes a publication whose answer was lost, without a second Task", async () => {
    // Every request below reaches the API; every answer is dropped on the way back.
    const lost = await relayRequests(() => "drop");
    const args = ["task", "create-in-mission", missionId, "Lost answer"];
    const failed = await cli(args, { key: apiKey, url: lost.url });
    await lost.close();
    expect(failed.code).toBe(1);
    expect(failed.stdout).toBe("");
    expect(failed.stderr).toContain("Cannot connect to the Orcy API");

    // The publication committed unseen, and the caller's own retries under the
    // same key published nothing more.
    const committed = tasksOf(missionId).filter((task) => task.title === "Lost answer");
    expect(lost.requests()).toBeGreaterThan(0);
    expect(committed).toHaveLength(1);
    const key = /--attempt-key ([\da-f-]{36}) to resume/.exec(failed.stderr)?.[1] ?? "";
    expect(key).not.toBe("");

    const resumed = await cli([...args, "--attempt-key", key], { key: apiKey });
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({ outcome: "created", taskId: committed[0].id });
    expect(tasksOf(missionId).filter((task) => task.title === "Lost answer")).toHaveLength(1);
  }, 60_000);

  // The shared client reports only its last attempt. A 4xx answer therefore
  // cannot show that nothing was published by an earlier one.
  it("keeps the key when a retry is refused after an earlier attempt published", async () => {
    const revoked = agentRepo.createAgent({
      name: "revoked-mid-request",
      type: "claude-code",
      domain: "fullstack",
      capabilities: [],
    });
    // The first request is published and its answer is lost; the credential is
    // revoked before the retry, which the API then answers 401.
    const relay = await relayRequests((request) => {
      if (request !== 1) return "pass";
      agentRepo.deleteAgent(revoked.agent.id);
      return "drop";
    });
    const args = ["task", "create-in-mission", missionId, "Refused retry"];
    const failed = await cli(args, { key: revoked.plainApiKey, url: relay.url });
    await relay.close();
    expect(failed.code).toBe(1);
    expect(failed.stdout).toBe("");
    expect(relay.requests()).toBeGreaterThan(1);
    expect(failed.stderr).toContain("Authentication failed. Check that ORCY_API_KEY is set correctly.");
    const key = /--attempt-key ([\da-f-]{36})\./.exec(failed.stderr)?.[1] ?? "";
    expect(key).not.toBe("");
    const published = tasksOf(missionId).filter((task) => task.title === "Refused retry");
    expect(published).toHaveLength(1);

    const resumed = await cli([...args, "--attempt-key", key], { key: apiKey });
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({ outcome: "created", taskId: published[0].id });
    expect(tasksOf(missionId).filter((task) => task.title === "Refused retry")).toHaveLength(1);
  }, 60_000);

  it("keeps the key when a published request's answer cannot be read", async () => {
    const relay = await relayRequests(() => "corrupt");
    const args = ["task", "create-in-mission", missionId, "Unreadable answer"];
    const failed = await cli(args, { key: apiKey, url: relay.url });
    await relay.close();
    expect(failed.code).toBe(1);
    expect(failed.stdout).toBe("");
    expect(failed.stderr).toContain("is not valid JSON");
    const key = /--attempt-key ([\da-f-]{36}) to resume/.exec(failed.stderr)?.[1] ?? "";
    expect(key).not.toBe("");
    const published = tasksOf(missionId).filter((task) => task.title === "Unreadable answer");
    expect(published).toHaveLength(1);

    const resumed = await cli([...args, "--attempt-key", key], { key: apiKey });
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({ outcome: "created", taskId: published[0].id });
    expect(tasksOf(missionId).filter((task) => task.title === "Unreadable answer")).toHaveLength(1);
  }, 60_000);

  // Control: none of these reaches publication handling. Each keeps its shared
  // CLI message, so an access refusal (also a 403) is never read as a veto.
  it("keeps the ordinary authentication, not-found and access errors", async () => {
    const authentication = "Authentication failed. Check that ORCY_API_KEY is set correctly.";
    const create = (mission: string, title: string, key?: string) =>
      cli(["task", "create-in-mission", mission, title], { key });

    const anonymous = await create(missionId, "No credential");
    expect(anonymous.code).toBe(1);
    expect(anonymous.stderr).toContain(authentication);
    const forged = await create(missionId, "Forged credential", "synthetic-invalid-key");
    expect(forged.code).toBe(1);
    expect(forged.stderr).toContain(authentication);
    const missing = await create(MISSING_MISSION, "Missing mission", apiKey);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toContain("Resource not found. Check the IDs you provided.");
    // An access refusal is also a 403; it is not a governance veto.
    const archived = await create(archivedMissionId, "Archived mission", apiKey);
    expect(archived.code).toBe(1);
    expect(archived.stdout).toBe("");
    expect(archived.stderr).toContain("Permission denied.");
    // The usual message stays, and so does the key to resend under. A refusal
    // the API answered is not reported as an unknown outcome.
    for (const result of [anonymous, forged, missing, archived]) {
      expect(result.stderr).not.toContain("Task publication");
      expect(result.stderr).not.toContain("outcome was known");
      expect(result.stderr).toMatch(/without creating a second Task, rerun the same command with --attempt-key [\da-f-]{36}\./);
    }
    expect(tasksOf(archivedMissionId)).toEqual([]);
  }, 60_000);

  it("documents exactly the flags the command serves", async () => {
    const help = await cli(["task", "create-in-mission", "--help"]);
    expect(help.code, help.stderr).toBe(0);
    const served = new Set(
      [...help.stdout.matchAll(/^\s+(?:-[a-z], )?(--[a-z-]+) /gm)].map((match) => match[1]),
    );
    served.delete("--help");
    const section = readFileSync(CLI_GUIDE, "utf8").split("### Create Task")[1].split("\n### ")[0];
    expect(new Set(section.match(/--[a-z-]+/g))).toEqual(served);
  }, 30_000);
});
