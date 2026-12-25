/**
 * Behavioral, durability, retention, and migration proofs for the durable
 * Mission transition direct-SSE outbox (`mission_transition_outbox`).
 *
 * BASE-RED HARNESS CONTRACT (intentional):
 * - Statically imports ONLY symbols that exist on base `b96bc321`.
 * - New outbox modules (`missionOutboxService.js`, `repositories/missionOutbox.js`)
 *   are imported dynamically ONLY inside `it` bodies AFTER
 *   `expect(hasOutboxTable(), ...).toBe(true)` fails cleanly as a Vitest
 *   assertion mismatch on base — never in `beforeEach`/`beforeAll`/top level.
 * - `BASE-GREEN CONTROLS` tests never check the outbox table and pass on BOTH
 *   pristine base and HEAD.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { eq, sql } from "drizzle-orm";
import { closeDb, getDb, initDb, initTestDb } from "../db/index.js";
import { habitats } from "../db/schema/index.js";
import { runStagedProductionMigrations, ENUM_CHECK_SUCCESSOR_COMPATIBILITY } from "../db/stagedMigrations.js";
import type { Mission, MissionStatus, SSEEvent } from "../models/index.js";
import { logger } from "../lib/logger.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as agentRepo from "../repositories/agent.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import {
  autoAdvanceMissionColumn,
  createMission,
  moveMissionToColumn,
  recalculateMissionStatus,
  updateMission,
} from "../services/missionService.js";
import { claimTask } from "../services/tasks/task-lifecycle.js";
import { dispatchWebhooks } from "../services/webhookDispatcher.js";
import { processEvent as chatProcessEvent } from "../services/chatService.js";
import { ingestEvent } from "../services/automationEventService.js";
import { processEvent as notificationProcessEvent } from "../services/notificationService.js";

vi.mock("../services/webhookDispatcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/webhookDispatcher.js")>()),
  dispatchWebhooks: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../services/chatService.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/chatService.js")>()),
  processEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../services/automationEventService.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/automationEventService.js")>()),
  ingestEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../services/notificationService.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/notificationService.js")>()),
  processEvent: vi.fn().mockResolvedValue(undefined),
}));

const TIMEOUT = 60_000;
const OUTBOX_TABLE = "mission_transition_outbox";
const OUTBOX_TYPES = ["mission.status_changed", "mission.moved", "mission.progress"] as const;
type OutboxType = (typeof OUTBOX_TYPES)[number];

type OutboxServiceModule = typeof import("../services/missionOutboxService.js");
type OutboxRepoModule = typeof import("../repositories/missionOutbox.js");

interface OutboxRowView {
  id: string;
  habitatId: string;
  missionId: string;
  eventType: string;
  payload: string;
  attempts: number;
  lastError: string | null;
  acknowledgedAt: string | null;
  createdAt: string;
}

interface Fixture {
  habitatId: string;
  colIds: string[];
  agentId: string;
}

interface ClientFrame {
  type: string;
  data: Record<string, unknown>;
}

let loadedOutboxService: OutboxServiceModule | null = null;
let tempDirs: string[] = [];
let unsubscribers: Array<() => void> = [];

function hasOutboxTable(): boolean {
  try {
    return (
      getDb().all<{ name: string }>(
        sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${OUTBOX_TABLE}`,
      ).length === 1
    );
  } catch {
    return false;
  }
}

/** Asserts table presence inside the `it` body, then dynamically loads new outbox modules. */
async function outboxModules(): Promise<{
  svc: OutboxServiceModule;
  repo: OutboxRepoModule;
}> {
  expect(hasOutboxTable(), "mission_transition_outbox table must exist").toBe(true);
  const [svc, repo] = await Promise.all([
    import("../services/missionOutboxService.js"),
    import("../repositories/missionOutbox.js"),
  ]);
  loadedOutboxService = svc;
  return { svc, repo };
}

function outboxRows(missionId?: string): OutboxRowView[] {
  const predicate = missionId ? sql`WHERE mission_id = ${missionId}` : sql``;
  return getDb().all<OutboxRowView>(
    sql`SELECT id, habitat_id AS "habitatId", mission_id AS "missionId", event_type AS "eventType", payload, attempts, last_error AS "lastError", acknowledged_at AS "acknowledgedAt", created_at AS "createdAt" FROM mission_transition_outbox ${predicate} ORDER BY rowid ASC`,
  );
}

function insertRawRow(row: {
  id: string;
  habitatId: string;
  missionId: string;
  eventType: OutboxType;
  data: Record<string, unknown>;
  attempts?: number;
  lastError?: string | null;
  acknowledgedAt?: string | null;
  createdAt?: string;
}): void {
  getDb().run(sql`
    INSERT INTO mission_transition_outbox
      (id, habitat_id, mission_id, event_type, payload, attempts, last_error, acknowledged_at, created_at)
    VALUES (
      ${row.id}, ${row.habitatId}, ${row.missionId}, ${row.eventType}, ${JSON.stringify(row.data)},
      ${row.attempts ?? 0}, ${row.lastError ?? null}, ${row.acknowledgedAt ?? null},
      ${row.createdAt ?? new Date().toISOString()}
    )
  `);
}

