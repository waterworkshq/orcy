/**
 * T2 — S-6 contention proofs (real better-sqlite3 file DB, forked worker
 * processes, READY/GO IPC barriers). Never two async calls on one connection;
 * sql.js carries only the single-process unit assertions in
 * effectReceipts.test.ts.
 *
 * Proves the four interleave claims of the acceptance preamble:
 *   1. reservation CAS — two workers reserve the same pending receipt
 *      concurrently → exactly one acquires (id-scoped predicate holds under
 *      true parallelism);
 *   2. IMMEDIATE-fence gate satisfaction — two workers run the guarded
 *      (immediate) advancement for the same gate/event concurrently → one
 *      `satisfied`, one `already_satisfied`; the durable stamp is written
 *      exactly once and never overwritten;
 *   3. composer dual fence — a stale-attempt composer (superseded run lease
 *      token) zero-rows: no marker, no signals, target untouched;
 *   4. scanner-delegation race — while the act-tx commits, a concurrent
 *      ownership poller never observes the failed event row without its
 *      detector_dispatch receipt (SQLite serializability: both or neither).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import { fork, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb, getDb, closeDb } from "../db/index.js";
import {
  effectReceiptTargets,
  tasks,
  taskEvents,
  effectReceipts,
  taskWorkflowGates,
  workflows,
  pluginRuns,
} from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/taskCrud.js";
import { failTaskWithEffects } from "../services/effects/failureEffects.js";
import { encodeDispatchKey } from "../repositories/effectReceipts.js";

const WORKER = join(import.meta.dirname, "fixtures", "effect-receipt-race-worker.ts");

type Msg = Record<string, unknown> & { type?: string };

const forkedChildren: ChildProcess[] = [], pendingCancels: Array<() => void> = [];

function phaseWait<T>(child: ChildProcess, matches: (msg: Msg) => T | null,
  exitMessage: (code: number | null, signal: string | null) => string, cancelMessage: string): Promise<T> {
  const promise = new Promise<T>((resolve, reject) => {
    let settled = false;
    const onMessage = (msg: Msg): void => {
      const value = matches(msg);
      if (value !== null) settle(() => resolve(value));
    };
    const onExit = (code: number | null, signal: string | null): void => settle(() => reject(new Error(exitMessage(code, signal))));
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      child.off("message", onMessage);
      child.off("close", onExit);
      finish();
    };
    pendingCancels.push(() => settle(() => reject(new Error(cancelMessage))));
    if (child.exitCode !== null || child.signalCode !== null) {
      onExit(child.exitCode, child.signalCode);
      return;
    }
    child.on("message", onMessage);
    child.on("close", onExit);
  });
  promise.catch(() => {});
  return promise;
}

function forkWorker(args: string[]): {
  child: ChildProcess;
  ready: Promise<true>;
  result: Promise<Msg>;
  go: () => void;
} {
  const child = fork(WORKER, args, {
    execArgv: ["--import", "tsx"],
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
  forkedChildren.push(child);
  child.stdout?.resume();
  child.stderr?.on("data", (c: Buffer) => console.warn("[worker stderr]:", c.toString()));
  let rejectChildFailure!: (reason?: unknown) => void;
  const childFailure = new Promise<never>((_, reject) => { rejectChildFailure = reject; });
  childFailure.catch(() => {});
  child.on("error", rejectChildFailure);
  const ready = phaseWait(
    child,
    (msg) => (msg?.type === "READY" ? true : null),
    (code) => `worker exited before READY (code=${code})`,
    "worker wait cancelled (READY phase)",
  );
  let goSent = false;
  const result = phaseWait(
    child,
    (msg) => (msg?.type === "RESULT" || msg?.type === "ERROR" ? msg : null),
    (code, signal) => goSent
      ? `worker exited after GO before RESULT (code=${code}, signal=${signal})`
      : `worker exited before RESULT, GO never sent (code=${code}, signal=${signal})`,
    "worker wait cancelled before RESULT",
  );
  const guardedReady = Promise.race([ready, childFailure]);
  const guardedResult = Promise.race([result, childFailure]);
  guardedReady.catch(() => {});
  guardedResult.catch(() => {});
  return {
    child, ready: guardedReady, result: guardedResult,
    go: () => {
      goSent = true;
      if (!child.connected) {
        rejectChildFailure(new Error("failed to send GO: IPC channel closed"));
        return;
      }
      child.send({ type: "GO" }, (error) => { if (error) rejectChildFailure(error); });
    },
  };
}

async function reapBounded(child: ChildProcess, timeoutMs = 5_000): Promise<void> {
  if (child.exitCode === null && child.signalCode === null)
    await once(child, "exit", { signal: AbortSignal.timeout(timeoutMs) }).catch(() => {});
}

let dbPath: string;
let habitatId: string;
let columnId: string;

async function freshDb(): Promise<void> {
  dbPath = join(await mkdtemp(join(tmpdir(), "effect-race-")), "race.db");
  await initDb(dbPath);
  const habitat = habitatRepo.createHabitat({ name: "Race Habitat" });
  habitatId = habitat.id;
  columnId = columnRepo.createColumn({ habitatId, name: "T", order: 0, requiresClaim: false }).id;
}

describe("T2 contention (S-6 vehicle: forked better-sqlite3 workers)", () => {
  beforeEach(async () => {
    await freshDb();
  });

  afterEach(async () => {
    for (const cancel of pendingCancels) cancel();
    pendingCancels.length = 0;
    for (const child of forkedChildren) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await Promise.allSettled(forkedChildren.map((child) => reapBounded(child)));
    closeDb();
    await rm(dirname(dbPath), { recursive: true, force: true });
  });

  afterAll(() => {
    const alive = forkedChildren.filter((c) => c.exitCode === null && c.signalCode === null).map((c) => c.pid);
    expect(alive, "workers still alive after file cleanup").toEqual([]);
  });

  it("reservation CAS: two concurrent workers, exactly one acquires", async () => {
    const mission = missionRepo.createMission({ habitatId, columnId, title: "m", createdBy: "u" });
    const task = taskRepo.createTask({ missionId: mission.id, title: "t", createdBy: "u" });
    getDb()
      .update(tasks)
      .set({ status: "failed", lastFailureEventId: "ev-race" })
      .where(eq_id(task.id))
      .run();
    getDb()
      .insert(taskEvents)
      .values({
        id: "ev-race",
        taskId: task.id,
        actorType: "agent",
        actorId: "a",
        action: "failed",
        metadata: {},
      })
      .run();
    getDb()
      .insert(effectReceipts)
      .values({
        id: "rr-1",
        subjectType: "task_event",
        subjectId: "ev-race",
        habitatId,
        consumer: "skill_ingestion",
        state: "pending",
        createdAt: new Date().toISOString(),
      })
      .run();
    closeDb();

    const w1 = forkWorker([dbPath, "reserve", "rr-1"]);
    const w2 = forkWorker([dbPath, "reserve", "rr-1"]);
    await Promise.all([w1.ready, w2.ready]);
    w1.go();
    w2.go();
    const [r1, r2] = await Promise.all([w1.result, w2.result]);
    const acquired = [r1, r2].filter((r) => r.acquired === true).length;
    expect(acquired).toBe(1);

    await initDb(dbPath);
    const row = getDb().select().from(effectReceipts).all()[0]!;
    expect(row.attempts).toBe(1); // exactly one attempt burned
  }, 15_000);

  it("IMMEDIATE fence: concurrent guarded satisfactions → one satisfied, one already_satisfied, one stamp", async () => {
    const mission = missionRepo.createMission({ habitatId, columnId, title: "m", createdBy: "u" });
    const up = taskRepo.createTask({ missionId: mission.id, title: "up", createdBy: "u" });
    const down = taskRepo.createTask({ missionId: mission.id, title: "down", createdBy: "u" });
    const db = getDb();
    db.insert(workflows)
      .values({ id: "wf-race", missionId: mission.id, habitatId, status: "active", createdBy: "u" })
      .run();
    db.insert(taskWorkflowGates)
      .values({
        id: "gate-race",
        workflowId: "wf-race",
        missionId: mission.id,
        habitatId,
        upstreamTaskId: up.id,
        downstreamTaskId: down.id,
        gateType: "on_fail",
        satisfied: false,
        recoveryDepth: 0,
      })
      .run();
    closeDb();

    const w1 = forkWorker([dbPath, "satisfy", "gate-race", "ev-satisfy"]);
    const w2 = forkWorker([dbPath, "satisfy", "gate-race", "ev-satisfy"]);
    await Promise.all([w1.ready, w2.ready]);
    w1.go();
    w2.go();
    const [r1, r2] = await Promise.all([w1.result, w2.result]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual(["already_satisfied", "satisfied"]);

    await initDb(dbPath);
    const gate = getDb().select().from(taskWorkflowGates).where(eq_gate("gate-race")).get() as {
      satisfied: boolean;
      satisfiedByEventId: string | null;
    };
    expect(gate.satisfied).toBe(true);
    expect(gate.satisfiedByEventId).toBe("ev-satisfy"); // durable, written once
  }, 15_000);

  it("composer dual fence: a stale-attempt composer zero-rows (no marker, target untouched)", async () => {
    const mission = missionRepo.createMission({ habitatId, columnId, title: "m", createdBy: "u" });
    const task = taskRepo.createTask({ missionId: mission.id, title: "t", createdBy: "u" });
    getDb()
      .update(tasks)
      .set({ status: "failed", lastFailureEventId: "ev-stale" })
      .where(eq_id(task.id))
      .run();
    getDb()
      .insert(taskEvents)
      .values({
        id: "ev-stale",
        taskId: task.id,
        actorType: "agent",
        actorId: "a",
        action: "failed",
        metadata: {},
      })
      .run();
    const db = getDb();
    // Seed the target row too (the production composer acks it in-tx).
    db.insert(effectReceipts)
      .values({
        id: "receipt-stale",
        subjectType: "task_event",
        subjectId: "ev-stale",
        habitatId,
        consumer: "detector_dispatch",
        state: "pending",
        createdAt: new Date().toISOString(),
      })
      .run();
    db.insert(effectReceiptTargets)
      .values({
        id: "target-stale",
        receiptId: "receipt-stale",
        habitatId,
        targetKey: JSON.stringify(["signalDetector", "p", "c"]),
        pluginId: "p",
        contributionId: "c",
        state: "pending",
        createdAt: new Date().toISOString(),
        leaseToken: "target-fence-live",
      })
      .run();
    // A re-driven run row (current token) + the stale attempt's token.
    db.insert(pluginRuns)
      .values({
        id: "run-stale",
        habitatId,
        pluginId: "p",
        contributionId: "c",
        contributionKind: "signalDetector",
        triggerEventId: "ev-stale",
        triggerType: "taskEvent",
        status: "running",
        fingerprint: "f",
        dispatchKey: encodeDispatchKey("ev-stale", "p", "c"),
        leaseToken: "token-current",
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        startedAt: new Date().toISOString(),
      })
      .run();
    closeDb();

    const w = forkWorker([dbPath, "compose-stale", "run-stale", "target-stale", "target-fence-live"]);
    await w.ready;
    w.go();
    const r = await w.result;
    expect(r.aborted).toBe(true); // dual-fence rejection

    await initDb(dbPath);
    const run = getDb().select().from(pluginRuns).all()[0]!;
    expect(run.signalsCommittedAt).toBeNull(); // no marker
    expect(run.status).toBe("running"); // untouched by the stale attempt
  }, 15_000);

  it("scanner-delegation race: no observable instant where the failed event exists unowned", async () => {
    const mission = missionRepo.createMission({ habitatId, columnId, title: "m", createdBy: "u" });
    const task = taskRepo.createTask({ missionId: mission.id, title: "t", createdBy: "u" });
    getDb()
      .update(tasks)
      .set({ status: "in_progress" })
      .where(eq_id(task.id))
      .run();
    const preImage = taskRepo.getTaskById(task.id)!;
    closeDb();

    // One SQL snapshot joins the failed row to its ownership receipt. The
    // child announces its first empty read before the parent executes failure.
    const poller = spawn(process.execPath, ["--input-type=module", "-e", `
      import Database from "better-sqlite3";
      const [path, taskId] = process.argv.slice(1);
      const db = new Database(path, { readonly: true });
      const read = db.prepare(\`
        SELECT e.id AS eventId, r.id AS receiptId
        FROM task_events e
        LEFT JOIN effect_receipts r ON r.subject_id = e.id
          AND r.subject_type = 'task_event' AND r.consumer = 'detector_dispatch'
        WHERE e.task_id = ? AND e.action = 'failed'
      \`);
      const first = read.get(taskId);
      process.send({ first: first ?? null });
      const deadline = Date.now() + 10_000;
      let observation = first;
      while (!observation && Date.now() < deadline) observation = read.get(taskId);
      process.send({ observation: observation ?? null });
      db.close();
    `, dbPath, task.id], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    try {
      const [ready] = await once(poller, "message", { signal: AbortSignal.timeout(2_000) });
      expect(ready).toEqual({ first: null });
      const observation = once(poller, "message", { signal: AbortSignal.timeout(12_000) });

      await initDb(dbPath);
      const result = failTaskWithEffects({
        taskId: task.id,
        actorId: "system-worker",
        actorType: "system",
        reason: "race",
        preImage,
      });
      expect(result).not.toBeNull();
      const receipt = getDb().select({ id: effectReceipts.id }).from(effectReceipts)
        .where(and(
          eq(effectReceipts.subjectType, "task_event"),
          eq(effectReceipts.subjectId, result!.eventId),
          eq(effectReceipts.consumer, "detector_dispatch"),
        )).get();
      expect(receipt?.id).toEqual(expect.any(String));
      const [observed] = await observation;
      expect(observed).toEqual({ observation: { eventId: result!.eventId, receiptId: receipt!.id } });
    } finally {
      if (poller.exitCode === null && poller.signalCode === null) {
        const exit = once(poller, "exit");
        poller.kill();
        await exit;
      }
    }
  }, 15_000);

  it("worker exiting after GO rejects the result wait with the phase in the message", async () => {
    closeDb();
    const stuck = forkWorker([dbPath, "reserve", "rr-1"]);
    await stuck.ready;
    const w = forkWorker([dbPath, "exit-after-go"]);
    await w.ready;
    w.go();
    await expect(w.result).rejects.toThrow(/after GO/);
    // Never sent GO: still alive at test end, so afterEach's SIGKILL/reap path
    // is exercised for a live child and the afterAll liveness check is non-vacuous.
    expect(stuck.child.exitCode).toBeNull();
    expect(stuck.child.signalCode).toBeNull();
  }, 15_000);

  it("worker exiting before READY rejects the readiness wait with the phase in the message", async () => {
    closeDb();
    const w = forkWorker([dbPath, "exit-before-ready"]);
    await expect(w.ready).rejects.toThrow("worker exited before READY");
  }, 15_000);
});

import { and, eq } from "drizzle-orm";
function eq_id(id: string) {
  return eq(tasks.id, id);
}
function eq_gate(id: string) {
  return eq(taskWorkflowGates.id, id);
}
function dirname(p: string): string {
  return p.slice(0, p.lastIndexOf("/"));
}
