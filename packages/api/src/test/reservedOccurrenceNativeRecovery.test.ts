/** Native WAL process-crash and first-claim races; service authorization is stubbed explicitly. */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { useCompiledApi } from "./compiledApiFixture.js";

const compiled = useCompiledApi();
const workerPath = join(import.meta.dirname, "fixtures", "reserved-occurrence-native-worker.mjs");
// Retain raw barriers/results (including failures) for the owner to archive.
const evidenceRoot = process.env.ORCY_NATIVE_EVIDENCE_DIR ?? mkdtempSync(join(tmpdir(), "orcy-reserved-native-"));
mkdirSync(evidenceRoot, { recursive: true });
// Bytecode cache shared by this suite's cold child processes; module evaluation, DBs and PIDs stay per-process.
// Created lazily on the first child spawn so skipped/empty discovery creates nothing to clean up.
// Disabled under V8 coverage or Node's compile-cache disable flag; ambient NODE_COMPILE_CACHE never leaks to child.
const compileCacheOptOut = Boolean(process.env.NODE_V8_COVERAGE || process.env.NODE_DISABLE_COMPILE_CACHE);
let compileCacheDir: string | undefined;
let sequence = 0;
interface Proof {
  pid: number; workerId: string; journalMode: string; busyTimeout: number; error?: string;
  phase?: string; inTransaction?: boolean; nativeRowCount?: number; nativeChanges?: number; sql?: string;
  existedBeforeInit?: boolean; timings?: Record<string, number>; epochs?: Record<string, number>;
  occurrence?: { state: string; lease_owner: string | null }; result: Record<string, unknown>;
}
interface Seed { scheduleId: string; habitatId: string }
interface Occurrence {
  id: string; scheduled_task_id: string; scheduled_for: string; ordinal: number; attempt_id: string;
  state: string; lease_owner: string | null; lease_expires_at: string | null; schedule_revision: string; result: string | null;
}
interface Snapshot {
  occurrence: Occurrence; occurrenceCount: number; attempts: number; coordination: { id: string; state: string }[];
  consumption: { run_count: number; enabled: number; next_run_at: string; last_run_at: string };
  missions: number; tasks: number; handlerCalls: number; handlerPids: number[]; journalMode: unknown;
}
interface Exit { code: number | null; signal: NodeJS.Signals | null; error?: string }
interface ProcessRun {
  child: ChildProcess; output: string; marker: string; release: string; exited: Promise<Exit>; diagnostics: () => string;
  action: string; directory: string;
}
interface InterleavingEvent { directory: string; event: string; epochMs: number; pid?: number; action?: string; detail?: string }
const interleavingEvents: InterleavingEvent[] = [];
const pendingWriteErrors: unknown[] = [];
function recordEvent(run: { directory: string; action: string; child: ChildProcess }, event: string, detail?: string): void {
  interleavingEvents.push({ directory: run.directory, event, epochMs: Date.now(), pid: run.child.pid, action: run.action, detail });
}
const children = new Set<ProcessRun>();
function start(directory: string, dbPath: string, action: string, options: Record<string, unknown> = {}): ProcessRun {
  if (!compileCacheOptOut) compileCacheDir ??= mkdtempSync(join(tmpdir(), "orcy-native-cc-"));
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.NODE_COMPILE_CACHE;
  if (compileCacheDir) childEnv.NODE_COMPILE_CACHE = compileCacheDir;
  childEnv.JWT_SECRET = "native-recovery-test-secret-0123456789abcdef0123456789abcdef";
  const prefix = join(directory, `${++sequence}-${action}`);
  const output = `${prefix}-result.json`, marker = `${prefix}-barrier.json`, release = `${prefix}-release`;
  const spawnedAtEpochMs = Date.now();
  const child = spawn(process.execPath, [workerPath, compiled.distDir, dbPath, action,
    JSON.stringify({ ...options, output, marker, release, spawnEpochMs: spawnedAtEpochMs })], {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let diagnostics = "";
  let processRun!: ProcessRun;
  interleavingEvents.push({ directory, event: "spawn", epochMs: spawnedAtEpochMs, pid: child.pid, action });
  child.stdout?.on("data", (chunk: Buffer) => { diagnostics = (diagnostics + chunk.toString()).slice(-16_000); });
  child.stderr?.on("data", (chunk: Buffer) => { diagnostics = (diagnostics + chunk.toString()).slice(-16_000); });
  const exited = new Promise<Exit>((resolve) => {
    let settled = false;
    child.once("error", (error) => {
      const hasProcess = child.pid !== undefined;
      recordEvent(processRun, hasProcess ? "child-error" : "spawn-error", error.message);
      if (!hasProcess && !settled) {
        settled = true;
        resolve({ code: null, signal: null, error: error.message });
      }
    });
    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      try { writeFileSync(`${prefix}-stdio.txt`, diagnostics); }
      catch (error) { pendingWriteErrors.push(error); }
      recordEvent(processRun, "exit", `code=${code} signal=${signal}`);
      resolve({ code, signal });
    });
  });
  processRun = { child, output, marker, release, exited, diagnostics: () => diagnostics, action, directory };
  children.add(processRun);
  return processRun;
}
async function bounded<T>(promise: Promise<T>, label: string, milliseconds = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), milliseconds);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
async function finish(run: ProcessRun): Promise<Proof> {
  const exit = await bounded(run.exited, `native child ${run.child.pid}`);
  expect(exit, run.diagnostics()).toEqual({ code: 0, signal: null });
  const proof = JSON.parse(readFileSync(run.output, "utf8")) as Proof;
  expect(proof.error).toBeUndefined();
  expect(proof.pid).not.toBe(process.pid);
  expect(proof.workerId).toContain(`-${proof.pid}-`);
  expect(proof.journalMode).toBe("wal");
  expect(proof.busyTimeout).toBe(5000);
  return proof;
}
async function barrier(run: ProcessRun): Promise<Proof> {
  await bounded((async () => {
    while (!existsSync(run.marker)) {
      if (run.child.exitCode !== null || run.child.signalCode !== null) {
        throw new Error(`Child exited before barrier: ${run.diagnostics()}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })(), `native barrier ${run.child.pid}`);
  const proof = JSON.parse(readFileSync(run.marker, "utf8")) as Proof;
  interleavingEvents.push({
    directory: run.directory, event: "barrier-observed", epochMs: Date.now(),
    pid: run.child.pid, action: run.action, detail: proof.phase,
  });
  expect(proof.pid).not.toBe(process.pid);
  expect(proof.workerId).toContain(`-${proof.pid}-`);
  expect(proof.journalMode).toBe("wal");
  expect(proof.busyTimeout).toBe(5000);
  expect(proof.inTransaction).toBe(false);
  return proof;
}
afterEach(async () => {
  const cleanupErrors: unknown[] = [];
  try {
    for (const run of children) {
      try {
        if (run.child.exitCode === null && run.child.signalCode === null) {
          recordEvent(run, "cleanup-sigkill");
          run.child.kill("SIGKILL");
        }
        await bounded(run.exited, "cleanup native child", 5000);
      } catch (error) { cleanupErrors.push(error); }
    }
  } finally {
    children.clear();
  }
  cleanupErrors.push(...pendingWriteErrors.splice(0));
  const byDir = new Map<string, InterleavingEvent[]>();
  for (const event of interleavingEvents) {
    const list = byDir.get(event.directory) ?? [];
    list.push(event);
    byDir.set(event.directory, list);
  }
  interleavingEvents.length = 0;
  for (const [directory, events] of byDir) {
    try { writeFileSync(join(directory, "interleaving-events.json"), JSON.stringify(events, null, 2)); }
    catch (error) { cleanupErrors.push(error); }
  }
  if (cleanupErrors.length > 0) {
    throw new Error(
      `Native cleanup/write failures: ${cleanupErrors.map((e) => (e as Error)?.message ?? String(e)).join("; ")}`,
      { cause: cleanupErrors },
    );
  }
});
afterAll(() => {
  if (compileCacheDir) rmSync(compileCacheDir, { recursive: true, force: true });
});
const seedTemplates = new Map<string, { dbPath: string; seed: Seed }>();
async function seed(directory: string, shape: string, scheduleType: string): Promise<{ dbPath: string; seed: Seed }> {
  mkdirSync(directory, { recursive: true });
  const dbPath = join(directory, "native.db");
  const key = `${shape}-${scheduleType}`;
  let template = seedTemplates.get(key);
  if (!template) {
    // Built once per (shape, scheduleType) by the real seed worker + production initDb; never mutated afterwards.
    const templateRoot = join(evidenceRoot, "_seed-templates");
    mkdirSync(templateRoot, { recursive: true });
    const templateDir = mkdtempSync(join(templateRoot, `${key}-`));
    const templateDbPath = join(templateDir, "native.db");
    const buildRuns: ProcessRun[] = [];
    let db: InstanceType<typeof Database> | undefined;
    try {
      const run = start(templateDir, templateDbPath, "seed", { shape, scheduleType, caseName: `seed-template-${key}` });
      buildRuns.push(run);
      const proof = await finish(run);
      db = new Database(templateDbPath);
      // Match the checkpointed-template contract: a busy checkpoint must never cache an incomplete main-file copy.
      expect(db.pragma("wal_checkpoint(TRUNCATE)")).toEqual([expect.objectContaining({ busy: 0 })]);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
      db.close();
      db = undefined;
      expect(!existsSync(`${templateDbPath}-wal`) || statSync(`${templateDbPath}-wal`).size === 0).toBe(true);
      template = { dbPath: templateDbPath, seed: proof.result as unknown as Seed };
      seedTemplates.set(key, template);
    } catch (error) {
      seedTemplates.delete(key);
      try { db?.close(); } catch (closeError) { pendingWriteErrors.push(closeError); }
      let allExited = true;
      for (const run of buildRuns) {
        try {
          if (run.child.exitCode === null && run.child.signalCode === null) {
            recordEvent(run, "cleanup-sigkill");
            run.child.kill("SIGKILL");
          }
          await bounded(run.exited, "terminate failed template seed child", 5000);
        } catch (cleanupError) {
          allExited = false;
          pendingWriteErrors.push(cleanupError);
        }
      }
      // Remove the failed template directory only after every child that used it has exited.
      if (allExited && dirname(templateDir) === templateRoot) {
        try {
          const failureDir = mkdtempSync(join(templateRoot, `${key}-failed-`));
          for (const name of readdirSync(templateDir)) {
            const src = join(templateDir, name);
            if (statSync(src).isFile()) copyFileSync(src, join(failureDir, name));
          }
          for (const event of interleavingEvents) {
            if (event.directory === templateDir) event.directory = failureDir;
          }
          for (const run of buildRuns) run.directory = failureDir;
          rmSync(templateDir, { recursive: true, force: true });
        } catch (cleanupError) { pendingWriteErrors.push(cleanupError); }
      }
      throw error;
    }
  }
  // Each scenario owns an independent private copy; the immutable template itself is never opened by scenario children.
  copyFileSync(template.dbPath, dbPath);
  expect(statSync(dbPath).ino).not.toBe(statSync(template.dbPath).ino);
  expect(statSync(dbPath).size).toBe(statSync(template.dbPath).size);
  interleavingEvents.push({ directory, event: "seed-template-copy", epochMs: Date.now(), detail: key });
  return { dbPath, seed: template.seed };
}
function readState(dbPath: string, seed: Seed): Snapshot {
  // Separate native connection while child processes are paused: this proves
  // committed visibility independently of their return values or in-memory rows.
  const db = new Database(dbPath);
  db.pragma("busy_timeout = 5000");
  try {
    const occurrence = db.prepare("SELECT * FROM scheduled_occurrences WHERE scheduled_task_id = ?").get(seed.scheduleId) as Occurrence;
    const missions = (db.prepare("SELECT count(*) AS n FROM missions WHERE habitat_id = ?").get(seed.habitatId) as { n: number }).n;
    const tasks = (db.prepare("SELECT count(*) AS n FROM tasks t JOIN missions m ON m.id = t.mission_id WHERE m.habitat_id = ?")
      .get(seed.habitatId) as { n: number }).n;
    return {
      occurrence,
      occurrenceCount: (db.prepare("SELECT count(*) AS n FROM scheduled_occurrences WHERE scheduled_task_id = ?").get(seed.scheduleId) as { n: number }).n,
      attempts: occurrence ? (db.prepare("SELECT count(*) AS n FROM task_creation_attempts WHERE source_scope_id = ?").get(occurrence.id) as { n: number }).n : 0,
      coordination: occurrence ? db.prepare("SELECT id, state FROM task_creation_attempts WHERE source_scope_id = ? AND attempt_key = 'occurrence'")
        .all(occurrence.id) as { id: string; state: string }[] : [],
      consumption: db.prepare("SELECT run_count, enabled, next_run_at, last_run_at FROM scheduled_tasks WHERE id = ?").get(seed.scheduleId) as Snapshot["consumption"],
      missions, tasks, journalMode: db.pragma("journal_mode", { simple: true }),
      handlerCalls: (db.prepare("SELECT count(*) AS n FROM fixture_handler_invocations WHERE schedule_id = ?").get(seed.scheduleId) as { n: number }).n,
      handlerPids: (db.prepare("SELECT worker_pid FROM fixture_handler_invocations WHERE schedule_id = ? ORDER BY id").all(seed.scheduleId) as { worker_pid: number }[])
        .map((row) => row.worker_pid),
    };
  } finally { db.close(); }
}
function checkpoint(directory: string, label: string, snapshot: Snapshot): void {
  writeFileSync(join(directory, `${label}-independent-state.json`), JSON.stringify(snapshot, null, 2));
}
function expectSameReservation(before: Snapshot, after: Snapshot): void {
  expect(after.occurrence).toMatchObject({ id: before.occurrence.id, scheduled_task_id: before.occurrence.scheduled_task_id,
    scheduled_for: before.occurrence.scheduled_for, ordinal: before.occurrence.ordinal,
    attempt_id: before.occurrence.attempt_id, schedule_revision: before.occurrence.schedule_revision });
  expect(after.occurrenceCount).toBe(1);
  expect(after.coordination).toHaveLength(1);
  expect(after.consumption).toEqual(before.consumption);
}
function expectPublished(state: Snapshot, shape: string): void {
  expect(state.journalMode).toBe("wal");
  expect(state.occurrence.state).toBe("published");
  expect(state.coordination).toEqual([{ id: state.occurrence.attempt_id, state: "created" }]);
  expect(state.missions).toBe(shape === "handler" ? 0 : 1);
  expect(state.tasks).toBe(shape === "handler" ? 0 : 1);
  expect(state.handlerCalls).toBe(shape === "handler" ? 1 : 0);
  expect(state.attempts).toBe(shape === "handler" ? 1 : 2);
}
const crashCases = [
  { entry: "manual", scheduleType: "once", shape: "inline" },
  { entry: "manual", scheduleType: "interval", shape: "inline" },
  { entry: "poll", scheduleType: "once", shape: "inline" },
  { entry: "poll", scheduleType: "interval", shape: "inline" },
  { entry: "manual", scheduleType: "once", shape: "template" },
  { entry: "manual", scheduleType: "once", shape: "handler" },
];
describe("reserved occurrence native WAL recovery", () => {
  it.each(crashCases)("survives reservation COMMIT SIGKILL: $entry $scheduleType $shape, with a positive control", async ({ entry, scheduleType, shape }) => {
    const directory = mkdtempSync(join(evidenceRoot, `${entry}-${scheduleType}-${shape}-`));
    const setup = await seed(directory, shape, scheduleType);
    const original = start(directory, setup.dbPath, "publish", { scheduleId: setup.seed.scheduleId, entry, barrier: "commit" });
    expect((await barrier(original)).phase).toBe("reservation_COMMIT_returned");
    const reserved = readState(setup.dbPath, setup.seed);
    checkpoint(directory, "reserved-before-kill", reserved);
    expect(reserved.occurrence).toMatchObject({ state: "reserved", lease_owner: null, lease_expires_at: null, ordinal: 0 });
    expect(reserved.coordination).toEqual([{ id: reserved.occurrence.attempt_id, state: "pending" }]);
    expect(reserved.attempts).toBe(1);
    expect(reserved.consumption).toMatchObject({ run_count: 1, enabled: scheduleType === "once" ? 0 : 1 });
    expect([reserved.missions, reserved.tasks, reserved.handlerCalls]).toEqual([0, 0, 0]);
    if (entry === "manual") expect(JSON.parse(reserved.occurrence.schedule_revision)._manualTrigger)
      .toMatchObject({ actorId: "native-manual-actor", scheduledFor: "2000-01-01T00:00:00.000Z" });
    recordEvent(original, "sigkill");
    original.child.kill("SIGKILL");
    expect((await bounded(original.exited, "reservation SIGKILL")).signal).toBe("SIGKILL");
    const recoveryProof = await finish(start(directory, setup.dbPath, "recover", { scheduleId: setup.seed.scheduleId }));
    const recovered = readState(setup.dbPath, setup.seed);
    checkpoint(directory, "recovered-after-restart", recovered);
    expectSameReservation(reserved, recovered);
    expectPublished(recovered, shape);
    if (shape === "handler") expect(recovered.handlerPids).toEqual([recoveryProof.pid]);
    const replay = await finish(start(directory, setup.dbPath, "replay", { scheduleId: setup.seed.scheduleId }));
    expect(replay.result).toMatchObject({ replayed: true, occurrenceId: reserved.occurrence.id, occurrenceState: "published" });
    expect(readState(setup.dbPath, setup.seed)).toEqual(recovered);

    const controlDirectory = join(directory, "positive-control");
    const control = await seed(controlDirectory, shape, scheduleType);
    await finish(start(controlDirectory, control.dbPath, "publish", { scheduleId: control.seed.scheduleId, entry }));
    const published = readState(control.dbPath, control.seed);
    checkpoint(controlDirectory, "published-without-kill", published);
    expectPublished(published, shape);
    expect(published.consumption.run_count).toBe(1);
  }, 90_000);

  it.each(["recovery", "original"] as const)("only the %s first-claim winner executes while the other process is paused", async (winner) => {
    const directory = mkdtempSync(join(evidenceRoot, `race-${winner}-`));
    const setup = await seed(directory, "handler", "once");
    const original = start(directory, setup.dbPath, "publish", { scheduleId: setup.seed.scheduleId, entry: "manual", barrier: "commit" });
    await barrier(original);
    const reserved = readState(setup.dbPath, setup.seed);
    const recovery = start(directory, setup.dbPath, "recover", { scheduleId: setup.seed.scheduleId,
      ...(winner === "original" ? { barrier: "scan" } : {}) });
    expect(recovery.child.pid).not.toBe(original.child.pid);
    let originalProof: Proof, recoveryProof: Proof;
    if (winner === "original") {
      const scanned = await barrier(recovery);
      expect(scanned).toMatchObject({ phase: "native_reserved_scan_returned", nativeRowCount: 1, occurrence: { state: "reserved" } });
      expect(scanned.sql).toContain("order by");
      writeFileSync(original.release, "release original after the real recovery SELECT");
      recordEvent(original, "release");
      originalProof = await finish(original);
      writeFileSync(recovery.release, "return the real stale rows and attempt the CAS");
      recordEvent(recovery, "release");
      recoveryProof = await finish(recovery);
      expect(recoveryProof.result).toMatchObject({ scanned: 1, terminalized: 0, skipped: 1,
        details: [{ occurrenceId: reserved.occurrence.id, publication: "illegal_source_state" }] });
    } else {
      recoveryProof = await finish(recovery);
      expect(recoveryProof.result).toMatchObject({ scanned: 1, terminalized: 1 });
      writeFileSync(original.release, "release original after recovery completed");
      recordEvent(original, "release");
      originalProof = await finish(original);
    }
    const completed = readState(setup.dbPath, setup.seed);
    checkpoint(directory, "race-completed", completed);
    expectSameReservation(reserved, completed);
    expectPublished(completed, "handler");
    expect(recoveryProof.workerId).not.toBe(originalProof.workerId);
    expect(completed.handlerPids).toEqual([winner === "original" ? originalProof.pid : recoveryProof.pid]);
  }, 90_000);

  it.each([false, true])("recovers after SIGKILL immediately after initial claim; persistent guard mismatch=$0", async (mismatch) => {
    const directory = mkdtempSync(join(evidenceRoot, `claim-kill-${mismatch}-`));
    const setup = await seed(directory, "inline", "once");
    const original = start(directory, setup.dbPath, "publish", { scheduleId: setup.seed.scheduleId, entry: "manual", barrier: "commit" });
    await barrier(original);
    const reserved = readState(setup.dbPath, setup.seed);
    recordEvent(original, "sigkill");
    original.child.kill("SIGKILL");
    await bounded(original.exited, "original killed before claim");
    if (mismatch) {
      const db = new Database(setup.dbPath);
      try { db.prepare("UPDATE scheduled_tasks SET mission_title = ? WHERE id = ?").run("Actual persistent schedule edit", setup.seed.scheduleId); }
      finally { db.close(); }
    }
    const recovery = start(directory, setup.dbPath, "recover", { scheduleId: setup.seed.scheduleId, barrier: "claim",
      recoveryOptions: { now: "2020-01-01T00:00:00.000Z", leaseDurationMs: 1 } });
    const claimed = await barrier(recovery);
    expect(claimed).toMatchObject({ phase: "native_initial_claim_committed", nativeChanges: 1,
      occurrence: { state: "publishing", lease_owner: claimed.workerId } });
    const afterClaim = readState(setup.dbPath, setup.seed);
    checkpoint(directory, "claimed-before-kill", afterClaim);
    expectSameReservation(reserved, afterClaim);
    expect([afterClaim.missions, afterClaim.tasks]).toEqual([0, 0]);
    recordEvent(recovery, "sigkill");
    recovery.child.kill("SIGKILL");
    expect((await bounded(recovery.exited, "initial claim SIGKILL")).signal).toBe("SIGKILL");
    for (let pass = 1; pass <= (mismatch ? 3 : 1); pass++) {
      const proof = await finish(start(directory, setup.dbPath, "expired", { scheduleId: setup.seed.scheduleId,
        recoveryOptions: { now: `2020-01-01T00:00:0${pass}.000Z`, leaseDurationMs: 1, maxReclaims: 2 } }));
      expect(proof.result).toMatchObject({ scanned: 1, reclaimed: 1 });
      const state = readState(setup.dbPath, setup.seed);
      checkpoint(directory, `expired-restart-pass-${pass}`, state);
      expectSameReservation(reserved, state);
      if (!mismatch) expectPublished(state, "inline");
      else {
        expect(JSON.parse(state.occurrence.result!).reclaimCount).toBe(pass);
        expect(state.occurrence.state).toBe(pass === 3 ? "rejected" : "publishing");
        expect([state.missions, state.tasks]).toEqual([0, 0]);
        if (pass === 3) {
          expect(proof.result).toMatchObject({ exhausted: 1, terminalized: 1 });
          expect(JSON.parse(state.occurrence.result!)).toMatchObject({ reason: "recovery_exhausted", reclaimCount: 3 });
          expect(state.coordination).toEqual([{ id: reserved.occurrence.attempt_id, state: "batch_rejected" }]);
        } else {
          expect(proof.result).toMatchObject({ resumable: 1, details: [{ resume: "schedule_guard_mismatch" }] });
        }
      }
    }
  }, 90_000);
});
