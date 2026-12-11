/**
 * Regression and control tests for GitHub issue #239 — preserve all Task
 * comments in portable Habitat exports (both served v2 HTTP export and internal
 * v3 manifest exporter) and round-trip into a fresh Habitat.
 *
 * Uses the real production HTTP assembly (`createHttpApplication` + `finalize`)
 * backed by a disposable native SQLite file (`initDb`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";

import { closeDb, getDb, initDb } from "../db/index.js";
import { missionComments, missions, taskComments, tasks, users } from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { BOARD_REQUEST_COLLECTION_CAP } from "../middleware/requestCollectionCap.js";
import * as commentRepo from "../repositories/comment.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as templateRepo from "../repositories/template.js";
import { createHabitat, type HabitatExportData } from "../services/habitatService.js";
import { exportHabitatManifest } from "../services/habitatManifestExporter.js";

let app: HttpRuntimeHandle;
let tempDir: string;
let adminId: string;
let authHeader: { authorization: string };

const priorEnv = Object.fromEntries(
  ["SLACK_SIGNING_SECRET", "DISCORD_PUBLIC_KEY", "ORCY_REGISTRATION_TOKEN", "HOST"].map((k) => [
    k,
    process.env[k],
  ]),
);

function seedTaskWithComments(
  habitatName: string,
  commentRows: Array<{
    id?: string;
    parentId?: string | null;
    content: string;
    createdAt: string;
    authorType?: "human" | "agent";
    authorId?: string;
  }>,
): { habitatId: string; missionId: string; taskId: string } {
  const { habitat } = createHabitat({ name: habitatName, defaultColumns: true });
  const col = habitatRepo.getHabitatWithColumnsAndTasks(habitat.id)!.columns[0]!;
  const mission = missionRepo.createMission({
    habitatId: habitat.id,
    columnId: col.id,
    title: `${habitatName} Mission`,
    createdBy: adminId,
  });
  const task = taskRepo.createTask({
    missionId: mission.id,
    title: `${habitatName} Task`,
    createdBy: adminId,
  });

  const db = getDb();
  const rows = commentRows.map((c) => ({
    id: c.id ?? randomUUID(),
    taskId: task.id,
    parentId: c.parentId ?? null,
    authorType: c.authorType ?? ("human" as const),
    authorId: c.authorId ?? adminId,
    content: c.content,
    createdAt: c.createdAt,
    updatedAt: c.createdAt,
  }));
  db.transaction((tx) => {
    for (let i = 0; i < rows.length; i += 200) {
      tx.insert(taskComments).values(rows.slice(i, i + 200)).run();
    }
  });

  return { habitatId: habitat.id, missionId: mission.id, taskId: task.id };
}

function buildSequentialComments(count: number, prefix = "Comment"): Array<{
  id: string;
  content: string;
  createdAt: string;
  authorType: "human" | "agent";
  authorId: string;
}> {
  const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  return Array.from({ length: count }, (_, idx) => {
    const num = idx + 1;
    const ts = new Date(baseMs + idx * 1000).toISOString();
    return {
      id: randomUUID(),
      content: `${prefix} #${String(num).padStart(4, "0")}`,
      createdAt: ts,
      authorType: num % 2 === 0 ? ("agent" as const) : ("human" as const),
      authorId: num % 2 === 0 ? "agent-export-test" : adminId,
    };
  });
}

beforeEach(async () => {
  process.env.SLACK_SIGNING_SECRET ??= randomBytes(16).toString("hex");
  process.env.DISCORD_PUBLIC_KEY ??= randomBytes(32).toString("hex");
  process.env.ORCY_REGISTRATION_TOKEN ??= randomBytes(16).toString("hex");
  delete process.env.HOST;

  tempDir = mkdtempSync(join(tmpdir(), "orcy-export-comments-"));
  await initDb(join(tempDir, "orcy.sqlite"));

  adminId = randomUUID();
  getDb()
    .insert(users)
    .values({ id: adminId, username: `admin-${adminId}`, passwordHash: "x", role: "admin" })
    .run();

  const token = jwt.sign(
    { sub: adminId, username: `admin-${adminId}`, role: "admin" },
    getJwtSecret(),
    { issuer: "orcy", expiresIn: "1h" },
  );
  authHeader = { authorization: `Bearer ${token}` };

  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
}, 120_000);

afterEach(async () => {
  try {
    await app?.close();
  } finally {
    closeDb();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

describe("portable Habitat export comment completeness (#239)", () => {
  it("preserves all 1,001 Task comments (oldest and newest) on served v2 export and fresh-Habitat import", async () => {
    const seeded = buildSequentialComments(1001);
    const { habitatId } = seedTaskWithComments("RoundTrip 1001", seeded);

    const exportRes = await app.inject({
      method: "GET",
      url: `/api/v1/habitats/${habitatId}/export`,
      headers: authHeader,
    });
    expect(exportRes.statusCode).toBe(200);

    const exported = exportRes.json() as {
      version: number;
      habitat: {
        comments: Array<{
          taskTitle: string;
          parentTaskTitle: string | null;
          content: string;
          authorType: string;
          authorId: string;
        }>;
      };
    };
    expect(exported.version).toBe(2);
    expect(exported.habitat.comments).toHaveLength(1001);
    expect(exported.habitat.comments[0]!.content).toBe("Comment #1001");
    expect(exported.habitat.comments[1000]!.content).toBe("Comment #0001");

    const exportedContents = new Set(exported.habitat.comments.map((c) => c.content));
    for (const row of seeded) {
      expect(exportedContents.has(row.content)).toBe(true);
    }

    const importRes = await app.inject({
      method: "POST",
      url: "/api/v1/habitats/import",
      headers: authHeader,
      payload: exported,
    });
    expect(importRes.statusCode).toBe(201);

    const importBody = importRes.json() as {
      outcome: string;
      habitatId: string;
      importedCounts: { comments: number };
    };
    expect(importBody.outcome).toBe("published");
    expect(importBody.habitatId).not.toBe(habitatId);
    expect(importBody.importedCounts.comments).toBe(1001);

    const newMissions = missionRepo.getMissionsByHabitatId(importBody.habitatId).missions;
    expect(newMissions).toHaveLength(1);
    const storedComments = getDb()
      .select()
      .from(missionComments)
      .where(eq(missionComments.missionId, newMissions[0]!.id))
      .all();
    expect(storedComments).toHaveLength(1001);

    const storedByContent = new Map(storedComments.map((c) => [c.content, c]));
    expect(storedByContent.get("Comment #0001")).toMatchObject({
      authorType: "human",
      authorId: `imported:${adminId}`,
    });
    expect(storedByContent.get("Comment #1001")).toMatchObject({
      authorType: "human",
      authorId: `imported:${adminId}`,
    });
    expect(storedByContent.get("Comment #0500")).toMatchObject({
      authorType: "agent",
      authorId: "imported:agent-export-test",
    });
  });

  it("retains every comment at the old 1,000-comment boundary on export and fresh-Habitat import", async () => {
    const seeded = buildSequentialComments(1000, "Boundary");
    const { habitatId } = seedTaskWithComments("Boundary 1000", seeded);

    const exportRes = await app.inject({
      method: "GET",
      url: `/api/v1/habitats/${habitatId}/export`,
      headers: authHeader,
    });
    expect(exportRes.statusCode).toBe(200);
    const exported = exportRes.json();
    expect(exported.habitat.comments).toHaveLength(1000);
    expect(exported.habitat.comments[0].content).toBe("Boundary #1000");
    expect(exported.habitat.comments[999].content).toBe("Boundary #0001");

    const importRes = await app.inject({
      method: "POST",
      url: "/api/v1/habitats/import",
      headers: authHeader,
      payload: exported,
    });
    expect(importRes.statusCode).toBe(201);
    expect(importRes.json().importedCounts.comments).toBe(1000);

    const newMissions = missionRepo.getMissionsByHabitatId(importRes.json().habitatId).missions;
    const storedComments = getDb()
      .select()
      .from(missionComments)
      .where(eq(missionComments.missionId, newMissions[0]!.id))
      .all();
    expect(storedComments).toHaveLength(1000);
  });

  it("bounds Task and comment reads on served v2 exports and skips omitted sections", async () => {
    const { habitatId } = seedTaskWithComments("Selection", buildSequentialComments(2));
    const column = habitatRepo.getHabitatWithColumnsAndTasks(habitatId)!.columns[0]!;
    const another = missionRepo.createMission({
      habitatId, columnId: column.id, title: "Another Mission", createdBy: adminId,
    });
    const task = taskRepo.createTask({ missionId: another.id, title: "Another Task", createdBy: adminId });
    commentRepo.createComment({
      taskId: task.id, content: "Another comment", authorType: "human", authorId: adminId,
    });

    const url = `/api/v1/habitats/${habitatId}/export`;
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);

    const sqlite = (getDb() as unknown as { $client: import("better-sqlite3").Database }).$client;
    const prepare = vi.spyOn(sqlite, "prepare");
    try {
      const read = async (include: string) => {
        prepare.mockClear();
        const response = await app.inject({
          method: "GET",
          url: url + include,
          headers: authHeader,
        });
        expect(response.statusCode).toBe(200);
        const queries = prepare.mock.calls.map(([sql]) => sql);
        return {
          habitat: response.json().habitat,
          taskReads: queries.filter((sql) => sql.includes('from "tasks"')).length,
          commentReads: queries.filter((sql) => sql.includes('from "task_comments"')).length,
        };
      };

      const full = await read("");
      const columns = await read("?include=columns");
      const noComments = await read("?include=columns,missions,templates");
      const commentsOnly = await read("?include=comments");

      expect(full.habitat.comments.map(({ taskTitle, content }: { taskTitle: string; content: string }) =>
        [taskTitle, content],
      )).toEqual([
        ["Selection Task", "Comment #0002"],
        ["Selection Task", "Comment #0001"],
        ["Another Task", "Another comment"],
      ]);
      expect(columns.habitat).toEqual({
        ...full.habitat, missions: [], comments: [], templates: [], webhooks: [],
      });
      expect(noComments.habitat).toEqual({ ...full.habitat, comments: [] });
      expect(commentsOnly.habitat).toEqual({
        ...full.habitat, columns: [], missions: [], templates: [], webhooks: [],
      });
      expect([columns.taskReads, columns.commentReads, noComments.commentReads]).toEqual([0, 0, 0]);
      expect(full.taskReads).toBe(1);
      expect(full.commentReads).toBe(1);
      expect(commentsOnly.commentReads).toBe(1);
    } finally {
      prepare.mockRestore();
    }
  });

  it("splits served v2 Task and comment reads within the SQLite bind budget", async () => {
    const { habitat } = createHabitat({ name: "Export batch boundaries", defaultColumns: true });
    const column = habitatRepo.getHabitatWithColumnsAndTasks(habitat.id)!.columns[0]!;
    const createdAt = "2026-01-01T00:00:00.000Z";
    const missionRows = Array.from({ length: 501 }, (_, i) => ({
      // Put the prefixed alias in a different batch from the unprefixed Mission.
      id: i === 500 ? "miss-batch-0" : `batch-${i}`,
      habitatId: habitat.id,
      columnId: column.id,
      title: `Mission ${i}`,
      displayOrder: i,
      createdBy: adminId,
    }));
    const taskRows = missionRows.map((mission, i) => ({
      id: `task-batch-${i}`,
      missionId: mission.id,
      title: `Task ${i}`,
      order: i,
      createdBy: adminId,
    }));
    getDb().transaction((tx) => {
      for (let i = 0; i < missionRows.length; i += 50) {
        const taskBatch = taskRows.slice(i, i + 50);
        tx.insert(missions).values(missionRows.slice(i, i + 50)).run();
        tx.insert(tasks).values(taskBatch).run();
        tx.insert(taskComments).values(taskBatch.map((task) => ({
          id: `comment-${task.id}`,
          taskId: task.id,
          content: `Comment for ${task.title}`,
          authorType: "human" as const,
          authorId: adminId,
          createdAt,
          updatedAt: createdAt,
        }))).run();
      }
    });

    const sqlite = (getDb() as unknown as { $client: import("better-sqlite3").Database }).$client;
    const prepare = vi.spyOn(sqlite, "prepare");
    try {
      const response = await app.inject({
        method: "GET",
        url: `/api/v1/habitats/${habitat.id}/export?include=missions,comments`,
        headers: authHeader,
      });
      expect(response.statusCode).toBe(200);
      const bindCounts = (table: string) => prepare.mock.calls
        .filter(([sql]) => sql.includes(`from "${table}"`))
        .map(([sql]) => [...sql.matchAll(/\?/g)].length);
      expect.soft(bindCounts("tasks")).toEqual([500, 500, 1]);
      expect.soft(bindCounts("task_comments")).toEqual([500, 1]);

      const { habitat: exported } = response.json<HabitatExportData>();
      const missionTaskTitles = taskRows.map((task) => [task.title]);
      missionTaskTitles[0]!.push(taskRows[500]!.title);
      expect(exported.missions.map((mission) => mission.tasks.map((task) => task.title)))
        .toEqual(missionTaskTitles);
      expect(exported.comments.map(({ taskTitle, content }) => [taskTitle, content]))
        .toEqual(missionTaskTitles.flat().map((title) => [title, `Comment for ${title}`]));
    } finally {
      prepare.mockRestore();
    }
  });

  it("keeps omitted-comments section exclusion on a 1,001-comment Habitat", async () => {
    const seeded = buildSequentialComments(1001, "Excluded");
    const { habitatId } = seedTaskWithComments("Exclude Comments", seeded);
    templateRepo.createTemplate({
      habitatId,
      name: "Kept Template",
      titlePattern: "Task",
      createdBy: adminId,
    });

    const exportRes = await app.inject({
      method: "GET",
      url: `/api/v1/habitats/${habitatId}/export?include=columns,missions,templates`,
      headers: authHeader,
    });
    expect(exportRes.statusCode).toBe(200);
    const body = exportRes.json();
    expect(body.habitat.columns.length).toBeGreaterThan(0);
    expect(body.habitat.missions).toHaveLength(1);
    expect(body.habitat.missions[0].tasks).toHaveLength(1);
    expect(body.habitat.templates).toHaveLength(1);
    expect(body.habitat.comments).toEqual([]);
    expect(body.habitat.webhooks).toEqual([]);
  });

  it("orders comments deterministically newest-first including tied timestamps without disturbing paginated Task readers", async () => {
    const { habitatId, taskId } = seedTaskWithComments("Ordering Control", [
      { content: "oldest", createdAt: "2026-01-01T00:00:00.000Z" },
      { content: "tied-first", createdAt: "2026-01-02T00:00:00.000Z" },
      { content: "tied-second", createdAt: "2026-01-02T00:00:00.000Z" },
      { content: "tied-third", createdAt: "2026-01-02T00:00:00.000Z" },
      { content: "newest", createdAt: "2026-01-03T00:00:00.000Z" },
    ]);

    const exportRes = await app.inject({
      method: "GET",
      url: `/api/v1/habitats/${habitatId}/export`,
      headers: authHeader,
    });
    expect(exportRes.statusCode).toBe(200);
    expect(
      (exportRes.json().habitat.comments as Array<{ content: string }>).map((c) => c.content),
    ).toEqual(["newest", "tied-third", "tied-second", "tied-first", "oldest"]);

    // Discriminating control: paginated comment reader still honors explicit page bounds.
    const paged = commentRepo.getCommentsByTaskId(taskId, 2, 0);
    expect(paged.comments).toHaveLength(2);
    expect(paged.total).toBe(5);
  });

  it("surfaces explicit refusal when an import payload exceeds supported collection size rather than truncating", async () => {
    const oversizedComments = Array.from(
      { length: BOARD_REQUEST_COLLECTION_CAP + 1 },
      () => ({}),
    );

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/habitats/import",
      headers: authHeader,
      payload: {
        version: 2,
        exportedAt: "2026-01-01T00:00:00.000Z",
        habitat: {
          name: "Oversized",
          description: "",
          columns: [{ name: "Todo", order: 0, isTerminal: false }],
          missions: [
            {
              title: "M",
              columnName: "Todo",
              tasks: [{ title: "T", priority: "medium", createdBy: "a" }],
            },
          ],
          comments: oversizedComments,
          templates: [],
          webhooks: [],
        },
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("VALIDATION_ERROR");
  });

  it("preserves all 1,001 comments including reply links in the internal v3 exporter and round-trips to a fresh Habitat", async () => {
    const seeded = buildSequentialComments(1001, "V3Comment");
    // Make the newest comment (#1001) a reply to the oldest comment (#0001) so
    // the topological insertion + full coverage boundary are both exercised.
    const rowsWithReply = seeded.map((row, idx) =>
      idx === 1000 ? { ...row, parentId: seeded[0]!.id } : row,
    );
    const { habitatId } = seedTaskWithComments("V3 RoundTrip 1001", rowsWithReply);

    const manifest = exportHabitatManifest(habitatId);
    expect(manifest).not.toBeNull();
    if (!manifest) return;

    const exportedComments = manifest.domains.comments!.data;
    expect(exportedComments).toHaveLength(1001);
    expect(exportedComments[0]!.content).toBe("V3Comment #1001");
    expect(exportedComments[0]!.parentCommentSourceId).toBe(seeded[0]!.id);
    expect(exportedComments[1000]!.content).toBe("V3Comment #0001");

    const importRes = await app.inject({
      method: "POST",
      url: "/api/v1/habitats/import",
      headers: authHeader,
      payload: manifest,
    });
    expect(importRes.statusCode).toBe(201);
    const importBody = importRes.json() as {
      outcome: string;
      habitatId: string;
      importedCounts: { comments: number };
    };
    expect(importBody.outcome).toBe("published");
    expect(importBody.importedCounts.comments).toBe(1001);

    const newMissions = missionRepo.getMissionsByHabitatId(importBody.habitatId).missions;
    const importedTask = taskRepo.getTasksByMissionId(newMissions[0]!.id)[0]!;
    const storedComments = getDb()
      .select()
      .from(taskComments)
      .where(eq(taskComments.taskId, importedTask.id))
      .all();
    expect(storedComments).toHaveLength(1001);

    const oldest = storedComments.find((c) => c.content === "V3Comment #0001");
    const newestReply = storedComments.find((c) => c.content === "V3Comment #1001");
    expect(oldest).toBeDefined();
    expect(newestReply).toBeDefined();
    expect(newestReply!.parentId).toBe(oldest!.id);
  });
});
