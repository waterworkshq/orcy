import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, lstatSync, writeFileSync, existsSync, renameSync, readdirSync, chmodSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jwt from "jsonwebtoken";
import { eq, sql } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { taskEvents, missionEvents, tasks } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as eventRepo from "../repositories/events/index.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import type { HttpRuntimeHandle } from "../httpApp.js";

const beforeArchiveOpen = vi.hoisted(() => ({ run: undefined as ((path: unknown) => void) | undefined }));
const writeFault = vi.hoisted(() => ({ inject: false, partialWrites: 0 }));

vi.mock("fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("fs")>();
  return {
    ...fs,
    openSync: ((path, flags, mode) => {
      beforeArchiveOpen.run?.(path);
      return fs.openSync(path, flags, mode);
    }) satisfies typeof fs.openSync,
    // readFileSync is declared as several overloads with different parameters, so the parameters cannot be inferred and come from the last one.
    readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
      beforeArchiveOpen.run?.(args[0]);
      return fs.readFileSync(...args);
    }) as typeof fs.readFileSync,
    writeFileSync: ((file, data, options) => {
      if (writeFault.inject && typeof data === "string" && data.startsWith('{\n  "schemaVersion": 2,')) {
        fs.writeFileSync(file, data.slice(0, 32), options);
        writeFault.partialWrites++;
        throw Object.assign(new Error("Injected failure after partial archive write"), { code: "ENOSPC" });
      }
      fs.writeFileSync(file, data, options);
    }) satisfies typeof fs.writeFileSync,
  };
});

const dir = mkdtempSync(join(tmpdir(), "orcy-archive-integrity-"));
const secret = "archive-integrity-test-secret";
let app: HttpRuntimeHandle;
let token: string;
let habitatId: string;
let taskId: string;
let missionId: string;
let archivePath: string;
let tokenSequence = 0;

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
  token = jwt.sign({ sub: "admin-1", username: "admin", role: "admin" }, secret, { issuer: "orcy", jwtid: String(++tokenSequence) });
  const habitat = habitatRepo.createHabitat({ name: "Archive fixture" });
  const column = columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0, requiresClaim: false });
  const mission = missionRepo.createMission({ habitatId: habitat.id, columnId: column.id, title: "Mission", createdBy: "user" });
  const task = taskRepo.createTask({ missionId: mission.id, title: "Task", createdBy: "user" });
  habitatId = habitat.id;
  missionId = mission.id;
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

it.skipIf(process.platform === "win32")("preserves existing archive permissions under a restrictive umask", async () => {
  const previousUmask = process.umask(0o077);
  try {
    addEvent("claimed");
    archiveDate();
    expect((await archive("/api/v1")).statusCode).toBe(200);
    expect(statSync(archivePath).mode & 0o777).toBe(0o600);
    chmodSync(archivePath, 0o640);

    oldDate();
    addEvent("released");
    archiveDate();
    expect((await archive("/api/v1")).statusCode).toBe(200);
    expect(statSync(archivePath).mode & 0o777).toBe(0o640);
  } finally {
    process.umask(previousUmask);
  }
});

