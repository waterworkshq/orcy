import { afterEach, describe, expect, it, vi } from "vitest";
import net from "node:net";
import jwt from "jsonwebtoken";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import * as missionService from "../services/missionService.js";
import * as pluginManager from "../plugins/pluginManager.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as agentRepo from "../repositories/agent.js";
import * as eventRepo from "../repositories/event.js";
import * as habitatService from "../services/habitatService.js";
import { sql } from "drizzle-orm";
import { updateTaskFixtureForTests } from "./helpers/taskFixtures.js";
import * as userRepo from "../repositories/user.js";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function connectSseConsumer(baseUrl: string, habitatId: string, token: string) {
  const res = await fetch(`${baseUrl}/sse/habitats/${habitatId}/stream`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(res.status).toBe(200);
  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = frame.split("\n").find((l) => l.startsWith("data: "));
          if (line) {
            try {
              events.push(JSON.parse(line.slice(6)) as { type: string; data: Record<string, unknown> });
            } catch {
              /* non-JSON frame */
            }
          }
        }
      }
    } catch {
      /* stream closed */
    }
  })();
  await vi.waitFor(() => expect(events.some((e) => e.type === "connected")).toBe(true), {
    timeout: 5_000,
  });
  return { events, close: () => reader.cancel().catch(() => {}) };
}

let app: HttpRuntimeHandle | undefined;
let closeStream: (() => Promise<void>) | undefined;
afterEach(async () => {
  await closeStream?.();
  closeStream = undefined;
  await app?.close();
  app = undefined;
  closeDb();
  vi.restoreAllMocks();
});

