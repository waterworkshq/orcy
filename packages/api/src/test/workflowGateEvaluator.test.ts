import { describe, it, expect, expectTypeOf } from "vitest";
import {
  workflowGateEvaluator,
  actionToGateType,
} from "../services/workflow/workflowGateEvaluator.js";
import type {
  GateConditionChecker,
  GateEvaluationDecision,
} from "../services/workflow/workflowGateEvaluator.js";
import type { WorkflowGateRecord } from "../services/workflow/workflowGateStore.js";
import type { Pulse } from "../repositories/pulse.js";

import { eq } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { taskWorkflowGates } from "../db/schema/index.js";
import { createAutomationRule } from "../repositories/automationRule.js";
import { createColumn } from "../repositories/column.js";
import { createHabitat } from "../repositories/habitat.js";
import { createMission } from "../repositories/mission.js";
import { createTask } from "../repositories/taskCrud.js";
import { notifyAutomationRunCompleted } from "../services/automationExecutor.js";
import { attachWorkflow, initWorkflowService } from "../services/workflowService.js";

const alwaysTrue: GateConditionChecker = () => true;
const alwaysFalse: GateConditionChecker = () => false;

function makeGate(overrides: Partial<WorkflowGateRecord> = {}): WorkflowGateRecord {
  return {
    id: "gate-1",
    workflowId: "wf-1",
    missionId: "m1",
    habitatId: "h1",
    upstreamTaskId: "task-up",
    downstreamTaskId: "task-down",
    gateType: "on_complete",
    satisfied: false,
    matchConfig: null,
    condition: null,
    recoveryTaskId: null,
    recoveryDepth: 0,
    ...overrides,
  };
}

function makePulse(overrides: Partial<Pulse> = {}): Pulse {
  return {
    id: "pulse-1",
    missionId: "m1",
    habitatId: "h1",
    scope: "mission",
    fromType: "system",
    fromId: "sys",
    toType: null,
    toId: null,
    signalType: "blocker",
    subject: "",
    body: "",
    taskId: "task-up",
    replyToId: null,
    linkedTaskId: null,
    metadata: {},
    createdAt: "2025-01-01T00:00:00Z",
    pinned: 0,
    isAuto: false,
    ...overrides,
  };
}

function satisfyDecisions(decisions: GateEvaluationDecision[]): WorkflowGateRecord[] {
  return decisions
    .filter((d): d is { status: "satisfy"; gate: WorkflowGateRecord } => d.status === "satisfy")
    .map((d) => d.gate);
}

function skipReasons(decisions: GateEvaluationDecision[]): string[] {
  return decisions
    .filter(
      (d): d is { status: "skip"; gate: WorkflowGateRecord; reason: string } => d.status === "skip",
    )
    .map((d) => d.reason);
}

describe("actionToGateType", () => {
  it("maps completed to on_complete", () => {
    expect(actionToGateType("completed")).toBe("on_complete");
  });

  it("maps approved to on_approve", () => {
    expect(actionToGateType("approved")).toBe("on_approve");
  });

  it("maps failed, rejected, released to on_fail", () => {
    expect(actionToGateType("failed")).toBe("on_fail");
    expect(actionToGateType("rejected")).toBe("on_fail");
    expect(actionToGateType("released")).toBe("on_fail");
  });

  it("returns null for mid-lifecycle actions", () => {
    for (const action of ["started", "submitted", "claimed", "created", "updated", "delegated"]) {
      expect(actionToGateType(action)).toBeNull();
    }
  });
});

