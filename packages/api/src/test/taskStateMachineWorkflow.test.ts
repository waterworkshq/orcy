import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { missions, taskWorkflowGates } from "../db/schema/index.js";
import { createAgent } from "../repositories/agent.js";
import { createColumn } from "../repositories/column.js";
import { addTaskDependency } from "../repositories/dependency.js";
import { createHabitat } from "../repositories/habitat.js";
import { createMission } from "../repositories/mission.js";
import { createTask, getTaskById } from "../repositories/taskCrud.js";
import { claimTask, claimTaskByRemoteParticipant } from "../repositories/taskStateMachine.js";
import * as workflowRepo from "../repositories/workflow.js";
import { attachWorkflow } from "../services/workflowService.js";

let habitatId: string;
let columnId: string;
let agentId: string;
const participantId = "participant-1";

beforeEach(async () => {
  await initTestDb();
  habitatId = createHabitat({ name: "Workflow claim habitat" }).id;
  columnId = createColumn({ habitatId, name: "Todo", order: 0 }).id;
  agentId = createAgent({ name: "Workflow claimant", type: "claude-code", domain: "general" })
    .agent.id;
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
});

function seedClaim(opts: {
  blockedByMission?: boolean;
  releaseGate?: boolean;
  workflowGate?: boolean;
} = {}) {
  const prerequisite = opts.blockedByMission
    ? createMission({ habitatId, columnId, title: "Prerequisite", createdBy: "test" })
    : undefined;
  const mission = createMission({
    habitatId,
    columnId,
    title: "Workflow mission",
    createdBy: "test",
    dependsOn: prerequisite ? [prerequisite.id] : [],
    releaseGateType: opts.releaseGate ? "minor" : null,
  });
  const upstream = createTask({ missionId: mission.id, title: "Upstream", createdBy: "test" });
  const task = createTask({ missionId: mission.id, title: "Downstream", createdBy: "test" });
  if (opts.workflowGate) {
    attachWorkflow(mission.id, habitatId, {
      gates: [{ upstreamTaskKey: upstream.id, downstreamTaskKey: task.id, gateType: "on_complete" }],
    }, {}, "test");
  }
  return { task, upstream, prerequisite };
}

function satisfyWorkflowGate(taskId: string) {
  getDb()
    .update(taskWorkflowGates)
    .set({ satisfied: true })
    .where(eq(taskWorkflowGates.downstreamTaskId, taskId))
    .run();
}

function expectUnclaimed(taskId: string) {
  expect(getTaskById(taskId)).toMatchObject({
    status: "pending",
    assignedAgentId: null,
    remoteAssignedParticipantId: null,
  });
}

describe("claimTask workflow gates guard (W4)", () => {
  describe("claimTask", () => {
    it("proceeds with claim when gates are satisfied", () => {
      const { task } = seedClaim({ workflowGate: true });
      satisfyWorkflowGate(task.id);
      const ownership = { status: "claimed", assignedAgentId: agentId, remoteAssignedParticipantId: null };
      expect(claimTask(task.id, agentId)).toMatchObject({ success: true, task: ownership });
      expect(getTaskById(task.id)).toMatchObject(ownership);
    });

    it("checks gates only after dependencies pass", () => {
      const { task, upstream } = seedClaim({ workflowGate: true });
      addTaskDependency(task.id, upstream.id);
      const gates = vi.spyOn(workflowRepo, "areAllWorkflowGatesSatisfied");

      expect(claimTask(task.id, agentId)).toEqual({ success: false, reason: "dependencies_unmet" });
      expect(gates).not.toHaveBeenCalled();
      expectUnclaimed(task.id);
    });

    it("returns mission_dependencies_unmet when mission deps fail", () => {
      const { task } = seedClaim({ blockedByMission: true });
      expect(claimTask(task.id, agentId)).toEqual({ success: false, reason: "mission_dependencies_unmet" });
      expectUnclaimed(task.id);
    });

    it("returns release_gate_unmet when release gate fails", () => {
      const { task } = seedClaim({ releaseGate: true });
      expect(claimTask(task.id, agentId)).toEqual({ success: false, reason: "release_gate_unmet" });
      expectUnclaimed(task.id);
    });

    it("ordering: mission-dep checked before release-gate (both unmet → mission first)", () => {
      const { task, prerequisite } = seedClaim({ blockedByMission: true, releaseGate: true });
      expect(claimTask(task.id, agentId)).toEqual({ success: false, reason: "mission_dependencies_unmet" });
      expectUnclaimed(task.id);

      getDb().update(missions).set({ status: "done" }).where(eq(missions.id, prerequisite!.id)).run();
      expect(claimTask(task.id, agentId)).toEqual({ success: false, reason: "release_gate_unmet" });
      expectUnclaimed(task.id);
    });

    it("ordering: release-gate checked before workflow-gates", () => {
      const { task } = seedClaim({ releaseGate: true, workflowGate: true });
      const gates = vi.spyOn(workflowRepo, "areAllWorkflowGatesSatisfied");

      expect(claimTask(task.id, agentId)).toEqual({ success: false, reason: "release_gate_unmet" });
      expect(gates).not.toHaveBeenCalled();
      expectUnclaimed(task.id);
    });
  });

  describe("claimTaskByRemoteParticipant", () => {
    it("returns workflow_gates_unmet when gates are unsatisfied", () => {
      const { task } = seedClaim({ workflowGate: true });
      expect(claimTaskByRemoteParticipant(task.id, participantId)).toEqual({
        success: false,
        reason: "workflow_gates_unmet",
      });
      expectUnclaimed(task.id);
    });

    it("proceeds with claim when gates are satisfied", () => {
      const { task } = seedClaim({ workflowGate: true });
      satisfyWorkflowGate(task.id);
      const ownership = { status: "claimed", assignedAgentId: null, remoteAssignedParticipantId: participantId };
      expect(claimTaskByRemoteParticipant(task.id, participantId)).toMatchObject({
        success: true,
        task: ownership,
      });
      expect(getTaskById(task.id)).toMatchObject(ownership);
    });

    it("checks gates only after dependencies pass", () => {
      const { task, upstream } = seedClaim({ workflowGate: true });
      addTaskDependency(task.id, upstream.id);
      const gates = vi.spyOn(workflowRepo, "areAllWorkflowGatesSatisfied");

      expect(claimTaskByRemoteParticipant(task.id, participantId)).toEqual({
        success: false,
        reason: "dependencies_unmet",
      });
      expect(gates).not.toHaveBeenCalled();
      expectUnclaimed(task.id);
    });

    it("returns mission_dependencies_unmet when mission deps fail (remote parity)", () => {
      const { task } = seedClaim({ blockedByMission: true });
      expect(claimTaskByRemoteParticipant(task.id, participantId)).toEqual({
        success: false,
        reason: "mission_dependencies_unmet",
      });
      expectUnclaimed(task.id);
    });

    it("returns release_gate_unmet when release gate fails (remote parity)", () => {
      const { task } = seedClaim({ releaseGate: true });
      expect(claimTaskByRemoteParticipant(task.id, participantId)).toEqual({
        success: false,
        reason: "release_gate_unmet",
      });
      expectUnclaimed(task.id);
    });
  });
});
