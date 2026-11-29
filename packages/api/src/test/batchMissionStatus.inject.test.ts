import { afterEach, describe, expect, it, vi } from "vitest";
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
import { sql } from "drizzle-orm";
import { updateTaskFixtureForTests } from "./helpers/taskFixtures.js";
import * as userRepo from "../repositories/user.js";

let app: HttpRuntimeHandle | undefined;
afterEach(async () => {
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
    const derivations = vi.spyOn(missionService, "deriveMissionStatus");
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
    expect(response.json()).toMatchObject({
      successCount: 3,
      failureCount: 4,
      results: [
        { success: true },
        { success: false, error: "Agent domain does not match task requirement" },
        { success: true },
        { success: true },
        { success: false, error: "already_claimed" },
        { success: false, error: "already_claimed" },
        { success: false, error: "claim_failed" },
      ],
    });
    expect(derivations.mock.calls.filter(([id]) => id === first.mission.id)).toHaveLength(1);
    expect(taskRepo.getTaskById(sameMissionTask.id)?.status).toBe("claimed");
    expect(taskRepo.getTaskById(first.task.id)?.status).toBe("claimed");
    expect(taskRepo.getTaskById(second.task.id)?.status).toBe("claimed");
    expect(eventRepo.getMissionEventsByMissionId(first.mission.id, 50).events).toEqual([]);
    expect(missionRepo.getMissionById(first.mission.id)?.columnId).toBe(column.id);
    expect(missionRepo.getMissionById(first.mission.id)?.status).toBe("in_progress");
    expect(missionRepo.getMissionById(second.mission.id)?.status).toBe("in_progress");
    expect(missionRepo.getMissionById(failed.mission.id)?.status).toBe("not_started");
    expect(taskRepo.getTaskById(failed.task.id)?.status).toBe("pending");
    expect(missionRepo.getMissionById(noop.mission.id)).toEqual(noop.mission);
    expect(taskRepo.getTaskById(rollback.task.id)?.status).toBe("pending");
    expect(missionRepo.getMissionById(rollback.mission.id)?.status).toBe("not_started");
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
});
