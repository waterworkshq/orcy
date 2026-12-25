/**
 * Task checklists (Subtasks) in the opt-in v3 Habitat snapshot, driven through
 * the served routes on disposable native SQLite.
 *
 * The default v2 export carries no checklist. The v3 export does, and the
 * served import restores every item under its remapped Task with its stored
 * order and completion. `assigneeId` names an installation-local agent, so it
 * is not portable: the export never writes it, and the import, which has no
 * actor mapping, never copies one from an artifact. An unmapped assignee is
 * cleared instead of dangling, naming an unrelated local agent, or failing the
 * whole import.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";

import { closeDb, getDb, initDb } from "../db/index.js";
import { users } from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { createAgent } from "../repositories/agent.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import { createHabitat } from "../services/habitatService.js";
import type { HabitatImportManifest } from "../services/importManifest/types.js";

const API = "/api/v1";
const V3_EXPORT = "?format=v3&mode=replacement";
/** Per source Task: stored orders are not list positions, and completion is mixed. */
const CHECKLIST = [
  {
    task: "Review pull request",
    items: [
      { title: "Read the diff", order: 0, completed: false },
      { title: "Run the tests", order: 4, completed: true },
      { title: "Request changes", order: 2, completed: false },
    ],
  },
  {
    task: "Write release notes",
    items: [
      { title: "Link the tickets", order: 0, completed: false },
      { title: "Draft the summary", order: 1, completed: true },
    ],
  },
];
const ITEM_TITLES = CHECKLIST.flatMap(({ items }) => items.map((item) => item.title));
type Item = (typeof CHECKLIST)[number]["items"][number];

let app: HttpRuntimeHandle;
let tempDir: string;
let adminId: string;
let agentId: string;
let human: Record<string, string>;
let agent: Record<string, string>;

const priorEnv = Object.fromEntries(
  ["SLACK_SIGNING_SECRET", "DISCORD_PUBLIC_KEY", "ORCY_REGISTRATION_TOKEN", "HOST"].map((key) => [
    key,
    process.env[key],
  ]),
);

/** Sends a request under `/api/v1`; a payload makes it a JSON body. */
const request = (method: "GET" | "POST" | "PATCH", url: string, headers: Record<string, string>, payload?: object) =>
  app.inject({ method, url: `${API}${url}`, headers, payload });

/** The served v3 artifact for `habitatId`, declared for replacement as returned. */
async function exportV3(habitatId: string, query = "") {
  const response = await request("GET", `/habitats/${habitatId}/export${V3_EXPORT}${query}`, human);
  expect(response.statusCode, response.body).toBe(200);
  return response.json<HabitatImportManifest>();
}

function habitatWithTasks(name: string, titles: readonly string[]): string {
  const { habitat } = createHabitat({ name, defaultColumns: true });
  const column = habitatRepo.getHabitatWithColumnsAndTasks(habitat.id)!.columns[0]!;
  for (const title of titles) {
    const mission = missionRepo.createMission({ habitatId: habitat.id, columnId: column.id, title, createdBy: adminId });
    taskRepo.createTask({ missionId: mission.id, title, createdBy: adminId });
  }
  return habitat.id;
}

function taskIdsByTitle(habitatId: string): Map<string, string> {
  return new Map(missionRepo.getMissionsByHabitatId(habitatId).missions
    .flatMap((mission) => taskRepo.getTasksByMissionId(mission.id))
    .map((task) => [task.title, task.id]));
}

/** The served agent-only checklist read for `taskId`. */
async function readChecklist(taskId: string) {
  const response = await request("GET", `/tasks/${taskId}/subtasks`, agent);
  expect(response.statusCode, response.body).toBe(200);
  return response.json<{ subtasks: object[] }>().subtasks;
}

/** What the served read owes for `taskId`: the items in stored order, nobody assigned. */
const restored = (taskId: string, items: readonly Item[]) =>
  items.toSorted((a, b) => a.order - b.order).map((item) => ({ taskId, ...item, assigneeId: null }));

/** A source Habitat whose checklist was written through the ordinary served routes. */
async function seedChecklistSource(assigneeId?: string) {
  const sourceId = habitatWithTasks("Checklist source", CHECKLIST.map(({ task }) => task));
  const taskIds = taskIdsByTitle(sourceId);
  for (const { task, items } of CHECKLIST) {
    for (const { title, order, completed } of items) {
      const url = `/tasks/${taskIds.get(task)}/subtasks`;
      const created = await request("POST", url, agent, { title, order, ...(assigneeId ? { assigneeId } : {}) });
      expect(created.statusCode, created.body).toBe(201);
      if (!completed) continue;
      const patched = await request("PATCH", `${url}/${created.json().subtask.id}`, agent, { completed: true });
      expect(patched.statusCode, patched.body).toBe(200);
    }
  }
  return sourceId;
}

