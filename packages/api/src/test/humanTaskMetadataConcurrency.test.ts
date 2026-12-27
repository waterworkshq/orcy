/**
 * REAL cross-process write overlap for the task-metadata save core
 * (services/tasks/humanTaskMetadata.ts) — GREEN characterization; the overlap
 * evidence is the deliverable.
 *
 * A holder child process holds a genuine `BEGIN IMMEDIATE` reservation on the
 * file DB while a saver child process runs the production
 * `saveTaskMetadataWithClient` on its OWN connection. Barriers (HELD before
 * SAVE is sent; SAVING before RELEASE is sent) show the save was launched
 * against a held reservation — SAVING is a pre-BEGIN ack, so parent-side
 * receipt order alone does not prove the saver's BEGIN IMMEDIATE blocked
 * under the hold. Cases (a)–(e) therefore claim only that the launched
 * save's outcome is evaluated against the holder's committed
 * in-reservation write (committed-authority/eligibility/version
 * revalidation and single-writer event outcomes; PRD E2/E3/E6), without
 * claiming proven BEGIN IMMEDIATE lock-wait overlap. Actual SQLite
 * contention is proven only where a bounded CONTENTION refusal arrives
 * before RELEASED (case (f) and its write-payload variants; see
 * meetsSqliteContentionProof). Case (f-http) proves the same bounded-wait
 * exhaustion via its 503 response arriving before RELEASE is sent. The
 * holder commits its RELEASE payload
 * INSIDE the open reservation, so committed state is what the launched
 * saver's prechecks re-evaluate.
 *
 * # Why forked children (not two connections on one loop)
 *
 * better-sqlite3 is synchronous: a save on the parent's event loop blocks the
 * parent for the whole busy_timeout (db/index.ts:294), so the parent could
 * never order RELEASE — the waiting save must live in its own process
 * (the findingTriageLifecycleConcurrency.test.ts IPC pattern, WITHOUT its
 * authority bypass: the saver runs against real persisted authority).
 *
 * GROUND anchors per case: PRD E2 (authority re-read under the reservation),
 * E3 (eligibility re-check), E6 (one BEGIN IMMEDIATE reservation; busy/lock
 * acquisition failures map to 503 with no retry), E11 (honest discriminators).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fork, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { eq, sql } from "drizzle-orm";
import { closeDb, getDb, initDb } from "../db/index.js";
import { useCompiledApi } from "./compiledApiFixture.js";
import { openNativeTestDb, type NativeTestDbHandle } from "./helpers/nativeTestDb.js";
import { missions, taskEvents, tasks, users } from "../db/schema/index.js";
import * as orgRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as memberRepo from "../repositories/teamMember.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as agentRepo from "../repositories/agent.js";
import { computeMetadataEditIdentityWithClient } from "../services/tasks/humanTaskMetadata.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";

const compiledApi = useCompiledApi();
const WORKER = join(import.meta.dirname, "fixtures", "human-task-metadata-worker.mjs");

// ---------------------------------------------------------------------------
// IPC harness — deadlines on every wait, cleanup on every failure path
// ---------------------------------------------------------------------------

interface SaverOutcome {
  ok: boolean;
  changed?: boolean;
  code?: string;
  currentVersion?: number;
}

interface WorkerMessage {
  type: "READY" | "HELD" | "SAVING" | "RESULT" | "RELEASED" | "WORKER_ERROR";
  result?: SaverOutcome;
  message?: string;
}

interface Forked {
  child: ChildProcess;
  ready: Promise<void>;
  exited: Promise<void>;
}

const liveChildren: Array<{ child: ChildProcess; exited: Promise<void> }> = [];

async function stopChildren(targets: Array<{ child: ChildProcess; exited: Promise<void> }>): Promise<void> {
  for (const { child } of targets) {
    if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill("SIGKILL");
  }
  if (targets.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(targets.map(({ exited }) => exited)),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_000); }),
  ]);
  clearTimeout(timer);
}

function forkWorker(label: string, argv: string[], order: string[]): Forked {
  const child = fork(WORKER, [compiledApi.distDir, ...argv], {
    execArgv: [],
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  liveChildren.push({ child, exited });
  child.stderr?.on("data", (chunk: Buffer) => {
    console.warn(`[metadata-overlap worker-${label} stderr]:`, chunk.toString());
  });
  const ready = new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off("message", onMessage);
      child.off("exit", onExit);
      reject(new Error(`timeout (30000ms) waiting for worker-${label} READY`));
    }, 30_000);
    const onMessage = (msg: WorkerMessage): void => {
      if (settled) return;
      if (msg?.type === "READY") {
        settled = true;
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", onExit);
        resolve();
      } else if (msg?.type === "WORKER_ERROR") {
        settled = true;
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", onExit);
        reject(new Error(`worker-${label} failed at boot: ${msg.message}`));
      }
    };
    const onExit = (code: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`worker-${label} exited (code=${code}, signal=${signal}) before READY`));
    };
    child.on("message", onMessage);
    child.on("exit", onExit);
  });
  void order; // order is captured in waitFor below
  return { child, ready, exited };
}

/** Waits for a worker message type with a hard IPC deadline; records arrival order. */
function waitFor(child: ChildProcess, type: WorkerMessage["type"], label: string, order: string[], timeoutMs = 30_000): Promise<WorkerMessage> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off("message", onMessage);
      child.off("exit", onExit);
      reject(new Error(`timeout (${timeoutMs}ms) waiting for worker-${label} ${type}`));
    }, timeoutMs);
    const onMessage = (msg: WorkerMessage): void => {
      if (settled) return;
      if (msg?.type === type) {
        settled = true;
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", onExit);
        order.push(type);
        resolve(msg);
      } else if (msg?.type === "WORKER_ERROR") {
        settled = true;
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", onExit);
        reject(new Error(`worker-${label} error while waiting for ${type}: ${msg.message}`));
      }
    };
    const onExit = (code: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`worker-${label} exited (code=${code}, signal=${signal}) while waiting for ${type}`));
    };
    child.on("message", onMessage);
    child.on("exit", onExit);
  });
}

