/**
 * Required Task checklist attachment on the mounted Task start and quality
 * gate routes — REAL HTTP wire on BOTH served prefixes (`/api/v1`,
 * deprecated `/api`) over the sql.js test DB shared with the in-process app.
 * No inject, no route mocks. Two real statement triggers supply the write
 * faults (issue #346): one on the snapshot item insert that fires only AFTER
 * a snapshot's parent and first item exist in the same transaction, and one
 * on the snapshot parent insert itself.
 *
 * Claims:
 *  - a failed snapshot write — item or parent — refuses the start: the Task keeps its status,
 *    version and claim token, no snapshot parent or item is published and no
 *    `started` event is recorded, so the lifecycle does not proceed on a
 *    required checklist that is not there;
 *  - between the refusal and the retry neither gate read passes on the absent
 *    required snapshots: the report, validate and approval-status all answer
 *    blocked with one pending attachment per required template — a gate must
 *    not pass because the copied items are absent;
 *  - the retry attaches exactly one complete snapshot per required template,
 *    which blocks validation and submission until its required items are
 *    complete (the pending entry is gone; the failures name items), then lets
 *    submission and gated completion through with an optional item still open;
 *  - an anonymous caller, a non-assigned agent and a stale execution token
 *    write nothing and never reach the fault.
 *
 * Disclosed reading: the gate read answers blocked for every locally claimed
 * or rejected Task that lacks a required snapshot, not only after a refused
 * start. Existing state cannot tell "not attempted yet" from "attempted and
 * failed", so a claimed Task reads blocked before its first start as well
 * (it read passed before this change). What fences progression is still the
 * status, asserted here on the wire.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import net from "node:net";
import jwt from "jsonwebtoken";
import { v4 as uuid } from "uuid";
import { eq } from "drizzle-orm";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/taskCrud.js";
import * as agentRepo from "../repositories/agent.js";
import * as pluginManager from "../plugins/pluginManager.js";
import {
  tasks,
  taskEvents,
  qualityChecklistTemplates,
  qualityChecklistItems,
  taskQualityChecklists,
  taskQualityChecklistItems,
} from "../db/schema/index.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import {
  ATTACH_FAULT_MESSAGE,
  PARENT_FAULT_MESSAGE,
  armAttachFault,
  armParentFault,
  disarmAttachFault,
  disarmParentFault,
} from "./helpers/checklistAttachFault.js";
import { captureServerLog } from "./helpers/serverLog.js";

const PREFIXES = ["/api/v1", "/api"] as const;

let app: HttpRuntimeHandle;
let baseUrl: string;
let missionId: string;
let serial = 0;
const serverLog = captureServerLog();

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function wire(
  prefix: string,
  method: string,
  path: string,
  opts: { token?: string; agentKey?: string; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.agentKey) headers["X-Agent-API-Key"] = opts.agentKey;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}${prefix}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

// Fresh token per call: the pre-auth rate limiter buckets by credential
// string (60/min) and every human call here shares one subject.
function humanJwt(): string {
  return jwt.sign(
    { sub: "tca-human", username: "tca-human", role: "admin", jti: Math.random().toString(36).slice(2) },
    getJwtSecret(),
    { expiresIn: "1h", issuer: "orcy" },
  );
}

// ---- persisted state (the only evidence the claims rest on) ----------------

/** The authority-bearing Task columns a refused start must leave untouched. */
function taskState(taskId: string) {
  const row = getDb().select().from(tasks).where(eq(tasks.id, taskId)).get()!;
  return {
    status: row.status,
    version: row.version,
    executionToken: row.executionToken,
    startedAt: row.startedAt,
  };
}
const startedEvents = (taskId: string) =>
  getDb()
    .select()
    .from(taskEvents)
    .where(eq(taskEvents.taskId, taskId))
    .all()
    .filter((e) => e.action === "started").length;