/** Imports `artifact` the way `mode` is served, then reads each remapped Task's checklist back. */
async function expectChecklistRestored(artifact: HabitatImportManifest, sourceId: string, mode: "new" | "replacement") {
  if (mode === "new") artifact.mode = "new";
  const targetId = mode === "replacement" ? habitatWithTasks("Replacement target", ["Retired task"]) : undefined;
  const imported = await request("POST", targetId ? `/habitats/${targetId}/import` : "/habitats/import", human, artifact);
  expect(imported.statusCode, imported.body).toBe(201);
  expect(imported.json()).toMatchObject({
    outcome: "published",
    habitatId: targetId ?? expect.any(String),
    importedCounts: { subtasks: ITEM_TITLES.length },
  });
  const source = taskIdsByTitle(sourceId);
  const remapped = taskIdsByTitle(imported.json().habitatId);
  for (const { task, items } of CHECKLIST) {
    const taskId = remapped.get(task)!;
    expect(taskId, task).not.toBe(source.get(task));
    expect(await readChecklist(taskId), task).toMatchObject(restored(taskId, items));
  }
}

beforeEach(async () => {
  process.env.SLACK_SIGNING_SECRET ??= randomBytes(16).toString("hex");
  process.env.DISCORD_PUBLIC_KEY ??= randomBytes(32).toString("hex");
  process.env.ORCY_REGISTRATION_TOKEN ??= randomBytes(16).toString("hex");
  delete process.env.HOST;
  tempDir = mkdtempSync(join(tmpdir(), "orcy-v3-checklist-"));
  await initDb(join(tempDir, "orcy.sqlite"));
  adminId = randomUUID();
  getDb().insert(users).values({ id: adminId, username: `admin-${adminId}`, passwordHash: "x", role: "admin" }).run();
  human = { authorization: `Bearer ${jwt.sign({ sub: adminId, username: `admin-${adminId}`, role: "admin" }, getJwtSecret(), { issuer: "orcy", expiresIn: "1h" })}` };
  const created = createAgent({ name: "Checklist agent", type: "claude-code", domain: "fullstack", capabilities: [] });
  agentId = created.agent.id;
  agent = { "x-agent-api-key": created.plainApiKey };
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
}, 120_000);

afterEach(async () => {
  try {
    await app?.close();
  } finally {
    closeDb();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

describe("portable Task checklists through the served v3 Habitat export/import", () => {
  it.each(["new", "replacement"] as const)(
    "restores each item under its remapped Task with text, order and completion intact (%s import)",
    async (mode) => {
      const sourceId = await seedChecklistSource();
      const artifact = await exportV3(sourceId);
      expect(artifact.domains.subtasks!.data).toHaveLength(ITEM_TITLES.length);
      await expectChecklistRestored(artifact, sourceId, mode);
    },
  );

  it("never writes a source-local assignee into the v3 artifact", async () => {
    const artifact = await exportV3(await seedChecklistSource(agentId));
    expect(artifact.domains.subtasks!.data.map((item) => item.assigneeId)).toEqual(ITEM_TITLES.map(() => null));
    expect(JSON.stringify(artifact)).not.toContain(agentId);
  });

  it.each([
    { mode: "new", assignee: "an id unknown here" },
    { mode: "new", assignee: "a local agent" },
    { mode: "replacement", assignee: "an id unknown here" },
    { mode: "replacement", assignee: "a local agent" },
  ] as const)(
    "clears an assignee naming $assignee instead of failing or misassigning ($mode import)",
    async ({ mode, assignee }) => {
      const sourceId = await seedChecklistSource();
      const artifact = await exportV3(sourceId);
      // An artifact from another installation, or one written before this
      // rule: nothing in this import maps either id to an authorized actor.
      for (const item of artifact.domains.subtasks!.data) {
        item.assigneeId = assignee === "an id unknown here" ? randomUUID() : agentId;
      }
      await expectChecklistRestored(artifact, sourceId, mode);
    },
  );

  it("keeps the default v2 export and its import free of checklists", async () => {
    const sourceId = await seedChecklistSource(agentId);
    const legacy = await request("GET", `/habitats/${sourceId}/export`, human);
    expect(legacy.statusCode, legacy.body).toBe(200);
    expect(legacy.json()).toMatchObject({ version: 2 });
    expect(legacy.json()).not.toHaveProperty("domains");
    for (const text of [agentId, ...ITEM_TITLES]) expect(legacy.body).not.toContain(text);

    const imported = await request("POST", "/habitats/import", human, legacy.json());
    expect(imported.statusCode, imported.body).toBe(201);
    const remapped = taskIdsByTitle(imported.json().habitatId);
    for (const { task } of CHECKLIST) expect(await readChecklist(remapped.get(task)!)).toEqual([]);
  });

  it("leaves the destination checklist untouched when the v3 artifact omits it", async () => {
    const sourceId = await seedChecklistSource();
    const targetId = habitatWithTasks("Replacement target", ["Keep my checklist"]);
    const targetTaskId = taskIdsByTitle(targetId).get("Keep my checklist")!;
    const kept = await request("POST", `/tasks/${targetTaskId}/subtasks`, agent, { title: "Target item", order: 3 });
    expect(kept.statusCode, kept.body).toBe(201);

    const settingsOnly = await exportV3(sourceId, "&include=");
    expect(Object.keys(settingsOnly.domains)).toEqual(["habitatSettings"]);
    const imported = await request("POST", `/habitats/${targetId}/import`, human, settingsOnly);
    expect(imported.statusCode, imported.body).toBe(201);
    expect(await readChecklist(targetTaskId)).toMatchObject([
      { taskId: targetTaskId, title: "Target item", order: 3, completed: false, assigneeId: null },
    ]);
  });
});
