import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { closeDb, getDb, initDb } from "../db/index.js";
import { areAllWorkflowGatesSatisfied, evaluateJoin, type JoinConfig } from "../repositories/workflow.js";

import { taskWorkflowGates, workflows } from "../db/schema/index.js";
import { createAgent } from "../repositories/agent.js";
import { createColumn } from "../repositories/column.js";
import { createHabitat } from "../repositories/habitat.js";
import { createMission } from "../repositories/mission.js";
import { createTask, getTaskById } from "../repositories/taskCrud.js";
import { claimTask } from "../repositories/taskStateMachine.js";

function seedPrerequisites() {
  const habitatId = createHabitat({ name: "W3 Test Habitat" }).id;
  const columnId = createColumn({ habitatId, name: "To Do", order: 0 }).id;
  const missionId = createMission({
    habitatId, columnId, title: "W3 Mission", createdBy: "test",
  }).id;
  const task = (title: string) => createTask({ missionId, title, createdBy: "test" }).id;
  return {
    habitatId,
    missionId,
    taskUp: task("Upstream"),
    taskMid: task("Middle"),
    taskDown: task("Downstream"),
    taskOther: task("Other downstream"),
  };
}

type GateType = (typeof taskWorkflowGates.$inferInsert)["gateType"];

function createWorkflow(
  id: string,
  missionId: string,
  habitatId: string,
  joinSpecs: Record<string, JoinConfig> | null = null,
  status: "active" | "detached" = "active",
): void {
  getDb().insert(workflows).values({ id, missionId, habitatId, joinSpecs, status, createdBy: "test" }).run();
}

function createGate(
  id: string,
  workflowId: string,
  missionId: string,
  habitatId: string,
  upstreamTaskId: string,
  downstreamTaskId: string,
  gateType: GateType,
  satisfied: boolean,
  recoveryDepth = 0,
): void {
  getDb().insert(taskWorkflowGates).values({
    id, workflowId, missionId, habitatId, upstreamTaskId, downstreamTaskId,
    gateType, satisfied, recoveryDepth,
  }).run();
}

function expectClaimability(taskId: string, claimable: boolean) {
  expect(areAllWorkflowGatesSatisfied(taskId)).toBe(claimable);
  const agent = createAgent({ name: "Gate claimant", type: "claude-code", domain: "general" }).agent;
  const result = claimTask(taskId, agent.id);
  if (claimable) {
    const ownership = { id: taskId, status: "claimed", assignedAgentId: agent.id };
    expect(result).toMatchObject({ success: true, task: ownership });
    expect(getTaskById(taskId)).toMatchObject(ownership);
  } else {
    expect(result).toEqual({ success: false, reason: "workflow_gates_unmet" });
    expect(getTaskById(taskId)).toMatchObject({ status: "pending", assignedAgentId: null });
  }
}

describe("evaluateJoin (pure function)", () => {
  it("all_of: returns true when all gates satisfied", () => {
    expect(evaluateJoin(3, 3, { mode: "all_of" })).toBe(true);
  });

  it("all_of: returns false when some gates unsatisfied", () => {
    expect(evaluateJoin(3, 2, { mode: "all_of" })).toBe(false);
  });

  it("all_of: returns false when no gates satisfied", () => {
    expect(evaluateJoin(3, 0, { mode: "all_of" })).toBe(false);
  });

  it("any_of: returns true when at least one satisfied", () => {
    expect(evaluateJoin(3, 1, { mode: "any_of" })).toBe(true);
  });

  it("any_of: returns false when none satisfied", () => {
    expect(evaluateJoin(3, 0, { mode: "any_of" })).toBe(false);
  });

  it("n_of: returns true when threshold met exactly", () => {
    expect(evaluateJoin(5, 3, { mode: "n_of", n: 3 })).toBe(true);
  });

  it("n_of: returns true when threshold exceeded", () => {
    expect(evaluateJoin(5, 4, { mode: "n_of", n: 3 })).toBe(true);
  });

  it("n_of: returns false below threshold", () => {
    expect(evaluateJoin(5, 2, { mode: "n_of", n: 3 })).toBe(false);
  });

  it("n_of: defaults n to 1 when not specified", () => {
    expect(evaluateJoin(3, 1, { mode: "n_of" })).toBe(true);
    expect(evaluateJoin(3, 0, { mode: "n_of" })).toBe(false);
  });
});

