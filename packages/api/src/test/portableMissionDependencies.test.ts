import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { closeDb, getDb, initDb } from "../db/index.js";
import { habitats, importAttempts, missionDependencies, missions, users } from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import { exportHabitatManifest } from "../services/habitatManifestExporter.js";
import { createHabitat } from "../services/habitatService.js";

let app: HttpRuntimeHandle;
let tempDir: string;
let token: string;
let userId: string;
const priorEnv = Object.fromEntries(["SLACK_SIGNING_SECRET", "DISCORD_PUBLIC_KEY", "ORCY_REGISTRATION_TOKEN", "HOST"].map(k => [k, process.env[k]]));

beforeAll(async () => {
  process.env.SLACK_SIGNING_SECRET ??= randomBytes(16).toString("hex");
  process.env.DISCORD_PUBLIC_KEY ??= randomBytes(32).toString("hex");
  process.env.ORCY_REGISTRATION_TOKEN ??= randomBytes(16).toString("hex");
  delete process.env.HOST;
  tempDir = mkdtempSync(join(tmpdir(), "orcy-portable-deps-"));
  await initDb(join(tempDir, "orcy.sqlite"));
  userId = randomUUID();
  getDb().insert(users).values({ id: userId, username: `user-${userId}`, passwordHash: "x", role: "admin" }).run();
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
}, 120_000);

beforeEach(() => {
  // Give each scenario its own rate-limit bucket while exercising real auth.
  token = jwt.sign(
    { sub: userId, username: `user-${userId}`, role: "admin" },
    getJwtSecret(),
    { issuer: "orcy", expiresIn: "1h", jwtid: randomUUID() },
  );
});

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

async function expectMissionEdges(habitatId: string, expected: "one" | "none" | "cycle") {
  const detail = await request("GET", `/habitats/${habitatId}`);
  expect(detail.statusCode, detail.body).toBe(200);
  const rows = detail.json<{ missions: { id: string; title: string }[] }>().missions;
  const dependent = rows.find(m => m.title === "Dependent")!;
  const prerequisite = rows.find(m => m.title === "Prerequisite")!;
  // Read both roots to catch a spurious reverse edge, including when neither
  // Mission is reachable from the other in the expected graph.
  for (const { id } of [dependent, prerequisite]) {
    const graph = await request("GET", `/missions/${id}/dependency-graph`);
    expect(graph.statusCode, graph.body).toBe(200);
    if (expected === "cycle") {
      expect(graph.json().edges).toHaveLength(2);
      expect(graph.json().edges).toEqual(expect.arrayContaining([
        { from: dependent.id, to: prerequisite.id },
        { from: prerequisite.id, to: dependent.id },
      ]));
    } else {
      expect(graph.json().edges).toEqual(
        expected === "one" && id === dependent.id
          ? [{ from: dependent.id, to: prerequisite.id }]
          : [],
      );
    }
  }
}

async function v2MissionPair() {
  const { habitat, mission } = seed("Legacy Mission pair");
  mission("Dependent");
  mission("Prerequisite");
  const exported = await request("GET", `/habitats/${habitat.id}/export`);
  expect(exported.statusCode, exported.body).toBe(200);
  const snapshot = exported.json<{
    version: number;
    habitat: { missions: { title: string; dependsOn: string[]; blocks: string[] }[] };
  }>();
  expect(snapshot.version).toBe(2);
  const dependent = snapshot.habitat.missions.find(m => m.title === "Dependent")!;
  const prerequisite = snapshot.habitat.missions.find(m => m.title === "Prerequisite")!;
  return { snapshot, dependent, prerequisite };
}

function v3MissionPair() {
  const { habitat, mission } = seed("Native Mission pair");
  mission("Dependent");
  mission("Prerequisite");
  const manifest = exportHabitatManifest(habitat.id)!;
  expect(manifest.domains.dependencies).toEqual({ disposition: "replace", data: [] });
  const rows = manifest.domains.missions!.data;
  const dependent = rows.find(m => m.title === "Dependent")!;
  const prerequisite = rows.find(m => m.title === "Prerequisite")!;
  return { manifest, dependent, prerequisite };
}

async function importNewMissionPair(payload: object, missionCount = 2) {
  const imported = await request("POST", "/habitats/import", payload);
  expect(imported.statusCode, imported.body).toBe(201);
  expect(imported.json()).toMatchObject({ outcome: "published", importedCounts: { missions: missionCount } });
  return imported.json<{ habitatId: string }>().habitatId;
}

