import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { initTestDb, closeDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as agentRepo from "../repositories/agent.js";
import { createTask, claimTask } from "../services/taskService.js";

describe("TESTING.md service example", () => {
  beforeEach(async () => { await initTestDb(); });
  afterEach(() => closeDb());

  it("creates a Mission-based Task and claims it once", () => {
    const habitat = habitatRepo.createHabitat({ name: "Test habitat" });
    columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
    const mission = missionRepo.createMission({ habitatId: habitat.id, title: "Test mission", createdBy: "test-user" });
    const agent = agentRepo.createAgent({ name: "agent-1", type: "claude-code", domain: "fullstack" }).agent;
    const secondAgent = agentRepo.createAgent({ name: "agent-2", type: "claude-code", domain: "fullstack" }).agent;
    const task = createTask({ missionId: mission.id, title: "Test task", createdBy: "test-user" });
    const result = claimTask(task.id, agent.id);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.task.status).toBe("claimed");
      expect(result.task.assignedAgentId).toBe(agent.id);
    }
    expect(claimTask(task.id, secondAgent.id)).toEqual({ success: false, reason: "already_claimed" });
  });
});