/** Every required template id, in creation order. */
function requiredTemplates(): string[] {
  return getDb()
    .select({ id: qualityChecklistTemplates.id })
    .from(qualityChecklistTemplates)
    .where(eq(qualityChecklistTemplates.isRequired, true))
    .all()
    .map((t) => t.id);
}
const templateItemIds = (templateId: string) =>
  getDb()
    .select({ id: qualityChecklistItems.id })
    .from(qualityChecklistItems)
    .where(eq(qualityChecklistItems.templateId, templateId))
    .all()
    .map((i) => i.id)
    .sort();

/** A Task's snapshots in creation order: parent columns plus the item rows that actually persisted. */
function snapshots(taskId: string) {
  return getDb()
    .select({
      id: taskQualityChecklists.id,
      templateId: taskQualityChecklists.templateId,
      status: taskQualityChecklists.status,
      completedAt: taskQualityChecklists.completedAt,
      createdAt: taskQualityChecklists.createdAt,
    })
    .from(taskQualityChecklists)
    .where(eq(taskQualityChecklists.taskId, taskId))
    .all()
    .map((c) => ({
      ...c,
      items: getDb()
        .select({ itemId: taskQualityChecklistItems.itemId, isCompleted: taskQualityChecklistItems.isCompleted })
        .from(taskQualityChecklistItems)
        .where(eq(taskQualityChecklistItems.checklistId, c.id))
        .all(),
    }));
}

/** Exactly one snapshot per required template, each carrying its template's items and nothing else. */
function expectCompleteSnapshots(taskId: string, expectedTemplateIds: string[]): void {
  const attached = snapshots(taskId);
  expect(attached.map((s) => s.templateId).sort()).toEqual([...expectedTemplateIds].sort());
  for (const s of attached) {
    expect(s.items.map((i) => i.itemId).sort(), s.templateId!).toEqual(templateItemIds(s.templateId!));
  }
}

// ---- an ordinary Task through the real routes ------------------------------

/** Authors a required template through the real route: two required items and one optional. */
async function authorRequiredTemplate(prefix: string, label: string): Promise<void> {
  const res = await wire(prefix, "POST", "/quality/templates", {
    token: humanJwt(),
    body: {
      name: `tca-${label}-${++serial}`,
      category: "testing",
      isRequired: true,
      items: [
        { title: "Required one", required: true },
        { title: "Required two", required: true },
        { title: "Optional", required: false },
      ],
    },
  });
  expect(res.status).toBe(200);
}

async function newClaimedTask(prefix: string): Promise<{ taskId: string; agentKey: string; token: string }> {
  const taskId = taskRepo.createTask({
    missionId,
    title: `tca-task-${++serial}`,
    createdBy: "tca-seed",
  }).id;
  // One agent per Task: its key is one rate-limit bucket for the whole flow.
  const { plainApiKey: agentKey } = agentRepo.createAgent({
    name: `tca-agent-${serial}`,
    type: "claude-code",
    domain: "fullstack",
    capabilities: [],
  });
  const claim = await wire(prefix, "POST", `/tasks/${taskId}/claim`, { agentKey, body: {} });
  expect(claim.status).toBe(200);
  return { taskId, agentKey, token: claim.body.task.executionToken as string };
}

const startPath = (taskId: string) => `/tasks/${taskId}/start`;
const qualityPath = (taskId: string) => `/tasks/${taskId}/quality-checklist`;
const start = (prefix: string, taskId: string, agentKey: string, token: string) =>
  wire(prefix, "POST", startPath(taskId), { agentKey, body: { executionToken: token } });
const submit = (prefix: string, taskId: string, agentKey: string, token: string) =>
  wire(prefix, "POST", `/tasks/${taskId}/submit`, { agentKey, body: { result: "Done", executionToken: token } });

