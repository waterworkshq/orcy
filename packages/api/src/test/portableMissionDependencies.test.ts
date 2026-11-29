import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { closeDb, getDb, initDb } from "../db/index.js";
import { missions, users } from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import { createHabitat } from "../services/habitatService.js";

let app: HttpRuntimeHandle;
let tempDir: string;
let token: string;
const priorEnv = Object.fromEntries(["SLACK_SIGNING_SECRET", "DISCORD_PUBLIC_KEY", "ORCY_REGISTRATION_TOKEN", "HOST"].map(k => [k, process.env[k]]));

beforeAll(async () => {
  process.env.SLACK_SIGNING_SECRET ??= randomBytes(16).toString("hex");
  process.env.DISCORD_PUBLIC_KEY ??= randomBytes(32).toString("hex");
  process.env.ORCY_REGISTRATION_TOKEN ??= randomBytes(16).toString("hex");
  delete process.env.HOST;
  tempDir = mkdtempSync(join(tmpdir(), "orcy-portable-deps-"));
  await initDb(join(tempDir, "orcy.sqlite"));
  const id = randomUUID();
  getDb().insert(users).values({ id, username: `user-${id}`, passwordHash: "x", role: "admin" }).run();
  token = jwt.sign({ sub: id, username: `user-${id}`, role: "admin" }, getJwtSecret(), { issuer: "orcy", expiresIn: "1h" });
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
}, 120_000);

afterAll(async () => {
  await app?.close();
  closeDb();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

async function request(method: "GET" | "POST" | "DELETE", path: string, payload?: object) {
  return app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${token}` }, payload });
}

function seed(name: string) {
  const { habitat, columns } = createHabitat({ name, defaultColumns: true });
  const mission = (title: string) => missionRepo.createMission({ habitatId: habitat.id, columnId: columns[0].id, title, createdBy: "test" });
  return { habitat, mission };
}

describe("portable Mission dependency graph", () => {
  it("exports beyond SQLite's variable limit while preserving an edge across batches", async () => {
    const { habitat, mission } = seed("Large source");
    const dependent = mission("Large dependent");
    const prerequisite = mission("Large prerequisite");
    expect((await request("POST", `/missions/${dependent.id}/dependencies`, { dependsOnMissionId: prerequisite.id })).statusCode).toBe(200);
    const rows = [dependent, ...Array.from({ length: 32765 }, (_, i) => ({ ...dependent, id: `synthetic-${i}`, title: `Synthetic ${i}` })), prerequisite];
    const list = vi.spyOn(missionRepo, "getMissionsByHabitatId").mockReturnValue({ missions: rows, total: rows.length });
    const tasks = vi.spyOn(taskRepo, "getTasksByMissionId").mockReturnValue([]);
    try {
      const response = await request("GET", `/habitats/${habitat.id}/export`);
      expect(response.statusCode, response.body.slice(0, 1000)).toBe(200);
      const exported = response.json().habitat.missions;
      expect(exported).toHaveLength(32767);
      expect(exported[0].dependsOn).toEqual(["Large prerequisite"]);
      expect(exported[32766].blocks).toEqual(["Large dependent"]);
    } finally {
      list.mockRestore();
      tasks.mockRestore();
    }
  }, 30_000);

  it("round trips a served edge with direction and blocking semantics", async () => {
    const { habitat, mission } = seed("Source");
    const dependent = mission("Dependent");
    const prerequisite = mission("Prerequisite");
    expect((await request("POST", `/missions/${dependent.id}/dependencies`, { dependsOnMissionId: prerequisite.id })).statusCode).toBe(200);
    const exported = await request("GET", `/habitats/${habitat.id}/export`);
    expect(exported.statusCode).toBe(200);
    const snapshot = exported.json();
    expect(snapshot.version).toBe(2);
    expect(snapshot.habitat.missions.find((m: any) => m.title === "Dependent").dependsOn).toEqual(["Prerequisite"]);
    expect(snapshot.habitat.missions.find((m: any) => m.title === "Prerequisite").blocks).toEqual(["Dependent"]);
    const imported = await request("POST", "/habitats/import", snapshot);
    expect(imported.statusCode, imported.body).toBe(201);
    const importedMissions = missionRepo.getMissionsByHabitatId(imported.json().habitatId).missions;
    const newDependent = importedMissions.find(m => m.title === "Dependent")!;
    const newPrerequisite = importedMissions.find(m => m.title === "Prerequisite")!;
    const graph = await request("GET", `/missions/${newDependent.id}/dependency-graph`);
    expect(graph.statusCode).toBe(200);
    expect(graph.json().edges).toEqual([{ from: newDependent.id, to: newPrerequisite.id }]);
    const blocked = await request("GET", `/missions/${newDependent.id}/blocked-status`);
    expect(blocked.statusCode).toBe(200);
    expect(blocked.json().canComplete).toBe(false);
  });

  it("does not resurrect removed mirrored edges or export external endpoints", async () => {
    const { habitat, mission } = seed("Boundary");
    const dependent = mission("Local dependent");
    const prerequisite = mission("Local prerequisite");
    const outside = seed("Outside").mission("Outside secret");
    expect((await request("POST", `/missions/${dependent.id}/dependencies`, { dependsOnMissionId: prerequisite.id })).statusCode).toBe(200);
    getDb().update(missions).set({ dependsOn: [prerequisite.id] }).where(eq(missions.id, dependent.id)).run();
    getDb().update(missions).set({ blocks: [dependent.id] }).where(eq(missions.id, prerequisite.id)).run();
    expect((await request("DELETE", `/missions/${dependent.id}/dependencies/${prerequisite.id}`)).statusCode).toBe(200);
    expect((await request("POST", `/missions/${dependent.id}/dependencies`, { dependsOnMissionId: outside.id })).statusCode).toBe(200);
    expect((await request("POST", `/missions/${outside.id}/dependencies`, { dependsOnMissionId: prerequisite.id })).statusCode).toBe(200);
    const response = await request("GET", `/habitats/${habitat.id}/export`);
    expect(response.statusCode).toBe(200);
    for (const m of response.json().habitat.missions) {
      expect(m.dependsOn).toEqual([]);
      expect(m.blocks).toEqual([]);
    }
    expect(response.body).not.toContain("Outside secret");
    const imported = await request("POST", "/habitats/import", response.json());
    expect(imported.statusCode, imported.body).toBe(201);
    const importedMissions = missionRepo.getMissionsByHabitatId(imported.json().habitatId).missions;
    expect(missionRepo.getMissionDependencyEdges(importedMissions.map(m => m.id))).toEqual([]);
  });

  it("retains the import rejection for referenced ambiguous titles", async () => {
    const { habitat, mission } = seed("Ambiguous");
    const dependent = mission("Dependent");
    const duplicate = mission("Duplicate");
    mission("Duplicate");
    expect((await request("POST", `/missions/${dependent.id}/dependencies`, { dependsOnMissionId: duplicate.id })).statusCode).toBe(200);
    const exported = await request("GET", `/habitats/${habitat.id}/export`);
    const imported = await request("POST", "/habitats/import", exported.json());
    expect(imported.statusCode).toBe(400);
    expect(imported.json().code).toBe("AMBIGUOUS_LEGACY_TITLE");
  });
});
