/**
 * Task update null contract — real stdio MCP -> real API -> real database.
 *
 * Pins the Task-field half of #1097: invalid nulls and no-change requests fail
 * before any request (no row/version movement, no task_events/task.updated or
 * subtask event), explicit null clears forward as null, and positive controls
 * mutate and emit exactly once.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/taskCrud.js";
import * as subtaskRepo from "../repositories/subtask.js";
import * as agentRepo from "../repositories/agent.js";
import { tasks, taskSubtasks, taskEvents } from "../db/schema/index.js";
import * as pluginManager from "../plugins/pluginManager.js";
import { sseBroadcaster } from "../sse/broadcaster.js";

const MCP_ENTRY = join(import.meta.dirname, "..", "..", "..", "mcp", "src", "index.ts");
const STAMP = "2020-01-01T00:00:00.000Z";
const publishSpy = vi.spyOn(sseBroadcaster, "publish");
type PubTuple = [string, { type?: string; data?: any }];
const pubsSince = (n: number): PubTuple[] => publishSpy.mock.calls.slice(n) as unknown as PubTuple[];
const sseTotal = (): number => publishSpy.mock.calls.length;

let app: HttpRuntimeHandle;
let baseUrl: string;
let child: ChildProcess;
let childExit: Promise<void>;
let habitatId: string;
let columnId: string;
let agentId: string;
let agentKey: string;

let rpcId = 0;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
let buffer = "";
function callTool(name: string, args: Record<string, unknown>): Promise<any> {
  const id = ++rpcId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
  });
}
function toolText(result: any): string {
  return (result.content as Array<{ type: string; text: string }>)[0]!.text;
}
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

let seq = 0;
function makeTask(label: string, input: Partial<Parameters<typeof taskRepo.createTask>[0]> = {}) {
  const mission = missionRepo.createMission({
    habitatId,
    columnId,
    title: `mission-${label}-${++seq}`,
    createdBy: "wire-seed",
  });
  const owner = taskRepo.createTask({ missionId: mission.id, title: `task-${label}-${seq}`, createdBy: "wire-seed", ...input }).id;
  const kid = subtaskRepo.createSubtask({ taskId: owner, title: `child-${label}` }).id;
  getDb().update(taskSubtasks).set({ updatedAt: STAMP }).where(eq(taskSubtasks.id, kid)).run();
  getDb().update(tasks).set({ updatedAt: STAMP }).where(eq(tasks.id, owner)).run();
  return { owner, kid };
}
const taskRow = (id: string) => JSON.parse(JSON.stringify(getDb().select().from(tasks).where(eq(tasks.id, id)).get()!));
const childRow = (id: string) => JSON.parse(JSON.stringify(getDb().select().from(taskSubtasks).where(eq(taskSubtasks.id, id)).get() ?? null));
const eventsFor = (id: string) => getDb().select().from(taskEvents).where(eq(taskEvents.taskId, id)).all();
const update = (taskId: string, fields: Record<string, unknown>) =>
  callTool("orcy_habitat_task", { action: "update", taskId, ...fields });

async function refused(
  label: string,
  fields: Record<string, unknown> | ((seeded: { owner: string; kid: string }) => Record<string, unknown>),
  ...fragments: string[]
) {
  const seeded = makeTask(label);
  const resolution = typeof fields === "function" ? fields(seeded) : fields;
  const beforeTask = taskRow(seeded.owner);
  const beforeChild = childRow(seeded.kid);
  const beforeEvents = eventsFor(seeded.owner).length;
  const beforePubs = sseTotal();
  const result = await update(seeded.owner, resolution);
  expect(result.isError, `${label}: ${toolText(result)}`).toBe(true);
  for (const fragment of fragments) expect(toolText(result), `${label}`).toContain(fragment);
  expect(taskRow(seeded.owner), `${label}: task row`).toEqual(beforeTask);
  expect(childRow(seeded.kid), `${label}: child row`).toEqual(beforeChild);
  expect(eventsFor(seeded.owner).length, `${label}: task_events`).toBe(beforeEvents);
  expect(pubsSince(beforePubs), `${label}: events`).toEqual([]);
  return result;
}

async function claimAndStart(owner: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/tasks/${owner}/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-API-Key": agentKey },
    body: "{}",
  });
  expect(res.status).toBe(200);
  const token = ((await res.json()) as { task: { executionToken: string } }).task.executionToken;
  return token;
}

beforeAll(async () => {
  await initTestDb();
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes(pluginManager.getPluginRouteCatalog());
  await app.finalize();
  const port = await freePort();
  await app.listen({ port, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${port}`;
  habitatId = habitatRepo.createHabitat({ name: "wire-null-habitat" }).id;
  columnId = columnRepo.createColumn({ habitatId, name: "Todo", order: 0, requiresClaim: false }).id;
  const agent = agentRepo.createAgent({ name: "wire-null-agent", type: "claude-code", domain: "fullstack", capabilities: [] });
  agentId = agent.agent.id;
  agentKey = agent.plainApiKey;

  child = spawn(process.execPath, ["--import", "tsx", MCP_ENTRY], {
    env: { ...process.env, ORCY_API_URL: baseUrl, ORCY_AGENT_ID: agentId, ORCY_API_KEY: agentKey },
    stdio: ["pipe", "pipe", "pipe"],
  });
  childExit = new Promise((resolve) => child.on("exit", () => resolve()));
  child.stderr?.on("data", (c: Buffer) => {
    const text = c.toString();
    if (text.trim()) console.warn("[mcp stderr]:", text.trim());
  });
  child.stdout!.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf-8");
    let idx: number;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg?.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    }
  });
  const initId = ++rpcId;
  const init = await new Promise<any>((resolve, reject) => {
    pending.set(initId, { resolve, reject });
    child.stdin!.write(JSON.stringify({
      jsonrpc: "2.0", id: initId, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "task-update-null-wire", version: "1.0.0" } },
    }) + "\n");
  });
  expect(init?.serverInfo?.name).toBe("orcy-mcp-server");
  child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
}, 120_000);

afterAll(async () => {
  publishSpy.mockRestore();
  child.kill("SIGTERM");
  await childExit;
  await app.close();
  closeDb();
});

describe("task update null contract — real wire no-mutation controls", () => {
  it.each([
    { field: "title", accepted: "a string" },
    { field: "description", accepted: "a string" },
    { field: "priority", accepted: "one of low, medium, high, critical" },
    { field: "requiredCapabilities", accepted: "an array of strings (use [] to clear)" },
    { field: "version", accepted: "an integer" },
    { field: "result", accepted: "a string" },
  ])("$field: null is refused before any request, no row/version/event", async ({ field, accepted }) => {
    const result = await refused(`invalid-${field}`, { [field]: null }, `${field} must be ${accepted}`, "Nothing was updated");
    expect(toolText(result)).not.toContain("Cannot read properties of null");
  });

  it.each([
    { field: "version", value: 1.5, accepted: "an integer" },
    { field: "estimatedMinutes", value: 0, accepted: "a positive integer or null (null clears it)" },
    { field: "estimatedMinutes", value: -5, accepted: "a positive integer or null (null clears it)" },
    { field: "estimatedMinutes", value: 1.5, accepted: "a positive integer or null (null clears it)" },
  ])("$field: $value beside a Subtask operation is refused before any request, child and task untouched", async ({ field, value, accepted }) => {
    await refused(
      `invalid-numeric-${field}-${value}`,
      ({ kid }) => ({ subtaskId: kid, subtaskTitle: "Renamed", [field]: value }),
      `${field} must be ${accepted}`,
      "Nothing was updated",
    );
  });

  it.each([
    ["all absent", () => ({})],
    ["version alone", () => ({ version: 5 })],
    ["bare subtaskId", ({ kid }: { kid: string }) => ({ subtaskId: kid })],
    ["version with bare subtaskId", ({ kid }: { kid: string }) => ({ subtaskId: kid, version: 5 })],
    ["null status", () => ({ status: null })],
    ["null completion", () => ({ subtaskCompleted: null })],
    ["false delete flag", () => ({ deleteSubtask: false })],
    ["null status with null subtaskId", () => ({ status: null, subtaskId: null })],
    ["execution token alone", () => ({ executionToken: "token" })],
    ["all omitted/null fields", () => ({
      status: null, executionToken: null, reviewNote: null, failureReason: null,
      artifacts: null, subtaskId: null, subtaskCompleted: null,
    })],
  ] as const)("refuses %s with Nothing was updated, no row/version/event", async (label, fields) => {
    await refused(`no-change-${label}`, fields as any, "Nothing was updated", "Task metadata", "subtaskId");
  });

  it("refuses status combined with a metadata value or null clear before any request", async () => {
    for (const [label, fields] of [
      ["null clear", { requiredDomain: null }],
      ["metadata", { title: "Combined" }],
      ["version", { version: 5 }],
      ["bare subtaskId", (kid: string) => ({ subtaskId: kid })],
    ] as const) {
      const seeded = makeTask(`status-combo-${label}`);
      const resolved = typeof fields === "function" ? fields(seeded.kid) : fields;
      const before = taskRow(seeded.owner);
      const eventsBefore = eventsFor(seeded.owner).length;
      const pubsBefore = sseTotal();
      const result = await update(seeded.owner, { status: "done", ...resolved });
      expect(result.isError, label).toBe(true);
      expect(toolText(result), label).toContain("Cannot combine status with Task metadata, version, or Subtask fields");
      expect(taskRow(seeded.owner)).toEqual(before);
      expect(eventsFor(seeded.owner).length).toBe(eventsBefore);
      expect(pubsSince(pubsBefore)).toEqual([]);
    }
  });

  it("succeeds with an explicit clear when requiredCapabilities [] is paired with a null or omitted subtaskId", async () => {
    for (const subtaskId of [null, undefined, "  "]) {
      const { owner } = makeTask(`caps-clear-${String(subtaskId)}`);
      const before = taskRow(owner);
      const eventsBefore = eventsFor(owner).length;
      const pubsBefore = sseTotal();
      const result = await update(owner, { subtaskId, requiredCapabilities: [] });
      expect(result.isError, toolText(result)).toBeFalsy();
      expect(taskRow(owner)).toMatchObject({ requiredCapabilities: [], version: before.version + 1 });
      expect(eventsFor(owner).length).toBe(eventsBefore + 1);
      const pubs = pubsSince(pubsBefore);
      expect(pubs).toHaveLength(1);
      expect(pubs[0]![1]).toMatchObject({ type: "task.updated", data: { id: owner } });
    }
  });
});

describe("task update null contract — real wire positive controls", () => {
  it.each([
    { field: "title", value: "Renamed" },
    { field: "description", value: "New description" },
    { field: "priority", value: "high" },
    { field: "requiredDomain", value: "backend" },
    { field: "requiredCapabilities", value: ["typescript"] },
    { field: "estimatedMinutes", value: 45 },
  ])("$field: a real value mutates the row/version and emits exactly one task.updated", async ({ field, value }) => {
    const { owner, kid } = makeTask(`real-${field}`);
    const before = taskRow(owner);
    const childBefore = childRow(kid);
    const eventsBefore = eventsFor(owner).length;
    const pubsBefore = sseTotal();
    const result = await update(owner, { [field]: value });
    expect(result.isError, toolText(result)).toBeFalsy();
    expect(taskRow(owner)).toMatchObject({ [field]: value, version: before.version + 1 });
    expect(childRow(kid)).toEqual(childBefore);
    const events = eventsFor(owner);
    expect(events.length).toBe(eventsBefore + 1);
    expect(events[events.length - 1]!.action).toBe("updated");
    const pubs = pubsSince(pubsBefore);
    expect(pubs).toHaveLength(1);
    expect(pubs[0]![1]).toMatchObject({ type: "task.updated", data: { id: owner } });
  });

  it.each([
    { field: "requiredDomain", seeded: "backend" },
    { field: "estimatedMinutes", seeded: 30 },
  ])("$field: null explicitly clears the stored value and counts as one change", async ({ field, seeded }) => {
    const { owner } = makeTask(`clear-${field}`, { [field]: seeded } as any);
    const before = taskRow(owner);
    expect(before[field]).toBe(seeded);
    const eventsBefore = eventsFor(owner).length;
    const pubsBefore = sseTotal();
    const result = await update(owner, { [field]: null });
    expect(result.isError, toolText(result)).toBeFalsy();
    expect(taskRow(owner)).toMatchObject({ [field]: null, version: before.version + 1 });
    expect(eventsFor(owner).length).toBe(eventsBefore + 1);
    const pubs = pubsSince(pubsBefore);
    expect(pubs).toHaveLength(1);
    expect(pubs[0]![1]).toMatchObject({ type: "task.updated", data: { id: owner } });
  });

  it("version alone is refused, while version with metadata forwards and locks", async () => {
    await refused("version-lock-alone", { version: 1 }, "Nothing was updated");
    const { owner } = makeTask("version-lock");
    const before = taskRow(owner);
    const pubsBefore = sseTotal();
    const result = await update(owner, { title: "Locked", version: before.version });
    expect(result.isError, toolText(result)).toBeFalsy();
    expect(taskRow(owner)).toMatchObject({ title: "Locked", version: before.version + 1 });
    expect(pubsSince(pubsBefore)).toHaveLength(1);
  });

  it("status, executionToken and result real values reach lifecycle endpoints and emit", async () => {
    const { owner } = makeTask("status-result");
    const token = await claimAndStart(owner);
    const eventsBefore = eventsFor(owner).length;
    const pubsBefore = sseTotal();
    const started = await update(owner, { status: "in_progress", executionToken: token });
    expect(started.isError, toolText(started)).toBeFalsy();
    expect(taskRow(owner).status).toBe("in_progress");
    expect(eventsFor(owner).length).toBe(eventsBefore + 1);
    const startPubs = pubsSince(pubsBefore);
    expect(startPubs.some(([, event]) => event.type === "task.updated" && event.data?.id === owner)).toBe(true);

    const pubsBeforeSubmit = sseTotal();
    const eventsBeforeSubmit = eventsFor(owner).length;
    const submitted = await update(owner, { status: "submitted", result: "Work done", executionToken: token });
    expect(submitted.isError, toolText(submitted)).toBeFalsy();
    expect(taskRow(owner)).toMatchObject({ status: "submitted", result: "Work done" });
    expect(eventsFor(owner).length).toBe(eventsBeforeSubmit + 1);
    expect(pubsSince(pubsBeforeSubmit).some(([, event]) => event.type === "task.updated" && event.data?.id === owner)).toBe(true);
  });

  it("failureReason real value with status failed reaches the fail endpoint and emits", async () => {
    const { owner } = makeTask("fail-reason");
    const token = await claimAndStart(owner);
    const started = await update(owner, { status: "in_progress", executionToken: token });
    expect(started.isError, toolText(started)).toBeFalsy();
    const eventsBefore = eventsFor(owner).length;
    const pubsBefore = sseTotal();
    const failed = await update(owner, { status: "failed", failureReason: "Blocked by outage", executionToken: token });
    expect(failed.isError, toolText(failed)).toBeFalsy();
    expect(taskRow(owner).status).toBe("failed");
    expect(eventsFor(owner).length).toBe(eventsBefore + 1);
    expect(pubsSince(pubsBefore).some(([, event]) => event.type === "task.updated" && event.data?.id === owner)).toBe(true);
  });

  it("subtaskCompleted real value mutates the child and emits one subtask.updated without touching the Task version", async () => {
    const { owner, kid } = makeTask("subtask-real");
    const before = taskRow(owner);
    const eventsBefore = eventsFor(owner).length;
    const pubsBefore = sseTotal();
    const result = await update(owner, { subtaskId: kid, subtaskCompleted: true });
    expect(result.isError, toolText(result)).toBeFalsy();
    expect(childRow(kid)).toMatchObject({ completed: true });
    expect(taskRow(owner).version).toBe(before.version);
    expect(eventsFor(owner).length).toBe(eventsBefore);
    const pubs = pubsSince(pubsBefore);
    expect(pubs).toHaveLength(1);
    expect(pubs[0]![1]).toMatchObject({ type: "subtask.updated", data: { taskId: owner, subtask: { id: kid, completed: true } } });
  });

  it("status with only omitted/null fields is a plain transition, not a combination refusal", async () => {
    const { owner } = makeTask("status-null-omitted");
    const token = await claimAndStart(owner);
    const result = await update(owner, {
      status: "in_progress",
      executionToken: token,
      reviewNote: null,
      failureReason: null,
      artifacts: null,
      subtaskId: null,
      subtaskCompleted: null,
    });
    expect(result.isError, toolText(result)).toBeFalsy();
    expect(taskRow(owner).status).toBe("in_progress");
  });

  it("a Subtask operation with all Task fields omitted/null sends no empty Task PATCH", async () => {
    const { owner, kid } = makeTask("subtask-only");
    const before = taskRow(owner);
    const pubsBefore = sseTotal();
    const result = await update(owner, {
      subtaskId: kid,
      subtaskCompleted: true,
      status: null,
      executionToken: null,
      reviewNote: null,
      failureReason: null,
      artifacts: null,
      version: 9,
    });
    expect(result.isError, toolText(result)).toBeFalsy();
    expect(childRow(kid)).toMatchObject({ completed: true });
    expect(taskRow(owner).version).toBe(before.version);
    expect(pubsSince(pubsBefore).map(([, event]) => event.type)).toEqual(["subtask.updated"]);
  });
});