describe("evaluateLifecycleTrigger", () => {
  const trigger = {
    taskId: "task-up",
    action: "completed",
    habitatId: "h1",
  };

  it("returns skip(already_satisfied) for satisfied gate before condition evaluation", () => {
    const gates = [makeGate({ id: "g1", satisfied: true, condition: { type: "always" as const } })];
    const decisions = workflowGateEvaluator.evaluateLifecycleTrigger(gates, trigger, alwaysFalse);
    expect(decisions).toHaveLength(1);
    expect(decisions[0].status).toBe("skip");
    if (decisions[0].status === "skip") expect(decisions[0].reason).toBe("already_satisfied");
  });

  it("returns skip(condition_false) when condition checker returns false", () => {
    const gates = [makeGate({ id: "g1", condition: { type: "always" as const } })];
    const decisions = workflowGateEvaluator.evaluateLifecycleTrigger(gates, trigger, alwaysFalse);
    expect(skipReasons(decisions)).toEqual(["condition_false"]);
  });

  it("returns satisfy when condition is null", () => {
    const gates = [makeGate({ id: "g1", condition: null })];
    const decisions = workflowGateEvaluator.evaluateLifecycleTrigger(gates, trigger, alwaysTrue);
    expect(satisfyDecisions(decisions)).toHaveLength(1);
  });

  it("catches condition checker errors as error decisions (per-gate isolation)", () => {
    const throwing: GateConditionChecker = () => {
      throw new Error("boom");
    };
    const gates = [
      makeGate({ id: "g1", condition: { type: "always" as const } }),
      makeGate({ id: "g2", condition: null }),
    ];
    const decisions = workflowGateEvaluator.evaluateLifecycleTrigger(gates, trigger, throwing);
    expect(decisions).toHaveLength(2);
    expect(decisions[0].status).toBe("error");
    expect(decisions[1].status).toBe("satisfy");
  });

  it("evaluates multiple gates independently", () => {
    const gates = [
      makeGate({ id: "g1", satisfied: true }),
      makeGate({ id: "g2", satisfied: false, condition: null }),
      makeGate({ id: "g3", satisfied: false, condition: { type: "always" as const } }),
    ];
    const decisions = workflowGateEvaluator.evaluateLifecycleTrigger(gates, trigger, alwaysFalse);
    expect(decisions.map((d) => d.status)).toEqual(["skip", "satisfy", "skip"]);
  });
});

describe("evaluatePulseTrigger", () => {
  it("returns skip(signal_mismatch) when signalType does not match", () => {
    const gates = [
      makeGate({
        id: "g1",
        gateType: "on_signal",
        matchConfig: { signalType: "blocker", matchScope: "task" },
      }),
    ];
    const pulse = makePulse({ signalType: "finding", taskId: "task-up" });
    const decisions = workflowGateEvaluator.evaluatePulseTrigger(gates, pulse, alwaysTrue);
    expect(skipReasons(decisions)).toEqual(["signal_mismatch"]);
  });

  it("respects experience filter", () => {
    const gates = [
      makeGate({
        id: "g1",
        gateType: "on_signal",
        matchConfig: { signalType: "experience", experience: "stuck", matchScope: "task" },
      }),
    ];

    const decisionsNoMatch = workflowGateEvaluator.evaluatePulseTrigger(
      gates,
      makePulse({ signalType: "experience", metadata: { experience: "smooth" } }),
      alwaysTrue,
    );
    expect(satisfyDecisions(decisionsNoMatch)).toHaveLength(0);

    const decisionsMatch = workflowGateEvaluator.evaluatePulseTrigger(
      gates,
      makePulse({ signalType: "experience", metadata: { experience: "stuck" } }),
      alwaysTrue,
    );
    expect(satisfyDecisions(decisionsMatch)).toHaveLength(1);
  });

  it("subjectContains is case-insensitive", () => {
    const gates = [
      makeGate({
        id: "g1",
        gateType: "on_signal",
        matchConfig: {
          signalType: "warning",
          subjectContains: "DEPLOY FAILED",
          matchScope: "task",
        },
      }),
    ];
    const pulse = makePulse({ signalType: "warning", subject: "The deploy failed at step 3" });
    const decisions = workflowGateEvaluator.evaluatePulseTrigger(gates, pulse, alwaysTrue);
    expect(satisfyDecisions(decisions)).toHaveLength(1);
  });

  it("matchScope task requires pulse on upstream task", () => {
    const gates = [
      makeGate({
        id: "g1",
        gateType: "on_signal",
        matchConfig: { signalType: "blocker", matchScope: "task" },
      }),
    ];
    const sameTask = workflowGateEvaluator.evaluatePulseTrigger(
      gates,
      makePulse({ taskId: "task-up" }),
      alwaysTrue,
    );
    expect(satisfyDecisions(sameTask)).toHaveLength(1);

    const otherTask = workflowGateEvaluator.evaluatePulseTrigger(
      gates,
      makePulse({ taskId: "task-other" }),
      alwaysTrue,
    );
    expect(satisfyDecisions(otherTask)).toHaveLength(0);
  });

  it("matchScope mission accepts any pulse in same mission", () => {
    const gates = [
      makeGate({
        id: "g1",
        gateType: "on_signal",
        missionId: "m1",
        matchConfig: { signalType: "blocker", matchScope: "mission" },
      }),
    ];
    const pulse = makePulse({ taskId: "task-other", missionId: "m1" });
    const decisions = workflowGateEvaluator.evaluatePulseTrigger(gates, pulse, alwaysTrue);
    expect(satisfyDecisions(decisions)).toHaveLength(1);
  });

  it("matchScope either accepts upstream task or same mission", () => {
    const gates = [
      makeGate({
        id: "g1",
        gateType: "on_signal",
        missionId: "m1",
        matchConfig: { signalType: "blocker", matchScope: "either" },
      }),
    ];

    const onTask = workflowGateEvaluator.evaluatePulseTrigger(
      gates,
      makePulse({ taskId: "task-up", missionId: "m1" }),
      alwaysTrue,
    );
    expect(satisfyDecisions(onTask)).toHaveLength(1);

    const onMission = workflowGateEvaluator.evaluatePulseTrigger(
      gates,
      makePulse({ taskId: null, missionId: "m1" }),
      alwaysTrue,
    );
    expect(satisfyDecisions(onMission)).toHaveLength(1);

    const otherMission = workflowGateEvaluator.evaluatePulseTrigger(
      gates,
      makePulse({ taskId: null, missionId: "m-other" }),
      alwaysTrue,
    );
    expect(satisfyDecisions(otherMission)).toHaveLength(0);
  });

  it("returns skip(condition_false) when condition checker returns false", () => {
    const gates = [
      makeGate({
        id: "g1",
        gateType: "on_signal",
        matchConfig: { signalType: "blocker", matchScope: "task" },
        condition: { type: "always" as const },
      }),
    ];
    const pulse = makePulse({ signalType: "blocker", taskId: "task-up" });
    const decisions = workflowGateEvaluator.evaluatePulseTrigger(gates, pulse, alwaysFalse);
    expect(skipReasons(decisions)).toEqual(["condition_false"]);
  });

  it("returns skip(already_satisfied) for satisfied gate", () => {
    const gates = [
      makeGate({
        id: "g1",
        satisfied: true,
        gateType: "on_signal",
        matchConfig: { signalType: "blocker", matchScope: "task" },
      }),
    ];
    const pulse = makePulse({ signalType: "blocker", taskId: "task-up" });
    const decisions = workflowGateEvaluator.evaluatePulseTrigger(gates, pulse, alwaysFalse);
    expect(skipReasons(decisions)).toEqual(["already_satisfied"]);
  });

  it("returns skip(no_match_config) for null matchConfig", () => {
    const gates = [makeGate({ id: "g1", gateType: "on_signal", matchConfig: null })];
    const pulse = makePulse({ signalType: "blocker", taskId: "task-up" });
    const decisions = workflowGateEvaluator.evaluatePulseTrigger(gates, pulse, alwaysTrue);
    expect(skipReasons(decisions)).toEqual(["no_match_config"]);
  });
});