it.each(["malformed", "output"])("isolates %s failure and archives the later habitat", async (fault) => {
  const initial = addEvent("claimed");
  const initialHabitat = habitatId;
  const later = habitatRepo.createHabitat({ name: "Later habitat" });
  const column = columnRepo.createColumn({ habitatId: later.id, name: "Todo", order: 0, requiresClaim: false });
  const mission = missionRepo.createMission({ habitatId: later.id, columnId: column.id, title: "Later", createdBy: "user" });
  const task = taskRepo.createTask({ missionId: mission.id, title: "Later", createdBy: "user" });
  const second = eventRepo.createEvent({ taskId: task.id, actorType: "agent", actorId: "agent-1", action: "claimed" });
  const { listHabitatIdsForArchival } = await import("../repositories/auditArchival.js");
  const ids = listHabitatIdsForArchival();
  const initialFirst = ids.indexOf(initialHabitat) < ids.indexOf(later.id);
  const firstHabitat = initialFirst ? initialHabitat : later.id;
  const laterHabitat = initialFirst ? later.id : initialHabitat;
  const first = initialFirst ? initial : second;
  const laterEvent = initialFirst ? second : initial;
  const firstPath = join(dir, firstHabitat, "2026-06-04.json");
  archiveDate();
  const bytes = fault === "malformed" ? '{"events":[' : "directory collision";
  const faultPath = fault === "malformed" ? firstPath : join(dir, firstHabitat);
  if (fault === "malformed") mkdirSync(join(dir, firstHabitat), { recursive: true });
  writeFileSync(faultPath, bytes);
  const manual = await app.inject({ method: "POST", url: `/api/v1/habitats/${firstHabitat}/archive-events`, headers: { authorization: `Bearer ${token}` } });
  expect(manual.statusCode).toBe(500);
  expect(readFileSync(faultPath, "utf8")).toBe(bytes);
  expect(getDb().select().from(taskEvents).all().some((e) => e.id === first.id)).toBe(true);
  const { archiveAllHabitats } = await import("../services/auditArchivalService.js");
  const failures: Array<{ habitatId: string; error: Error }> = [];
  const results = archiveAllHabitats((failure) => failures.push(failure));
  expect(failures).toHaveLength(1);
  expect(failures[0]).toMatchObject({ habitatId: firstHabitat, error: expect.any(Error) });
  expect(readFileSync(faultPath, "utf8")).toBe(bytes);
  const rows = getDb().select().from(taskEvents).all();
  expect(rows.some((e) => e.id === first.id)).toBe(true);
  expect(rows.some((e) => e.id === laterEvent.id)).toBe(false);
  expect(results.some((r) => r.archivePath === join(dir, laterHabitat, "2026-06-04.json"))).toBe(true);
  expect(JSON.parse(readFileSync(join(dir, laterHabitat, "2026-06-04.json"), "utf8")).events[0].id).toBe(`task_event:${laterEvent.id}`);
  rmSync(faultPath);
});

it("does not swallow a source deletion failure in the sweep", async () => {
  const first = addEvent("claimed");
  archiveDate();
  getDb().run(sql.raw("CREATE TEMP TRIGGER archive_delete_fail BEFORE DELETE ON task_events BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END"));
  try {
    const { archiveAllHabitats } = await import("../services/auditArchivalService.js");
    const failures = vi.fn();
    expect(() => archiveAllHabitats(failures)).toThrow();
    expect(failures).not.toHaveBeenCalled();
    expect(getDb().select().from(taskEvents).all().some((e) => e.id === first.id)).toBe(true);
  } finally { getDb().run(sql.raw("DROP TRIGGER archive_delete_fail")); }
});

it("propagates global enumeration failure", async () => {
  const { archiveAllHabitats } = await import("../services/auditArchivalService.js");
  closeDb();
  try { expect(() => archiveAllHabitats(vi.fn())).toThrow("Database not initialized"); }
  finally { await initTestDb(); }
});

it("propagates a shared archive-root setup failure", async () => {
  addEvent("claimed");
  archiveDate();
  const backup = `${dir}-backup`;
  renameSync(dir, backup);
  try {
    writeFileSync(dir, "shared root collision");
    const { archiveAllHabitats } = await import("../services/auditArchivalService.js");
    const failures = vi.fn();
    expect(() => archiveAllHabitats(failures)).toThrow();
    expect(failures).not.toHaveBeenCalled();
  } finally {
    rmSync(dir, { force: true });
    renameSync(backup, dir);
  }
});