beforeAll(async () => {
  await initTestDb();
  app = await createHttpApplication({ logger: serverLog.logger });
  await app.installPluginRoutes(pluginManager.getPluginRouteCatalog());
  await app.finalize();
  const port = await freePort();
  await app.listen({ port, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${port}`;
  const habitatId = habitatRepo.createHabitat({ name: "tca-habitat" }).id;
  const columnId = columnRepo.createColumn({ habitatId, name: "Todo", order: 0, requiresClaim: false }).id;
  missionId = missionRepo.createMission({ habitatId, columnId, title: "tca-mission", createdBy: "tca-seed" }).id;
}, 120_000);

afterAll(async () => {
  await app.close();
  closeDb();
});

describe.each(PREFIXES)("required checklist attachment on %s", (prefix) => {
  const validate = (taskId: string, agentKey: string) =>
    wire(prefix, "POST", `${qualityPath(taskId)}/validate`, { agentKey });

  /** Both gate reads on a start-eligible Task whose required snapshots are absent: blocked, one pending attachment per required template. */
  async function expectPendingAttachment(taskId: string, agentKey: string, requiredCount: number) {
    const failures = Array.from({ length: requiredCount }, () => ({
      category: "testing",
      missingItems: ["Required checklist not attached yet: start the Task to attach it"],
    }));
    expect(failures.length).toBeGreaterThan(0);
    const report = await wire(prefix, "GET", qualityPath(taskId), { agentKey });
    expect(report.body).toMatchObject({
      overallStatus: "blocked",
      canApprove: false,
      checklists: [],
      missingRequirements: failures,
    });
    expect((await validate(taskId, agentKey)).body).toEqual({ passed: false, failures });
    const approval = await wire(prefix, "GET", `/tasks/${taskId}/approval-status`, { agentKey });
    expect(approval.body).toMatchObject({
      canBeApproved: false,
      reasons: expect.arrayContaining(["QUALITY_GATES_INCOMPLETE"]),
      requirements: { qualityChecklist: { status: "not_started", completed: 0, total: 0 } },
    });
  }

  it("refuses the start on a snapshot item fault with nothing published and the Task untouched, then attaches exactly once on retry and gates progression until the required items are complete", async () => {
    // Two required templates: the fault lands on the FIRST snapshot's second
    // item, after that parent and first item exist; the second template's
    // snapshot is never reached.
    await authorRequiredTemplate(prefix, "first");
    await authorRequiredTemplate(prefix, "second");
    const { taskId, agentKey, token } = await newClaimedTask(prefix);
    const claimed = taskState(taskId);
    const required = requiredTemplates();
    const startedBefore = startedEvents(taskId);
    const reportBefore = (await wire(prefix, "GET", qualityPath(taskId), { agentKey })).body;
    expect(reportBefore.checklists).toEqual([]);

    serverLog.lines.length = 0;
    armAttachFault();
    let refused: Awaited<ReturnType<typeof wire>>;
    try {
      refused = await start(prefix, taskId, agentKey, token);
      // State before status: the defect is a started Task carrying a partial
      // checklist.
      expect(snapshots(taskId)).toEqual([]);
      expect(taskState(taskId)).toEqual(claimed);
      expect(startedEvents(taskId)).toBe(startedBefore);
    } finally {
      disarmAttachFault();
    }
    expect(refused.status).toBe(500);
    expect(refused.body.code).toBe("CHECKLIST_ATTACHMENT_FAILED");
    expect(refused.body.error).toBe("Failed to create taskQualityChecklistItem");
    expect(refused.body.details).toMatchObject({ entity: "taskQualityChecklistItem", operation: "create" });
    expect(Object.keys(refused.body.details).sort()).toEqual(["entity", "entityId", "operation"]);
    // The fault fired at its stage: after a snapshot parent and its first item.
    // The wire carries no storage text; the stage is read from the server log.
    expect(JSON.stringify(refused.body.details)).not.toContain(ATTACH_FAULT_MESSAGE);
    expect(serverLog.text()).toContain(ATTACH_FAULT_MESSAGE);

    // The lifecycle did not proceed, and the gate does not pass on the absent
    // required snapshots: report, validate and approval-status all answer
    // blocked between the refusal and the retry. The refusal changed nothing
    // the report shows — it already read blocked on the claimed Task.
    await expectPendingAttachment(taskId, agentKey, required.length);
    expect((await wire(prefix, "GET", qualityPath(taskId), { agentKey })).body).toEqual(reportBefore);
    const fenced = await submit(prefix, taskId, agentKey, token);
    expect(fenced.status).toBe(409);

    // Retry with the same claim token: the refused start minted nothing.
    const retry = await start(prefix, taskId, agentKey, token);
    expect(retry.status).toBe(200);
    expect(retry.body.task.status).toBe("in_progress");
    expect(taskState(taskId).executionToken).toBe(token);
    expect(startedEvents(taskId)).toBe(startedBefore + 1);
    expectCompleteSnapshots(taskId, required);

    // Healthy snapshot timing and content: stamped no earlier than the Task's
    // own start, pending, every item open.
    const startedAt = taskState(taskId).startedAt!;
    for (const snapshot of snapshots(taskId)) {
      expect(snapshot.status).toBe("pending");
      expect(snapshot.completedAt).toBeNull();
      expect(snapshot.createdAt >= startedAt).toBe(true);
      expect(snapshot.items.every((i) => !i.isCompleted)).toBe(true);
    }

    // Incomplete required items block progression — the failures now NAME the
    // open required items; no pending attachment is left.
    const blocked = await validate(taskId, agentKey);
    expect(blocked.body).toEqual({
      passed: false,
      failures: Array.from({ length: required.length }, () => ({
        category: "testing",
        missingItems: ["Required one", "Required two"],
      })),
    });
    const refusedSubmit = await submit(prefix, taskId, agentKey, token);
    expect(refusedSubmit.status).toBe(422);
    expect(refusedSubmit.body.code).toBe("QUALITY_GATES_NOT_MET");

    // Complete the REQUIRED items only; every optional item stays open.
    const live = await wire(prefix, "GET", qualityPath(taskId), { agentKey });
    for (const checklist of live.body.checklists) {
      for (const item of checklist.items) {
        if (!item.required) continue;
        const put = await wire(
          prefix,
          "PUT",
          `${qualityPath(taskId)}/${checklist.id}/items/${item.id}`,
          { agentKey, body: { isCompleted: true } },
        );
        expect(put.status).toBe(200);
      }
    }
    const complete = await validate(taskId, agentKey);
    expect(complete.body).toEqual({ passed: true, failures: [] });
    const open = await wire(prefix, "GET", qualityPath(taskId), { agentKey });
    expect(open.body.canApprove).toBe(true);
    for (const checklist of open.body.checklists) {
      expect(checklist.status).toBe("passed");
      expect(checklist.items.filter((i: { isCompleted: boolean }) => !i.isCompleted)).toEqual([
        expect.objectContaining({ required: false }),
      ]);
    }

    // Completion semantics still pass.
    const submitted = await submit(prefix, taskId, agentKey, token);
    expect(submitted.status).toBe(200);
    expect(submitted.body.task.status).toBe("submitted");
    const completed = await wire(prefix, "POST", `/tasks/${taskId}/complete`, {
      agentKey,
      body: { reviewNote: "Gated completion", artifacts: [], skipQualityGates: false },
    });
    expect(completed.status).toBe(200);
    expect(completed.body.task.status).toBe("done");
  });

  it("refuses the start when the snapshot parent write fails: nothing is published for the gate to read, and the retry attaches exactly once", async () => {
    await authorRequiredTemplate(prefix, "parent-fault");
    const { taskId, agentKey, token } = await newClaimedTask(prefix);
    const claimed = taskState(taskId);
    const required = requiredTemplates();
    const reportBefore = (await wire(prefix, "GET", qualityPath(taskId), { agentKey })).body;

    serverLog.lines.length = 0;
    armParentFault();
    let refused: Awaited<ReturnType<typeof wire>>;
    try {
      refused = await start(prefix, taskId, agentKey, token);
      // State before status: the defect is a started Task with no required
      // checklist at all — the shape that used to read as gate-passed.
      expect(snapshots(taskId)).toEqual([]);
      expect(taskState(taskId)).toEqual(claimed);
      expect(startedEvents(taskId)).toBe(0);
    } finally {
      disarmParentFault();
    }
    expect(refused.status).toBe(500);
    expect(refused.body.code).toBe("CHECKLIST_ATTACHMENT_FAILED");
    expect(refused.body.error).toBe("Failed to create taskQualityChecklist");
    expect(refused.body.details).toMatchObject({ entity: "taskQualityChecklist", operation: "create" });
    expect(Object.keys(refused.body.details).sort()).toEqual(["entity", "entityId", "operation"]);
    // The wire carries no storage text; the parent fault is named in the server log.
    expect(JSON.stringify(refused.body.details)).not.toContain(PARENT_FAULT_MESSAGE);
    expect(serverLog.text()).toContain(PARENT_FAULT_MESSAGE);
    // No snapshot at all: the gate reads blocked on every required template,
    // the report is the one the claimed Task had before the attempt, and a
    // claimed Task cannot be submitted.
    await expectPendingAttachment(taskId, agentKey, required.length);
    expect((await wire(prefix, "GET", qualityPath(taskId), { agentKey })).body).toEqual(
      reportBefore,
    );
    expect((await submit(prefix, taskId, agentKey, token)).status).toBe(409);

    const retry = await start(prefix, taskId, agentKey, token);
    expect(retry.status).toBe(200);
    expect(startedEvents(taskId)).toBe(1);
    expectCompleteSnapshots(taskId, required);
    // Attached: the gate is still blocked (the items are open), but by ITEMS.
    const attached = await validate(taskId, agentKey);
    expect(attached.body.passed).toBe(false);
    expect(JSON.stringify(attached.body)).not.toContain("not attached yet");
  });

  it("writes nothing for an anonymous caller, a non-assigned agent or a stale execution token, and the live fault still refuses the rightful start", async () => {
    await authorRequiredTemplate(prefix, "control");
    const { taskId, agentKey, token } = await newClaimedTask(prefix);
    const outsider = agentRepo.createAgent({
      name: `tca-outsider-${++serial}`,
      type: "claude-code",
      domain: "fullstack",
      capabilities: [],
    }).plainApiKey;
    const claimed = taskState(taskId);
    const startedBefore = startedEvents(taskId);

    serverLog.lines.length = 0;
    armAttachFault();
    let reached: Awaited<ReturnType<typeof wire>>;
    try {
      const anonymous = await wire(prefix, "POST", startPath(taskId), { body: { executionToken: token } });
      const foreign = await wire(prefix, "POST", startPath(taskId), {
        agentKey: outsider,
        body: { executionToken: token },
      });
      const stale = await wire(prefix, "POST", startPath(taskId), {
        agentKey,
        body: { executionToken: uuid() },
      });
      // State before status: a refused caller must have written nothing.
      expect(snapshots(taskId)).toEqual([]);
      expect(taskState(taskId)).toEqual(claimed);
      expect(startedEvents(taskId)).toBe(startedBefore);
      expect([anonymous.status, foreign.status, stale.status]).toEqual([401, 403, 409]);
      expect(stale.body.code).toBe("EPOCH_MISMATCH");
      // The fault is live for THIS Task: the assigned agent with the current
      // token reaches it.
      reached = await start(prefix, taskId, agentKey, token);
    } finally {
      disarmAttachFault();
    }
    expect(reached.status).toBe(500);
    expect(reached.body.code).toBe("CHECKLIST_ATTACHMENT_FAILED");
    // The fault is what refused: its text is in the server log, not on the wire.
    expect(reached.body.details).toMatchObject({ entity: "taskQualityChecklistItem", operation: "create" });
    expect(Object.keys(reached.body.details).sort()).toEqual(["entity", "entityId", "operation"]);
    expect(JSON.stringify(reached.body.details)).not.toContain(ATTACH_FAULT_MESSAGE);
    expect(serverLog.text()).toContain(ATTACH_FAULT_MESSAGE);
    expect(snapshots(taskId)).toEqual([]);
    expect(taskState(taskId)).toEqual(claimed);
  });
});
