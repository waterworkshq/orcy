import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fork, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { closeDb, getDb, initDb, initTestDb } from "../db/index.js";
import { missionEvents } from "../db/schema/index.js";
import type { Mission, MissionEvent, MissionStatus, TaskStatus } from "../models/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as agentRepo from "../repositories/agent.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import {
  autoAdvanceMissionColumn,
  recalculateMissionStatus,
  reconcileCommittedMissionTransition,
} from "../services/missionService.js";
import { claimTask, startTask } from "../services/tasks/task-lifecycle.js";
import { cloneTask } from "../services/tasks/task-crud.js";
import { emitTransition } from "../services/tasks/transition-emitter.js";
import { batchOperateTasks } from "../services/tasks/task-batch.js";
import { updateTaskFixtureForTests } from "./helpers/taskFixtures.js";

const TIMEOUT = 60_000;
const MISSION_SSE = new Set(["mission.status_changed", "mission.moved", "mission.progress"]);
const realPublish = sseBroadcaster.publish.bind(sseBroadcaster);
const realPublishToClients = sseBroadcaster.publishToClients.bind(sseBroadcaster);

interface Fixture {
  habitatId: string;
  colIds: string[];
  agentId: string;
}
interface MissionSnapshot {
  row: Pick<Mission, "status" | "columnId" | "version" | "updatedAt">;
  events: MissionEvent[];
}

function armMovedFault(missionId?: string): () => void {
  const name = `fail_moved_${Math.random().toString(36).slice(2, 10)}`;
  const when = missionId
    ? `WHEN NEW.action = 'moved' AND NEW.mission_id = '${missionId}'`
    : "WHEN NEW.action = 'moved'";
  getDb().run(
    sql.raw(
      `CREATE TRIGGER ${name} BEFORE INSERT ON mission_events ${when} BEGIN SELECT RAISE(ABORT, 'injected moved fault'); END`,
    ),
  );
  return () => {
    getDb().run(sql.raw(`DROP TRIGGER IF EXISTS ${name}`));
  };
}

function snapshotMission(missionId: string): MissionSnapshot {
  const m = missionRepo.getMissionById(missionId)!;
  const events = getDb()
    .select()
    .from(missionEvents)
    .where(eq(missionEvents.missionId, m.id))
    .orderBy(sql`rowid`)
    .all() as MissionEvent[];
  return {
    row: { status: m.status, columnId: m.columnId, version: m.version, updatedAt: m.updatedAt },
    events,
  };
}

const publishLog: Array<{ habitatId: string; type: string; data: Record<string, unknown> }> = [];

function installPublishSpy() {
  publishLog.length = 0;
  const record = (habitatId: string, event: { type: string; data: unknown }) => {
    publishLog.push({ habitatId, type: event.type, data: event.data as Record<string, unknown> });
  };
  vi.spyOn(sseBroadcaster, "publish").mockImplementation((habitatId, event) => {
    record(habitatId, event);
    return realPublish(habitatId, event);
  });
  vi.spyOn(sseBroadcaster, "publishToClients").mockImplementation((habitatId, event) => {
    record(habitatId, event);
    return realPublishToClients(habitatId, event);
  });
}

/** Captures BOTH the publication seam (`sseBroadcaster.publish`) and real SSE subscribers. */
function watchMission(habitatId: string, missionId: string) {
  const delivered: Array<{ type: string; data: Record<string, unknown>; seenCol?: string; seenStatus?: string }> = [];
  let mark = 0;
  const unsub = sseBroadcaster.subscribe(habitatId, (event) => {
    const data = event.data as Record<string, unknown>;
    if (MISSION_SSE.has(event.type) && data?.missionId === missionId) {
      const row = missionRepo.getMissionById(missionId);
      delivered.push({ type: event.type, data, seenCol: row?.columnId, seenStatus: row?.status });
    }
  });
  return {
    delivered,
    get published() {
      return publishLog
        .slice(mark)
        .filter((p) => p.habitatId === habitatId && MISSION_SSE.has(p.type) && p.data?.missionId === missionId)
        .map((p) => p.type);
    },
    reset: () => {
      delivered.length = 0;
      mark = publishLog.length;
    },
    stop: unsub,
  };
}

