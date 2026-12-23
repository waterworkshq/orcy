import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { pulses, users } from "../db/schema/index.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { createHabitat } from "../repositories/habitat.js";
import { createColumn } from "../repositories/column.js";
import { createMission } from "../repositories/mission.js";
import { createTask } from "../repositories/task.js";

const PREFIXES = ["/api", "/api/v1"] as const;

describe("Pulse list query validation", () => {
  let app: HttpRuntimeHandle;
  let headers: Record<string, string>;
  let missionPath: string;
  let habitatPath: string;
  let inboxPath: string;
  let taskId: string;

  const get = (prefix: string, path: string, query = "") =>
    app.inject({ method: "GET", url: `${prefix}${path}${query ? `?${query}` : ""}`, headers });

  async function expectPage(path: string, query: string, ids: string[], total: number) {
    for (const prefix of PREFIXES) {
      const res = await get(prefix, path, query);
      const label = `${prefix}${path}?${query} ${res.body}`;
      expect(res.statusCode, label).toBe(200);
      expect(res.json().items.map((r: { id: string }) => r.id), label).toEqual(ids);
      expect(res.json().total, label).toBe(total);
    }
  }

  async function expectRefused(path: string, query: string) {
    for (const prefix of PREFIXES) {
      const res = await get(prefix, path, query);
      const label = `${prefix}${path}?${query} ${res.body}`;
      expect(res.statusCode, label).toBe(400);
      expect(res.json().code, label).toBe("VALIDATION_ERROR");
    }
  }

  beforeAll(async () => {
    await initTestDb();
    getDb().insert(users).values({ id: "u-pulse-query", username: "u-pulse-query", passwordHash: "h", role: "editor" }).run();
    headers = { authorization: `Bearer ${jwt.sign({ sub: "u-pulse-query", username: "u-pulse-query", role: "editor" }, getJwtSecret(), { issuer: "orcy" })}` };
    const habitat = createHabitat({ name: "pulse-query-habitat" });
    const column = createColumn({ habitatId: habitat.id, name: "todo" });
    const mission = createMission({ habitatId: habitat.id, columnId: column.id, title: "pulse-query-mission", createdBy: "system" });
    taskId = createTask({ missionId: mission.id, title: "pulse-query-task", description: "", createdBy: "system" }).id;
    missionPath = `/missions/${mission.id}/pulse`;
    habitatPath = `/habitats/${habitat.id}/pulse`;
    inboxPath = "/pulse/inbox";
    type PulseInsert = typeof pulses.$inferInsert;
    const row = (id: string, minute: number, over: Partial<PulseInsert>): PulseInsert => ({
      id, habitatId: habitat.id, fromType: "human", fromId: "u-pulse-query", subject: id, body: "",
      signalType: "finding", metadata: {}, isAuto: false, pinned: 0,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), ...over,
    });
    getDb().insert(pulses).values([
      row("p-finding", 1, { missionId: mission.id, scope: "mission", signalType: "finding", taskId, toType: "human", toId: "u-pulse-query" }),
      row("p-blocker-auto", 2, { missionId: mission.id, scope: "mission", signalType: "blocker", isAuto: true, toType: "human", toId: "u-pulse-query" }),
      row("p-habitat-finding", 3, { missionId: null, scope: "habitat", signalType: "finding" }),
    ]).run();
    app = await createHttpApplication({ logger: false });
    await app.installPluginRoutes([]);
    await app.finalize();
  });

  afterAll(async () => {
    await app?.close();
    closeDb();
  });

  const commonRefusals = [
    "signalType=nope", "signalType=", "signalType=finding&signalType=question",
    "signalTypes=finding,nope", "signalTypes=finding,,blocker", "signalTypes=,finding",
    "signalTypes=", "signalTypes=finding&signalTypes=blocker", "taskId=a&taskId=b",
  ];

  it("refuses malformed common filters on both routes and both prefixes", async () => {
    for (const path of [missionPath, habitatPath]) {
      for (const query of commonRefusals) await expectRefused(path, query);
    }
  });

  it("refuses malformed isAuto and repeated since on the Mission route", async () => {
    for (const query of ["isAuto=yes", "isAuto=TRUE", "isAuto=1", "isAuto=", "isAuto=true&isAuto=false", "since=a&since=b"]) {
      await expectRefused(missionPath, query);
    }
  });

  it("refuses malformed or repeated scope on the Habitat route", async () => {
    for (const query of ["scope=nope", "scope=", "scope=mission&scope=habitat"]) {
      await expectRefused(habitatPath, query);
    }
  });

  it("refuses malformed or repeated isAuto on the Habitat route", async () => {
    for (const query of ["isAuto=yes", "isAuto=TRUE", "isAuto=1", "isAuto=", "isAuto=true&isAuto=false"]) {
      await expectRefused(habitatPath, query);
    }
  });

  it("returns the same Mission rows for valid filters", async () => {
    await expectPage(missionPath, "", ["p-blocker-auto", "p-finding"], 2);
    await expectPage(missionPath, "signalType=finding", ["p-finding"], 1);
    await expectPage(missionPath, "signalTypes=finding,blocker", ["p-blocker-auto", "p-finding"], 2);
    await expectPage(missionPath, "signalTypes=finding,%20blocker", ["p-blocker-auto", "p-finding"], 2);
    await expectPage(missionPath, "isAuto=true", ["p-blocker-auto"], 1);
    await expectPage(missionPath, "isAuto=false", ["p-finding"], 1);
    await expectPage(missionPath, `taskId=${taskId}`, ["p-finding"], 1);
    await expectPage(missionPath, "limit=1", ["p-blocker-auto"], 2);
    await expectPage(missionPath, "limit=1&offset=1", ["p-finding"], 2);
  });

  it.each(["signalType=nope", "signalType=", "signalType=finding&signalType=blocker"])(
    "refuses malformed signalType (%s) on the inbox and sibling list routes on both prefixes",
    async (query) => {
      for (const path of [missionPath, habitatPath, inboxPath]) await expectRefused(path, query);
    },
  );

  it("returns the caller inbox for valid or omitted signalType on both prefixes, preserving target and pagination", async () => {
    await expectPage(inboxPath, "", ["p-blocker-auto", "p-finding"], 2);
    await expectPage(inboxPath, "signalType=finding", ["p-finding"], 1);
    await expectPage(inboxPath, "signalType=blocker", ["p-blocker-auto"], 1);
    await expectPage(inboxPath, "limit=1", ["p-blocker-auto"], 2);
    await expectPage(inboxPath, "limit=1&offset=1", ["p-finding"], 2);
  });

  it("returns the same Habitat rows for valid filters", async () => {
    await expectPage(habitatPath, "", ["p-habitat-finding", "p-blocker-auto", "p-finding"], 3);
    await expectPage(habitatPath, "signalType=finding", ["p-habitat-finding", "p-finding"], 2);
    await expectPage(habitatPath, "signalTypes=finding,blocker", ["p-habitat-finding", "p-blocker-auto", "p-finding"], 3);
    await expectPage(habitatPath, "scope=mission", ["p-blocker-auto", "p-finding"], 2);
    await expectPage(habitatPath, "scope=habitat", ["p-habitat-finding"], 1);
    await expectPage(habitatPath, `taskId=${taskId}`, ["p-finding"], 1);
    await expectPage(habitatPath, "isAuto=false", ["p-habitat-finding", "p-finding"], 2);
    await expectPage(habitatPath, "isAuto=true", ["p-blocker-auto"], 1);
    await expectPage(habitatPath, "isAuto=false&signalType=blocker", [], 0);
    await expectPage(habitatPath, "limit=2&offset=1", ["p-blocker-auto", "p-finding"], 3);
  });
});
