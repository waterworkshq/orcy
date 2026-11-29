import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, lstatSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jwt from "jsonwebtoken";
import { sql } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { taskEvents } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as eventRepo from "../repositories/events/index.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import type { HttpRuntimeHandle } from "../httpApp.js";

const dir = mkdtempSync(join(tmpdir(), "orcy-archive-integrity-"));
const secret = "archive-integrity-test-secret";
let app: HttpRuntimeHandle;
let token: string;
let habitatId: string;
let taskId: string;
let archivePath: string;

beforeAll(async () => {
  vi.stubEnv("ARCHIVES_DIR", dir);
  vi.stubEnv("SLACK_SIGNING_SECRET", "archive-test-slack-secret");
  vi.stubEnv("DISCORD_PUBLIC_KEY", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
  vi.stubEnv("ORCY_REGISTRATION_TOKEN", "archive-test-registration");
  vi.stubEnv("HOST", undefined);
  await initTestDb();
  setJwtSecret(secret);
  token = jwt.sign({ sub: "admin-1", username: "admin", role: "admin" }, secret, { issuer: "orcy" });
  const { createHttpApplication } = await import("../httpApp.js");
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});

afterAll(async () => {
  vi.useRealTimers();
  await app.close();
  closeDb();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  const habitat = habitatRepo.createHabitat({ name: "Archive fixture" });
  const column = columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0, requiresClaim: false });
  const mission = missionRepo.createMission({ habitatId: habitat.id, columnId: column.id, title: "Mission", createdBy: "user" });
  const task = taskRepo.createTask({ missionId: mission.id, title: "Task", createdBy: "user" });
  habitatId = habitat.id;
  taskId = task.id;
  archivePath = join(dir, habitatId, "2026-06-04.json");
});

function addEvent(action: Parameters<typeof eventRepo.createEvent>[0]["action"]) {
  return eventRepo.createEvent({ taskId, actorType: "agent", actorId: "agent-1", action });
}
function archive(prefix: string) {
  return app.inject({ method: "POST", url: `${prefix}/habitats/${habitatId}/archive-events`, headers: { authorization: `Bearer ${token}` } });
}
function stored() { return JSON.parse(readFileSync(archivePath, "utf8")); }
function oldDate() { vi.setSystemTime(new Date("2026-01-01T12:00:00Z")); }
function archiveDate() { vi.setSystemTime(new Date("2026-06-04T12:00:00Z")); }