async function flushFanout(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function subscribeFrames(habitatId: string, filterMissionId?: string): ClientFrame[] {
  const frames: ClientFrame[] = [];
  const stop = sseBroadcaster.subscribe(habitatId, (event: SSEEvent) => {
    const data = event.data as unknown as Record<string, unknown>;
    if (filterMissionId !== undefined) {
      if (!event.type.startsWith("mission.")) return;
      if (data?.missionId !== filterMissionId && data?.id !== filterMissionId) return;
    }
    frames.push({ type: event.type, data });
  });
  unsubscribers.push(stop);
  return frames;
}

async function seedBoard(names = ["Todo", "In Progress", "Review", "Done"]): Promise<Fixture> {
  const habitat = habitatRepo.createHabitat({ name: `Outbox902 ${names.join("/")}` });
  const cols = names.map((name, order) =>
    columnRepo.createColumn({
      habitatId: habitat.id,
      name,
      order,
      isTerminal: order === names.length - 1,
      requiresClaim: false,
    }),
  );
  const agent = agentRepo.createAgent({
    name: `outbox902-${Math.random().toString(36).slice(2, 8)}`,
    type: "claude-code",
    domain: "fullstack",
  }).agent;
  return { habitatId: habitat.id, colIds: cols.map((c) => c.id), agentId: agent.id };
}

function seedMission(fx: Fixture, colId: string, title = "M", status?: MissionStatus): Mission {
  const m = missionRepo.createMission({ habitatId: fx.habitatId, columnId: colId, title, createdBy: "tester" });
  if (status) missionRepo.updateMission(m.id, { status });
  return m;
}

function seedTask(missionId: string, status: "pending" | "done" = "pending") {
  const task = taskRepo.createTask({ missionId, title: "T", createdBy: "tester" });
  if (status !== "pending") {
    getDb().run(sql`UPDATE tasks SET status = ${status} WHERE id = ${task.id}`);
  }
  return task;
}

function missionSnapshot(missionId: string) {
  const m = missionRepo.getMissionById(missionId)!;
  const history = getDb()
    .all<{ id: string; action: string; fromStatus: string | null; toStatus: string | null; fromColumnId: string | null; toColumnId: string | null }>(
      sql`SELECT id, action, from_status AS "fromStatus", to_status AS "toStatus", from_column_id AS "fromColumnId", to_column_id AS "toColumnId" FROM mission_events WHERE mission_id = ${missionId} ORDER BY rowid ASC`,
    );
  return { status: m.status, columnId: m.columnId, version: m.version, history };
}

function outboxFanoutCounts(missionId: string) {
  const types = new Set<string>(OUTBOX_TYPES);
  return {
    webhooks: vi.mocked(dispatchWebhooks).mock.calls.filter(
      ([hab, ev]) =>
        hab && types.has((ev as { type: string }).type) && (ev as { data: { missionId?: string } }).data?.missionId === missionId,
    ).length,
    chat: vi.mocked(chatProcessEvent).mock.calls.filter(
      ([type, , data]) => types.has(type as string) && (data as { missionId?: string })?.missionId === missionId,
    ).length,
    ingest: vi.mocked(ingestEvent).mock.calls.filter(
      ([, ev]) => types.has((ev as { type: string }).type) && (ev as { data: { missionId?: string } }).data?.missionId === missionId,
    ).length,
    missionNotifications: vi.mocked(notificationProcessEvent).mock.calls.filter(
      ([, , input]) => (input as { missionId?: string } | undefined)?.missionId === missionId,
    ).length,
  };
}

function armOutboxInsertFault(missionId?: string): () => void {
  const name = `fail_outbox_insert_${Math.random().toString(36).slice(2, 10)}`;
  const when = missionId ? `WHEN NEW.mission_id = '${missionId}'` : "";
  getDb().run(
    sql.raw(
      `CREATE TRIGGER ${name} BEFORE INSERT ON ${OUTBOX_TABLE} ${when} BEGIN SELECT RAISE(ABORT, 'injected outbox insert fault'); END`,
    ),
  );
  return () => getDb().run(sql.raw(`DROP TRIGGER IF EXISTS ${name}`));
}

function armOutboxAckFault(): () => void {
  const name = `fail_outbox_ack_${Math.random().toString(36).slice(2, 10)}`;
  getDb().run(
    sql.raw(
      `CREATE TRIGGER ${name} BEFORE UPDATE ON ${OUTBOX_TABLE} WHEN NEW.acknowledged_at IS NOT NULL AND OLD.acknowledged_at IS NULL BEGIN SELECT RAISE(ABORT, 'injected ack write fault'); END`,
    ),
  );
  return () => getDb().run(sql.raw(`DROP TRIGGER IF EXISTS ${name}`));
}

beforeEach(() => {
  vi.mocked(dispatchWebhooks).mockClear();
  vi.mocked(chatProcessEvent).mockClear();
  vi.mocked(ingestEvent).mockClear();
  vi.mocked(notificationProcessEvent).mockClear();
});

afterEach(() => {
  if (loadedOutboxService) {
    loadedOutboxService.stopMissionOutboxDrain();
    loadedOutboxService = null;
  }
  for (const stop of unsubscribers.splice(0)) stop();
  vi.restoreAllMocks();
  closeDb();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("BASE-GREEN CONTROLS (pass on pristine base and HEAD)", () => {
  beforeEach(async () => {
    tempDirs.push(mkdtempSync(join(tmpdir(), "orcy-902-ctrl-native-")));
    await initDb(join(tempDirs[tempDirs.length - 1], "control.sqlite"));
  });

  it("control 1: mission_events history fault rolls back Mission unit while Task claim commits and no Mission SSE is delivered", async () => {
    const fx = await seedBoard();
    const m = seedMission(fx, fx.colIds[0], "ControlRollback");
    const t = seedTask(m.id);
    const before = missionSnapshot(m.id);
    const frames = subscribeFrames(fx.habitatId, m.id);
    const triggerName = `ctrl_moved_fault_${Math.random().toString(36).slice(2, 8)}`;
    getDb().run(
      sql.raw(
        `CREATE TRIGGER ${triggerName} BEFORE INSERT ON mission_events WHEN NEW.mission_id = '${m.id}' AND NEW.action = 'moved' BEGIN SELECT RAISE(ABORT, 'ctrl moved fault'); END`,
      ),
    );
    try {
      expect(claimTask(t.id, fx.agentId).success).toBe(true);
    } finally {
      getDb().run(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName}`));
    }
    expect(taskRepo.getTaskById(t.id)?.status).toBe("claimed");
    expect(missionSnapshot(m.id)).toEqual(before);
    expect(frames.filter((f) => (OUTBOX_TYPES as readonly string[]).includes(f.type))).toEqual([]);
  }, TIMEOUT);

  it("control 2: non-status updateMission edit still publishes mission.updated once with no eventId", async () => {
    const fx = await seedBoard();
    const m = seedMission(fx, fx.colIds[0], "BeforeTitle");
    const frames = subscribeFrames(fx.habitatId, m.id);
    const result = updateMission(m.id, { title: "AfterTitle" }, "user-1", "human");
    expect(result.success).toBe(true);
    expect(frames.map((f) => f.type)).toEqual(["mission.updated"]);
    expect("eventId" in frames[0].data).toBe(false);
    expect(frames[0].data).toMatchObject({ id: m.id, title: "AfterTitle" });
  }, TIMEOUT);

  it("control 3: non-Mission publish (task.claimed) fans out to client, webhook, chat, and ingest unchanged", async () => {
    const habitat = habitatRepo.createHabitat({ name: "ControlPublishFanout" });
    const frames = subscribeFrames(habitat.id);
    sseBroadcaster.publish(habitat.id, { type: "task.claimed", data: { taskId: "t-c", agentId: "a-c" } });
    await flushFanout();
    expect(frames).toEqual([{ type: "task.claimed", data: { taskId: "t-c", agentId: "a-c" } }]);
    expect(vi.mocked(dispatchWebhooks)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(chatProcessEvent)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ingestEvent)).toHaveBeenCalledTimes(1);
  }, TIMEOUT);

  it("control 4: publishToClients reaches direct subscribers without external fanout", async () => {
    const habitat = habitatRepo.createHabitat({ name: "ControlClientsOnly" });
    const frames = subscribeFrames(habitat.id);
    sseBroadcaster.publishToClients(habitat.id, {
      type: "task.claimed",
      data: { taskId: "t-pc", agentId: "a-pc" },
    });
    await flushFanout();
    expect(frames).toEqual([{ type: "task.claimed", data: { taskId: "t-pc", agentId: "a-pc" } }]);
    expect(vi.mocked(dispatchWebhooks)).not.toHaveBeenCalled();
    expect(vi.mocked(chatProcessEvent)).not.toHaveBeenCalled();
    expect(vi.mocked(ingestEvent)).not.toHaveBeenCalled();
  }, TIMEOUT);

  it("control 5: createMission writes history and publishes mission.created with unchanged payload", async () => {
    const fx = await seedBoard();
    const frames = subscribeFrames(fx.habitatId);
    const m = createMission({ habitatId: fx.habitatId, columnId: fx.colIds[0], title: "Created", createdBy: "tester" });
    await flushFanout();
    expect(frames.map((f) => f.type)).toEqual(["mission.created"]);
    expect(frames[0].data).toMatchObject({ id: m.id, title: "Created" });
    expect("eventId" in frames[0].data).toBe(false);
    const history = getDb()
      .all<{ action: string }>(sql`SELECT action FROM mission_events WHERE mission_id = ${m.id}`);
    expect(history.map((r) => r.action)).toEqual(["created"]);
  }, TIMEOUT);
});

for (const driver of ["sql.js", "better-sqlite3"] as const) {
  describe(`Mission transition outbox (${driver})`, () => {
    beforeEach(async () => {
      if (driver === "sql.js") {
        await initTestDb();
      } else {
        tempDirs.push(mkdtempSync(join(tmpdir(), "orcy-902-core-native-")));
        await initDb(join(tempDirs[tempDirs.length - 1], "outbox.sqlite"));
      }
    });

    it("AC 1: outbox insert fault rolls back automatic Mission unit (Task claim kept, 0 SSE/fanout); after healing commits ordered set once with data.eventId = row.id and fanout once", async () => {
      await outboxModules();
      const fx = await seedBoard();
      const m = seedMission(fx, fx.colIds[0], "AutoAtomic");
      const t1 = seedTask(m.id);
      const before = missionSnapshot(m.id);
      const frames = subscribeFrames(fx.habitatId, m.id);

      const disarm = armOutboxInsertFault(m.id);
      try {
        expect(claimTask(t1.id, fx.agentId).success).toBe(true);
      } finally {
        disarm();
      }
      await flushFanout();

      expect(taskRepo.getTaskById(t1.id)?.status).toBe("claimed");
      expect(missionSnapshot(m.id)).toEqual(before);
      expect(outboxRows(m.id)).toEqual([]);
      expect(frames).toEqual([]);
      expect(outboxFanoutCounts(m.id)).toEqual({ webhooks: 0, chat: 0, ingest: 0, missionNotifications: 0 });

      const result = recalculateMissionStatus(m.id);
      expect(result).toMatchObject({ statusChanged: true, columnChanged: true });
      await flushFanout();

      const rows = outboxRows(m.id);
      expect(rows.map((r) => r.eventType)).toEqual(["mission.status_changed", "mission.moved", "mission.progress"]);
      for (const row of rows) {
        expect(row.habitatId).toBe(fx.habitatId);
        expect(row.missionId).toBe(m.id);
        expect(row.attempts).toBe(0);
        expect(row.lastError).toBeNull();
        expect(row.acknowledgedAt).not.toBeNull();
      }

      expect(frames.map((f) => f.type)).toEqual(["mission.status_changed", "mission.moved", "mission.progress"]);
      expect(frames[0].data).toEqual({
        missionId: m.id,
        fromStatus: "not_started",
        toStatus: "in_progress",
        eventId: rows[0].id,
      });
      expect(frames[1].data).toEqual({
        missionId: m.id,
        fromColumnId: fx.colIds[0],
        toColumnId: fx.colIds[1],
        eventId: rows[1].id,
      });
      const tasks = taskRepo.getTasksByMissionId(m.id);
      expect(frames[2].data).toEqual({
        missionId: m.id,
        completed: tasks.filter((t) => ["done", "approved"].includes(t.status)).length,
        total: tasks.length,
        eventId: rows[2].id,
      });
      expect(frames[0].data.eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

      // External fanout ran ONCE per committed broadcast on the existing path, never via drain.
      expect(outboxFanoutCounts(m.id)).toEqual({ webhooks: 3, chat: 3, ingest: 3, missionNotifications: 0 });
      expect(missionRepo.getMissionById(m.id)?.status).toBe("in_progress");
    }, TIMEOUT);

    it("AC 1 & AC 4: manual updateMission and moveMissionToColumn enqueue atomically (fault rolls back both status/column/history and outbox), preserve moved/status_changed before mission.updated on subscribe across 5 rapid runs, and skip no-op status", async () => {
      await outboxModules();
      const fx = await seedBoard();

      // Fault rollback on manual status edit and explicit move.
      const mFault = seedMission(fx, fx.colIds[0], "ManualFault");
      const beforeFault = missionSnapshot(mFault.id);
      const framesFault = subscribeFrames(fx.habitatId, mFault.id);
      const disarm = armOutboxInsertFault(mFault.id);
      try {
        expect(() => updateMission(mFault.id, { status: "in_progress" }, "user-1", "human")).toThrow();
        expect(() => moveMissionToColumn(mFault.id, fx.colIds[1], "user-1", "human", beforeFault.version)).toThrow();
      } finally {
        disarm();
      }
      expect(missionSnapshot(mFault.id)).toEqual(beforeFault);
      expect(outboxRows(mFault.id)).toEqual([]);
      expect(framesFault).toEqual([]);
      expect(outboxFanoutCounts(mFault.id)).toEqual({ webhooks: 0, chat: 0, ingest: 0, missionNotifications: 0 });

      // Happy path order on real subscribe handler across 5 rapid iterations (no sleeps).
      for (let iteration = 0; iteration < 5; iteration++) {
        const m = seedMission(fx, fx.colIds[0], `ManualOrder-${iteration}`);
        const allFrames = subscribeFrames(fx.habitatId, m.id);
        const patch = updateMission(m.id, { status: "in_progress" }, "user-1", "human");
        expect(patch.success).toBe(true);
        expect(allFrames.map((f) => f.type)).toEqual(["mission.status_changed", "mission.updated"]);
        expect("eventId" in allFrames[1].data).toBe(false);
        expect(allFrames[1].data.id).toBe(m.id);

        const rowsAfterPatch = outboxRows(m.id);
        expect(rowsAfterPatch.map((r) => r.eventType)).toEqual(["mission.status_changed"]);
        expect(allFrames[0].data).toEqual({
          missionId: m.id,
          fromStatus: "not_started",
          toStatus: "in_progress",
          eventId: rowsAfterPatch[0].id,
        });

        // No-op repeating stored status emits nothing new.
        const beforeNoopCount = outboxRows(m.id).length;
        expect(updateMission(m.id, { status: "in_progress" }, "user-1", "human").success).toBe(true);
        expect(outboxRows(m.id)).toHaveLength(beforeNoopCount);
        expect(allFrames).toHaveLength(2);

        allFrames.length = 0;
        const versionNow = missionRepo.getMissionById(m.id)!.version;
        const moved = moveMissionToColumn(m.id, fx.colIds[2], "user-1", "human", versionNow);
        expect("mission" in moved && moved.mission.columnId).toBe(fx.colIds[2]);
        expect(allFrames.map((f) => f.type)).toEqual(["mission.moved", "mission.updated"]);
        expect("eventId" in allFrames[1].data).toBe(false);

        const movedRows = outboxRows(m.id).filter((r) => r.eventType === "mission.moved");
        expect(movedRows).toHaveLength(1);
        expect(movedRows[0].acknowledgedAt).not.toBeNull();
        expect(allFrames[0].data).toEqual({
          missionId: m.id,
          fromColumnId: fx.colIds[0],
          toColumnId: fx.colIds[2],
          eventId: movedRows[0].id,
        });

        // autoAdvanceMissionColumn also routes mission.moved through the same outbox.
        allFrames.length = 0;
        const beforeAuto = missionRepo.getMissionById(m.id)!;
        const auto = autoAdvanceMissionColumn(beforeAuto, "done");
        expect(auto && "columnChanged" in auto && auto.columnChanged).toBe(true);
        if (iteration === 0) {
          expect(allFrames.map((f) => f.type)).toEqual(["mission.moved"]);
          const autoRows = outboxRows(m.id).filter((r) => r.eventType === "mission.moved");
          expect(autoRows).toHaveLength(2);
          expect(allFrames[0].data).toEqual({
            missionId: m.id,
            fromColumnId: fx.colIds[2],
            toColumnId: fx.colIds[3],
            eventId: autoRows[1].id,
          });
        }
      }
      await flushFanout();
    }, TIMEOUT);

    it("AC 1: outer Task transaction rolling back before Mission unit commit leaves neither Mission effects, outbox rows, nor fanout", async () => {
      await outboxModules();
      const fx = await seedBoard();
      const m = seedMission(fx, fx.colIds[0], "OuterRollback");
      const t = seedTask(m.id);
      const before = missionSnapshot(m.id);
      const frames = subscribeFrames(fx.habitatId, m.id);

      // A Task write rolls back before its post-commit Mission transition is allowed to run.
      expect(() =>
        getDb().transaction(() => {
          getDb().run(sql`UPDATE tasks SET status = 'claimed' WHERE id = ${t.id}`);
          throw new Error("task transaction aborts before Mission unit");
        }),
      ).toThrow("task transaction aborts before Mission unit");

      await flushFanout();
      expect(taskRepo.getTaskById(t.id)?.status).toBe("pending");
      expect(missionSnapshot(m.id)).toEqual(before);
      expect(outboxRows(m.id)).toEqual([]);
      expect(frames).toEqual([]);
      expect(outboxFanoutCounts(m.id)).toEqual({ webhooks: 0, chat: 0, ingest: 0, missionNotifications: 0 });
    }, TIMEOUT);

    it.each(["identical", "non-monotonic"] as const)(
      "AC 2: per-Mission FIFO follows insertion order (rowid), not id or created_at order, when timestamps are %s",
      async (mode) => {
        const { svc, repo } = await outboxModules();
        const fx = await seedBoard();
        const m = seedMission(fx, fx.colIds[0]);
        const ids = [
          "00000000-0000-4000-8000-000000000003",
          "00000000-0000-4000-8000-000000000001",
          "00000000-0000-4000-8000-000000000004",
          "00000000-0000-4000-8000-000000000002",
        ];
        const times =
          mode === "identical"
            ? ["2026-12-24T10:00:00.000Z", "2026-12-24T10:00:00.000Z", "2026-12-24T10:00:00.000Z", "2026-12-24T10:00:00.000Z"]
            : ["2026-12-24T10:00:02.000Z", "2026-12-24T10:00:01.000Z", "2026-12-24T10:00:03.000Z", "2026-12-24T10:00:00.000Z"];

        const enqueued = repo.enqueueMissionOutboxWithClient(getDb(), [
          {
            id: ids[0],
            createdAt: times[0],
            habitatId: fx.habitatId,
            event: { type: "mission.status_changed", data: { missionId: m.id, fromStatus: "not_started", toStatus: "in_progress" } },
          },
          {
            id: ids[1],
            createdAt: times[1],
            habitatId: fx.habitatId,
            event: { type: "mission.moved", data: { missionId: m.id, fromColumnId: fx.colIds[0], toColumnId: fx.colIds[1] } },
          },
          {
            id: ids[2],
            createdAt: times[2],
            habitatId: fx.habitatId,
            event: { type: "mission.progress", data: { missionId: m.id, completed: 1, total: 2 } },
          },
          {
            id: ids[3],
            createdAt: times[3],
            habitatId: fx.habitatId,
            event: { type: "mission.progress", data: { missionId: m.id, completed: 2, total: 2 } },
          },
        ]);
        expect(enqueued.map((e) => e.id)).toEqual(ids);

        // Enqueue helper does NOT itself kick delivery; all rows start unacked.
        const before = outboxRows(m.id);
        expect(before).toHaveLength(4);
        expect(before.every((r) => r.acknowledgedAt === null)).toBe(true);

        const frames = subscribeFrames(fx.habitatId, m.id);
        await svc.drainMissionOutboxOnce();

        expect(frames.map((f) => f.type)).toEqual([
          "mission.status_changed",
          "mission.moved",
          "mission.progress",
          "mission.progress",
        ]);
        expect(frames.map((f) => f.data.eventId)).toEqual(ids);
        expect(frames[3].data).toEqual({ missionId: m.id, completed: 2, total: 2, eventId: ids[3] });
        expect(outboxRows(m.id).every((r) => r.acknowledgedAt !== null)).toBe(true);

        await svc.drainMissionOutboxOnce();
        expect(frames).toHaveLength(4);
      },
      TIMEOUT,
    );

    it("AC 2: failed head blocks later events for same Mission (attempts/last_error set, logger.warn) without blocking independent Mission B, and resumes at failed row on retry (M4a/M4b/M9)", async () => {
      const { svc } = await outboxModules();
      const fx = await seedBoard();
      const mA = seedMission(fx, fx.colIds[0], "MissionA");
      const mB = seedMission(fx, fx.colIds[0], "MissionB");
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

      const seedFor = (m: Mission) =>
        insertRawRow({ id: `seed-${m.id}-1`, habitatId: m.habitatId, missionId: m.id, eventType: "mission.status_changed", data: { missionId: m.id, fromStatus: "not_started", toStatus: "in_progress" } });
      seedFor(mA);
      insertRawRow({ id: "a-row-2-fixed-uuid", habitatId: mA.habitatId, missionId: mA.id, eventType: "mission.moved", data: { missionId: mA.id, fromColumnId: fx.colIds[0], toColumnId: fx.colIds[1] } });
      insertRawRow({ id: "a-row-3-fixed-uuid", habitatId: mA.habitatId, missionId: mA.id, eventType: "mission.progress", data: { missionId: mA.id, completed: 0, total: 2 } });
      seedFor(mB);
      insertRawRow({ id: `b-row-2-${mB.id}`, habitatId: mB.habitatId, missionId: mB.id, eventType: "mission.moved", data: { missionId: mB.id, fromColumnId: fx.colIds[0], toColumnId: fx.colIds[1] } });
      insertRawRow({ id: `b-row-3-${mB.id}`, habitatId: mB.habitatId, missionId: mB.id, eventType: "mission.progress", data: { missionId: mB.id, completed: 0, total: 3 } });

      const attemptsSeen: string[] = [];
      let failA = true;
      const stop = sseBroadcaster.subscribe(fx.habitatId, (event) => {
        const data = event.data as Record<string, unknown>;
        const label = data.missionId === mA.id ? "A" : data.missionId === mB.id ? "B" : "other";
        if (label === "other") return;
        attemptsSeen.push(`${label}:${event.type}`);
        if (label === "A" && failA && event.type === "mission.moved") {
          throw new Error("injected client failure on A2");
        }
      });
      unsubscribers.push(stop);

      await svc.drainMissionOutboxOnce();

      const rowsA = outboxRows(mA.id);
      expect(rowsA.map((r) => r.acknowledgedAt !== null)).toEqual([true, false, false]);
      expect(rowsA[1].attempts).toBe(1);
      expect(rowsA[1].lastError).toContain("injected client failure on A2");
      expect(rowsA[1].lastError!.length).toBeLessThanOrEqual(500);
      expect(rowsA[2].attempts).toBe(0); // A3 never attempted while A2 failed head

      const rowsB = outboxRows(mB.id);
      expect(rowsB.map((r) => r.acknowledgedAt !== null)).toEqual([true, true, true]);
      expect(rowsB.every((r) => r.attempts === 0)).toBe(true);

      expect(attemptsSeen).toEqual([
        "A:mission.status_changed",
        "A:mission.moved",
        "B:mission.status_changed",
        "B:mission.moved",
        "B:mission.progress",
      ]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ outboxId: rowsA[1].id, missionId: mA.id, attempts: 1 }),
        expect.any(String),
      );

      // Retry: A resumes at A2 (does not skip A2, does not re-send acked A1), then A3; B not redelivered.
      failA = false;
      attemptsSeen.length = 0;
      await svc.drainMissionOutboxOnce();
      expect(attemptsSeen).toEqual(["A:mission.moved", "A:mission.progress"]);
      expect(outboxRows(mA.id).every((r) => r.acknowledgedAt !== null)).toBe(true);
      expect(outboxRows(mB.id).map((r) => r.attempts)).toEqual([0, 0, 0]);
    }, TIMEOUT);

    it("AC 2: handler returning a Promise still acks synchronously on handler invocation return (no await of promise)", async () => {
      const { svc } = await outboxModules();
      const fx = await seedBoard();
      const m = seedMission(fx, fx.colIds[0], "AsyncHandler");
      insertRawRow({
        id: "async-handler-row-0001",
        habitatId: fx.habitatId,
        missionId: m.id,
        eventType: "mission.progress",
        data: { missionId: m.id, completed: 1, total: 1 },
      });
      const stop = sseBroadcaster.subscribe(fx.habitatId, (event) => {
        if (event.type !== "mission.progress") return;
        return Promise.resolve("subscriber done") as unknown as void;
      });
      unsubscribers.push(stop);

      const drainPromise = svc.drainMissionOutboxOnce();
      // Synchronous ack is already persisted before drainMissionOutboxOnce's promise settles.
      expect(outboxRows(m.id)[0].acknowledgedAt).not.toBeNull();
      await drainPromise;
    }, TIMEOUT);

    it("AC 2: overlapping concurrent kicks and re-entrant handler kicks never double-deliver unacked rows and preserve FIFO", async () => {
      const { svc } = await outboxModules();
      const fx = await seedBoard();
      const m = seedMission(fx, fx.colIds[0], "ConcurrentKick");
      insertRawRow({ id: "ck-row-a", habitatId: fx.habitatId, missionId: m.id, eventType: "mission.status_changed", data: { missionId: m.id, fromStatus: "not_started", toStatus: "in_progress" } });
      insertRawRow({ id: "ck-row-b", habitatId: fx.habitatId, missionId: m.id, eventType: "mission.moved", data: { missionId: m.id, fromColumnId: fx.colIds[0], toColumnId: fx.colIds[1] } });
      insertRawRow({ id: "ck-row-c", habitatId: fx.habitatId, missionId: m.id, eventType: "mission.progress", data: { missionId: m.id, completed: 0, total: 1 } });

      const seen: string[] = [];
      const stop = sseBroadcaster.subscribe(fx.habitatId, (event) => {
        const data = event.data as Record<string, unknown>;
        if (data.missionId !== m.id) return;
        seen.push(`${event.type}:${String(data.eventId)}`);
        if (seen.length === 1) void svc.kickMissionOutboxDrain(m.id); // re-entrant kick mid-pass
      });
      unsubscribers.push(stop);

      await Promise.all([
        svc.kickMissionOutboxDrain(m.id),
        svc.kickMissionOutboxDrain(),
        svc.drainMissionOutboxOnce(m.id),
        svc.drainMissionOutboxOnce(),
      ]);

      expect(seen).toEqual(["mission.status_changed:ck-row-a", "mission.moved:ck-row-b", "mission.progress:ck-row-c"]);
      expect(outboxRows(m.id).every((r) => r.acknowledgedAt !== null && r.attempts === 0)).toBe(true);
    }, TIMEOUT);

    it("AC 3 & AC 4: crash between client delivery and ack replays with SAME data.eventId and ZERO webhook/chat/automation calls on retry/replay", async () => {
      const { svc } = await outboxModules();
      const fx = await seedBoard();
      const m = seedMission(fx, fx.colIds[0], "CrashWindow");
      insertRawRow({ id: "cw-status-id", habitatId: fx.habitatId, missionId: m.id, eventType: "mission.status_changed", data: { missionId: m.id, fromStatus: "not_started", toStatus: "in_progress" } });
      insertRawRow({ id: "cw-moved-id", habitatId: fx.habitatId, missionId: m.id, eventType: "mission.moved", data: { missionId: m.id, fromColumnId: fx.colIds[0], toColumnId: fx.colIds[1] } });
      insertRawRow({ id: "cw-progress-id", habitatId: fx.habitatId, missionId: m.id, eventType: "mission.progress", data: { missionId: m.id, completed: 0, total: 2 } });

      vi.mocked(dispatchWebhooks).mockClear();
      vi.mocked(chatProcessEvent).mockClear();
      vi.mocked(ingestEvent).mockClear();
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const frames = subscribeFrames(fx.habitatId, m.id);
      const disarmAck = armOutboxAckFault();
      try {
        await svc.drainMissionOutboxOnce();
      } finally {
        disarmAck();
      }
      await flushFanout();

      // Handler WAS invoked once before ack failed; row stayed unacked; later rows not attempted in pass 1.
      expect(frames.map((f) => [f.type, f.data.eventId])).toEqual([["mission.status_changed", "cw-status-id"]]);
      const midRows = outboxRows(m.id);
      expect(midRows[0].acknowledgedAt).toBeNull();
      expect(midRows[0].attempts).toBe(1);
      expect(midRows[0].lastError).toContain("injected ack write fault");
      expect(warnSpy).toHaveBeenCalled();
      expect(midRows[1].attempts).toBe(0);
      expect(midRows[2].attempts).toBe(0);
      expect(outboxFanoutCounts(m.id)).toEqual({ webhooks: 0, chat: 0, ingest: 0, missionNotifications: 0 });

      // Replay after healing ack store: SAME eventId for replayed head, then remaining FIFO rows.
      await svc.drainMissionOutboxOnce();
      await flushFanout();
      expect(frames.map((f) => f.type)).toEqual([
        "mission.status_changed",
        "mission.status_changed",
        "mission.moved",
        "mission.progress",
      ]);
      expect(frames.map((f) => f.data.eventId)).toEqual(["cw-status-id", "cw-status-id", "cw-moved-id", "cw-progress-id"]);
      expect(outboxRows(m.id).every((r) => r.acknowledgedAt !== null)).toBe(true);

      // Subsequent drain does not deliver acked rows again.
      await svc.drainMissionOutboxOnce();
      await flushFanout();
      expect(frames).toHaveLength(4);
      expect(outboxFanoutCounts(m.id)).toEqual({ webhooks: 0, chat: 0, ingest: 0, missionNotifications: 0 });
    }, TIMEOUT);

    it("AC 4: broadcaster seams stay separated — publishFanout runs fanout only (0 client handlers), publishToClients runs clients only (0 fanout)", async () => {
      await outboxModules();
      const habitat = habitatRepo.createHabitat({ name: "SeamSeparation902" });
      const frames = subscribeFrames(habitat.id);
      const fanoutEvent: SSEEvent = {
        type: "mission.progress",
        data: { missionId: "m-seam", completed: 2, total: 5, eventId: "seam-event-1" },
      };

      sseBroadcaster.publishFanout(habitat.id, fanoutEvent);
      await flushFanout();
      expect(frames).toEqual([]);
      expect(vi.mocked(dispatchWebhooks)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(chatProcessEvent)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(ingestEvent)).toHaveBeenCalledTimes(1);
      expect(notificationProcessEvent).not.toHaveBeenCalled();

      vi.mocked(dispatchWebhooks).mockClear();
      vi.mocked(chatProcessEvent).mockClear();
      vi.mocked(ingestEvent).mockClear();
      sseBroadcaster.publishToClients(habitat.id, fanoutEvent);
      await flushFanout();
      expect(frames).toEqual([fanoutEvent]);
      expect(outboxFanoutCounts("m-seam")).toEqual({ webhooks: 0, chat: 0, ingest: 0, missionNotifications: 0 });

      // EVENT_ALLOWLIST remains closed and excludes mission.moved (never made triggerable).
      const autoSrc = readFileSync(join(process.cwd(), "src", "services", "automationEventService.ts"), "utf8");
      const allowBlock = autoSrc.slice(autoSrc.indexOf("const EVENT_ALLOWLIST"), autoSrc.indexOf("]);", autoSrc.indexOf("const EVENT_ALLOWLIST")));
      expect(allowBlock).toContain('"mission.status_changed"');
      expect(allowBlock).toContain('"mission.progress"');
      expect(allowBlock).not.toContain('"mission.moved"');
    }, TIMEOUT);

    it("AC 5: Habitat eventRetentionDays sweep prunes ONLY old delivered rows per Habitat, never undelivered/failed rows, and survivors still drain", async () => {
      const { svc } = await outboxModules();
      const habA = habitatRepo.createHabitat({ name: "Retention7Days" });
      const habB = habitatRepo.createHabitat({ name: "Retention90Days" });
      getDb().update(habitats).set({ eventRetentionDays: 7 }).where(eq(habitats.id, habA.id)).run();
      getDb().update(habitats).set({ eventRetentionDays: 90 }).where(eq(habitats.id, habB.id)).run();

      const now = new Date("2026-12-24T12:00:00.000Z");
      const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
      const mk = (over: Partial<Parameters<typeof insertRawRow>[0]> & { id: string; habitatId: string }) =>
        insertRawRow({
          missionId: `m-${over.id}`,
          eventType: "mission.progress",
          data: { missionId: `m-${over.id}`, completed: 1, total: 2 },
          createdAt: daysAgo(100),
          ...over,
        });

      mk({ id: "A_old_acked", habitatId: habA.id, acknowledgedAt: daysAgo(10) }); // older than A's 7d → pruned
      mk({ id: "A_recent_acked", habitatId: habA.id, acknowledgedAt: daysAgo(2) }); // newer than A's 7d → kept
      mk({ id: "A_old_unacked", habitatId: habA.id }); // 100d old, unacked → kept
      mk({ id: "A_old_failed", habitatId: habA.id, attempts: 5, lastError: "handler boom" }); // failed, unacked → kept
      mk({ id: "A_exhausted_unacked", habitatId: habA.id, attempts: 60, lastError: "still failing" }); // attempts > 50, unacked → kept
      mk({ id: "B_10d_acked", habitatId: habB.id, acknowledgedAt: daysAgo(10) }); // 10d old in 90d Habitat → kept
      mk({ id: "B_100d_acked", habitatId: habB.id, acknowledgedAt: daysAgo(100) }); // older than B's 90d → pruned

      const removed = svc.pruneDeliveredMissionOutbox(now);
      expect(removed).toBe(2);
      const remainingIds = outboxRows().map((r) => r.id).toSorted();
      expect(remainingIds).toEqual(
        ["A_recent_acked", "A_old_unacked", "A_old_failed", "A_exhausted_unacked", "B_10d_acked"].toSorted(),
      );
      const failedStillThere = outboxRows().find((r) => r.id === "A_old_failed")!;
      expect(failedStillThere.attempts).toBe(5);
      expect(failedStillThere.lastError).toBe("handler boom");
      expect(failedStillThere.acknowledgedAt).toBeNull();

      // Undelivered rows survived cleanup and still drain; already-acked survivors are NOT redelivered.
      const framesA: string[] = [];
      const framesB: string[] = [];
      unsubscribers.push(sseBroadcaster.subscribe(habA.id, (ev) => {
        const data = ev.data as Record<string, unknown>;
        if (typeof data.eventId === "string") framesA.push(data.eventId);
      }));
      unsubscribers.push(sseBroadcaster.subscribe(habB.id, (ev) => {
        const data = ev.data as Record<string, unknown>;
        if (typeof data.eventId === "string") framesB.push(data.eventId);
      }));
      await svc.drainMissionOutboxOnce();
      expect(framesA.toSorted()).toEqual(["A_exhausted_unacked", "A_old_failed", "A_old_unacked"].toSorted());
      expect(framesB).toEqual([]);
      expect(outboxRows().filter((r) => r.acknowledgedAt === null)).toEqual([]);

      // Immediately re-running retention after fresh ack uses NEW acknowledged_at (not old created_at).
      expect(svc.pruneDeliveredMissionOutbox(now)).toBe(0);
      expect(outboxRows()).toHaveLength(5);
    }, TIMEOUT);

    it("R1 isolation: a Mission commit's post-commit kick drains ONLY that committed Mission synchronously and never touches another Mission's pending or failing rows (empty items never kicks); all-Mission drainMissionOutboxOnce still attempts B", async () => {
      const { svc } = await outboxModules();
      const fx = await seedBoard();
      const mA = seedMission(fx, fx.colIds[0], "CommitA");
      const mB = seedMission(fx, fx.colIds[0], "BacklogB");

      insertRawRow({ id: "b-pending-head", habitatId: mB.habitatId, missionId: mB.id, eventType: "mission.progress", data: { missionId: mB.id, completed: 0, total: 2 } });
      insertRawRow({ id: "b-pending-tail", habitatId: mB.habitatId, missionId: mB.id, eventType: "mission.moved", data: { missionId: mB.id, fromColumnId: fx.colIds[0], toColumnId: fx.colIds[1] } });

      const aTypes: string[] = [];
      const bSeen: string[] = [];
      let failB = true;
      unsubscribers.push(sseBroadcaster.subscribe(fx.habitatId, (event) => {
        const data = event.data as Record<string, unknown>;
        if (!event.type.startsWith("mission.")) return;
        if (data.missionId === mA.id || data.id === mA.id) aTypes.push(event.type);
        if (data.missionId === mB.id) {
          bSeen.push(event.type);
          if (failB) throw new Error("B failing head must not be retried on A commit");
        }
      }));

      // Direct empty items call never kicks any backlog and never throws on items[0].
      expect(() => svc.fanOutCommittedMissionEvents(fx.habitatId, [])).not.toThrow();
      expect(bSeen).toEqual([]);
      expect(outboxRows(mB.id).map((r) => r.attempts)).toEqual([0, 0]);

      // Real committed transition on Mission A (status edit path).
      expect(updateMission(mA.id, { status: "in_progress" }, "user-1", "human").success).toBe(true);

      // A's covered frame drained synchronously and before mission.updated; B never touched.
      expect(aTypes).toEqual(["mission.status_changed", "mission.updated"]);
      expect(outboxRows(mA.id).map((r) => r.acknowledgedAt !== null)).toEqual([true]);
      expect(bSeen).toEqual([]);
      expect(outboxRows(mB.id).map((r) => r.attempts)).toEqual([0, 0]);
      expect(outboxRows(mB.id).every((r) => r.acknowledgedAt === null)).toBe(true);

      // Explicit all-Missions pass still attempts B's head (and only its head on failure).
      vi.spyOn(logger, "warn").mockImplementation(() => {});
      await svc.drainMissionOutboxOnce();
      expect(bSeen).toEqual(["mission.progress"]);
      expect(outboxRows(mB.id).map((r) => r.attempts)).toEqual([1, 0]);
      expect(outboxRows(mB.id).map((r) => r.acknowledgedAt !== null)).toEqual([false, false]);
      expect(aTypes).toEqual(["mission.status_changed", "mission.updated"]); // A not redelivered
    }, TIMEOUT);

    const PARITY_SCENARIOS: Array<{ label: string; event: SSEEvent; options?: { forwardPulseToAutomation: boolean }; counts: { webhooks: number; chat: number; ingest: number; notify: number } }> = [
      { label: "mission.status_changed", event: { type: "mission.status_changed", data: { missionId: "m-parity", fromStatus: "not_started", toStatus: "done", eventId: "ev-p1" } }, counts: { webhooks: 1, chat: 1, ingest: 1, notify: 0 } },
      { label: "mission.moved", event: { type: "mission.moved", data: { missionId: "m-parity", fromColumnId: "c1", toColumnId: "c2", eventId: "ev-p2" } }, counts: { webhooks: 1, chat: 1, ingest: 1, notify: 0 } },
      { label: "mission.progress", event: { type: "mission.progress", data: { missionId: "m-parity", completed: 1, total: 2, eventId: "ev-p3" } }, counts: { webhooks: 1, chat: 1, ingest: 1, notify: 0 } },
      { label: "task.claimed (notifications branch)", event: { type: "task.claimed", data: { taskId: "t-parity", agentId: "a-parity" } }, counts: { webhooks: 1, chat: 1, ingest: 1, notify: 1 } },
      { label: "scheduled_task.failed (non-legacy automation ingest)", event: { type: "scheduled_task.failed", data: { scheduleId: "s-parity", error: "boom" } }, counts: { webhooks: 0, chat: 0, ingest: 1, notify: 0 } },
      { label: "pulse.signal_posted forward=true (options branch)", event: { type: "pulse.signal_posted", data: { pulseId: "p-1", missionId: null, signalType: "detected", fromType: "task", fromId: "t-1", subject: "subj" } }, options: { forwardPulseToAutomation: true }, counts: { webhooks: 0, chat: 0, ingest: 1, notify: 0 } },
      { label: "pulse.signal_posted forward=false (options negative)", event: { type: "pulse.signal_posted", data: { pulseId: "p-2", missionId: null, signalType: "detected", fromType: "task", fromId: "t-1", subject: "subj2" } }, options: { forwardPulseToAutomation: false }, counts: { webhooks: 0, chat: 0, ingest: 0, notify: 0 } },
    ];

    it.each(PARITY_SCENARIOS)(
      "R2 fanout parity: publishFanout and publish produce identical external fanout for $label while publishFanout invokes zero handlers and publish invokes handlers once",
      async ({ event, options, counts, label }) => {
        await outboxModules();
        const habitat = habitatRepo.createHabitat({ name: `Parity ${label}` });

        const capture = async (call: () => void) => {
          vi.mocked(dispatchWebhooks).mockClear();
          vi.mocked(chatProcessEvent).mockClear();
          vi.mocked(ingestEvent).mockClear();
          vi.mocked(notificationProcessEvent).mockClear();
          const handled: SSEEvent[] = [];
          const stop = sseBroadcaster.subscribe(habitat.id, (ev) => {
            handled.push(ev);
          });
          try {
            call();
            await flushFanout();
            return {
              webhooks: [...vi.mocked(dispatchWebhooks).mock.calls],
              chat: [...vi.mocked(chatProcessEvent).mock.calls],
              ingest: [...vi.mocked(ingestEvent).mock.calls],
              notify: [...vi.mocked(notificationProcessEvent).mock.calls],
              handled: [...handled],
            };
          } finally {
            stop();
          }
        };

        const fanoutOnly = await capture(() => sseBroadcaster.publishFanout(habitat.id, event, options));
        const viaPublish = await capture(() => sseBroadcaster.publish(habitat.id, event, options));

        // Client handler loop separation.
        expect(fanoutOnly.handled, `${label} publishFanout must not loop handlers`).toEqual([]);
        expect(viaPublish.handled, `${label} publish handler loop`).toEqual([event]);

        // Exact fanout parity between the two entry points (zero drift by construction + pinned).
        const strip = ({ webhooks, chat, ingest, notify }: typeof fanoutOnly) => ({ webhooks, chat, ingest, notify });
        expect(strip(fanoutOnly), `${label} fanout parity`).toEqual(strip(viaPublish));
        expect(
          {
            webhooks: fanoutOnly.webhooks.length,
            chat: fanoutOnly.chat.length,
            ingest: fanoutOnly.ingest.length,
            notify: fanoutOnly.notify.length,
          },
          `${label} expected fanout counts`,
        ).toEqual(counts);
      },
      TIMEOUT,
    );

    it("R3 isolation: retention sweep logs habitat-tagged warning and continues past one Habitat's prune fault so later Habitats' delivered rows still prune", async () => {
      const { svc } = await outboxModules();
      const h1 = habitatRepo.createHabitat({ name: "PruneFaultFirst1" });
      const h2 = habitatRepo.createHabitat({ name: "PruneFaultFirst2" });
      // Put failing Habitat first under BOTH lexicographic habitat_id index order and rowid order.
      const habFail = h1.id < h2.id ? h1 : h2;
      const habOk = h1.id < h2.id ? h2 : h1;

      const now = new Date("2026-12-24T12:00:00.000Z");
      const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
      insertRawRow({ id: "pf-fail-old-acked", habitatId: habFail.id, missionId: "m-pf-1", eventType: "mission.progress", data: { missionId: "m-pf-1", completed: 1, total: 1 }, acknowledgedAt: daysAgo(100), createdAt: daysAgo(100) });
      insertRawRow({ id: "pf-ok-old-acked", habitatId: habOk.id, missionId: "m-pf-2", eventType: "mission.progress", data: { missionId: "m-pf-2", completed: 1, total: 1 }, acknowledgedAt: daysAgo(100), createdAt: daysAgo(100) });
      insertRawRow({ id: "pf-ok-unacked", habitatId: habOk.id, missionId: "m-pf-3", eventType: "mission.progress", data: { missionId: "m-pf-3", completed: 0, total: 1 }, acknowledgedAt: null, createdAt: daysAgo(100) });

      const triggerName = `fail_ret_${Math.random().toString(36).slice(2, 10)}`;
      getDb().run(
        sql.raw(
          `CREATE TRIGGER ${triggerName} BEFORE DELETE ON mission_transition_outbox WHEN OLD.habitat_id = '${habFail.id}' BEGIN SELECT RAISE(ABORT, 'injected habitat prune fault'); END`,
        ),
      );
      const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      let removed = -1;
      try {
        removed = svc.pruneDeliveredMissionOutbox(now);
      } finally {
        getDb().run(sql.raw(`DROP TRIGGER IF EXISTS ${triggerName}`));
      }

      expect(removed).toBe(1);
      expect(outboxRows().map((r) => r.id).toSorted()).toEqual(["pf-ok-unacked", "pf-fail-old-acked"].toSorted());
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ habitatId: habFail.id }),
        expect.any(String),
      );
    }, TIMEOUT);
  });
}

describe("Mission transition outbox — native restart, lifecycle worker, and staged migration (better-sqlite3)", () => {
  let dbPath = "";

  beforeEach(async () => {
    const dir = mkdtempSync(join(tmpdir(), "orcy-902-native-"));
    tempDirs.push(dir);
    dbPath = join(dir, "outbox.sqlite");
    await initDb(dbPath);
  });

  it("AC 2 & AC 3: committed unacknowledged rows survive closeDb() + fresh initDb(samePath) restart with identical timestamps, drain in FIFO with same eventId, and pre-restart acked rows never replay", async () => {
    const { svc, repo } = await outboxModules();
    const fx = await seedBoard();
    const m = seedMission(fx, fx.colIds[0], "RestartM");

    const fixedT = "2026-12-24T08:00:00.000Z";
    repo.enqueueMissionOutboxWithClient(getDb(), [
      { id: "r-00", createdAt: fixedT, habitatId: fx.habitatId, event: { type: "mission.status_changed", data: { missionId: m.id, fromStatus: "done", toStatus: "in_progress" } } },
      { id: "r-03", createdAt: fixedT, habitatId: fx.habitatId, event: { type: "mission.status_changed", data: { missionId: m.id, fromStatus: "not_started", toStatus: "in_progress" } } },
      { id: "r-01", createdAt: fixedT, habitatId: fx.habitatId, event: { type: "mission.moved", data: { missionId: m.id, fromColumnId: fx.colIds[0], toColumnId: fx.colIds[1] } } },
      { id: "r-04", createdAt: fixedT, habitatId: fx.habitatId, event: { type: "mission.progress", data: { missionId: m.id, completed: 1, total: 3 } } },
      { id: "r-02", createdAt: fixedT, habitatId: fx.habitatId, event: { type: "mission.progress", data: { missionId: m.id, completed: 0, total: 3 } } },
    ]);
    // Mark first enqueued row acknowledged BEFORE restart (r-00 is r[0] in insertion order).
    const preRows = outboxRows(m.id);
    expect(preRows[0].id).toBe("r-00");
    getDb().run(sql`UPDATE mission_transition_outbox SET acknowledged_at = ${"2026-12-24T08:00:01.000Z"} WHERE id = ${"r-00"}`);

    // Stop worker, close DB handle, and reopen the SAME SQLite file (process restart).
    svc.stopMissionOutboxDrain();
    closeDb();
    await initDb(dbPath);

    const frames: ClientFrame[] = [];
    unsubscribers.push(sseBroadcaster.subscribe(fx.habitatId, (event) => {
      const data = event.data as unknown as Record<string, unknown>;
      if (data?.missionId === m.id) frames.push({ type: event.type, data });
    }));

    expect(hasOutboxTable()).toBe(true);
    await svc.drainMissionOutboxOnce();

    expect(frames.map((f) => f.type)).toEqual([
      "mission.status_changed",
      "mission.moved",
      "mission.progress",
      "mission.progress",
    ]);
    expect(frames.map((f) => f.data.eventId)).toEqual(["r-03", "r-01", "r-04", "r-02"]);
    expect(frames.map((f) => f.data.eventId)).not.toContain("r-00");
    expect(outboxRows(m.id).every((r) => r.acknowledgedAt !== null)).toBe(true);
  }, TIMEOUT);

  it("Worker lifecycle: no module-load interval delivers rows; explicit startMissionOutboxDrain drains boot/retries unacked rows and stopMissionOutboxDrain stops cleanly across closeDb()", async () => {
    const { svc } = await outboxModules();
    const fx = await seedBoard();
    const m = seedMission(fx, fx.colIds[0], "WorkerLifecycleM");
    insertRawRow({
      id: "worker-row-1",
      habitatId: fx.habitatId,
      missionId: m.id,
      eventType: "mission.progress",
      data: { missionId: m.id, completed: 0, total: 1 },
    });

    const seenIds: string[] = [];
    let failOnce = true;
    unsubscribers.push(sseBroadcaster.subscribe(fx.habitatId, (event) => {
      const data = event.data as Record<string, unknown>;
      if (data.missionId !== m.id) return;
      seenIds.push(String(data.eventId));
      if (failOnce) {
        failOnce = false;
        throw new Error("transient worker failure");
      }
    }));

    // No timer runs from module import: without explicit start or manual drain, nothing is delivered
    // (waits past a 1s period so even an import-time 1s interval would have fired).
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(seenIds).toEqual([]);
    expect(outboxRows(m.id)[0].acknowledgedAt).toBeNull();

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      svc.startMissionOutboxDrain();
      // Boot pass immediately attempts unacked row (fails once here) and 1s timer retries to success.
      await vi.waitFor(
        () => {
          expect(outboxRows(m.id)[0].acknowledgedAt).not.toBeNull();
        },
        { timeout: 5_000, interval: 50 },
      );
      expect(failOnce).toBe(false); // first attempt failed and flipped flag
      expect(seenIds).toEqual(["worker-row-1", "worker-row-1"]); // 1 failed attempt + 1 timer retry, same eventId
      expect(outboxRows(m.id)[0].attempts).toBe(1);
    } finally {
      svc.stopMissionOutboxDrain();
      warnSpy.mockRestore();
    }

    // After stop, closeDb() leaves no timer delivering or throwing on closed database.
    closeDb();
    await new Promise((resolve) => setTimeout(resolve, 1_150));
    expect(seenIds).toEqual(["worker-row-1", "worker-row-1"]);
  }, TIMEOUT);

  it("AC 5 observability: failure updates attempts/last_error and emits structured logger.warn with outboxId, missionId, and attempts (no operator route added)", async () => {
    const { svc } = await outboxModules();
    const fx = await seedBoard();
    const m = seedMission(fx, fx.colIds[0], "ObservabilityM");
    insertRawRow({ id: "obs-row-1", habitatId: fx.habitatId, missionId: m.id, eventType: "mission.progress", data: { missionId: m.id, completed: 1, total: 2 } });
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    unsubscribers.push(sseBroadcaster.subscribe(fx.habitatId, (event) => {
      if ((event.data as Record<string, unknown>).missionId === m.id) throw new Error("x".repeat(900));
    }));
    await svc.drainMissionOutboxOnce();
    const row = outboxRows(m.id)[0];
    expect(row.acknowledgedAt).toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.lastError).toHaveLength(500);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ outboxId: "obs-row-1", missionId: m.id, attempts: 1 }),
      expect.any(String),
    );
  }, TIMEOUT);

  it("AC 6: migration 0101 applies on top of pre-0100 ledger with real staged runner, records ledger once with sha256 hash, backfills ZERO mission_events, and is requires-schema", async () => {
    // Gate inside it body: journal 0101 tag must exist on HEAD, absent on base (assertion mismatch).
    const journalPath = join(process.cwd(), "drizzle", "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
    };
    const last = journal.entries[journal.entries.length - 1];
    expect(last?.tag, "0101 must be the final journal entry").toBe("0101_mission_transition_outbox");
    expect(hasOutboxTable(), "0101 table present after full migration chain").toBe(true);

    const prev = journal.entries[journal.entries.length - 2];
    expect(last.idx).toBe(prev.idx + 1);
    expect(last.version).toBe("6");
    expect(last.breakpoints).toBe(true);
    expect(last.when).toBeGreaterThan(prev.when);
    expect(prev.tag).toBe("0100_skill_signal_canonical_identity");
    expect(ENUM_CHECK_SUCCESSOR_COMPATIBILITY["0101_mission_transition_outbox"]).toBe("requires-schema");

    const drizzleDir = join(process.cwd(), "drizzle");
    const sqlPath = join(drizzleDir, `${last.tag}.sql`);
    const rawSql = readFileSync(sqlPath, "utf8");
    expect(/^\s*INSERT\b/im.test(rawSql), "0101 SQL must contain no INSERT backfill").toBe(false);
    expect(rawSql).toContain("--> statement-breakpoint");

    // Build a temp migration folder containing only the journal up to 0100.
    const workDir = mkdtempSync(join(tmpdir(), "orcy-902-mig100-"));
    tempDirs.push(workDir);
    const preDir = join(workDir, "pre0100");
    mkdirSync(join(preDir, "meta"), { recursive: true });
    const preEntries = journal.entries.filter((e) => e.tag !== "0101_mission_transition_outbox");
    for (const entry of preEntries) {
      symlinkSync(join(drizzleDir, `${entry.tag}.sql`), join(preDir, `${entry.tag}.sql`));
    }
    writeFileSync(join(preDir, "meta", "_journal.json"), JSON.stringify({ ...journal, entries: preEntries }, null, 2) + "\n", "utf8");

    const migDbPath = join(workDir, "chain.sqlite");
    const raw = new Database(migDbPath);
    try {
      raw.pragma("foreign_keys = OFF");
      expect(runStagedProductionMigrations(raw, preDir)).toBeNull();
      expect(
        raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(OUTBOX_TABLE),
      ).toBeUndefined();

      // Seed pre-outbox Habitat + Mission + mission_events rows through 0100 schema.
      const now = "2026-12-01T00:00:00.000Z";
      const habitatId = "00000000-0000-4000-8000-0000000000aa";
      const insertMinimal = (table: string, overrides: Record<string, unknown>) => {
        const cols = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; notnull: number; dflt_value: unknown; type: string; pk: number }>;
        const names: string[] = [];
        const marks: string[] = [];
        const vals: unknown[] = [];
        for (const col of cols) {
          if (col.name in overrides) {
            names.push(col.name);
            marks.push("?");
            vals.push(overrides[col.name]);
          } else if (col.notnull === 1 && col.dflt_value === null && col.pk === 0) {
            names.push(col.name);
            marks.push("?");
            vals.push(col.type.toUpperCase().includes("INT") ? 0 : "legacy-fill");
          }
        }
        raw.prepare(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${marks.join(", ")})`).run(...vals);
      };
      insertMinimal("habitats", { id: habitatId, name: "Pre0100 Habitat", created_at: now, updated_at: now });
      insertMinimal("missions", {
        id: "pre0100-mission-1",
        habitat_id: habitatId,
        title: "Pre0100 Mission",
        status: "in_progress",
        created_at: now,
        updated_at: now,
        version: 3,
      });

      for (const action of ["status_changed", "moved", "status_changed"]) {
        raw.prepare(
          "INSERT INTO mission_events (id, mission_id, actor_type, actor_id, action, metadata, timestamp) VALUES (?, ?, 'system', 'legacy', ?, '{}', ?)",
        ).run(`${action}-${Math.random().toString(36).slice(2, 8)}`, "pre0100-mission-1", action, now);
      }
      expect((raw.prepare("SELECT COUNT(*) AS n FROM mission_events WHERE mission_id = ?").get("pre0100-mission-1") as { n: number }).n).toBe(3);
    } finally {
      raw.close();
    }

    // Apply remaining journal (0101) through the real staged/ledger migration runner.
    const upgraded = new Database(migDbPath);
    try {
      upgraded.pragma("foreign_keys = OFF");
      expect(runStagedProductionMigrations(upgraded, drizzleDir)).toBeNull();
      expect(
        (upgraded.prepare("SELECT COUNT(*) AS n FROM mission_transition_outbox").get() as { n: number }).n,
        "zero historical backfill into outbox",
      ).toBe(0);
      expect(
        (upgraded.prepare("SELECT COUNT(*) AS n FROM mission_events WHERE mission_id = ?").get("pre0100-mission-1") as { n: number }).n,
      ).toBe(3);
      expect(
        (upgraded.prepare("SELECT title, version FROM missions WHERE id = ?").get("pre0100-mission-1") as { title: string; version: number }).title,
      ).toBe("Pre0100 Mission");

      const expectedHash = createHash("sha256").update(rawSql).digest("hex");
      const ledgerRows = upgraded
        .prepare("SELECT hash, created_at FROM __drizzle_migrations WHERE created_at = ?")
        .all(last.when) as Array<{ hash: string; created_at: number }>;
      expect(ledgerRows).toEqual([{ hash: expectedHash, created_at: last.when }]);

      // Re-running the runner is a ledger no-op (no second ledger row, no re-apply, still 0 outbox rows).
      expect(runStagedProductionMigrations(upgraded, drizzleDir)).toBeNull();
      expect(
        (upgraded.prepare("SELECT COUNT(*) AS n FROM __drizzle_migrations WHERE created_at = ?").get(last.when) as { n: number }).n,
      ).toBe(1);
      expect((upgraded.prepare("SELECT COUNT(*) AS n FROM mission_transition_outbox").get() as { n: number }).n).toBe(0);

      // Schema/index parity against live sqlite_master for the new table.
      const indexes = upgraded
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'mission_transition_outbox' AND sql IS NOT NULL ORDER BY name")
        .all() as Array<{ name: string }>;
      expect(indexes.map((i) => i.name)).toEqual([
        "idx_mission_transition_outbox_habitat_ack",
        "idx_mission_transition_outbox_mission_pending",
      ]);
    } finally {
      upgraded.close();
    }
  }, TIMEOUT);
});