function expectNoMissionEffects(snap: MissionSnapshot, before: MissionSnapshot, w: ReturnType<typeof watchMission>) {
  expect(snap).toEqual(before);
  expect(w.delivered).toEqual([]);
  expect(w.published).toEqual([]);
}

function expectCommittedUnit(
  m: Mission,
  before: MissionSnapshot,
  fromStatus: MissionStatus,
  fromCol: string,
  toCol: string,
  w: ReturnType<typeof watchMission>,
  eventMetaExtra: Record<string, unknown> = {},
) {
  const after = snapshotMission(m.id);
  expect(after.row).toMatchObject({ status: "in_progress", columnId: toCol, version: before.row.version + 2 });
  expect(after.events.length - before.events.length).toBe(2);
  const added = after.events.slice(before.events.length);
  expect(added.map((e) => e.action)).toEqual(["status_changed", "moved"]);
  expect(added[0]).toMatchObject({
    action: "status_changed",
    actorType: "system",
    actorId: "status-engine",
    fromStatus,
    toStatus: "in_progress",
  });
  expect(added[0].metadata).toMatchObject({ reason: "task_state_change", ...eventMetaExtra });
  expect(added[1]).toMatchObject({
    action: "moved",
    actorType: "system",
    actorId: "status-engine",
    fromColumnId: fromCol,
    toColumnId: toCol,
  });
  expect(added[1].metadata).toMatchObject({ reason: "auto_advance", derivedStatus: "in_progress", ...eventMetaExtra });
  expect(w.published).toEqual(["mission.status_changed", "mission.moved", "mission.progress"]);
  expect(w.delivered.map((e) => e.type)).toEqual(["mission.status_changed", "mission.moved", "mission.progress"]);
  expect(w.delivered[0].data).toEqual({ missionId: m.id, fromStatus, toStatus: "in_progress", eventId: expect.any(String) });
  expect(w.delivered[1].data).toEqual({ missionId: m.id, fromColumnId: fromCol, toColumnId: toCol, eventId: expect.any(String) });
  const tasks = taskRepo.getTasksByMissionId(m.id);
  expect(w.delivered[2].data).toEqual({
    missionId: m.id,
    completed: tasks.filter((t) => ["done", "approved"].includes(t.status)).length,
    total: tasks.length,
    eventId: expect.any(String),
  });
  for (const item of w.delivered) {
    expect(item.seenCol).toBe(toCol);
    expect(item.seenStatus).toBe("in_progress");
  }
}