// ---------------------------------------------------------------------------
// Fixture — team habitat, current editor member, pending unassigned task
// (PRD E2 team rule + E3 editable shape; the T3 persistence suite owns the
// personal-habitat shape)
// ---------------------------------------------------------------------------

interface Fixture {
  member: string;
  teamId: string;
  habitatId: string;
  missionId: string;
  taskId: string;
  expectedVersion: number;
  expectedTaskIdentity: string;
}

function setup(): Fixture {
  const db = getDb();
  const member = randomUUID();
  db.insert(users).values({ id: member, username: member, passwordHash: "fixture", role: "editor" }).run();
  const org = orgRepo.createOrganization({ name: "Metadata overlap", slug: randomUUID() });
  const team = teamRepo.createTeam({ organizationId: org.id, name: "Overlap team", slug: randomUUID() });
  memberRepo.addMember({ teamId: team.id, userId: member, role: "member" });
  const habitat = habitatRepo.createHabitat({ name: "Metadata overlap habitat", teamId: team.id });
  columnRepo.createColumn({ habitatId: habitat.id, name: "Backlog", order: 0, requiresClaim: false });
  const mission = missionRepo.createMission({ habitatId: habitat.id, title: "Mission", createdBy: "fixture" });
  const task = taskRepo.createTask({ missionId: mission.id, title: "Task", description: "body", priority: "medium", createdBy: "fixture" });
  const row = db.select().from(tasks).where(eq(tasks.id, task.id)).get()!;
  return {
    member,
    teamId: team.id,
    habitatId: habitat.id,
    missionId: mission.id,
    taskId: task.id,
    expectedVersion: row.version,
    expectedTaskIdentity: computeMetadataEditIdentityWithClient(db, {
      taskId: task.id,
      missionId: mission.id,
      habitatId: habitat.id,
      createdAt: row.createdAt,
    }),
  };
}

