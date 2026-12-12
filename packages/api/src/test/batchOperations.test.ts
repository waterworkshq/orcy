import { createColumn } from "../repositories/column.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTask } from "./factories/task.js";
import { makeAgent } from "./factories/agent.js";
vi.mock("../services/governanceCustody.js", () => ({ retireTaskCustodyWithClient: vi.fn() }));
let realDb: typeof import("../db/index.js") | undefined;
vi.mock("../db/index.js", () => ({
  getDb: () => realDb ? realDb.getDb() : { transaction: (run: (tx: object) => unknown) => run({}) },
}));

vi.mock("../repositories/task.js", () => ({
  getTaskById: vi.fn(),
  updateTask: vi.fn(),
  deleteTask: vi.fn(),
  getTasksByDependency: vi.fn(),
  getHabitatIdForTask: vi.fn().mockReturnValue("habitat-1"),
}));

vi.mock("../repositories/event.js", () => ({
  createEvent: vi.fn(),
}));

vi.mock("../sse/broadcaster.js", () => ({
  sseBroadcaster: {
    publish: vi.fn(),
  },
}));

vi.mock("../services/watcherService.js", () => ({
  notifyWatchers: vi.fn(),
}));

vi.mock("../services/autoAssignService.js", () => ({
  assignTask: vi.fn(),
}));

vi.mock("../services/missionService.js", () => ({
  deriveMissionStatus: vi.fn(),
  recalculateMissionStatus: vi.fn(),
  reconcileCommittedMissionTransition: vi.fn(),
}));

vi.mock("../plugins/pluginManager.js", () => ({
  emitTaskCreated: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../repositories/mission.js", () => ({
  getMissionById: vi.fn().mockReturnValue({ id: "feat-1", habitatId: "habitat-1" }),
}));

vi.mock("../repositories/habitat.js", () => ({
  getHabitatById: vi.fn().mockReturnValue({ id: "habitat-1", name: "Test Habitat" }),
}));

vi.mock("../repositories/agent.js", () => ({
  getAgentById: vi.fn(),
}));

vi.mock("../repositories/taskQueries.js", () => ({
  checkClaimability: vi.fn().mockReturnValue({ claimable: true }),
}));

vi.mock("../repositories/taskStateMachine.js", () => ({
  claimTask: vi.fn(),
}));

import { batchOperateTasks } from "../services/tasks/index.js";
import * as taskRepo from "../repositories/task.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import * as agentRepo from "../repositories/agent.js";
import * as missionService from "../services/missionService.js";
import { checkClaimability } from "../repositories/taskQueries.js";
import { claimTask } from "../repositories/taskStateMachine.js";