it("reports isolated and global failures through the registered scheduler callback", async () => {
  addEvent("claimed");
  archiveDate();
  mkdirSync(join(dir, habitatId), { recursive: true });
  writeFileSync(archivePath, '{"events":[');
  const timerSpy = vi.spyOn(globalThis, "setInterval");
  const log = { error: vi.fn(), info: vi.fn() };
  const { startAllSchedulers } = await import("../services/scheduler.js");
  const running = startAllSchedulers(log as never);
  try {
    const candidates = timerSpy.mock.calls.filter(([fn, delay]) =>
      delay === 24 * 60 * 60_000 && String(fn).includes("archiveAllHabitats"));
    expect(candidates).toHaveLength(1);
    const callback = candidates[0][0] as () => void;
    callback();
    expect(log.error).toHaveBeenCalledWith(
      { habitatId, err: expect.objectContaining({ message: "Failed to read or recognize existing audit archive" }) },
      "Audit archival failed for habitat",
    );
    expect(log.info).toHaveBeenCalledWith(
      { results: expect.any(Array), failedHabitats: 1 },
      "Audit archival completed with failures",
    );
    closeDb();
    callback();
    expect(log.error).toHaveBeenCalledWith({ err: expect.any(Error) }, "Error archiving old events");
  } finally {
    running.stop();
    timerSpy.mockRestore();
    await initTestDb();
  }
});