describe("evaluateAutomationTrigger", () => {
  const opts = {
    run: { id: "run-1", targetType: "task" as const, targetId: "task-up" },
    rule: { id: "rule-1" },
    outcome: "succeeded",
    habitatId: "h1",
  };

  it("matches automation runs without evaluating lifecycle gate conditions", async () => {
    expectTypeOf<Parameters<typeof workflowGateEvaluator.evaluateAutomationTrigger>>().toEqualTypeOf<
      [WorkflowGateRecord[], {
        run: { id: string; targetType: string | null; targetId: string | null };
        rule: { id: string };
        outcome: string;
        habitatId: string;
      }]
    >();
    await initTestDb();
    try {
      initWorkflowService();
      const habitatId = createHabitat({ name: "Automation gate habitat" }).id;
      const columnId = createColumn({ habitatId, name: "Todo", order: 0 }).id;
      const missionId = createMission({
        habitatId, columnId, title: "Automation gate mission", createdBy: "test",
      }).id;
      const upstream = createTask({ missionId, title: "Upstream", createdBy: "test" });
      const downstream = createTask({ missionId, title: "Downstream", createdBy: "test" });
      const rule = createAutomationRule({
        habitatId,
        name: "Gate rule",
        trigger: { type: "event", eventType: "task.created" },
        actions: [],
        createdBy: "test",
      });
      attachWorkflow(missionId, habitatId, {
        gates: [{
          upstreamTaskKey: upstream.id,
          downstreamTaskKey: downstream.id,
          gateType: "on_automation",
          matchConfig: { ruleId: rule.id, matchScope: "task", outcome: "succeeded" },
          condition: { type: "not", child: { type: "always" } },
        }],
      }, {}, "test");
      const gates = () => getDb()
        .select({ satisfied: taskWorkflowGates.satisfied, eventId: taskWorkflowGates.satisfiedByEventId })
        .from(taskWorkflowGates)
        .where(eq(taskWorkflowGates.downstreamTaskId, downstream.id))
        .all();
      const run: Parameters<typeof notifyAutomationRunCompleted>[0]["run"] = {
        id: "run-1",
        ruleId: rule.id,
        habitatId,
        triggerType: "task.created",
        triggerEventId: null,
        targetType: "task",
        targetId: downstream.id,
        fingerprint: "workflow-gate-run",
        status: "succeeded",
        skipReason: null,
        conditionResult: null,
        actionResults: [],
        metadata: null,
        startedAt: "2026-01-01T00:00:00Z",
        finishedAt: "2026-01-01T00:00:01Z",
      };
      notifyAutomationRunCompleted({ run, rule, outcome: "succeeded", habitatId });
      expect(gates()).toEqual([{ satisfied: false, eventId: null }]);

      const matchingRun = { ...run, id: "run-2", targetId: upstream.id };
      notifyAutomationRunCompleted({ run: matchingRun, rule, outcome: "succeeded", habitatId });
      expect(gates()).toEqual([{ satisfied: true, eventId: matchingRun.id }]);
    } finally {
      closeDb();
    }
  });

  it("returns satisfy when ruleId matches", () => {
    const gates = [
      makeGate({
        id: "g1",
        gateType: "on_automation",
        matchConfig: { ruleId: "rule-1", matchScope: "either" },
      }),
    ];
    const decisions = workflowGateEvaluator.evaluateAutomationTrigger(gates, opts);
    expect(satisfyDecisions(decisions)).toHaveLength(1);
  });

  it("returns skip(automation_mismatch) when ruleId does not match", () => {
    const gates = [
      makeGate({
        id: "g1",
        gateType: "on_automation",
        matchConfig: { ruleId: "rule-1", matchScope: "either" },
      }),
    ];
    const decisions = workflowGateEvaluator.evaluateAutomationTrigger(gates, {
      ...opts,
      rule: { id: "rule-different" },
    });
    expect(skipReasons(decisions)).toEqual(["automation_mismatch"]);
  });

  it("respects outcome filter", () => {
    const gates = [
      makeGate({
        id: "g1",
        gateType: "on_automation",
        matchConfig: { ruleId: "rule-1", outcome: "failed", matchScope: "either" },
      }),
    ];
    const decisions = workflowGateEvaluator.evaluateAutomationTrigger(gates, {
      ...opts,
      outcome: "succeeded",
    });
    expect(satisfyDecisions(decisions)).toHaveLength(0);
  });

  it("matchScope task requires run target to be upstream task", () => {
    const gates = [
      makeGate({
        id: "g1",
        gateType: "on_automation",
        matchConfig: { ruleId: "rule-1", matchScope: "task" },
      }),
    ];
    const match = workflowGateEvaluator.evaluateAutomationTrigger(gates, {
      ...opts,
      run: { id: "run-1", targetType: "task", targetId: "task-up" },
    });
    expect(satisfyDecisions(match)).toHaveLength(1);

    const noMatch = workflowGateEvaluator.evaluateAutomationTrigger(gates, {
      ...opts,
      run: { id: "run-1", targetType: "task", targetId: "task-other" },
    });
    expect(satisfyDecisions(noMatch)).toHaveLength(0);
  });

  it("matchScope mission requires run target to be gate's mission", () => {
    const gates = [
      makeGate({
        id: "g1",
        gateType: "on_automation",
        missionId: "m1",
        matchConfig: { ruleId: "rule-1", matchScope: "mission" },
      }),
    ];
    const match = workflowGateEvaluator.evaluateAutomationTrigger(gates, {
      ...opts,
      run: { id: "run-1", targetType: "mission", targetId: "m1" },
    });
    expect(satisfyDecisions(match)).toHaveLength(1);

    const noMatch = workflowGateEvaluator.evaluateAutomationTrigger(gates, {
      ...opts,
      run: { id: "run-1", targetType: "task", targetId: "task-up" },
    });
    expect(satisfyDecisions(noMatch)).toHaveLength(0);
  });

  it("returns skip(already_satisfied) for satisfied gate", () => {
    const gates = [
      makeGate({
        id: "g1",
        satisfied: true,
        gateType: "on_automation",
        matchConfig: { ruleId: "rule-1", matchScope: "either" },
      }),
    ];
    const decisions = workflowGateEvaluator.evaluateAutomationTrigger(gates, opts);
    expect(skipReasons(decisions)).toEqual(["already_satisfied"]);
  });

  it("returns skip(no_match_config) for null matchConfig", () => {
    const gates = [makeGate({ id: "g1", gateType: "on_automation", matchConfig: null })];
    const decisions = workflowGateEvaluator.evaluateAutomationTrigger(gates, opts);
    expect(skipReasons(decisions)).toEqual(["no_match_config"]);
  });
});
