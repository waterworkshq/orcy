import { randomUUID } from "node:crypto";
import { fork, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jwt from "jsonwebtoken";
import { eq, inArray, or, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, initDb } from "../db/index.js";
import {
  columns as columnsTable,
  habitats,
  importAttempts,
  missionComments,
  missions,
  taskComments,
  taskCreationAttempts,
  taskCreationEnvelopes,
  taskSubtasks,
  tasks,
} from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import {
  getImportAttemptWithClient,
  markImportAttemptPublishedWithClient,
  markImportAttemptPublishingWithClient,
  markImportAttemptRejectedWithClient,
  reacquireExpiredImportAttemptLeaseWithClient,
} from "../repositories/importAttempts.js";
import { addTaskDependency } from "../repositories/dependency.js";
import { createComment } from "../repositories/comment.js";
import { getHabitatById } from "../repositories/habitat.js";
import { createMission } from "../repositories/mission.js";
import { createSubtask } from "../repositories/subtask.js";
import { createTask } from "../repositories/task.js";
import { createHabitat } from "../services/habitatService.js";
import {
  adaptV2,
  legacyTimestampManifestId,
  type LegacyAttemptAuthority,
} from "../services/importManifest/legacyAdapter.js";
import {
  buildImportAttemptParticipant,
  publishImportAggregateWithClient,
} from "../services/importManifest/importPublication.js";
import {
  computeManifestDigest,
  computeManifestSummary,
  prepareImport,
  reserveImportAttempt,
} from "../services/importManifest/preflightImport.js";

const EXPORTED_AT = "2026-07-21T12:00:00.000Z";
const ACTOR = "legacy-import-admin";
const OTHER_ACTOR = "other-import-admin";
/** Just past the publication kernel's 30 s lease. */
const LEASE_EXPIRY_MS = 31_000;
const RECLAIM_WORKER = join(import.meta.dirname, "fixtures", "legacy-import-reclaim-worker.ts");
const authority = (id = ACTOR): LegacyAttemptAuthority => ({ type: "human", id });

let app: HttpRuntimeHandle;
let directory: string;

beforeEach(async () => {
  const root = process.env.ORCY_TEST_DISPOSABLE_ROOT ?? tmpdir();
  directory = mkdtempSync(join(root, "orcy-legacy-import-identity-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(EXPORTED_AT));
  await initDb(join(directory, "import.sqlite"));
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});

afterEach(async () => {
  await app.close();
  closeDb();
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

function token(actor = ACTOR): string {
  return jwt.sign({ sub: actor, username: actor, role: "admin" }, getJwtSecret(), {
    issuer: "orcy",
    noTimestamp: true,
  });
}

function sourceHabitat(name: string): string {
  return createHabitat({ name, defaultColumns: true }).habitat.id;
}

async function exportV2(habitatId: string, include?: string): Promise<Record<string, unknown>> {
  const response = await app.inject({
    method: "GET",
    url: `/api/habitats/${habitatId}/export${include === undefined ? "" : `?include=${include}`}`,
    headers: { authorization: `Bearer ${token()}` },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

async function importLegacy(
  payload: Record<string, unknown>,
  options: { target?: string; actor?: string } = {},
) {
  return app.inject({
    method: "POST",
    url: options.target ? `/api/habitats/${options.target}/import` : "/api/habitats/import",
    headers: { authorization: `Bearer ${token(options.actor)}` },
    payload,
  });
}

function durableCounts(): number[] {
  const db = getDb();
  return [
    db.select().from(habitats).all().length,
    db.select().from(importAttempts).all().length,
    db.select().from(taskCreationAttempts).all().length,
    db.select().from(taskCreationEnvelopes).all().length,
    db.select().from(missions).all().length,
    db.select().from(tasks).all().length,
  ];
}

function expectPublished(response: Awaited<ReturnType<typeof importLegacy>>): any {
  expect(response.statusCode, response.body).toBe(201);
  expect(response.json().outcome).toBe("published");
  return response.json();
}

function expectReplay(
  response: Awaited<ReturnType<typeof importLegacy>>,
  attemptId: string,
): any {
  expect(response.statusCode, response.body).toBe(200);
  const body = response.json();
  expect(body.outcome).toBe("already_exists");
  expect(body.attempt.id).toBe(attemptId);
  return body;
}

function expectConflict(
  response: Awaited<ReturnType<typeof importLegacy>>,
  before: number[],
): void {
  expect(response.statusCode, response.body).toBe(409);
  const body = response.json();
  expect(body.code).toBe("LEGACY_IMPORT_ATTEMPT_CONFLICT");
  expect(body).not.toHaveProperty("details.habitatId");
  expect(body).not.toHaveProperty("details.createdHabitatId");
  expect(durableCounts()).toEqual(before);
}

/** Writes the base row shape through the real reservation and CAS transitions. */
function seedBaseAttempt(
  raw: Record<string, unknown>,
  options: {
    mode: "new" | "replacement";
    targetHabitatId: string;
    createdHabitatId?: string;
    /** `publishing` leaves the lease live for 30 s, as a publisher that took it and then stalled would. */
    state: "published" | "rejected" | "publishing";
    actor?: string;
    /** `timestamp` is the id used before the content-identity rule; `content` is the current one. */
    identity?: "timestamp" | "content";
  },
): string {
  const adapted = adaptV2(raw, {
    mode: options.mode,
    targetHabitatId: options.targetHabitatId,
    authority: authority(options.actor),
  }).manifest;
  const id = options.identity === "content" ? adapted.manifestId : legacyTimestampManifestId(raw)!;
  expect(id).toBeTruthy();
  const actor = { type: "human" as const, id: options.actor ?? ACTOR };
  const manifest = { ...adapted, manifestId: id, mode: options.mode };
  const reservation = reserveImportAttempt({
    id,
    habitatId: options.targetHabitatId,
    mode: options.mode,
    identityPolicy: "remap",
    sourceLineage: manifest.lineage,
    manifestDigest: computeManifestDigest(manifest),
    manifestSummary: computeManifestSummary(manifest, actor, options.mode),
    actor,
  });
  expect(reservation.outcome).toBe("created");

  if (options.state === "rejected") {
    const rejected = markImportAttemptRejectedWithClient(getDb(), id, {
      leaseOwner: null,
      rejectionReason: "preflight_failed",
      result: { reason: "preflight_failed", errors: [] },
    });
    expect(rejected.outcome).toBe("transitioned");
    return id;
  }

  const publishing = markImportAttemptPublishingWithClient(getDb(), id, {
    leaseOwner: "base-publisher",
    leaseExpiresAt: new Date(Date.now() + 30_000).toISOString(),
  });
  expect(publishing.outcome).toBe("transitioned");
  if (options.state === "publishing") return id;
  const published = markImportAttemptPublishedWithClient(getDb(), id, {
    leaseOwner: "base-publisher",
    createdHabitatId: options.createdHabitatId!,
    result: {
      kind: "import_published",
      habitatId: options.createdHabitatId!,
      publishedAt: EXPORTED_AT,
    },
  });
  expect(published.outcome).toBe("transitioned");
  return id;
}

// ---------------------------------------------------------------------------
// Expired publication leases
// ---------------------------------------------------------------------------

function storedAttempt(id: string) {
  return getImportAttemptWithClient(getDb(), id);
}

/** A Habitat whose export carries columns, a Mission, two Tasks, a subtask, a dependency and a comment. */
function taskSourceHabitat(name: string): string {
  const { habitat } = createHabitat({ name, defaultColumns: true });
  const columnId = getDb().select().from(columnsTable).where(eq(columnsTable.habitatId, habitat.id)).get()!.id;
  const mission = createMission({ habitatId: habitat.id, columnId, title: `${name} mission`, createdBy: ACTOR });
  const first = createTask({ missionId: mission.id, title: `${name} first task`, createdBy: ACTOR });
  const second = createTask({ missionId: mission.id, title: `${name} second task`, createdBy: ACTOR });
  createSubtask({ taskId: first.id, title: `${name} subtask` });
  addTaskDependency(second.id, first.id);
  createComment({ taskId: first.id, authorType: "human", authorId: ACTOR, content: `${name} comment` });
  return habitat.id;
}

/** The portable content a Habitat holds, without server ids or timestamps. */
function portableRows(habitatId: string): unknown {
  const db = getDb();
  const habitatMissions = db.select().from(missions).where(eq(missions.habitatId, habitatId)).all();
  const missionIds = habitatMissions.map((mission) => mission.id);
  const habitatTasks = db.select().from(tasks).where(inArray(tasks.missionId, missionIds)).all();
  const taskIds = habitatTasks.map((task) => task.id);
  const contents = (rows: ReadonlyArray<{ content: string }>): string[] => rows.map((row) => row.content).sort();
  return {
    name: getHabitatById(habitatId)?.name,
    columns: db.select().from(columnsTable).where(eq(columnsTable.habitatId, habitatId)).orderBy(columnsTable.order)
      .all().map((column) => column.name),
    missions: habitatMissions.map((mission) => mission.title).sort(),
    tasks: habitatTasks.map((task) => task.title).sort(),
    subtasks: db.select().from(taskSubtasks).where(inArray(taskSubtasks.taskId, taskIds)).all()
      .map((subtask) => subtask.title).sort(),
    // Legacy imports keep a Task comment's Mission projection; native v3 parents write the Task store.
    comments: {
      missions: contents(db.select().from(missionComments).where(inArray(missionComments.missionId, missionIds)).all()),
      tasks: contents(db.select().from(taskComments).where(inArray(taskComments.taskId, taskIds)).all()),
    },
  };
}

/** The coordination attempt and the per-Task attempts one import reserved, by state. */
function attemptStates(coordinationAttemptId: string): string[] {
  return getDb().select().from(taskCreationAttempts)
    .where(or(eq(taskCreationAttempts.id, coordinationAttemptId), eq(taskCreationAttempts.sourceScopeId, coordinationAttemptId)))
    .all().map((attempt) => attempt.state).sort();
}

/**
 * Aborts the registered route's own publication after it took its lease. The
 * reservation stays `publishing` with nothing committed, as after a crash.
 */
async function crashDuringPublication(raw: Record<string, unknown>, target?: string): Promise<string> {
  // A trigger body takes no bound parameters: inline a quoted literal.
  const name = `'${String((raw.habitat as { name: string }).name).replaceAll("'", "''")}'`;
  const abort = `WHEN NEW.name = ${name} BEGIN SELECT RAISE(ABORT, 'publication crashed'); END`;
  getDb().run(sql.raw(`CREATE TRIGGER crash_insert BEFORE INSERT ON habitats ${abort}`));
  getDb().run(sql.raw(`CREATE TRIGGER crash_update BEFORE UPDATE OF name ON habitats ${abort}`));
  try {
    expect((await importLegacy(raw, { target })).statusCode).toBe(500);
  } finally {
    getDb().run(sql`DROP TRIGGER crash_insert`);
    getDb().run(sql`DROP TRIGGER crash_update`);
  }
  const stuck = getDb().select().from(importAttempts).where(eq(importAttempts.state, "publishing")).all();
  expect(stuck).toHaveLength(1);
  return stuck[0].id;
}

/** A legacy reservation whose publisher took its lease and never committed. */
async function stuckReservation(
  raw: Record<string, unknown>,
  options: { identity: "timestamp" | "content"; mode: "new" | "replacement"; target: string },
): Promise<string> {
  return options.identity === "content"
    ? crashDuringPublication(raw, options.mode === "replacement" ? options.target : undefined)
    : seedBaseAttempt(raw, {
      identity: options.identity,
      mode: options.mode,
      targetHabitatId: options.target,
      state: "publishing",
    });
}

interface WorkerReply {
  type: string;
  pid?: number;
  statusCode?: number;
  body?: { outcome?: string; status?: string; fromState?: string };
  message?: string;
}

interface RaceReply {
  pid: number;
  statusCode: number;
  body: NonNullable<WorkerReply["body"]>;
}

/** The lease claim a worker parked at: the statement and its bound values. */
interface LeaseClaim {
  sql: string;
  params: unknown[];
}

/**
 * Forks two reclaim workers (separate processes, separate connections) and
 * releases them together once BOTH are parked at the kernel's expired-lease
 * claim. Returns their route responses and the claim each was about to run.
 */
async function raceReclaim(raw: Record<string, unknown>): Promise<{ replies: RaceReply[]; cas: LeaseClaim[] }> {
  const lane = join(directory, "race");
  mkdirSync(lane);
  const release = join(lane, "release");
  writeFileSync(join(lane, "options.json"), JSON.stringify({
    payload: raw,
    targetHabitatId: null,
    authorization: `Bearer ${token()}`,
    markerDir: lane,
    release,
  }));
  const workers = [0, 1].map(() => fork(
    RECLAIM_WORKER,
    [join(directory, "import.sqlite"), join(lane, "options.json")],
    { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] },
  ));
  const replies: Array<WorkerReply | undefined> = [];
  const diagnostics: string[] = [];
  workers.forEach((worker, index) => {
    worker.stderr?.on("data", (chunk: Buffer) => { diagnostics[index] = (diagnostics[index] ?? "") + chunk.toString(); });
    worker.on("message", (message: WorkerReply) => {
      if (message.type === "RESULT" || message.type === "ERROR") replies[index] = message;
    });
  });
  const answer = (worker: ChildProcess, index: number, type: string): Promise<WorkerReply> => new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`worker ${index} sent no ${type} within 90 s\n${diagnostics[index] ?? ""}`)),
      90_000,
    );
    const onMessage = (message: WorkerReply): void => {
      if (message.type !== type) return;
      clearTimeout(timer);
      worker.off("message", onMessage);
      resolve(message);
    };
    worker.on("message", onMessage);
    worker.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`worker ${index} exited (code=${code}, signal=${signal}) before ${type}\n${diagnostics[index] ?? ""}`));
    });
  });
  try {
    await Promise.all(workers.map((worker, index) => answer(worker, index, "READY")));
    workers.forEach((worker) => worker.send({ type: "GO" }));
    const parked = (): string[] => readdirSync(lane).filter((entry) => entry.startsWith("at-cas."));
    for (let waited = 0; parked().length < 2; waited += 5) {
      const early = replies.findIndex(Boolean);
      if (early !== -1) {
        throw new Error(`worker ${early} answered ${JSON.stringify(replies[early])} without reaching the lease CAS`);
      }
      if (waited > 30_000) throw new Error(`workers never parked at the lease CAS\n${diagnostics.join("\n")}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    writeFileSync(release, "");
    const settled = await Promise.all(workers.map((worker, index) => answer(worker, index, "RESULT")));
    const cas = parked().map((entry) => JSON.parse(readFileSync(join(lane, entry), "utf8")) as LeaseClaim);
    return {
      replies: settled.map((reply) => ({ pid: reply.pid!, statusCode: reply.statusCode!, body: reply.body! })),
      cas,
    };
  } finally {
    workers.filter((worker) => worker.exitCode === null && worker.signalCode === null).forEach((worker) => worker.kill("SIGKILL"));
    await Promise.all(workers.map((worker) => worker.exitCode !== null || worker.signalCode !== null
      || new Promise<void>((resolve) => worker.once("exit", resolve))));
  }
}

describe("legacy import attempt identity through the finalized native-SQLite application", () => {
  it("separates same-time content and replays the exact canonical retry", async () => {
    const alpha = await exportV2(sourceHabitat("Alpha"));
    const beta = await exportV2(sourceHabitat("Beta"));
    expect(alpha.exportedAt).toBe(EXPORTED_AT);
    expect(beta.exportedAt).toBe(EXPORTED_AT);

    const alphaFirst = expectPublished(await importLegacy(alpha));
    const beforeRetry = durableCounts();
    const reorderedAlpha = {
      habitat: alpha.habitat,
      exportedAt: alpha.exportedAt,
      version: alpha.version,
    };
    expectReplay(await importLegacy(reorderedAlpha), alphaFirst.importAttempt.id);
    expect(durableCounts()).toEqual(beforeRetry);

    const betaFirst = expectPublished(await importLegacy(beta));
    expect(betaFirst.importAttempt.id).not.toBe(alphaFirst.importAttempt.id);
    expect(betaFirst.habitatId).not.toBe(alphaFirst.habitatId);
    expect(getDb().select().from(habitats).all().some((row) => row.id === betaFirst.habitatId && row.name === "Beta")).toBe(true);

    const beforeBetaRetry = durableCounts();
    expectReplay(await importLegacy(beta), betaFirst.importAttempt.id);
    expect(durableCounts()).toEqual(beforeBetaRetry);
  });

  it("separates new, replacement target one, and replacement target two", async () => {
    const settingsOnly = await exportV2(sourceHabitat("Mode source"), "");
    const targetOne = sourceHabitat("Target one");
    const targetTwo = sourceHabitat("Target two");

    const fresh = expectPublished(await importLegacy(settingsOnly));
    const replacementOne = expectPublished(await importLegacy(settingsOnly, { target: targetOne }));
    const replacementTwo = expectPublished(await importLegacy(settingsOnly, { target: targetTwo }));
    expect(new Set([
      fresh.importAttempt.id,
      replacementOne.importAttempt.id,
      replacementTwo.importAttempt.id,
    ]).size).toBe(3);
    expect(replacementOne.habitatId).toBe(targetOne);
    expect(replacementTwo.habitatId).toBe(targetTwo);

    const beforeRetry = durableCounts();
    expectReplay(
      await importLegacy(settingsOnly, { target: targetOne }),
      replacementOne.importAttempt.id,
    );
    expect(durableCounts()).toEqual(beforeRetry);
  });

  it("replays an exact accepted base new import and proceeds for different content or actor", async () => {
    const alpha = await exportV2(sourceHabitat("Historical Alpha"), "columns");
    const beta = await exportV2(sourceHabitat("Historical Beta"), "columns");
    const historicalHabitat = sourceHabitat("Historical imported Alpha");
    const oldId = seedBaseAttempt(alpha, {
      mode: "new",
      targetHabitatId: historicalHabitat,
      createdHabitatId: historicalHabitat,
      state: "published",
    });

    let before = durableCounts();
    expectReplay(await importLegacy(alpha), oldId);
    expect(durableCounts()).toEqual(before);

    const betaResult = expectPublished(await importLegacy(beta));
    expect(betaResult.importAttempt.id).not.toBe(oldId);

    before = durableCounts();
    const otherActor = expectPublished(await importLegacy(alpha, { actor: OTHER_ACTOR }));
    expect(otherActor.importAttempt.id).not.toBe(oldId);
    expect(durableCounts()[0]).toBe(before[0] + 1);
  });

  it("replays an accepted base replacement and proceeds for a different target", async () => {
    const settingsOnly = await exportV2(sourceHabitat("Historical replacement source"), "");
    const targetOne = sourceHabitat("Historical target one");
    const targetTwo = sourceHabitat("Historical target two");
    const oldId = seedBaseAttempt(settingsOnly, {
      mode: "replacement",
      targetHabitatId: targetOne,
      createdHabitatId: targetOne,
      state: "published",
    });

    const beforeReplay = durableCounts();
    expectReplay(await importLegacy(settingsOnly, { target: targetOne }), oldId);
    expect(durableCounts()).toEqual(beforeReplay);

    const otherTarget = expectPublished(await importLegacy(settingsOnly, { target: targetTwo }));
    expect(otherTarget.importAttempt.id).not.toBe(oldId);
    expect(otherTarget.habitatId).toBe(targetTwo);
  });

  it("treats new after a rejected base replacement as a different attempt", async () => {
    const columnsOnly = await exportV2(sourceHabitat("Rejected replacement source"), "columns");
    const target = sourceHabitat("Rejected replacement target");
    const oldId = seedBaseAttempt(columnsOnly, {
      mode: "replacement",
      targetHabitatId: target,
      createdHabitatId: target,
      state: "rejected",
    });

    const beforeReplay = durableCounts();
    expectReplay(await importLegacy(columnsOnly, { target }), oldId);
    expect(durableCounts()).toEqual(beforeReplay);

    const fresh = expectPublished(await importLegacy(columnsOnly));
    expect(fresh.importAttempt.id).not.toBe(oldId);
    expect(fresh.habitatId).not.toBe(target);
  });

  it("refuses insufficient historical evidence before reservation without exposing its Habitat", async () => {
    const raw = await exportV2(sourceHabitat("Incomplete historical source"), "columns");
    const historicalHabitat = sourceHabitat("Secret historical result");
    const oldId = seedBaseAttempt(raw, {
      mode: "new",
      targetHabitatId: historicalHabitat,
      createdHabitatId: historicalHabitat,
      state: "published",
    });
    getDb().update(importAttempts).set({ result: null }).where(eq(importAttempts.id, oldId)).run();

    const before = durableCounts();
    const response = await importLegacy(raw);
    expectConflict(response, before);
    expect(response.body).not.toContain(historicalHabitat);
  });

  it("refuses a mismatching current-format row without replay or writes", async () => {
    const raw = await exportV2(sourceHabitat("Current mismatch source"), "columns");
    const currentId = adaptV2(raw, {
      mode: "new",
      targetHabitatId: null,
      authority: authority(),
    }).manifest.manifestId;
    const reservation = reserveImportAttempt({
      id: currentId,
      habitatId: randomUUID(),
      mode: "new",
      identityPolicy: "remap",
      sourceLineage: adaptV2(raw).manifest.lineage,
      manifestDigest: "0".repeat(64),
      manifestSummary: computeManifestSummary(adaptV2(raw).manifest, { type: "human", id: ACTOR }, "new"),
      actor: { type: "human", id: ACTOR },
    });
    expect(reservation.outcome).toBe("created");

    const before = durableCounts();
    expectConflict(await importLegacy(raw), before);
  });
});

describe("legacy retry of an expired publication lease through the registered routes", () => {
  it.each([
    { identity: "timestamp", mode: "new" },
    { identity: "content", mode: "new" },
    { identity: "timestamp", mode: "replacement" },
    { identity: "content", mode: "replacement" },
  ] as const)("reclaims an expired $identity $mode reservation and completes it once", async ({ identity, mode }) => {
    // A legacy replacement carries settings only; the other domains keep their linked-domain preflight guard.
    const raw = await exportV2(taskSourceHabitat("Lease source"), mode === "new" ? undefined : "");
    const target = mode === "replacement" ? sourceHabitat("Lease target") : randomUUID();
    const retry = { target: mode === "replacement" ? target : undefined };
    const id = await stuckReservation(raw, { identity, mode, target });
    const reserved = storedAttempt(id)!;
    const habitatId = reserved.habitatId;
    expect(reserved).toMatchObject({ state: "publishing", actorType: "human", actorId: ACTOR, mode });
    const before = durableCounts();

    // A live lease still answers with the in-flight attempt and writes nothing.
    expectReplay(await importLegacy(raw, retry), id);
    expect(storedAttempt(id)).toEqual(reserved);
    expect(durableCounts()).toEqual(before);

    vi.setSystemTime(new Date(Date.now() + LEASE_EXPIRY_MS));
    const resumed = await importLegacy(raw, retry);
    expect(resumed.statusCode, resumed.body).toBe(201);
    const published = storedAttempt(id);
    expect(published).toMatchObject({
      id,
      state: "published",
      actorType: "human",
      actorId: ACTOR,
      mode,
      habitatId,
      createdHabitatId: habitatId,
      manifestDigest: reserved.manifestDigest,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    expect(resumed.json()).toMatchObject({ outcome: "published", habitatId, importAttempt: published });
    expect(attemptStates(reserved.attemptId!)).toEqual([
      "created",
      ...Array(mode === "new" ? 2 : 0).fill("published_pending_observation"),
    ]);

    if (mode === "new") {
      // One import's rows, laid down exactly as a fresh legacy import lays them down.
      const [habitatsAfter, attemptsAfter, , , missionsAfter, tasksAfter] = durableCounts();
      expect([habitatsAfter, attemptsAfter, missionsAfter, tasksAfter])
        .toEqual([before[0] + 1, before[1], before[4] + 1, before[5] + 2]);
      const control = expectPublished(await importLegacy(raw, { actor: "control-importer" }));
      expect(portableRows(habitatId)).toEqual(portableRows(control.habitatId));
    } else {
      expect(durableCounts()).toEqual(before);
      expect(getHabitatById(target)?.name).toBe((raw.habitat as { name: string }).name);
    }

    // The next retry replays the terminal receipt.
    const settled = durableCounts();
    expectReplay(await importLegacy(raw, retry), id);
    expect(durableCounts()).toEqual(settled);
  });

  it.each([
    { identity: "timestamp", difference: "title" },
    { identity: "content", difference: "title" },
    { identity: "timestamp", difference: "actor" },
    { identity: "content", difference: "actor" },
    { identity: "timestamp", difference: "mode" },
    { identity: "timestamp", difference: "target" },
  ] as const)("files a $difference change on an expired $identity reservation as a different request", async ({ identity, difference }) => {
    const raw = await exportV2(sourceHabitat("Different source"), "");
    const first = sourceHabitat("Different target one");
    const second = sourceHabitat("Different target two");
    const id = await stuckReservation(raw, { identity, mode: "replacement", target: first });
    const stuck = storedAttempt(id);
    vi.setSystemTime(new Date(Date.now() + LEASE_EXPIRY_MS));

    const changed = await importLegacy(
      difference === "title"
        ? { ...raw, habitat: { ...(raw.habitat as Record<string, unknown>), name: "Different title" } }
        : raw,
      {
        target: difference === "mode" ? undefined : difference === "target" ? second : first,
        ...(difference === "actor" ? { actor: OTHER_ACTOR } : {}),
      },
    );
    expectPublished(changed);
    expect(changed.json().importAttempt.id).not.toBe(id);
    expect(storedAttempt(id)).toEqual(stuck);
  });

  it.each([
    { defect: "a mismatching current-format row", identity: "content" as const, damage: { manifestDigest: "0".repeat(64) } },
    { defect: "insufficient historical evidence", identity: "timestamp" as const, damage: { attemptId: null } },
  ])("refuses an expired publishing reservation with $defect before any reclaim", async ({ identity, damage }) => {
    const raw = await exportV2(taskSourceHabitat("Refused source"));
    const id = seedBaseAttempt(raw, { identity, mode: "new", targetHabitatId: randomUUID(), state: "publishing" });
    getDb().update(importAttempts).set(damage).where(eq(importAttempts.id, id)).run();
    const refused = storedAttempt(id);
    vi.setSystemTime(new Date(Date.now() + LEASE_EXPIRY_MS));
    const before = durableCounts();

    expectConflict(await importLegacy(raw), before);
    expect(storedAttempt(id)).toEqual(refused);
  });

  it.each([
    {
      guard: "column policy",
      status: 422,
      code: "INVALID_LEGACY_COLUMN_POLICY",
      refuse: (exported: Record<string, unknown>): Record<string, unknown> => {
        const habitat = exported.habitat as { columns: Array<Record<string, unknown>> };
        return {
          ...exported,
          habitat: { ...habitat, columns: [{ ...habitat.columns[0], autoAdvance: "yes" }, ...habitat.columns.slice(1)] },
        };
      },
    },
    {
      guard: "ambiguous title",
      status: 400,
      code: "AMBIGUOUS_LEGACY_TITLE",
      refuse: (exported: Record<string, unknown>): Record<string, unknown> => {
        const habitat = exported.habitat as {
          missions: Array<{ tasks: Array<Record<string, unknown>> }>;
          comments: unknown[];
        };
        return {
          ...exported,
          habitat: {
            ...habitat,
            missions: habitat.missions.map((mission) => ({
              ...mission,
              tasks: mission.tasks.map((task) => ({ ...task, title: "Shared title" })),
            })),
            comments: [{ taskTitle: "Shared title", content: "ambiguous", authorType: "human", authorId: ACTOR }],
          },
        };
      },
    },
  ])("keeps the $guard guard ahead of an expired publishing reservation", async ({ refuse, status, code }) => {
    const raw = await exportV2(taskSourceHabitat("Guarded source"));
    const id = await stuckReservation(raw, { identity: "timestamp", mode: "new", target: randomUUID() });
    const stuck = storedAttempt(id);
    vi.setSystemTime(new Date(Date.now() + LEASE_EXPIRY_MS));
    const before = durableCounts();

    const refused = await importLegacy(refuse(raw));
    expect(refused.statusCode, refused.body).toBe(status);
    expect(refused.json().code).toBe(code);
    expect(durableCounts()).toEqual(before);
    expect(storedAttempt(id)).toEqual(stuck);
  });

  it("answers a refused resumed preflight with its errors and leaves the reservation as it is", async () => {
    const raw = await exportV2(taskSourceHabitat("Refused source"));
    const target = sourceHabitat("Refused target");
    // A replacement of a full export fails the linked-domain preflight guard. The
    // reservation stands for one that an earlier build admitted before its publisher stalled.
    const id = seedBaseAttempt(raw, { identity: "content", mode: "replacement", targetHabitatId: target, state: "publishing" });
    const stuck = storedAttempt(id);
    const before = durableCounts();
    vi.setSystemTime(new Date(Date.now() + LEASE_EXPIRY_MS));

    const refused = await importLegacy(raw, { target });

    expect(refused.statusCode, refused.body).toBe(422);
    expect(refused.json()).toEqual({
      outcome: "rejected_preflight",
      importAttemptId: id,
      errors: [
        { field: "domains.subtasks.disposition", code: "incompatible_disposition", message: expect.any(String) },
        { field: "domains.dependencies.disposition", code: "incompatible_disposition", message: expect.any(String) },
      ],
    });
    expect(refused.json()).not.toHaveProperty("attempt");
    // No lease is held while preflight re-runs, so nothing is written.
    expect(storedAttempt(id)).toEqual(stuck);
    expect(durableCounts()).toEqual(before);
  });

  it("fences the stalled publisher before and after a retry takes over its lease", async () => {
    const sourceId = taskSourceHabitat("Fenced source");
    const raw = await exportV2(sourceId);
    const prepared = prepareImport({
      rawManifest: raw,
      habitatId: null,
      mode: "new",
      actor: { type: "human", id: ACTOR },
      auditSource: "rest_api",
    });
    if (prepared.outcome !== "prepared") throw new Error(`fixture prepare: ${prepared.outcome}`);
    const stalledImport = prepared.prepared;
    const id = stalledImport.manifest.manifestId;
    // The publisher takes its lease; its transaction rolls back and it never commits.
    expect(() => publishImportAggregateWithClient(getDb(), {
      prepared: stalledImport,
      participants: () => {
        throw new Error("stalled");
      },
    })).toThrow(/stalled/);
    const stalled = storedAttempt(id)!;
    expect(stalled).toMatchObject({ state: "publishing", createdHabitatId: null });
    vi.setSystemTime(new Date(Date.now() + LEASE_EXPIRY_MS));

    // Another publisher now holds the lease: the stalled one's commit is refused and its writes roll back.
    const takeover = reacquireExpiredImportAttemptLeaseWithClient(getDb(), id, {
      leaseOwner: "recovery-publisher",
      leaseExpiresAt: new Date(Date.now() + 30_000).toISOString(),
    });
    expect(takeover.outcome).toBe("reclaimed");
    const lateCommit = buildImportAttemptParticipant(id, stalledImport.prefilledAttemptId, stalled.leaseOwner!);
    expect(() => getDb().transaction((tx) => {
      tx.update(habitats).set({ name: "stale write" }).where(eq(habitats.id, sourceId)).run();
      lateCommit(tx, { habitatId: stalled.habitatId, tasks: [], attemptIds: [], importAttemptId: id, prepared: stalledImport });
    })).toThrow(/not_owner/);
    expect(getHabitatById(sourceId)?.name).toBe("Fenced source");
    expect(storedAttempt(id)).toMatchObject({ state: "publishing", leaseOwner: "recovery-publisher" });

    // Once that lease expires too, the original request's exact retry completes the import.
    vi.setSystemTime(new Date(Date.now() + LEASE_EXPIRY_MS));
    expectPublished(await importLegacy(raw));
    const published = storedAttempt(id);
    expect(published).toMatchObject({ state: "published", actorId: ACTOR });

    // The stalled publisher's remaining publication cannot commit a second outcome.
    const settled = durableCounts();
    expect(publishImportAggregateWithClient(getDb(), { prepared: stalledImport }))
      .toMatchObject({ outcome: "illegal_source_state", fromState: "published" });
    expect(storedAttempt(id)).toEqual(published);
    expect(durableCounts()).toEqual(settled);
  });

  it("lets two competing retries commit at most one outcome", async () => {
    const raw = await exportV2(taskSourceHabitat("Racing source"));
    const id = await stuckReservation(raw, { identity: "content", mode: "new", target: randomUUID() });
    const reserved = storedAttempt(id)!;
    vi.setSystemTime(new Date(Date.now() + LEASE_EXPIRY_MS));
    const before = durableCounts();

    const { replies: racing, cas } = await raceReclaim(raw);
    // Both processes reached the same atomic claim — reserved id, `publishing`
    // state and an expired lease, in one WHERE clause — before either ran it.
    expect(cas).toHaveLength(2);
    for (const claim of cas) {
      expect(claim.sql).toMatch(
        /^update "import_attempts" set .* where \("import_attempts"\."id" = \? and "import_attempts"\."state" = \? and "import_attempts"\."lease_expires_at" < \?\)$/,
      );
      expect(claim.params.slice(3)).toEqual([reserved.id, "publishing", expect.any(String)]);
      // The winner installs a lease that is live at the instant the claim ran.
      const [, installedExpiry, , , , claimTime] = claim.params as string[];
      expect(installedExpiry > claimTime).toBe(true);
    }
    expect(new Set(racing.map((reply) => reply.pid)).size).toBe(2);
    const winners = racing.filter((reply) => reply.statusCode === 201);
    expect(winners).toHaveLength(1);
    // The loser met the winner's live lease or its committed outcome, never an error.
    expect(racing.filter((reply) => [202, 409].includes(reply.statusCode))).toHaveLength(1);

    const published = storedAttempt(id)!;
    expect(published).toMatchObject({
      id,
      state: "published",
      actorType: "human",
      actorId: ACTOR,
      mode: "new",
      habitatId: reserved.habitatId,
      createdHabitatId: reserved.habitatId,
      manifestDigest: reserved.manifestDigest,
      leaseOwner: null,
    });
    expect(winners[0].body).toMatchObject({ outcome: "published", importAttempt: published });
    const [habitatsAfter, attemptsAfter, , , missionsAfter, tasksAfter] = durableCounts();
    expect([habitatsAfter, attemptsAfter, missionsAfter, tasksAfter])
      .toEqual([before[0] + 1, before[1], before[4] + 1, before[5] + 2]);
    expect(attemptStates(reserved.attemptId!))
      .toEqual(["created", "published_pending_observation", "published_pending_observation"]);
    const control = expectPublished(await importLegacy(raw, { actor: "control-importer" }));
    expect(portableRows(reserved.habitatId)).toEqual(portableRows(control.habitatId));
  }, 120_000);
});