async function seedBoard(names = ["Todo", "In Progress", "Review", "Done"]): Promise<Fixture> {
  const habitat = habitatRepo.createHabitat({ name: `Atomic901 ${names.join("/")}` });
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
    name: `atomic901-${Math.random().toString(36).slice(2, 8)}`,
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

function seedTask(missionId: string, status: TaskStatus = "pending", title = "Task") {
  const task = taskRepo.createTask({ missionId, title, createdBy: "tester" });
  if (status !== "pending") updateTaskFixtureForTests(task.id, { status });
  return task;
}

function seedBatchAssign(fx: Fixture, taskIds: string[]) {
  return batchOperateTasks(
    fx.habitatId,
    { taskIds, operation: "assign", payload: { assignedAgentId: fx.agentId } },
    "user-1",
    "human",
  );
}

for (const driver of ["sql.js", "better-sqlite3"] as const) {
  describe(`Mission transition atomicity (${driver})`, () => {
    let tempDir: string | undefined;
    let stops: Array<() => void> = [];
    const watch = (fx: Fixture, m: Mission) => {
      const w = watchMission(fx.habitatId, m.id);
      stops.push(w.stop);
      return w;
    };

    beforeEach(async () => {
      stops = [];
      installPublishSpy();
      if (driver === "sql.js") {
        await initTestDb();
      } else {
        tempDir = mkdtempSync(join(tmpdir(), "orcy-901-native-"));
        await initDb(join(tempDir, "test.sqlite"));
      }
    }, TIMEOUT);

    afterEach(() => {
      for (const stop of stops.splice(0)) stop();
      vi.restoreAllMocks();
      closeDb();
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    });

    it.each(["ordinary", "conditional", "clone"] as const)(
      "caller %s: moved fault rolls back all Mission writes and SSE while preserving task outcome, then heals cleanly",
      async (kind) => {
        const fx = await seedBoard();
        let m: Mission;
        let faultedStep: () => void;
        let recover: () => void;
        let fromStatus: MissionStatus = "not_started";
        let fromCol = fx.colIds[0];
        let assertTaskKept: () => void = () => {};

        if (kind === "ordinary") {
          m = seedMission(fx, fx.colIds[0], "Ordinary M");
          const t1 = seedTask(m.id, "pending", "t1");
          seedTask(m.id, "pending", "t2");
          faultedStep = () => expect(claimTask(t1.id, fx.agentId).success).toBe(true);
          assertTaskKept = () => {
            expect(taskRepo.getTaskById(t1.id)).toMatchObject({ status: "claimed", assignedAgentId: fx.agentId });
          };
          recover = () => expect(startTask(t1.id, fx.agentId)).toBeTruthy();
        } else if (kind === "conditional") {
          m = seedMission(fx, fx.colIds[0], "Conditional M");
          const t1 = seedTask(m.id, "claimed", "t1");
          const runConditional = () =>
            emitTransition(t1.id, "updated", fx.habitatId, {
              actorType: "human",
              actorId: "user-1",
              oldStatus: "pending",
              newStatus: "claimed",
            });
          faultedStep = () => expect(runConditional).not.toThrow();
          assertTaskKept = () => expect(taskRepo.getTaskById(t1.id)?.status).toBe("claimed");
          recover = () => expect(runConditional).not.toThrow();
        } else {
          m = seedMission(fx, fx.colIds[3], "Clone M", "done");
          const t1 = seedTask(m.id, "done", "t1");
          fromStatus = "done";
          fromCol = fx.colIds[3];
          faultedStep = () => expect(() => cloneTask(t1.id, "user-1")).toThrow(/Failed to create missionEvent/);
          recover = () => expect(cloneTask(t1.id, "user-1")).toMatchObject({ success: true });
        }

        const before = snapshotMission(m.id);
        const w = watch(fx, m);
        const disarm = armMovedFault(m.id);
        try {
          faultedStep();
        } finally {
          disarm();
        }

        assertTaskKept();
        expectNoMissionEffects(snapshotMission(m.id), before, w);

        w.reset();
        recover();
        expectCommittedUnit(m, before, fromStatus, fromCol, fx.colIds[1], w);
      },
      TIMEOUT,
    );

    it(
      "batch: multiple claims on one Mission make ONE unit; a failing Mission unit keeps Task claims and other Missions' units, then heals",
      async () => {
        const fx = await seedBoard();
        const mA = seedMission(fx, fx.colIds[0], "Batch A");
        const tA1 = seedTask(mA.id, "pending", "a1");
        const tA2 = seedTask(mA.id, "pending", "a2");
        const mB = seedMission(fx, fx.colIds[0], "Batch B");
        const tB1 = seedTask(mB.id, "pending", "b1");
        const mC = seedMission(fx, fx.colIds[0], "Batch C");
        const tC1 = seedTask(mC.id, "pending", "c1");
        const tC2 = seedTask(mC.id, "pending", "c2");

        const beforeA = snapshotMission(mA.id);
        const beforeB = snapshotMission(mB.id);
        const beforeC = snapshotMission(mC.id);
        const wA = watch(fx, mA);
        const wB = watch(fx, mB);
        const wC = watch(fx, mC);

        const disarm = armMovedFault(mA.id);
        let result!: ReturnType<typeof batchOperateTasks>;
        try {
          result = seedBatchAssign(fx, [tA1.id, tA2.id, tB1.id, tC1.id, tC2.id]);
        } finally {
          disarm();
        }

        expect(result.successCount).toBe(5);
        expect(result.failureCount).toBe(0);
        expect(result.results).toHaveLength(5);
        for (const r of result.results) {
          expect(r).toMatchObject({ success: true, task: { status: "claimed", assignedAgentId: fx.agentId } });
        }
        for (const id of [tA1.id, tA2.id, tB1.id, tC1.id, tC2.id]) {
          expect(taskRepo.getTaskById(id)).toMatchObject({ status: "claimed", assignedAgentId: fx.agentId });
        }

        expectNoMissionEffects(snapshotMission(mA.id), beforeA, wA);
        expectCommittedUnit(mB, beforeB, "not_started", fx.colIds[0], fx.colIds[1], wB, {
          claimantType: "agent",
          claimantId: fx.agentId,
        });
        // Two successful claims on Mission C -> ONE final atomic transition (+2 version, 1 status_changed, 1 moved, 1 progress).
        expectCommittedUnit(mC, beforeC, "not_started", fx.colIds[0], fx.colIds[1], wC, {
          claimantType: "agent",
          claimantId: fx.agentId,
        });

        const afterB = snapshotMission(mB.id);
        const afterC = snapshotMission(mC.id);
        wA.reset();
        expect(startTask(tA1.id, fx.agentId)).toBeTruthy();
        expectCommittedUnit(mA, beforeA, "not_started", fx.colIds[0], fx.colIds[1], wA);
        expect(snapshotMission(mB.id)).toEqual(afterB);
        expect(snapshotMission(mC.id)).toEqual(afterC);
      },
      TIMEOUT,
    );

    it("healthy publication: every Mission SSE fires after commit with full status+column+version visible", async () => {
      const fx = await seedBoard();
      const m2 = seedMission(fx, fx.colIds[0], "HealthyMove");
      const t2 = seedTask(m2.id, "pending", "p1");
      const before2 = snapshotMission(m2.id);
      const w2 = watch(fx, m2);
      expect(claimTask(t2.id, fx.agentId).success).toBe(true);
      expectCommittedUnit(m2, before2, "not_started", fx.colIds[0], fx.colIds[1], w2);
    }, TIMEOUT);

    it("preservation: healthy status-only, no-change, and stale auto-advance contracts hold", async () => {
      const fx = await seedBoard();
      const m1 = seedMission(fx, fx.colIds[0], "StatusOnly");
      seedTask(m1.id, "failed", "f1");
      const before1 = snapshotMission(m1.id);
      const w1 = watch(fx, m1);
      expect(recalculateMissionStatus(m1.id)).toMatchObject({ statusChanged: true, columnChanged: false });
      expect(snapshotMission(m1.id).row).toMatchObject({
        status: "failed",
        columnId: fx.colIds[0],
        version: before1.row.version + 1,
      });
      const ev1 = snapshotMission(m1.id).events.slice(before1.events.length);
      expect(ev1.map((e) => e.action)).toEqual(["status_changed"]);
      expect(ev1[0]).toMatchObject({ fromStatus: "not_started", toStatus: "failed", actorType: "system", actorId: "status-engine" });
      expect(ev1[0].metadata).toMatchObject({ reason: "task_state_change" });
      expect(w1.published).toEqual(["mission.status_changed", "mission.progress"]);
      expect(w1.delivered[0].data).toEqual({ missionId: m1.id, fromStatus: "not_started", toStatus: "failed", eventId: expect.any(String) });
      expect(w1.delivered[1].data).toEqual({ missionId: m1.id, completed: 0, total: 1, eventId: expect.any(String) });

      const m2 = seedMission(fx, fx.colIds[1], "InProg", "in_progress");
      seedTask(m2.id, "claimed", "c1");
      const beforeNoop = snapshotMission(m2.id);
      const wNoop = watch(fx, m2);
      expect(recalculateMissionStatus(m2.id)).toMatchObject({ statusChanged: false, columnChanged: false });
      expect(snapshotMission(m2.id)).toEqual(beforeNoop);
      expect(wNoop.published).toEqual(["mission.progress"]);
      expect(wNoop.delivered.map((e) => e.type)).toEqual(["mission.progress"]);

      // Non-null caller hint never fabricates history when committed status already matches derived status.
      wNoop.reset();
      const rHint = reconcileCommittedMissionTransition(
        m2.id,
        { fromStatus: "done", toStatus: "in_progress" },
        { actorType: "agent", actorId: fx.agentId },
      );
      expect(rHint).toMatchObject({ statusChanged: false, columnChanged: false });
      expect(snapshotMission(m2.id)).toEqual(beforeNoop);
      expect(wNoop.published).toEqual(["mission.progress"]);
      expect(snapshotMission(m2.id).events.filter((e) => e.action === "status_changed")).toEqual([]);

      const m3 = seedMission(fx, fx.colIds[0], "StaleMove");
      const staleSnap = missionRepo.getMissionById(m3.id)!;
      missionRepo.moveMission(m3.id, fx.colIds[2], staleSnap.version);
      const beforeStale = snapshotMission(m3.id);
      const w3 = watch(fx, m3);
      expect(autoAdvanceMissionColumn(staleSnap, "done")).toMatchObject({ staleVersion: true });
      expect(snapshotMission(m3.id)).toEqual(beforeStale);
      expect(w3.published).toEqual([]);
    }, TIMEOUT);

    it("preservation: batch status-only transition with no target column has no fabricated moved event or SSE", async () => {
      const fx = await seedBoard(["Backlog", "Done"]);
      const m = seedMission(fx, fx.colIds[0], "TwoCol");
      const t = seedTask(m.id, "pending", "t");
      const before = snapshotMission(m.id);
      const w = watch(fx, m);
      expect(seedBatchAssign(fx, [t.id]).successCount).toBe(1);
      expect(snapshotMission(m.id).row).toMatchObject({
        status: "in_progress",
        columnId: fx.colIds[0],
        version: before.row.version + 1,
      });
      const added = snapshotMission(m.id).events.slice(before.events.length);
      expect(added.map((e) => e.action)).toEqual(["status_changed"]);
      expect(added[0]).toMatchObject({ fromStatus: "not_started", toStatus: "in_progress" });
      expect(w.published).toEqual(["mission.status_changed", "mission.progress"]);
      expect(w.delivered.map((e) => e.type)).toEqual(["mission.status_changed", "mission.progress"]);
    }, TIMEOUT);
  });
}

describe("Mission transition cross-process write lock (better-sqlite3, child_process.fork)", () => {
  let tempDir: string | undefined;
  let child: ChildProcess | undefined;

  afterEach(() => {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    child = undefined;
    closeDb();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("serializes BEGIN IMMEDIATE behind a concurrent process writer and commits on the child's fresh version", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "orcy-901-fork-"));
    const dbPath = join(tempDir, "lock.sqlite");
    await initDb(dbPath);

    const fx = await seedBoard();
    const m = seedMission(fx, fx.colIds[0], "ForkMission");
    seedTask(m.id, "claimed", "already-claimed-task");

    const workerPath = join(tempDir, "lock-holder.mjs");
    writeFileSync(
      workerPath,
      `import { createRequire } from 'node:module';
const require = createRequire(${JSON.stringify(join(process.cwd(), "package.json"))});
const Database = require('better-sqlite3');
const [dbPath, missionId] = process.argv.slice(2);
const db = new Database(dbPath);
db.pragma('busy_timeout = 5000');
db.exec('BEGIN IMMEDIATE');
db.prepare("UPDATE missions SET title = 'child-writer', version = version + 1 WHERE id = ?").run(missionId);
process.send('LOCKED');
setTimeout(() => {
  db.exec('COMMIT');
  db.close();
  process.disconnect();
}, 400);
`,
    );

    await new Promise<void>((resolve, reject) => {
      child = fork(workerPath, [dbPath, m.id], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
      let stderr = "";
      child.stderr?.on("data", (d) => {
        stderr += String(d);
      });
      child.on("error", reject);
      child.on("message", (msg) => {
        if (msg === "LOCKED") resolve();
      });
      child.on("exit", (code) => {
        if (code !== 0) reject(new Error(`lock holder exited early (${code}): ${stderr}`));
      });
    });

    const before = snapshotMission(m.id);
    installPublishSpy();
    const w = watchMission(fx.habitatId, m.id);
    const start = Date.now();
    const result = recalculateMissionStatus(m.id);
    const elapsed = Date.now() - start;
    w.stop();

    expect(elapsed).toBeGreaterThanOrEqual(200);
    expect(result).toMatchObject({ statusChanged: true, columnChanged: true });
    const after = snapshotMission(m.id);
    expect(after.row.version).toBe(before.row.version + 3);
    expect(missionRepo.getMissionById(m.id)?.title).toBe("child-writer");
    expect(after.events.length - before.events.length).toBe(2);
    expect(after.events.slice(before.events.length).map((e) => e.action)).toEqual(["status_changed", "moved"]);
    expect(w.published).toEqual(["mission.status_changed", "mission.moved", "mission.progress"]);
    expect(w.delivered.map((e) => e.type)).toEqual(["mission.status_changed", "mission.moved", "mission.progress"]);
    expect(after.row.columnId).toBe(fx.colIds[1]);
  }, TIMEOUT);
});