it("continues the scheduled sweep after a same-ID source conflict", async () => {
  const initialHabitat = habitatId;
  const initialTask = taskId;
  const other = habitatRepo.createHabitat({ name: "Later conflict control" });
  const column = columnRepo.createColumn({ habitatId: other.id, name: "Todo", order: 0, requiresClaim: false });
  const mission = missionRepo.createMission({ habitatId: other.id, columnId: column.id, title: "Later", createdBy: "user" });
  const task = taskRepo.createTask({ missionId: mission.id, title: "Later", createdBy: "user" });
  const { listHabitatIdsForArchival } = await import("../repositories/auditArchival.js");
  const ids = listHabitatIdsForArchival();
  expect(ids).toContain(initialHabitat);
  expect(ids).toContain(other.id);
  const initialFirst = ids.indexOf(initialHabitat) < ids.indexOf(other.id);
  const firstHabitat = initialFirst ? initialHabitat : other.id;
  const firstTask = initialFirst ? initialTask : task.id;
  const laterHabitat = initialFirst ? other.id : initialHabitat;
  const laterTask = initialFirst ? task.id : initialTask;
  const first = eventRepo.createEvent({ taskId: firstTask, actorType: "agent", actorId: "agent-1", action: "claimed" });
  archiveDate();
  getDb().run(sql.raw("CREATE TEMP TRIGGER archive_delete_fail BEFORE DELETE ON task_events BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END"));
  try {
    expect((await app.inject({ method: "POST", url: `/api/v1/habitats/${firstHabitat}/archive-events`, headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(500);
  } finally { getDb().run(sql.raw("DROP TRIGGER archive_delete_fail")); }
  const firstPath = join(dir, firstHabitat, "2026-06-04.json");
  const file = JSON.parse(readFileSync(firstPath, "utf8"));
  file.events[0].source = "webhook";
  const bytes = JSON.stringify(file);
  writeFileSync(firstPath, bytes);
  oldDate();
  const sameHabitat = eventRepo.createEvent({ taskId: firstTask, actorType: "agent", actorId: "agent-1", action: "released" });
  const later = eventRepo.createEvent({ taskId: laterTask, actorType: "agent", actorId: "agent-1", action: "claimed" });
  archiveDate();
  const failures: Array<{ habitatId: string; error: Error }> = [];
  const { archiveAllHabitats } = await import("../services/auditArchivalService.js");
  const sweepOrder = listHabitatIdsForArchival();
  expect(sweepOrder.indexOf(firstHabitat)).toBeGreaterThanOrEqual(0);
  expect(sweepOrder.indexOf(laterHabitat)).toBeGreaterThan(sweepOrder.indexOf(firstHabitat));
  const results = archiveAllHabitats((failure) => failures.push(failure));
  expect(failures).toEqual([expect.objectContaining({ habitatId: firstHabitat, error: expect.objectContaining({ message: "Archived audit event conflicts with live source" }) })]);
  expect(readFileSync(firstPath, "utf8")).toBe(bytes);
  const rows = getDb().select().from(taskEvents).all();
  expect(rows.some((e) => e.id === first.id)).toBe(true);
  expect(rows.some((e) => e.id === sameHabitat.id)).toBe(true);
  expect(rows.some((e) => e.id === later.id)).toBe(false);
  expect(results.some((r) => r.archivePath === join(dir, laterHabitat, "2026-06-04.json"))).toBe(true);
  expect(JSON.parse(readFileSync(join(dir, laterHabitat, "2026-06-04.json"), "utf8")).events[0].id).toBe(`task_event:${later.id}`);
});

for (const prefix of ["/api/v1", "/api"]) {
  describe(prefix, () => {
    it("requires human admission before archival", async () => {
      addEvent("claimed");
      archiveDate();
      const response = await app.inject({ method: "POST", url: `${prefix}/habitats/${habitatId}/archive-events` });
      expect(response.statusCode).toBe(401);
      expect(getDb().select().from(taskEvents).all().some((e) => e.taskId === taskId)).toBe(true);
    });

    it("preserves the prior archive and live sources after a partial replacement write", async () => {
      const earlier = addEvent("claimed");
      archiveDate();
      expect((await archive(prefix)).statusCode).toBe(200);
      const previousBytes = readFileSync(archivePath);
      const previousEvents = stored().events;

      oldDate();
      const incoming = addEvent("released");
      archiveDate();
      const recent = addEvent("claimed");
      const liveIds = () => getDb().select().from(taskEvents).where(eq(taskEvents.taskId, taskId)).all()
        .map((event) => event.id);
      expect(liveIds()).toEqual(expect.arrayContaining([incoming.id, recent.id]));
      expect(liveIds()).not.toContain(earlier.id);

      writeFault.partialWrites = 0;
      writeFault.inject = true;
      try {
        expect((await archive(prefix)).statusCode).toBe(500);
      } finally {
        writeFault.inject = false;
      }
      expect(writeFault.partialWrites).toBe(1);
      expect(liveIds()).toEqual(expect.arrayContaining([incoming.id, recent.id]));
      expect(readFileSync(archivePath)).toEqual(previousBytes);
      expect(readdirSync(join(dir, habitatId))).toEqual(["2026-06-04.json"]);

      expect((await archive(prefix)).statusCode).toBe(200);
      const merged = stored();
      expect(merged.metadata.eventCount).toBe(2);
      expect(merged.events).toEqual([...previousEvents, expect.objectContaining({ id: `task_event:${incoming.id}` })]);
      expect(liveIds()).toEqual([recent.id]);
      expect(readdirSync(join(dir, habitatId))).toEqual(["2026-06-04.json"]);
    });

    it("refuses a symlink to a valid archive and preserves its target and live row", async () => {
      addEvent("claimed");
      archiveDate();
      expect((await archive(prefix)).statusCode).toBe(200);
      const target = join(dir, habitatId, "archive-target");
      renameSync(archivePath, target);
      const previousBytes = readFileSync(target);
      symlinkSync(target, archivePath);
      oldDate();
      const incoming = addEvent("released");
      archiveDate();

      expect((await archive(prefix)).statusCode).toBe(500);
      expect(lstatSync(archivePath).isSymbolicLink()).toBe(true);
      expect(readFileSync(target)).toEqual(previousBytes);
      expect(getDb().select().from(taskEvents).where(eq(taskEvents.id, incoming.id)).all()).toHaveLength(1);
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

    it.each(["action", "duplicate", "subject", "timestamp", "actor", "metadata"])("rejects %s conflicting stored copies without altering bytes or source", async (kind) => {
      const live = addEvent("claimed");
      archiveDate();
      getDb().run(sql.raw("CREATE TEMP TRIGGER archive_delete_fail BEFORE DELETE ON task_events BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END"));
      try { expect((await archive(prefix)).statusCode).toBe(500); }
      finally { getDb().run(sql.raw("DROP TRIGGER archive_delete_fail")); }
      const file = stored();
      const changed = structuredClone(file.events[0]);
      if (kind === "action" || kind === "duplicate") changed.action = "released";
      if (kind === "subject") changed.entity.id = "other-task";
      if (kind === "timestamp") changed.occurredAt = "2025-01-01T00:00:00.000Z";
      if (kind === "actor") changed.actor.id = "other-actor";
      if (kind === "metadata") changed.metadata = { changed: true };
      if (kind === "duplicate") file.events.push(changed);
      else file.events[0] = changed;
      const bytes = JSON.stringify(file);
      writeFileSync(archivePath, bytes);
      expect((await archive(prefix)).statusCode).toBe(500);
      expect(readFileSync(archivePath, "utf8")).toBe(bytes);
      expect(getDb().select().from(taskEvents).all().some((e) => e.id === live.id)).toBe(true);
    });

    it("preserves a conflicting mission event and its source", async () => {
      const live = eventRepo.createMissionEvent({ missionId, actorType: "system", actorId: "status-engine", action: "status_changed" });
      archiveDate();
      getDb().run(sql.raw("CREATE TEMP TRIGGER archive_mission_delete_fail BEFORE DELETE ON mission_events BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END"));
      try { expect((await archive(prefix)).statusCode).toBe(500); }
      finally { getDb().run(sql.raw("DROP TRIGGER archive_mission_delete_fail")); }
      const file = stored();
      file.events[0].action = "changed";
      const bytes = JSON.stringify(file);
      writeFileSync(archivePath, bytes);
      expect((await archive(prefix)).statusCode).toBe(500);
      expect(readFileSync(archivePath, "utf8")).toBe(bytes);
      expect(getDb().select().from(missionEvents).all().some((e) => e.id === live.id)).toBe(true);
    });

    it.each(["envelope", "array"])("merges a historical %s projection without rewriting derived fields", async (format) => {
      const live = eventRepo.createEvent({ taskId, actorType: "system", actorId: "transition-budget", action: "claimed", metadata: { audit: { source: "workflow", remote: { podId: "p", participantId: "u", standing: "active", actionKind: "claim" } } } });
      archiveDate();
      getDb().run(sql.raw("CREATE TEMP TRIGGER archive_delete_fail BEFORE DELETE ON task_events BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END"));
      try { expect((await archive(prefix)).statusCode).toBe(500); }
      finally { getDb().run(sql.raw("DROP TRIGGER archive_delete_fail")); }
      const file = stored();
      // The d447bfa8 normalizer did not map transition-budget, recognize workflow, or project remote provenance.
      file.events[0].actor.id = "transition-budget";
      file.events[0].source = "unknown";
      file.events[0].provenance = {};
      const oldEvent = structuredClone(file.events[0]);
      writeFileSync(archivePath, JSON.stringify(format === "array" ? file.events : file));
      expect((await archive(prefix)).statusCode).toBe(200);
      expect(stored().events).toEqual([oldEvent]);
      expect(getDb().select().from(taskEvents).all().some((e) => e.id === live.id)).toBe(false);
    });

    it.each(["workflow", "learning_loop"])("accepts pre-transition-mapping %s attribution", async (source) => {
      const live = eventRepo.createEvent({ taskId, actorType: "system", actorId: "transition-budget", action: "claimed", metadata: { audit: { source, requestId: "req-1", remote: { podId: "p", participantId: "u", standing: "active", actionKind: "claim" } } } });
      archiveDate();
      getDb().run(sql.raw("CREATE TEMP TRIGGER archive_delete_fail BEFORE DELETE ON task_events BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END"));
      try { expect((await archive(prefix)).statusCode).toBe(500); }
      finally { getDb().run(sql.raw("DROP TRIGGER archive_delete_fail")); }
      const file = stored();
      file.events[0].actor.id = "transition-budget";
      const oldEvent = structuredClone(file.events[0]);
      writeFileSync(archivePath, JSON.stringify(file));
      expect((await archive(prefix)).statusCode).toBe(200);
      expect(stored().events).toEqual([oldEvent]);
      expect(getDb().select().from(taskEvents).all().some((e) => e.id === live.id)).toBe(false);
    });

    it.each(["misleading-source", "changed-provenance", "mixed-era", "mixed-learning-era"])("rejects %s attribution before deleting the live row", async (kind) => {
      const source = kind === "mixed-learning-era" ? "learning_loop" : "workflow";
      const live = eventRepo.createEvent({ taskId, actorType: "system", actorId: "transition-budget", action: "claimed", metadata: { audit: { source, requestId: "req-1", remote: { podId: "p", participantId: "u", standing: "active", actionKind: "claim" } } } });
      archiveDate();
      getDb().run(sql.raw("CREATE TEMP TRIGGER archive_delete_fail BEFORE DELETE ON task_events BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END"));
      try { expect((await archive(prefix)).statusCode).toBe(500); }
      finally { getDb().run(sql.raw("DROP TRIGGER archive_delete_fail")); }
      const file = stored();
      if (kind === "mixed-learning-era") file.events[0].source = "unknown";
      if (kind === "misleading-source") file.events[0].source = "webhook";
      if (kind === "changed-provenance") file.events[0].provenance.requestId = "forged";
      if (kind === "mixed-era") {
        file.events[0].actor.id = "transition-budget";
        file.events[0].source = "workflow";
        delete file.events[0].provenance.remote;
      }
      const bytes = JSON.stringify(file);
      writeFileSync(archivePath, bytes);
      expect((await archive(prefix)).statusCode).toBe(500);
      expect(readFileSync(archivePath, "utf8")).toBe(bytes);
      expect(getDb().select().from(taskEvents).all().some((e) => e.id === live.id)).toBe(true);
    });

    it.each(["transition-budget", "system:transition-budget"])("uses the actual raw actor identity %s for historical attribution", async (rawActor) => {
      const live = eventRepo.createEvent({ taskId, actorType: "system", actorId: rawActor, action: "claimed", metadata: { audit: { source: "workflow", remote: { podId: "p", participantId: "u", standing: "active", actionKind: "claim" } } } });
      archiveDate();
      getDb().run(sql.raw("CREATE TEMP TRIGGER archive_delete_fail BEFORE DELETE ON task_events BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END"));
      try { expect((await archive(prefix)).statusCode).toBe(500); }
      finally { getDb().run(sql.raw("DROP TRIGGER archive_delete_fail")); }
      const file = stored();
      // Before workflow was recognized, a literal canonical-looking raw ID had no system mapping.
      file.events[0].source = "unknown";
      const bytes = JSON.stringify(file);
      writeFileSync(archivePath, bytes);
      const result = await archive(prefix);
      if (rawActor === "transition-budget") {
        // This actor was mapped only after workflow was recognized; the pair is impossible.
        expect(result.statusCode).toBe(500);
        expect(readFileSync(archivePath, "utf8")).toBe(bytes);
        expect(getDb().select().from(taskEvents).all().some((e) => e.id === live.id)).toBe(true);
      } else {
        expect(result.statusCode).toBe(200);
        expect(stored().events[0].source).toBe("unknown");
        expect(getDb().select().from(taskEvents).all().some((e) => e.id === live.id)).toBe(false);
      }
    });

    it("preserves differing derived completeness without rewriting it", async () => {
      const live = addEvent("claimed");
      archiveDate();
      getDb().run(sql.raw("CREATE TEMP TRIGGER archive_delete_fail BEFORE DELETE ON task_events BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END"));
      try { expect((await archive(prefix)).statusCode).toBe(500); }
      finally { getDb().run(sql.raw("DROP TRIGGER archive_delete_fail")); }
      const file = stored();
      file.events[0].completeness = { status: "legacy_partial", caveats: ["Earlier projection"] };
      const oldEvent = structuredClone(file.events[0]);
      writeFileSync(archivePath, JSON.stringify(file));
      expect((await archive(prefix)).statusCode).toBe(200);
      expect(stored().events).toEqual([oldEvent]);
      expect(getDb().select().from(taskEvents).all().some((e) => e.id === live.id)).toBe(false);
    });

    it("retries after a real task rename and preserves the original snapshot", async () => {
      const live = eventRepo.createEvent({ taskId, actorType: "agent", actorId: "agent-1", action: "claimed", metadata: { alpha: 1, beta: 2 } });
      archiveDate();
      getDb().run(sql.raw("CREATE TEMP TRIGGER archive_delete_fail BEFORE DELETE ON task_events BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END"));
      try { expect((await archive(prefix)).statusCode).toBe(500); }
      finally { getDb().run(sql.raw("DROP TRIGGER archive_delete_fail")); }
      const file = stored();
      expect(file.events[0].entity.title).toBe("Task");
      file.events[0].metadata = { beta: 2, alpha: 1 };
      writeFileSync(archivePath, JSON.stringify(file));
      getDb().update(tasks).set({ title: "Renamed Task" }).where(eq(tasks.id, taskId)).run();
      expect((await archive(prefix)).statusCode).toBe(200);
      expect(stored().events).toHaveLength(1);
      expect(stored().events[0].entity.title).toBe("Task");
      expect(getDb().select().from(taskEvents).all().some((e) => e.id === live.id)).toBe(false);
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

    it("retains pre-existing duplicate rows and counts stored rows", async () => {
      addEvent("claimed");
      archiveDate();
      expect((await archive(prefix)).statusCode).toBe(200);
      const original = stored();
      original.events.push(original.events[0]);
      writeFileSync(archivePath, JSON.stringify(original));
      oldDate();
      addEvent("released");
      archiveDate();
      expect((await archive(prefix)).statusCode).toBe(200);
      const result = stored();
      expect(result.events).toHaveLength(3);
      expect(new Set(result.events.map((event: { id: string }) => event.id)).size).toBe(2);
      expect(result.metadata).toMatchObject({ eventCount: 3, completenessSummary: { totalEvents: 3 } });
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

it("refuses a symlink substituted as the archive is opened", async () => {
  addEvent("claimed");
  archiveDate();
  expect((await archive("/api/v1")).statusCode).toBe(200);
  const savedArchive = join(dir, habitatId, "saved-archive");
  const linkTarget = join(dir, habitatId, "link-target");
  const previousBytes = readFileSync(archivePath);
  writeFileSync(linkTarget, previousBytes);
  oldDate();
  const incoming = addEvent("released");
  archiveDate();

  beforeArchiveOpen.run = (path) => {
    if (path !== archivePath) return;
    beforeArchiveOpen.run = undefined;
    renameSync(archivePath, savedArchive);
    symlinkSync(linkTarget, archivePath);
  };
  try {
    expect((await archive("/api/v1")).statusCode).toBe(500);
    expect(beforeArchiveOpen.run).toBeUndefined();
  } finally {
    beforeArchiveOpen.run = undefined;
  }
  expect(lstatSync(archivePath).isSymbolicLink()).toBe(true);
  expect(readFileSync(savedArchive)).toEqual(previousBytes);
  expect(readFileSync(linkTarget)).toEqual(previousBytes);
  expect(getDb().select().from(taskEvents).where(eq(taskEvents.id, incoming.id)).all()).toHaveLength(1);
});

it.skipIf(process.getuid?.() === 0 || process.platform === "win32")("retains a read-only archive and incoming rows", async () => {
  addEvent("claimed");
  archiveDate();
  expect((await archive("/api/v1")).statusCode).toBe(200);
  const previousBytes = readFileSync(archivePath);
  chmodSync(archivePath, 0o444);
  oldDate();
  const incoming = addEvent("released");
  archiveDate();

  expect((await archive("/api/v1")).statusCode).toBe(500);
  expect(readFileSync(archivePath)).toEqual(previousBytes);
  expect(statSync(archivePath).mode & 0o777).toBe(0o444);
  expect(getDb().select().from(taskEvents).where(eq(taskEvents.id, incoming.id)).all()).toHaveLength(1);
});