async function expectIntroducedCycleRejection(payload: object) {
  const publicationCounts = () => {
    const db = getDb();
    return [db.$count(habitats), db.$count(missions), db.$count(missionDependencies)];
  };
  const before = publicationCounts();
  const imported = await request("POST", "/habitats/import", payload);
  expect(imported.statusCode, imported.body).toBe(422);
  const body = imported.json<{ importAttemptId: string; errors: { message: string }[] }>();
  expect(body).toMatchObject({
    outcome: "rejected_preflight",
    importAttemptId: expect.any(String),
    errors: [expect.objectContaining({ field: "dependencies", code: "cycle_detected" })],
  });
  expect(publicationCounts()).toEqual(before);
  const attempt = getDb().select().from(importAttempts)
    .where(eq(importAttempts.id, body.importAttemptId)).get();
  expect(attempt).toMatchObject({ state: "rejected", createdHabitatId: null });
  return body.errors[0].message;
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

  it("imports a v2 blocks-only reference as one directed edge", async () => {
    const { snapshot, prerequisite } = await v2MissionPair();
    prerequisite.blocks = ["Dependent"];
    await expectMissionEdges(await importNewMissionPair(snapshot), "one");
  });

  it("ignores a legacy v2 self-block while importing a valid blocks reference", async () => {
    const { snapshot, prerequisite } = await v2MissionPair();
    prerequisite.blocks = ["Prerequisite", "Dependent"];
    await expectMissionEdges(await importNewMissionPair(snapshot), "one");
  });

  it.each(["blocks-only", "reciprocal"] as const)(
    "imports a v3 %s reference as one directed edge",
    async (aliases) => {
      const { manifest, dependent, prerequisite } = v3MissionPair();
      prerequisite.blocksSourceIds = [dependent.sourceId];
      if (aliases === "reciprocal") dependent.dependsOnSourceIds = [prerequisite.sourceId];
      await expectMissionEdges(await importNewMissionPair(manifest), "one");
    },
  );

  it.each(["dependsOn only", "mixed aliases", "a self-block"] as const)(
    "rejects a genuine v3 cycle declared by %s",
    async (aliases) => {
      const { manifest, dependent, prerequisite } = v3MissionPair();
      if (aliases === "a self-block") {
        prerequisite.blocksSourceIds = [prerequisite.sourceId];
      } else {
        prerequisite.dependsOnSourceIds = [dependent.sourceId];
        if (aliases === "mixed aliases") {
          prerequisite.blocksSourceIds = [dependent.sourceId];
        } else {
          dependent.dependsOnSourceIds = [prerequisite.sourceId];
        }
      }
      const imported = await request("POST", "/habitats/import", manifest);
      expect(imported.statusCode, imported.body).toBe(422);
      expect(imported.json()).toMatchObject({
        outcome: "rejected_preflight",
        errors: [expect.objectContaining({ field: "dependencies", code: "cycle_detected" })],
      });
    },
  );

  it.each(["mutual blocks", "mixed aliases"] as const)(
    "rejects a newly introduced v2 cycle through %s before publication",
    async (aliases) => {
      const { snapshot, dependent, prerequisite } = await v2MissionPair();
      prerequisite.blocks = ["Dependent"];
      if (aliases === "mutual blocks") dependent.blocks = ["Prerequisite"];
      else prerequisite.dependsOn = ["Dependent"];
      await expectIntroducedCycleRejection(snapshot);
    },
  );

  it.each(["mutual blocks", "mixed aliases"] as const)(
    "rejects a newly introduced envelope-free v3 cycle through %s before publication",
    async (aliases) => {
      const { manifest, dependent, prerequisite } = v3MissionPair();
      delete manifest.domains.dependencies;
      prerequisite.blocksSourceIds = [dependent.sourceId];
      if (aliases === "mutual blocks") dependent.blocksSourceIds = [prerequisite.sourceId];
      else prerequisite.dependsOnSourceIds = [dependent.sourceId];
      const message = await expectIntroducedCycleRejection(manifest);
      expect(message).toContain(dependent.sourceId);
      expect(message).toContain(prerequisite.sourceId);
      if (aliases === "mixed aliases") {
        expect(message).toContain(`[${prerequisite.sourceId}] blocks Mission`);
        expect(message).toContain("blocking Mission's blocks list");
      }
    },
  );

  it("distinguishes colliding source ID previews in the envelope-free cycle response", async () => {
    const { manifest, dependent, prerequisite } = v3MissionPair();
    delete manifest.domains.dependencies;
    const prefix = "x".repeat(80);
    dependent.sourceId = prefix + "d".repeat(800) + "-dependent";
    prerequisite.sourceId = prefix + "p".repeat(800) + "-prerequisite";
    prerequisite.blocksSourceIds = [dependent.sourceId];
    dependent.blocksSourceIds = [prerequisite.sourceId];

    const message = await expectIntroducedCycleRejection(manifest);
    expect(message).toContain(`Mission entry 1 [${prefix}...]`);
    expect(message).toContain(`Mission entry 2 [${prefix}...]`);
    expect(message).not.toContain("-dependent");
    expect(message).not.toContain("-prerequisite");
    expect(message.length).toBeLessThan(350);
  });

  it("admits reciprocal aliases for an already writable v2 cycle", async () => {
    const { snapshot, dependent, prerequisite } = await v2MissionPair();
    prerequisite.dependsOn = ["Dependent"];
    dependent.dependsOn = ["Prerequisite"];
    prerequisite.blocks = ["Dependent"];
    dependent.blocks = ["Prerequisite"];
    await expectMissionEdges(await importNewMissionPair(snapshot), "cycle");
  });

  it("admits a new acyclic edge attached to an already writable v2 cycle", async () => {
    const { snapshot, dependent, prerequisite } = await v2MissionPair();
    prerequisite.dependsOn = ["Dependent"];
    dependent.dependsOn = ["Prerequisite"];
    prerequisite.blocks = ["Third"];
    snapshot.habitat.missions.push({ ...dependent, title: "Third", dependsOn: [] });
    const habitatId = await importNewMissionPair(snapshot, 3);
    await expectMissionEdges(habitatId, "cycle");
    const exported = await request("GET", `/habitats/${habitatId}/export`);
    expect(exported.statusCode, exported.body).toBe(200);
    expect(exported.json().habitat.missions).toContainEqual(
      expect.objectContaining({ title: "Third", dependsOn: ["Prerequisite"] }),
    );
  });

  it("admits a legacy v2 cycle without a dependencies envelope", async () => {
    const { snapshot, dependent, prerequisite } = await v2MissionPair();
    prerequisite.dependsOn = ["Dependent"];
    dependent.dependsOn = ["Prerequisite"];
    await expectMissionEdges(await importNewMissionPair(snapshot), "cycle");
  });

  it("admits a missing legacy v2 blocks reference without writing an edge", async () => {
    const { snapshot, prerequisite } = await v2MissionPair();
    prerequisite.blocks = ["Missing"];
    await expectMissionEdges(await importNewMissionPair(snapshot), "none");
  });

  it("rejects an ambiguous legacy v2 blocks reference", async () => {
    const { snapshot, dependent, prerequisite } = await v2MissionPair();
    snapshot.habitat.missions.push({ ...dependent });
    prerequisite.blocks = ["Dependent"];
    const imported = await request("POST", "/habitats/import", snapshot);
    expect(imported.statusCode, imported.body).toBe(400);
    expect(imported.json()).toMatchObject({
      code: "AMBIGUOUS_LEGACY_TITLE",
      details: { ambiguities: [{ kind: "duplicate_mission_title_in_blocks", missionTitle: "Dependent" }] },
    });
  });

  it("preserves replacement publication for a v3 blocks-only reference", async () => {
    const { manifest, dependent, prerequisite } = v3MissionPair();
    manifest.mode = "replacement";
    prerequisite.blocksSourceIds = [dependent.sourceId];
    const { habitat } = seed("Replacement target");
    const replaced = await request("POST", `/habitats/${habitat.id}/import`, manifest);
    expect(replaced.statusCode, replaced.body).toBe(201);
    expect(replaced.json().habitatId).toBe(habitat.id);
    await expectMissionEdges(habitat.id, "none");
  });

  it("preserves v3 replacement preflight for reciprocal aliases", async () => {
    const { manifest, dependent, prerequisite } = v3MissionPair();
    manifest.mode = "replacement";
    prerequisite.blocksSourceIds = [dependent.sourceId];
    dependent.dependsOnSourceIds = [prerequisite.sourceId];
    const { habitat } = seed("Replacement target");
    const replaced = await request("POST", `/habitats/${habitat.id}/import`, manifest);
    expect(replaced.statusCode, replaced.body).toBe(422);
    expect(replaced.json()).toMatchObject({
      outcome: "rejected_preflight",
      errors: [expect.objectContaining({ field: "dependencies", code: "cycle_detected" })],
    });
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