describe("batchOperateTasks", () => {
  afterEach(() => {
    realDb?.closeDb();
    realDb = undefined;
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("priority: multiple successes with updated priority values in task results", async () => {
    realDb = await vi.importActual<typeof import("../db/index.js")>("../db/index.js");
    await realDb.initTestDb();
    const habitats = await vi.importActual<typeof import("../repositories/habitat.js")>("../repositories/habitat.js");
    const missions = await vi.importActual<typeof import("../repositories/mission.js")>("../repositories/mission.js");
    const tasks = await vi.importActual<typeof import("../repositories/taskCrud.js")>("../repositories/taskCrud.js");
    const { id: habitatId } = habitats.createHabitat({ name: "Batch priorities" });
    const { id: columnId } = createColumn({ habitatId, name: "Todo" });
    const mission = missions.createMission({ habitatId, columnId, title: "Batch priorities", createdBy: "user-1" });
    const createLow = (title: string) => tasks.createTask({
      missionId: mission.id, title, priority: "low", createdBy: "user-1",
    });
    const first = createLow("First");
    const second = createLow("Second");
    const unrelated = createLow("Unrelated");

    vi.mocked(habitatRepo.getHabitatById).withImplementation(habitats.getHabitatById, () => {
      vi.mocked(missionRepo.getMissionById).withImplementation(missions.getMissionById, () => {
        vi.mocked(taskRepo.getTaskById).withImplementation(tasks.getTaskById, () => {
          vi.mocked(taskRepo.getHabitatIdForTask).withImplementation(tasks.getHabitatIdForTask, () => {
            vi.mocked(taskRepo.updateTask).withImplementation(tasks.updateTask, () => {
              const result = batchOperateTasks(
                habitatId,
                { taskIds: [first.id, second.id], operation: "priority", payload: { priority: "critical" } },
                "user-1",
                "human",
              );
              expect(result.successCount).toBe(2);
              expect(result.failureCount).toBe(0);
              expect(result.results).toMatchObject([
                { taskId: first.id, task: { priority: "critical" } },
                { taskId: second.id, task: { priority: "critical" } },
              ]);
            });
          });
        });
      });
    });
    expect(tasks.getTaskById(first.id)?.priority).toBe("critical");
    expect(tasks.getTaskById(second.id)?.priority).toBe("critical");
    expect(tasks.getTaskById(unrelated.id)?.priority).toBe("low");
  });

  it("assign: failure when target agent is missing required domain/capabilities", () => {
    const task = makeTask({
      id: "task-1",
      requiredDomain: "frontend",
      requiredCapabilities: ["typescript"],
      status: "pending",
    });
    const wrongDomainAgent = makeAgent({ id: "agent-2", domain: "backend" });
    vi.mocked(taskRepo.getTaskById).mockReturnValue(task);
    vi.mocked(agentRepo.getAgentById).mockReturnValue(
      wrongDomainAgent as unknown as ReturnType<typeof agentRepo.getAgentById>,
    );

    const result = batchOperateTasks(
      "habitat-1",
      { taskIds: ["task-1"], operation: "assign", payload: { assignedAgentId: "agent-2" } },
      "user-1",
      "human",
    );

    expect(result.successCount).toBe(0);
    expect(result.failureCount).toBe(1);
    expect(result.results[0]).toEqual(
      expect.objectContaining({
        taskId: "task-1",
        success: false,
        error: "Agent domain does not match task requirement",
      }),
    );
  });

  it("assign: success produces coherent claimed state via claimTask", () => {
    const task = makeTask({ id: "task-1", status: "pending" });
    vi.mocked(taskRepo.getTaskById).mockReturnValue(task);
    vi.mocked(agentRepo.getAgentById).mockReturnValue(
      makeAgent({ id: "agent-1", domain: "fullstack" }) as unknown as ReturnType<
        typeof agentRepo.getAgentById
      >,
    );
    vi.mocked(checkClaimability).mockReturnValue({ claimable: true });
    vi.mocked(claimTask).mockReturnValue({
      success: true,
      task: { ...task, status: "claimed", assignedAgentId: "agent-1" },
    });

    const result = batchOperateTasks(
      "habitat-1",
      { taskIds: ["task-1"], operation: "assign", payload: { assignedAgentId: "agent-1" } },
      "user-1",
      "human",
    );

    expect(result.successCount).toBe(1);
    expect(result.failureCount).toBe(0);
    expect(claimTask).toHaveBeenCalledWith("task-1", "agent-1", expect.any(Function));
    expect(result.results[0].task?.status).toBe("claimed");
  });

  it("assign: blocked claimability produces per-task failure with reason", () => {
    const task = makeTask({ id: "task-1", status: "pending" });
    vi.mocked(taskRepo.getTaskById).mockReturnValue(task);
    vi.mocked(agentRepo.getAgentById).mockReturnValue(
      makeAgent({ id: "agent-1", domain: "fullstack" }) as unknown as ReturnType<
        typeof agentRepo.getAgentById
      >,
    );
    vi.mocked(checkClaimability).mockReturnValue({
      claimable: false,
      reason: "release_gate_unmet",
    });

    const result = batchOperateTasks(
      "habitat-1",
      { taskIds: ["task-1"], operation: "assign", payload: { assignedAgentId: "agent-1" } },
      "user-1",
      "human",
    );

    expect(result.successCount).toBe(0);
    expect(result.failureCount).toBe(1);
    expect(result.results[0]).toEqual(
      expect.objectContaining({
        taskId: "task-1",
        success: false,
        error: "release_gate_unmet",
      }),
    );
    expect(claimTask).not.toHaveBeenCalled();
  });

  it("assign: claimTask already_claimed surfaces as per-task failure", () => {
    const task = makeTask({ id: "task-1", status: "claimed" });
    vi.mocked(taskRepo.getTaskById).mockReturnValue(task);
    vi.mocked(agentRepo.getAgentById).mockReturnValue(
      makeAgent({ id: "agent-1", domain: "fullstack" }) as unknown as ReturnType<
        typeof agentRepo.getAgentById
      >,
    );
    vi.mocked(checkClaimability).mockReturnValue({ claimable: true });
    vi.mocked(claimTask).mockReturnValue({ success: false, reason: "already_claimed" });

    const result = batchOperateTasks(
      "habitat-1",
      { taskIds: ["task-1"], operation: "assign", payload: { assignedAgentId: "agent-1" } },
      "user-1",
      "human",
    );

    expect(result.successCount).toBe(0);
    expect(result.failureCount).toBe(1);
    expect(result.results[0]).toEqual(
      expect.objectContaining({
        taskId: "task-1",
        success: false,
        error: "already_claimed",
      }),
    );
    expect(missionService.reconcileCommittedMissionTransition).not.toHaveBeenCalled();
  });

  it("assign: reconciles once per affected Mission and isolates post-commit reconciliation errors", () => {
    const task1 = makeTask({ id: "task-1", missionId: "feat-1", status: "pending" });
    const task2 = makeTask({ id: "task-2", missionId: "feat-1", status: "pending" });
    const task3 = makeTask({ id: "task-3", missionId: "feat-2", status: "pending" });
    vi.mocked(taskRepo.getTaskById).mockImplementation((id: string) => {
      if (id === "task-1") return task1;
      if (id === "task-2") return task2;
      if (id === "task-3") return task3;
      return null;
    });
    vi.mocked(agentRepo.getAgentById).mockReturnValue(
      makeAgent({ id: "agent-1", domain: "fullstack" }) as unknown as ReturnType<
        typeof agentRepo.getAgentById
      >,
    );
    vi.mocked(checkClaimability).mockReturnValue({ claimable: true });
    vi.mocked(claimTask).mockImplementation((id) => ({
      success: true,
      task: makeTask({
        id,
        missionId: id === "task-3" ? "feat-2" : "feat-1",
        status: "claimed",
        assignedAgentId: "agent-1",
      }),
    }));
    vi.mocked(missionService.reconcileCommittedMissionTransition).mockImplementationOnce(() => {
      throw new Error("post-commit boom");
    });

    const result = batchOperateTasks(
      "habitat-1",
      {
        taskIds: ["task-1", "task-2", "task-3"],
        operation: "assign",
        payload: { assignedAgentId: "agent-1" },
      },
      "user-1",
      "human",
    );

    expect(result.successCount).toBe(3);
    expect(result.failureCount).toBe(0);
    expect(missionService.reconcileCommittedMissionTransition).toHaveBeenCalledTimes(2);
    expect(missionService.reconcileCommittedMissionTransition).toHaveBeenNthCalledWith(
      1,
      "feat-1",
      null,
      { actorType: "agent", actorId: "agent-1" },
    );
    expect(missionService.reconcileCommittedMissionTransition).toHaveBeenNthCalledWith(
      2,
      "feat-2",
      null,
      { actorType: "agent", actorId: "agent-1" },
    );
  });

  it("delete: success for an isolated task and failure for a task with dependents", () => {
    const task1 = makeTask({ id: "task-1" });
    const task2 = makeTask({ id: "task-2" });
    vi.mocked(taskRepo.getTaskById).mockImplementation((id: string) => {
      if (id === "task-1") return task1;
      if (id === "task-2") return task2;
      return null;
    });
    vi.mocked(taskRepo.getTasksByDependency).mockImplementation((id: string) => {
      if (id === "task-2")
        return [makeTask({ id: "dep-1" }), makeTask({ id: "dep-2" }), makeTask({ id: "dep-3" })];
      return [];
    });
    vi.mocked(taskRepo.deleteTask).mockImplementation((id: string) => {
      if (id === "task-1") return { success: true };
      if (id === "task-2") return { success: false, reason: "has_dependents", dependentCount: 3 };
      return { success: false, reason: "not_found" };
    });

    const result = batchOperateTasks(
      "habitat-1",
      { taskIds: ["task-1", "task-2"], operation: "delete", payload: {} },
      "user-1",
      "human",
    );

    expect(result.successCount).toBe(1);
    expect(result.failureCount).toBe(1);
    expect(result.results).toContainEqual(
      expect.objectContaining({ taskId: "task-1", success: true }),
    );
    expect(result.results).toContainEqual(
      expect.objectContaining({
        taskId: "task-2",
        success: false,
        error: "Task has 3 dependent task(s)",
      }),
    );
  });
});