function taskRow(taskId: string) {
  return taskRepo.getTaskById(taskId)!;
}
function updatedEvents(taskId: string) {
  return getDb().select().from(taskEvents).where(eq(taskEvents.taskId, taskId)).all().filter((e) => e.action === "updated");
}

// ---------------------------------------------------------------------------
// One overlap case: HELD barrier -> SAVE (SAVING ack) -> RELEASE -> RESULT.
// SAVING is a pre-BEGIN ack: its arrival proves the save was launched against
// the open hold, not that its BEGIN IMMEDIATE blocked under the hold —
// lock-wait claims need meetsSqliteContentionProof (see case f).
// `releaseAfterResult` (case f) holds past the saver's bounded wait instead:
// the holder releases only after the short-timeout saver has already refused.
// ---------------------------------------------------------------------------

/** Mechanical proof of SQLite contention: a CONTENTION outcome (reachable
 * only when BEGIN IMMEDIATE itself fails on busy/lock) whose RESULT arrives
 * after HELD/SAVING but before RELEASED, i.e. the refusal was observed while
 * the holder still held the reservation. */
function meetsSqliteContentionProof(result: SaverOutcome, order: string[]): boolean {
  const held = order.indexOf("HELD");
  const saving = order.indexOf("SAVING");
  const res = order.indexOf("RESULT");
  const released = order.indexOf("RELEASED");
  return (
    result.ok === false &&
    result.code === "CONTENTION" &&
    held !== -1 &&
    saving !== -1 &&
    res !== -1 &&
    released !== -1 &&
    held < saving &&
    saving < res &&
    res < released
  );
}

interface OverlapCaseOptions {
  payload: { kind: string; missionId?: string; teamId?: string; agentId?: string; title?: string };
  saverTitle?: string;
  shortTimeoutSaver?: boolean;
  releaseAfterResult?: boolean;
}

async function overlapCase(f: Fixture, options: OverlapCaseOptions): Promise<{ result: SaverOutcome; order: string[] }> {
  closeDb(); // fork against a clean lock state; re-open post-race for assertions
  const order: string[] = [];
  const holder = forkWorker("holder", [dbPath, f.taskId, f.member], order);
  const saver = forkWorker("saver", [dbPath, f.taskId, f.member], order);
  try {
    await Promise.all([holder.ready, saver.ready]);
    const held = waitFor(holder.child, "HELD", "holder", order);
    holder.child.send({ type: "HOLD" });
    await held;
    if (options.shortTimeoutSaver) saver.child.send({ type: "SHORT_TIMEOUT" });
    // Subscribe before SAVE: RESULT can arrive before RELEASED is observed.
    const result = waitFor(saver.child, "RESULT", "saver", order);
    const sequence = (async () => {
      const saving = waitFor(saver.child, "SAVING", "saver", order);
      saver.child.send({
        type: "SAVE",
        input: {
          expectedVersion: f.expectedVersion,
          expectedTaskIdentity: f.expectedTaskIdentity,
          title: options.saverTitle ?? "Saver title",
        },
      });
      await saving;
      // Case f holds until the saver has refused the bounded wait.
      if (options.releaseAfterResult) await result;
      const released = waitFor(holder.child, "RELEASED", "holder", order);
      holder.child.send({ type: "RELEASE", payload: options.payload });
      await released;
    })();
    // Observe both promises immediately, including when either worker fails.
    const [msg] = await Promise.all([result, sequence]);
    return { result: msg.result!, order };
  } finally {
    await stopChildren([holder, saver]);
  }
}

// ---------------------------------------------------------------------------
// Suite lifecycle
// ---------------------------------------------------------------------------