for (const prefix of ["/api/v1", "/api"]) {
  describe(prefix, () => {
    it("requires human admission before archival", async () => {
      addEvent("claimed");
      archiveDate();
      const response = await app.inject({ method: "POST", url: `${prefix}/habitats/${habitatId}/archive-events` });
      expect(response.statusCode).toBe(401);
      expect(getDb().select().from(taskEvents).all().some((e) => e.taskId === taskId)).toBe(true);
    });

    it("does not treat a dangling archive symlink as a missing archive", async () => {
      addEvent("claimed");
      archiveDate();
      mkdirSync(join(dir, habitatId), { recursive: true });
      symlinkSync(join(dir, "missing-target"), archivePath);
      expect((await archive(prefix)).statusCode).toBe(500);
      expect(lstatSync(archivePath).isSymbolicLink()).toBe(true);
      expect(getDb().select().from(taskEvents).all().some((e) => e.taskId === taskId)).toBe(true);
    });

    it.each(["malformed", "unsupported", "bad-envelope"])("preserves an %s archive and live row on failure", async (kind) => {
      addEvent("claimed");
      archiveDate();
      mkdirSync(join(dir, habitatId), { recursive: true });
      const bytes = kind === "malformed" ? '{"events":[' : kind === "unsupported" ? '{"unexpected":true}' : '{"schemaVersion":2,"events":[]}';
      writeFileSync(archivePath, bytes);
      const response = await archive(prefix);
      expect(response.statusCode).toBe(500);
      expect(readFileSync(archivePath, "utf8")).toBe(bytes);
      expect(getDb().select().from(taskEvents).all().some((e) => e.taskId === taskId)).toBe(true);
    });

    it("preserves an incomplete matching event and its live source", async () => {
      const live = addEvent("claimed");
      archiveDate();
      mkdirSync(join(dir, habitatId), { recursive: true });
      const bytes = JSON.stringify({ schemaVersion: 2, metadata: { habitatId }, events: [{ id: `task_event:${live.id}`, completeness: { status: "legacy_partial", caveats: [] } }] });
      writeFileSync(archivePath, bytes);
      expect((await archive(prefix)).statusCode).toBe(500);
      expect(readFileSync(archivePath, "utf8")).toBe(bytes);
      expect(getDb().select().from(taskEvents).all().some((e) => e.id === live.id)).toBe(true);
    });

    it("preserves historical raw task rows without deleting the live source", async () => {
      const live = addEvent("claimed");
      archiveDate();
      mkdirSync(join(dir, habitatId), { recursive: true });
      const bytes = JSON.stringify([{ id: live.id, taskId, actorType: "agent", actorId: "agent-1", action: "claimed", timestamp: "2026-01-01T12:00:00.000Z", habitatId }]);
      writeFileSync(archivePath, bytes);
      expect((await archive(prefix)).statusCode).toBe(500);
      expect(readFileSync(archivePath, "utf8")).toBe(bytes);
      expect(getDb().select().from(taskEvents).all().some((e) => e.id === live.id)).toBe(true);
    });

    it.each(["wrong-habitat", "bad-actor", "wrapper-habitat"])("rejects %s projected records", async (kind) => {
      const live = addEvent("claimed");
      archiveDate();
      getDb().run(sql.raw("CREATE TEMP TRIGGER archive_delete_fail BEFORE DELETE ON task_events BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END"));
      try { expect((await archive(prefix)).statusCode).toBe(500); }
      finally { getDb().run(sql.raw("DROP TRIGGER archive_delete_fail")); }
      const file = stored();
      if (kind === "wrong-habitat") file.events[0].habitatId = "another-habitat";
      if (kind === "bad-actor") file.events[0].actor = { type: "agent" };
      const contents = kind === "wrapper-habitat" ? { metadata: { habitatId: "another-habitat" }, events: file.events } : file;
      const bytes = JSON.stringify(contents);
      writeFileSync(archivePath, bytes);
      expect((await archive(prefix)).statusCode).toBe(500);
      expect(readFileSync(archivePath, "utf8")).toBe(bytes);
      expect(getDb().select().from(taskEvents).all().some((e) => e.id === live.id)).toBe(true);
    });

    it("retries an actual failed deletion without duplicating persisted history", async () => {
      const first = addEvent("claimed");
      archiveDate();
      const recent = addEvent("released");
      getDb().run(sql.raw("CREATE TEMP TRIGGER archive_delete_fail BEFORE DELETE ON task_events BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END"));
      try {
        expect((await archive(prefix)).statusCode).toBe(500);
        expect(stored().events.map((e: { id: string }) => e.id)).toEqual([`task_event:${first.id}`]);
        expect(getDb().select().from(taskEvents).all().some((e) => e.id === first.id)).toBe(true);
      } finally {
        getDb().run(sql.raw("DROP TRIGGER archive_delete_fail"));
      }
      const retry = await archive(prefix);
      expect(retry.statusCode).toBe(200);
      expect(retry.json().archivedCount).toBe(1);
      expect(stored().events.map((e: { id: string }) => e.id)).toEqual([`task_event:${first.id}`]);
      expect(stored().metadata).toMatchObject({ eventCount: 1, completenessSummary: { totalEvents: 1 } });
      expect(getDb().select().from(taskEvents).all().some((e) => e.id === first.id)).toBe(false);
      expect(getDb().select().from(taskEvents).all().some((e) => e.id === recent.id)).toBe(true);
      expect((await archive(prefix)).json().archivedCount).toBe(0);
      oldDate();
      const second = addEvent("released");
      archiveDate();
      expect((await archive(prefix)).json().archivedCount).toBe(1);
      expect(stored().events.map((e: { id: string }) => e.id)).toEqual([`task_event:${first.id}`, `task_event:${second.id}`]);
      expect(stored().metadata).toMatchObject({ habitatId, eventCount: 2, completenessSummary: { totalEvents: 2 } });
    });

    it("merges a previously accepted unversioned events wrapper", async () => {
      const first = addEvent("claimed");
      archiveDate();
      expect((await archive(prefix)).statusCode).toBe(200);
      writeFileSync(archivePath, JSON.stringify({ events: stored().events }));
      oldDate();
      const second = addEvent("released");
      archiveDate();
      expect((await archive(prefix)).statusCode).toBe(200);
      expect(stored().events.map((e: { id: string }) => e.id)).toEqual([`task_event:${first.id}`, `task_event:${second.id}`]);
    });

    it("merges a projected-event bare array and retains distinct history", async () => {
      const first = addEvent("claimed");
      archiveDate();
      expect((await archive(prefix)).statusCode).toBe(200);
      const old = stored().events;
      writeFileSync(archivePath, JSON.stringify(old));
      oldDate();
      const second = addEvent("released");
      archiveDate();
      expect((await archive(prefix)).statusCode).toBe(200);
      expect(stored().events.map((e: { id: string }) => e.id)).toEqual([`task_event:${first.id}`, `task_event:${second.id}`]);
      expect(stored().metadata).toMatchObject({ habitatId, eventCount: 2, completenessSummary: { totalEvents: 2 } });
    });
  });
}