describe("batch assignment Mission status", () => {
  it("derives persisted Mission status for successful claims in a mixed batch", async () => {
    await initTestDb();
    app = await createHttpApplication({ logger: false });
    await app.installPluginRoutes(pluginManager.getPluginRouteCatalog());
    await app.finalize();
    const habitat = habitatRepo.createHabitat({ name: "Synthetic batch habitat" });
    const column = columnRepo.createColumn({
      habitatId: habitat.id,
      name: "Backlog",
      order: 0,
      requiresClaim: false,
    });
    const agentResult = agentRepo.createAgent({
      name: "Synthetic agent",
      type: "claude-code",
      domain: "fullstack",
      capabilities: [],
    });
    const agent = agentResult.agent;
    const seed = (title: string) => {
      const mission = missionRepo.createMission({
        habitatId: habitat.id,
        columnId: column.id,
        title,
        createdBy: "test",
      });
      const task = taskRepo.createTask({ missionId: mission.id, title, createdBy: "test" });
      return { mission, task };
    };
    const first = seed("First");
    const second = seed("Second");
    const sameMissionTask = taskRepo.createTask({
      missionId: first.mission.id,
      title: "Same Mission",
      createdBy: "test",
    });
    const reconciliations = vi.spyOn(missionService, "reconcileCommittedMissionTransition");
    const failed = seed("Failed");
    const control = seed("Normal claim");
    const noop = seed("Already claimed");
    updateTaskFixtureForTests(noop.task.id, { status: "claimed", assignedAgentId: agent.id });
    const rollback = seed("Derivation failure");
    updateTaskFixtureForTests(failed.task.id, { requiredDomain: "backend" });
    getDb().run(
      sql.raw(
        `CREATE TRIGGER fail_mission_update BEFORE UPDATE ON missions WHEN OLD.id = '${rollback.mission.id}' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`,
      ),
    );
    const admin = userRepo.getUserByUsername("admin")!;
    const token = jwt.sign(
      { sub: admin.id, username: admin.username, role: "admin" },
      getJwtSecret(),
      { issuer: "orcy" },
    );
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/habitats/${habitat.id}/tasks/batch`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        operation: "assign",
        taskIds: [
          first.task.id,
          failed.task.id,
          second.task.id,
          sameMissionTask.id,
          first.task.id,
          noop.task.id,
          rollback.task.id,
        ],
        payload: { assignedAgentId: agent.id },
      },
    });
    expect(response.statusCode).toBe(200);
    // A Mission-unit fault post-claim rolls back only that Mission's unit; the Task claim stays committed.
    expect(response.json()).toMatchObject({
      successCount: 4,
      failureCount: 3,
      results: [
        { success: true },
        { success: false, error: "Agent domain does not match task requirement" },
        { success: true },
        { success: true },
        { success: false, error: "already_claimed" },
        { success: false, error: "already_claimed" },
        { success: true },
      ],
    });
    const body1 = response.json() as { successCount: number; failureCount: number; results: Array<{ success: boolean }> };
    expect(body1.results).toHaveLength(body1.successCount + body1.failureCount);
    expect(body1.results.filter((r) => r.success)).toHaveLength(body1.successCount);
    expect(body1.results.filter((r) => !r.success)).toHaveLength(body1.failureCount);
    expect(reconciliations.mock.calls.filter(([id]) => id === first.mission.id)).toHaveLength(1);
    expect(taskRepo.getTaskById(sameMissionTask.id)?.status).toBe("claimed");
    expect(taskRepo.getTaskById(first.task.id)?.status).toBe("claimed");
    expect(taskRepo.getTaskById(second.task.id)?.status).toBe("claimed");
    expect(eventRepo.getMissionEventsByMissionId(first.mission.id, 50).events).toMatchObject([
      {
        missionId: first.mission.id,
        actorType: "system",
        actorId: "status-engine",
        action: "status_changed",
        fromStatus: "not_started",
        toStatus: "in_progress",
      },
    ]);
    expect(eventRepo.getMissionEventsByMissionId(failed.mission.id, 50).events).toEqual([]);
    expect(eventRepo.getMissionEventsByMissionId(noop.mission.id, 50).events).toEqual([]);
    expect(eventRepo.getMissionEventsByMissionId(rollback.mission.id, 50).events).toEqual([]);
    expect(missionRepo.getMissionById(first.mission.id)?.columnId).toBe(column.id);
    expect(missionRepo.getMissionById(first.mission.id)?.status).toBe("in_progress");
    expect(missionRepo.getMissionById(second.mission.id)?.status).toBe("in_progress");
    expect(missionRepo.getMissionById(failed.mission.id)?.status).toBe("not_started");
    expect(taskRepo.getTaskById(failed.task.id)?.status).toBe("pending");
    expect(missionRepo.getMissionById(noop.mission.id)).toEqual(noop.mission);
    expect(taskRepo.getTaskById(rollback.task.id)).toMatchObject({
      status: "claimed",
      assignedAgentId: agent.id,
    });
    expect(missionRepo.getMissionById(rollback.mission.id)).toEqual(rollback.mission);
    const normal = await app.inject({
      method: "POST",
      url: `/api/v1/tasks/${control.task.id}/claim`,
      headers: { "x-agent-api-key": agentResult.plainApiKey },
      payload: {},
    });
    expect(normal.statusCode).toBe(200);
    expect(taskRepo.getTaskById(control.task.id)?.status).toBe("claimed");
    expect(missionRepo.getMissionById(control.mission.id)?.status).toBe("in_progress");
  });

  it("reconciles board column, attributed history, and once-per-Mission SSE progress for served batch claims vs ordinary claims", async () => {
    await initTestDb();
    app = await createHttpApplication({ logger: false });
    await app.installPluginRoutes(pluginManager.getPluginRouteCatalog());
    await app.finalize();
    const port = await freePort();
    await app.listen({ port, host: "127.0.0.1" });
    const baseUrl = `http://127.0.0.1:${port}`;

    const { habitat, columns } = habitatService.createHabitat({
      name: "Served Reconciliation Habitat",
      defaultColumns: true,
    });
    const todoCol = columns[0];
    const inProgressCol = columns[1];

    const agentResult = agentRepo.createAgent({
      name: "Reconciliation Agent",
      type: "claude-code",
      domain: "fullstack",
      capabilities: [],
    });
    const agent = agentResult.agent;

    const admin = userRepo.getUserByUsername("admin")!;
    const adminToken = jwt.sign(
      { sub: admin.id, username: admin.username, role: "admin" },
      getJwtSecret(),
      { issuer: "orcy" },
    );

    const stream = await connectSseConsumer(baseUrl, habitat.id, adminToken);
    closeStream = stream.close;

    const seedMission = (title: string, taskCount = 1, releaseGateType: "minor" | null = null) => {
      const mission = missionRepo.createMission({
        habitatId: habitat.id,
        columnId: todoCol.id,
        title,
        createdBy: "test",
        releaseGateType,
      });
      const tasks = Array.from({ length: taskCount }, (_, i) =>
        taskRepo.createTask({ missionId: mission.id, title: `${title} Task ${i + 1}`, createdBy: "test" }),
      );
      return { mission, tasks };
    };

    const ordinary = seedMission("Ordinary Mission", 1);
    const batchMulti = seedMission("Batch Multi Mission", 2);
    const batchSecond = seedMission("Batch Second Mission", 1);
    const failedDomain = seedMission("Failed Domain Mission", 1);
    const rejectedGate = seedMission("Rejected Gate Mission", 1, "minor");
    const noopMission = seedMission("Noop Mission", 1);
    const rollbackMission = seedMission("Rollback Mission", 1);

    updateTaskFixtureForTests(failedDomain.tasks[0].id, { requiredDomain: "backend" });
    updateTaskFixtureForTests(noopMission.tasks[0].id, {
      status: "claimed",
      assignedAgentId: agent.id,
    });
    missionRepo.updateMission(noopMission.mission.id, {
      status: "in_progress",
      columnId: inProgressCol.id,
    });
    const noopBaseline = missionRepo.getMissionById(noopMission.mission.id)!;

    getDb().run(
      sql.raw(
        `CREATE TRIGGER fail_mission_update BEFORE UPDATE ON missions WHEN OLD.id = '${rollbackMission.mission.id}' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`,
      ),
    );

    // 1. Ordinary claim baseline through served HTTP
    const ordinaryRes = await fetch(`${baseUrl}/api/v1/tasks/${ordinary.tasks[0].id}/claim`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-agent-api-key": agentResult.plainApiKey,
      },
      body: JSON.stringify({}),
    });
    expect(ordinaryRes.status).toBe(200);

    await vi.waitFor(
      () =>
        expect(
          stream.events.some(
            (e) => e.type === "mission.progress" && e.data?.missionId === ordinary.mission.id,
          ),
        ).toBe(true),
      { timeout: 5_000 },
    );

    // Clear stream buffer before batch operation
    stream.events.length = 0;

    // 2. Mixed batch claim across multiple children and multiple Missions
    const batchRes = await fetch(`${baseUrl}/api/v1/habitats/${habitat.id}/tasks/batch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        operation: "assign",
        taskIds: [
          failedDomain.tasks[0].id,
          batchMulti.tasks[0].id,
          rejectedGate.tasks[0].id,
          batchSecond.tasks[0].id,
          noopMission.tasks[0].id,
          rollbackMission.tasks[0].id,
          batchMulti.tasks[1].id,
          batchMulti.tasks[0].id,
        ],
        payload: { assignedAgentId: agent.id },
      }),
    });
    expect(batchRes.status).toBe(200);
    const batchBody = (await batchRes.json()) as {
      successCount: number;
      failureCount: number;
      results: Array<{ taskId: string; success: boolean; error?: string }>;
    };
    expect(batchBody).toMatchObject({
      successCount: 4,
      failureCount: 4,
      results: [
        { taskId: failedDomain.tasks[0].id, success: false, error: "Agent domain does not match task requirement" },
        { taskId: batchMulti.tasks[0].id, success: true },
        { taskId: rejectedGate.tasks[0].id, success: false, error: "release_gate_unmet" },
        { taskId: batchSecond.tasks[0].id, success: true },
        { taskId: noopMission.tasks[0].id, success: false, error: "already_claimed" },
        { taskId: rollbackMission.tasks[0].id, success: true },
        { taskId: batchMulti.tasks[1].id, success: true },
        { taskId: batchMulti.tasks[0].id, success: false, error: "already_claimed" },
      ],
    });
    expect(batchBody.results).toHaveLength(batchBody.successCount + batchBody.failureCount);
    expect(batchBody.results.filter((r) => r.success)).toHaveLength(batchBody.successCount);
    expect(batchBody.results.filter((r) => !r.success)).toHaveLength(batchBody.failureCount);

    // Wait for connected SSE consumer to receive progress for both affected Missions
    await vi.waitFor(
      () => {
        expect(
          stream.events.filter(
            (e) => e.type === "mission.progress" && e.data?.missionId === batchMulti.mission.id,
          ),
        ).toHaveLength(1);
        expect(
          stream.events.filter(
            (e) => e.type === "mission.progress" && e.data?.missionId === batchSecond.mission.id,
          ),
        ).toHaveLength(1);
      },
      { timeout: 5_000 },
    );
    // Allow any stray async frames to arrive
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Verify SSE event counts for affected vs unaffected Missions
    for (const affected of [batchMulti, batchSecond]) {
      expect(
        stream.events.filter(
          (e) => e.type === "mission.status_changed" && e.data?.missionId === affected.mission.id,
        ),
      ).toEqual([
        {
          type: "mission.status_changed",
          data: {
            missionId: affected.mission.id,
            fromStatus: "not_started",
            toStatus: "in_progress",
            eventId: expect.any(String),
          },
        },
      ]);
      expect(
        stream.events.filter(
          (e) => e.type === "mission.moved" && e.data?.missionId === affected.mission.id,
        ),
      ).toEqual([
        {
          type: "mission.moved",
          data: {
            missionId: affected.mission.id,
            fromColumnId: todoCol.id,
            toColumnId: inProgressCol.id,
            eventId: expect.any(String),
          },
        },
      ]);
      expect(
        stream.events.filter(
          (e) => e.type === "mission.progress" && e.data?.missionId === affected.mission.id,
        ),
      ).toEqual([
        {
          type: "mission.progress",
          data: {
            missionId: affected.mission.id,
            completed: 0,
            total: affected.tasks.length,
            eventId: expect.any(String),
          },
        },
      ]);
    }

    for (const unaffected of [failedDomain, rejectedGate, noopMission, rollbackMission]) {
      expect(
        stream.events.filter((e) => e.data?.missionId === unaffected.mission.id),
      ).toEqual([]);
    }

    // 3. Real board readback via GET /api/v1/habitats/:habitatId
    const boardRes = await fetch(`${baseUrl}/api/v1/habitats/${habitat.id}`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(boardRes.status).toBe(200);
    const boardBody = (await boardRes.json()) as {
      missions: Array<{ id: string; status: string; columnId: string; progress: { claimed: number; total: number } }>;
    };
    const boardMission = (id: string) => boardBody.missions.find((m) => m.id === id);

    expect(boardMission(ordinary.mission.id)).toMatchObject({
      status: "in_progress",
      columnId: inProgressCol.id,
      progress: { claimed: 1, total: 1 },
    });
    expect(boardMission(batchMulti.mission.id)).toMatchObject({
      status: "in_progress",
      columnId: inProgressCol.id,
      progress: { claimed: 2, total: 2 },
    });
    expect(boardMission(batchSecond.mission.id)).toMatchObject({
      status: "in_progress",
      columnId: inProgressCol.id,
      progress: { claimed: 1, total: 1 },
    });
    expect(boardMission(failedDomain.mission.id)).toMatchObject({
      status: "not_started",
      columnId: todoCol.id,
      progress: { claimed: 0, total: 1 },
    });
    expect(boardMission(rejectedGate.mission.id)).toMatchObject({
      status: "not_started",
      columnId: todoCol.id,
      progress: { claimed: 0, total: 1 },
    });
    expect(boardMission(noopMission.mission.id)).toMatchObject({
      status: noopBaseline.status,
      columnId: noopBaseline.columnId,
      progress: { claimed: 1, total: 1 },
    });
    // Mission row/status/column untouched by the rolled-back unit, while the committed Task claim shows in counts.
    expect(boardMission(rollbackMission.mission.id)).toMatchObject({
      status: "not_started",
      columnId: todoCol.id,
      progress: { claimed: 1, total: 1 },
    });
    expect(taskRepo.getTaskById(rollbackMission.tasks[0].id)).toMatchObject({
      status: "claimed",
      assignedAgentId: agent.id,
    });

    // 4. Compare Mission history readback (ordinary vs batch)
    const readMissionDetails = async (missionId: string) => {
      const r = await fetch(`${baseUrl}/api/v1/missions/${missionId}/details`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(r.status).toBe(200);
      return (await r.json()) as {
        mission: { status: string; columnId: string };
        events: Array<{
          action: string;
          actorType: string;
          actorId: string;
          fromStatus: string | null;
          toStatus: string | null;
          fromColumnId: string | null;
          toColumnId: string | null;
          metadata: Record<string, unknown>;
        }>;
      };
    };

    const ordinaryDetails = await readMissionDetails(ordinary.mission.id);
    const batchMultiDetails = await readMissionDetails(batchMulti.mission.id);
    const batchSecondDetails = await readMissionDetails(batchSecond.mission.id);

    const summarizeEvents = (events: typeof ordinaryDetails.events) =>
      events
        .map((e) => ({
          action: e.action,
          actorType: e.actorType,
          actorId: e.actorId,
          fromStatus: e.fromStatus,
          toStatus: e.toStatus,
          fromColumnId: e.fromColumnId,
          toColumnId: e.toColumnId,
          reason: e.metadata?.reason,
          derivedStatus: e.metadata?.derivedStatus,
          claimantType: e.metadata?.claimantType,
          claimantId: e.metadata?.claimantId,
          auditActorType: (e.metadata?.audit as Record<string, unknown> | undefined)?.actorType,
          auditActorId: (e.metadata?.audit as Record<string, unknown> | undefined)?.actorId,
        }))
        .sort((a, b) => a.action.localeCompare(b.action));

    const expectedSummary = (opts: {
      auditActorType: string;
      auditActorId: string;
      claimantType?: string;
      claimantId?: string;
    }) => [
      {
        action: "moved",
        actorType: "system",
        actorId: "status-engine",
        fromStatus: null,
        toStatus: null,
        fromColumnId: todoCol.id,
        toColumnId: inProgressCol.id,
        reason: "auto_advance",
        derivedStatus: "in_progress",
        claimantType: opts.claimantType,
        claimantId: opts.claimantId,
        auditActorType: opts.auditActorType,
        auditActorId: opts.auditActorId,
      },
      {
        action: "status_changed",
        actorType: "system",
        actorId: "status-engine",
        fromStatus: "not_started",
        toStatus: "in_progress",
        fromColumnId: null,
        toColumnId: null,
        reason: "task_state_change",
        derivedStatus: undefined,
        claimantType: opts.claimantType,
        claimantId: opts.claimantId,
        auditActorType: opts.auditActorType,
        auditActorId: opts.auditActorId,
      },
    ];

    expect(summarizeEvents(ordinaryDetails.events)).toEqual(
      expectedSummary({ auditActorType: "agent", auditActorId: agent.id }),
    );
    expect(summarizeEvents(batchMultiDetails.events)).toEqual(
      expectedSummary({
        auditActorType: "human",
        auditActorId: admin.id,
        claimantType: "agent",
        claimantId: agent.id,
      }),
    );
    expect(summarizeEvents(batchSecondDetails.events)).toEqual(
      expectedSummary({
        auditActorType: "human",
        auditActorId: admin.id,
        claimantType: "agent",
        claimantId: agent.id,
      }),
    );

    for (const unaffected of [failedDomain, rejectedGate, noopMission, rollbackMission]) {
      const details = await readMissionDetails(unaffected.mission.id);
      expect(details.events).toEqual([]);
    }

    // 5. Audit endpoint readback preserves initiating operator AND records triggering claimant
    const auditRes = await fetch(
      `${baseUrl}/api/v1/habitats/${habitat.id}/audit/events?missionId=${batchMulti.mission.id}`,
      { headers: { authorization: `Bearer ${adminToken}` } },
    );
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as {
      events: Array<{
        action: string;
        actor: { type: string; id: string };
        completeness: { status: string };
        metadata: {
          claimantType?: string;
          claimantId?: string;
          audit?: { actorType?: string; actorId?: string };
        };
      }>;
    };
    expect(auditBody.events.map((e) => e.action).sort()).toEqual(["moved", "status_changed"]);
    for (const ev of auditBody.events) {
      expect(ev.actor).toEqual({ type: "system", id: "system:status-engine" });
      expect(ev.completeness.status).toBe("complete");
      expect(ev.metadata.claimantType).toBe("agent");
      expect(ev.metadata.claimantId).toBe(agent.id);
      expect(ev.metadata.audit?.actorType).toBe("human");
      expect(ev.metadata.audit?.actorId).toBe(admin.id);
    }
  });

  it("refreshes progress once without duplicate status_changed when Mission is already in_progress", async () => {
    await initTestDb();
    app = await createHttpApplication({ logger: false });
    await app.installPluginRoutes(pluginManager.getPluginRouteCatalog());
    await app.finalize();
    const port = await freePort();
    await app.listen({ port, host: "127.0.0.1" });
    const baseUrl = `http://127.0.0.1:${port}`;

    const { habitat, columns } = habitatService.createHabitat({
      name: "Already In Progress Batch Habitat",
      defaultColumns: true,
    });
    const todoCol = columns[0];
    const inProgressCol = columns[1];

    const agentResult = agentRepo.createAgent({
      name: "Control Agent",
      type: "claude-code",
      domain: "fullstack",
      capabilities: [],
    });
    const agent = agentResult.agent;
    const admin = userRepo.getUserByUsername("admin")!;
    const adminToken = jwt.sign(
      { sub: admin.id, username: admin.username, role: "admin" },
      getJwtSecret(),
      { issuer: "orcy" },
    );

    const stream = await connectSseConsumer(baseUrl, habitat.id, adminToken);
    closeStream = stream.close;

    // Mission already in_progress and already in In Progress column, with 1 done + 2 pending tasks
    const aligned = missionRepo.createMission({
      habitatId: habitat.id,
      columnId: inProgressCol.id,
      title: "Aligned In Progress",
      createdBy: "test",
    });
    const doneTask = taskRepo.createTask({ missionId: aligned.id, title: "Done", createdBy: "test" });
    updateTaskFixtureForTests(doneTask.id, { status: "done" });
    const pending1 = taskRepo.createTask({ missionId: aligned.id, title: "Pending 1", createdBy: "test" });
    const pending2 = taskRepo.createTask({ missionId: aligned.id, title: "Pending 2", createdBy: "test" });
    missionRepo.updateMission(aligned.id, { status: "in_progress" });

    // Mission already in_progress but still in Todo column, with 1 pending task
    const misplaced = missionRepo.createMission({
      habitatId: habitat.id,
      columnId: todoCol.id,
      title: "Misplaced In Progress",
      createdBy: "test",
    });
    const preClaimed = taskRepo.createTask({ missionId: misplaced.id, title: "Pre-claimed", createdBy: "test" });
    updateTaskFixtureForTests(preClaimed.id, { status: "claimed", assignedAgentId: agent.id });
    const misplacedPending = taskRepo.createTask({ missionId: misplaced.id, title: "Pending", createdBy: "test" });
    missionRepo.updateMission(misplaced.id, { status: "in_progress" });

    const res = await fetch(`${baseUrl}/api/v1/habitats/${habitat.id}/tasks/batch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        operation: "assign",
        taskIds: [pending1.id, pending2.id, misplacedPending.id],
        payload: { assignedAgentId: agent.id },
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ successCount: 3, failureCount: 0 });

    await vi.waitFor(
      () => {
        expect(
          stream.events.filter(
            (e) => e.type === "mission.progress" && e.data?.missionId === aligned.id,
          ),
        ).toHaveLength(1);
        expect(
          stream.events.filter(
            (e) => e.type === "mission.progress" && e.data?.missionId === misplaced.id,
          ),
        ).toHaveLength(1);
      },
      { timeout: 5_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Aligned: no status_changed and no moved, 1 progress with completed=1, total=3
    expect(eventRepo.getMissionEventsByMissionId(aligned.id, 50).events).toEqual([]);
    expect(
      stream.events.filter((e) => e.data?.missionId === aligned.id),
    ).toEqual([
      {
        type: "mission.progress",
        data: { missionId: aligned.id, completed: 1, total: 3, eventId: expect.any(String) },
      },
    ]);

    // Misplaced: no status_changed, 1 auto-advance moved event attributed to claimant, 1 progress
    const misplacedEvents = eventRepo.getMissionEventsByMissionId(misplaced.id, 50).events;
    expect(misplacedEvents).toHaveLength(1);
    expect(misplacedEvents[0]).toMatchObject({
      action: "moved",
      actorType: "system",
      actorId: "status-engine",
      fromColumnId: todoCol.id,
      toColumnId: inProgressCol.id,
      metadata: {
        reason: "auto_advance",
        derivedStatus: "in_progress",
        claimantType: "agent",
        claimantId: agent.id,
        audit: { actorType: "human", actorId: admin.id },
      },
    });
    expect(missionRepo.getMissionById(misplaced.id)?.columnId).toBe(inProgressCol.id);
    expect(
      stream.events.filter((e) => e.data?.missionId === misplaced.id),
    ).toEqual([
      {
        type: "mission.moved",
        data: { missionId: misplaced.id, fromColumnId: todoCol.id, toColumnId: inProgressCol.id, eventId: expect.any(String) },
      },
      {
        type: "mission.progress",
        data: { missionId: misplaced.id, completed: 0, total: 2, eventId: expect.any(String) },
      },
    ]);
  });
});