let dbHandle: NativeTestDbHandle | undefined;
let dbPath = "";
let app: HttpRuntimeHandle | undefined;
const priorEnv = Object.fromEntries(
  ["SLACK_SIGNING_SECRET", "DISCORD_PUBLIC_KEY", "ORCY_REGISTRATION_TOKEN", "HOST"].map((key) => [key, process.env[key]]),
);

beforeEach(async () => {
  dbHandle = await openNativeTestDb({ foreignKeys: true });
  dbPath = dbHandle.dbFile;
}, 120_000);

afterEach(async () => {
  await stopChildren(liveChildren.splice(0));
  try {
    await app?.close();
  } finally {
    app = undefined;
    if (dbHandle) await dbHandle.close();
    else closeDb();
    dbHandle = undefined;
    dbPath = "";
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

// Each case includes cold worker startup as well as SQLite overlap. Give the
// 30s phase-specific IPC deadlines time to report a missing message before
// Vitest's outer timeout, including on a contended runner.
describe("human task metadata save — real cross-process write overlap", { timeout: 60_000 }, () => {
  // GROUND: PRD E6/E11 — HELD strictly before SAVING: the save is launched against the open hold (no lock-wait claimed) and re-evaluates against committed state, succeeding.
  it("(a) a committed non-Task write under the hold lets a save launched against the hold succeed", async () => {
    const f = setup();
    const { result, order } = await overlapCase(f, {
      payload: { kind: "mission_title", missionId: f.missionId, title: "Renamed under hold" },
    });
    expect(order.indexOf("HELD")).toBeLessThan(order.indexOf("SAVING"));
    expect(result).toEqual({ ok: true, changed: true });
    await initDb(dbPath);
    const task = taskRow(f.taskId);
    expect(task).toMatchObject({ title: "Saver title", version: f.expectedVersion + 1, status: "pending" });
    const events = updatedEvents(f.taskId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorType: "human", actorId: f.member, fromStatus: "pending", toStatus: "pending" });
    expect(getDb().select().from(missions).where(eq(missions.id, f.missionId)).get()).toMatchObject({ title: "Renamed under hold" });
  });

  // GROUND: PRD E6 — exactly one writer commits on equal baselines: the holder's in-reservation save-equivalent commits; a save launched under the hold refuses VERSION_CONFLICT; exactly one updated event exists.
  it("(b) an in-reservation save-equivalent commits and a save launched under the hold refuses VERSION_CONFLICT", async () => {
    const f = setup();
    const { result, order } = await overlapCase(f, {
      payload: { kind: "raw_save", title: "Holder committed" },
    });
    expect(order.indexOf("HELD")).toBeLessThan(order.indexOf("SAVING"));
    expect(result).toEqual({ ok: false, code: "VERSION_CONFLICT", currentVersion: f.expectedVersion + 1 });
    await initDb(dbPath);
    const task = taskRow(f.taskId);
    expect(task).toMatchObject({ title: "Holder committed", version: f.expectedVersion + 1 });
    expect(updatedEvents(f.taskId)).toHaveLength(1); // the holder's write — the refused save added none
  });

  // GROUND: PRD E2 — authority is re-read under the reservation: membership revoked (task version untouched) while a save launched against the hold runs → FORBIDDEN, no task write, no event.
  it("(c) membership revoked under the hold → a save launched against the hold is FORBIDDEN", async () => {
    const f = setup();
    const { result, order } = await overlapCase(f, {
      payload: { kind: "membership_revoke", teamId: f.teamId },
    });
    expect(order.indexOf("HELD")).toBeLessThan(order.indexOf("SAVING"));
    expect(result).toEqual({ ok: false, code: "FORBIDDEN" });
    await initDb(dbPath);
    expect(taskRow(f.taskId)).toMatchObject({ title: "Task", version: f.expectedVersion, status: "pending" });
    expect(updatedEvents(f.taskId)).toHaveLength(0);
    expect(memberRepo.getMember(f.teamId, f.member)).toBeNull(); // the revocation really committed
  });

  // GROUND: PRD E3 — eligibility is re-checked under the reservation: a competing claim commits → a save launched against the hold is NOT_EDITABLE, the claim survives, no event from the refused save.
  it("(d) a competing claim under the hold → a save launched against the hold is NOT_EDITABLE", async () => {
    const f = setup();
    const { agent } = agentRepo.createAgent({
      name: `metadata-overlap-${randomUUID()}`,
      type: "claude-code",
      domain: "fullstack",
      capabilities: [],
    });
    const { result, order } = await overlapCase(f, {
      payload: { kind: "claim", agentId: agent.id },
    });
    expect(order.indexOf("HELD")).toBeLessThan(order.indexOf("SAVING"));
    expect(result).toEqual({ ok: false, code: "NOT_EDITABLE" });
    await initDb(dbPath);
    expect(taskRow(f.taskId)).toMatchObject({ assignedAgentId: agent.id, status: "claimed" });
    expect(updatedEvents(f.taskId)).toHaveLength(0);
  });

  // GROUND: PRD E3 — a Mission archived under the hold (verified on the actual postimage row) → a save launched against the hold is NOT_EDITABLE.
  it("(e) the Mission archived under the hold → a save launched against the hold is NOT_EDITABLE", async () => {
    const f = setup();
    const { result, order } = await overlapCase(f, {
      payload: { kind: "mission_archive", missionId: f.missionId },
    });
    expect(order.indexOf("HELD")).toBeLessThan(order.indexOf("SAVING"));
    expect(result).toEqual({ ok: false, code: "NOT_EDITABLE" });
    await initDb(dbPath);
    expect(getDb().select().from(missions).where(eq(missions.id, f.missionId)).get()).toMatchObject({ isArchived: true });
    expect(taskRow(f.taskId)).toMatchObject({ title: "Task", version: f.expectedVersion });
    expect(updatedEvents(f.taskId)).toHaveLength(0);
  });

  // GROUND: PRD E6 — a bounded busy_timeout (300ms) exhausted while the reservation is still held → CONTENTION, no task write, no event; the holder released only after the refusal.
  it("(f) a short busy_timeout exhausted under a still-held reservation → CONTENTION", async () => {
    const f = setup();
    const { result, order } = await overlapCase(f, {
      payload: { kind: "none" },
      shortTimeoutSaver: true,
      releaseAfterResult: true,
    });
    expect(order.indexOf("HELD")).toBeLessThan(order.indexOf("SAVING"));
    // Overlap proof, mechanically: CONTENTION is reachable ONLY while another
    // connection holds the write lock (busyLike at BEGIN), and the refusal
    // (RESULT) arrives before the holder released — so the saver's BEGIN
    // attempt demonstrably ran inside the held reservation.
    expect(order.indexOf("RESULT")).toBeLessThan(order.indexOf("RELEASED"));
    expect(meetsSqliteContentionProof(result, order)).toBe(true);
    expect(result).toEqual({ ok: false, code: "CONTENTION" });
    await initDb(dbPath);
    expect(taskRow(f.taskId)).toMatchObject({ title: "Task", version: f.expectedVersion });
    expect(updatedEvents(f.taskId)).toHaveLength(0);
  });

  // GROUND: PRD E6 — the contention control with a real write committing inside the reservation: the bounded-wait saver refuses CONTENTION before release (meetsSqliteContentionProof) and the holder's write is the only one that landed.
  it.each([
    { label: "raw_save", payload: { kind: "raw_save", title: "Holder committed" } },
    { label: "mission_title", payload: { kind: "mission_title", title: "Renamed under hold" } },
  ])("($label) short busy_timeout exhausted under a still-held reservation → CONTENTION before release", async ({ label, payload }) => {
    const f = setup();
    const { result, order } = await overlapCase(f, {
      payload: payload.kind === "mission_title" ? { ...payload, missionId: f.missionId } : payload,
      shortTimeoutSaver: true,
      releaseAfterResult: true,
    });
    expect(meetsSqliteContentionProof(result, order)).toBe(true);
    expect(result).toEqual({ ok: false, code: "CONTENTION" });
    await initDb(dbPath);
    if (label === "raw_save") {
      expect(taskRow(f.taskId)).toMatchObject({ title: "Holder committed", version: f.expectedVersion + 1 });
      expect(updatedEvents(f.taskId)).toHaveLength(1); // holder's event only — the refused saver added none
    } else {
      expect(getDb().select().from(missions).where(eq(missions.id, f.missionId)).get()).toMatchObject({ title: "Renamed under hold" });
      expect(taskRow(f.taskId)).toMatchObject({ title: "Task", version: f.expectedVersion });
      expect(updatedEvents(f.taskId)).toHaveLength(0);
    }
  });

  // GROUND: PRD E6/E11 — negative control: a saver started only AFTER the holder released commits against post-release state, so the outcome (VERSION_CONFLICT, as in (b)) must NOT satisfy the contention proof.
  it("negative control: a saver started only after lock release fails the SQLite contention proof", async () => {
    const f = setup();
    closeDb(); // same clean-lock fork protocol as overlapCase
    const order: string[] = [];
    const holder = forkWorker("holder", [dbPath, f.taskId, f.member], order);
    const saver = forkWorker("saver", [dbPath, f.taskId, f.member], order);
    try {
      await Promise.all([holder.ready, saver.ready]);
      const held = waitFor(holder.child, "HELD", "holder", order);
      holder.child.send({ type: "HOLD" });
      await held;
      const released = waitFor(holder.child, "RELEASED", "holder", order);
      holder.child.send({ type: "RELEASE", payload: { kind: "raw_save", title: "Post-release holder committed" } });
      await released;
      // SAVE is sent only now — after RELEASED — so no lock-wait overlap is possible.
      // Observe both waiters together so a saver failure before SAVING cannot
      // leak an unhandled rejection from the RESULT waiter (overlapCase pattern).
      const savingPromise = waitFor(saver.child, "SAVING", "saver", order);
      const resultPromise = waitFor(saver.child, "RESULT", "saver", order);
      const observed = Promise.all([savingPromise, resultPromise]);
      saver.child.send({
        type: "SAVE",
        input: { expectedVersion: f.expectedVersion, expectedTaskIdentity: f.expectedTaskIdentity, title: "Negative control saver" },
      });
      const [, msg] = await observed;
      const result = msg.result!;
      expect(order.indexOf("HELD")).toBeLessThan(order.indexOf("RELEASED"));
      expect(order.indexOf("RELEASED")).toBeLessThan(order.indexOf("SAVING"));
      expect(order.indexOf("SAVING")).toBeLessThan(order.indexOf("RESULT"));
      expect(result).toEqual({ ok: false, code: "VERSION_CONFLICT", currentVersion: f.expectedVersion + 1 });
      expect(meetsSqliteContentionProof(result, order)).toBe(false);
      // Isolate each predicate clause: the live control above differs from (f)
      // in BOTH code and order, so deleting either the CONTENTION-code check
      // or the ordering checks from the predicate would leave it green.
      // Vary one dimension at a time (incl. the positive baseline):
      const contention = { ok: false, code: "CONTENTION" } as const;
      expect(meetsSqliteContentionProof({ ok: false, code: "VERSION_CONFLICT" }, ["HELD", "SAVING", "RESULT", "RELEASED"])).toBe(false); // code clause alone
      expect(meetsSqliteContentionProof(contention, ["HELD", "SAVING", "RESULT", "RELEASED"])).toBe(true); // positive baseline
      expect(meetsSqliteContentionProof(contention, ["HELD", "RELEASED", "SAVING", "RESULT"])).toBe(false); // ordering (post-release RESULT)
      expect(meetsSqliteContentionProof(contention, ["HELD", "SAVING", "RELEASED", "RESULT"])).toBe(false); // RESULT after RELEASED
      expect(meetsSqliteContentionProof(contention, ["SAVING", "HELD", "RESULT", "RELEASED"])).toBe(false); // SAVING before HELD
      expect(meetsSqliteContentionProof(contention, ["HELD", "RESULT", "SAVING", "RELEASED"])).toBe(false); // RESULT before SAVING
      expect(meetsSqliteContentionProof(contention, ["SAVING", "RESULT", "RELEASED"])).toBe(false); // HELD missing
      expect(meetsSqliteContentionProof(contention, ["HELD", "RESULT", "RELEASED"])).toBe(false); // SAVING missing
      expect(meetsSqliteContentionProof(contention, ["HELD", "SAVING", "RELEASED"])).toBe(false); // RESULT missing
      expect(meetsSqliteContentionProof(contention, ["HELD", "SAVING", "RESULT"])).toBe(false); // RELEASED missing
      expect(meetsSqliteContentionProof(contention, [])).toBe(false); // all missing
      await initDb(dbPath);
      expect(taskRow(f.taskId)).toMatchObject({ title: "Post-release holder committed", version: f.expectedVersion + 1 });
      expect(updatedEvents(f.taskId)).toHaveLength(1);
    } finally {
      await stopChildren([holder, saver]);
    }
  });

  // GROUND: PRD E6 — through the real HTTP app the same exhausted wait maps to 503 SERVICE_UNAVAILABLE with no retry: the row and events stay untouched (a retry would have applied the write after release).
  it("(f-http) through the real HTTP app the exhausted wait maps to 503 SERVICE_UNAVAILABLE without retrying", async () => {
    const f = setup();
    process.env.SLACK_SIGNING_SECRET = "metadata-overlap-slack-secret";
    process.env.DISCORD_PUBLIC_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    process.env.ORCY_REGISTRATION_TOKEN = "metadata-overlap-reg-token";
    delete process.env.HOST;
    app = await createHttpApplication({ logger: false });
    await app.installPluginRoutes([]);
    await app.finalize();
    const token = jwt.sign({ sub: f.member, username: f.member, role: "editor" }, getJwtSecret(), { issuer: "orcy", expiresIn: "1h" });
    // The app's own connection waits a bounded 300ms (the precedent of
    // findingTriageLifecycleConcurrency.test.ts:250) instead of production's 5s
    // so the held reservation exhausts it deterministically.
    getDb().run(sql`PRAGMA busy_timeout = 300`);

    const order: string[] = [];
    const holder = forkWorker("holder", [dbPath, f.taskId, f.member], order);
    try {
      await holder.ready;
      holder.child.send({ type: "HOLD" });
      await waitFor(holder.child, "HELD", "holder", order);

      const response = await app.inject({
        method: "PATCH",
        url: `/api/v1/tasks/${f.taskId}/metadata`,
        headers: { authorization: `Bearer ${token}` },
        payload: { expectedVersion: f.expectedVersion, expectedTaskIdentity: f.expectedTaskIdentity, title: "HTTP title" },
      });
      expect(response.statusCode).toBe(503);
      expect(response.json().code).toBe("SERVICE_UNAVAILABLE");
      // The message tells clients to retry — the Retry-After hint must be present
      // (pulse.ts contention precedent; absent retryAfterMs emits no header).
      expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);

      // No retry: the refused request left the row and events untouched.
      expect(taskRow(f.taskId)).toMatchObject({ title: "Task", version: f.expectedVersion });
      expect(updatedEvents(f.taskId)).toHaveLength(0);

      holder.child.send({ type: "RELEASE", payload: { kind: "none" } });
      await waitFor(holder.child, "RELEASED", "holder", order);

      // Still untouched after the reservation lifted: a delayed retry would
      // have applied the write once the lock freed.
      expect(taskRow(f.taskId)).toMatchObject({ title: "Task", version: f.expectedVersion });
      expect(updatedEvents(f.taskId)).toHaveLength(0);
    } finally {
      await stopChildren([holder]);
    }
  });
});