describe("areAllWorkflowGatesSatisfied (DB integration)", () => {
  beforeEach(async () => {
    await initDb(":memory:");
  });

  afterEach(() => {
    closeDb();
  });

  it("returns true when all gates satisfied (all_of default)", () => {
    const refs = seedPrerequisites();
    createWorkflow("wf-1", refs.missionId, refs.habitatId);
    createGate(
      "g1",
      "wf-1",
      refs.missionId,
      refs.habitatId,
      refs.taskUp,
      refs.taskDown,
      "on_complete",
      true,
    );
    createGate(
      "g2",
      "wf-1",
      refs.missionId,
      refs.habitatId,
      refs.taskMid,
      refs.taskDown,
      "on_approve",
      true,
    );
    createGate(
      "recovery-depth-distractor",
      "wf-1",
      refs.missionId,
      refs.habitatId,
      refs.taskMid,
      refs.taskDown,
      "on_fail",
      false,
      1,
    );
    createGate(
      "other-task-distractor",
      "wf-1",
      refs.missionId,
      refs.habitatId,
      refs.taskUp,
      refs.taskOther,
      "on_complete",
      false,
    );
    expectClaimability(refs.taskDown, true);
  });

  it("returns false when some gates unsatisfied (all_of default)", () => {
    const refs = seedPrerequisites();
    createWorkflow("wf-2", refs.missionId, refs.habitatId);
    createGate(
      "g3",
      "wf-2",
      refs.missionId,
      refs.habitatId,
      refs.taskUp,
      refs.taskDown,
      "on_complete",
      true,
    );
    createGate(
      "g4",
      "wf-2",
      refs.missionId,
      refs.habitatId,
      refs.taskMid,
      refs.taskDown,
      "on_approve",
      false,
    );
    expectClaimability(refs.taskDown, false);
  });

  it("returns true for any_of with at least one satisfied", () => {
    const refs = seedPrerequisites();
    createWorkflow("wf-3", refs.missionId, refs.habitatId, {
      [refs.taskDown]: { mode: "any_of" },
    });
    createGate(
      "g5",
      "wf-3",
      refs.missionId,
      refs.habitatId,
      refs.taskUp,
      refs.taskDown,
      "on_complete",
      false,
    );
    createGate(
      "g6",
      "wf-3",
      refs.missionId,
      refs.habitatId,
      refs.taskMid,
      refs.taskDown,
      "on_complete",
      true,
    );
    expectClaimability(refs.taskDown, true);
  });

  it("returns false for any_of with none satisfied", () => {
    const refs = seedPrerequisites();
    createWorkflow("wf-4", refs.missionId, refs.habitatId, {
      [refs.taskDown]: { mode: "any_of" },
    });
    createGate(
      "g7",
      "wf-4",
      refs.missionId,
      refs.habitatId,
      refs.taskUp,
      refs.taskDown,
      "on_complete",
      false,
    );
    createGate(
      "g8",
      "wf-4",
      refs.missionId,
      refs.habitatId,
      refs.taskMid,
      refs.taskDown,
      "on_complete",
      false,
    );
    expectClaimability(refs.taskDown, false);
  });

  it("returns true for n_of meeting threshold", () => {
    const refs = seedPrerequisites();
    createWorkflow("wf-5", refs.missionId, refs.habitatId, {
      [refs.taskDown]: { mode: "n_of", n: 2 },
    });
    createGate(
      "g9",
      "wf-5",
      refs.missionId,
      refs.habitatId,
      refs.taskUp,
      refs.taskDown,
      "on_complete",
      true,
    );
    createGate(
      "g10",
      "wf-5",
      refs.missionId,
      refs.habitatId,
      refs.taskMid,
      refs.taskDown,
      "on_complete",
      true,
    );
    createGate(
      "g-threshold-extra",
      "wf-5",
      refs.missionId,
      refs.habitatId,
      refs.taskOther,
      refs.taskDown,
      "on_approve",
      false,
    );
    expectClaimability(refs.taskDown, true);
  });

  it("returns false for n_of below threshold", () => {
    const refs = seedPrerequisites();
    createWorkflow("wf-6", refs.missionId, refs.habitatId, {
      [refs.taskDown]: { mode: "n_of", n: 2 },
    });
    createGate(
      "g11",
      "wf-6",
      refs.missionId,
      refs.habitatId,
      refs.taskUp,
      refs.taskDown,
      "on_complete",
      true,
    );
    createGate(
      "g12",
      "wf-6",
      refs.missionId,
      refs.habitatId,
      refs.taskMid,
      refs.taskDown,
      "on_complete",
      false,
    );
    expectClaimability(refs.taskDown, false);
  });

  it("ignores gates from detached workflows", () => {
    const refs = seedPrerequisites();
    createWorkflow("wf-7", refs.missionId, refs.habitatId, null, "detached");
    createGate(
      "g13",
      "wf-7",
      refs.missionId,
      refs.habitatId,
      refs.taskUp,
      refs.taskDown,
      "on_complete",
      false,
    );
    // No active workflow gates → should return true (claimable)
    expectClaimability(refs.taskDown, true);
  });
});
