import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { closeDb, getDb, initDb, initTestDb } from "../db/index.js";
import { failureContexts, taskWorkflowGates, workflows } from "../db/schema/index.js";
import { createHabitat } from "../repositories/habitat.js";
import { createColumn } from "../repositories/column.js";
import { createMission } from "../repositories/mission.js";
import { createTask } from "../repositories/taskCrud.js";
import { getTasksByHabitatId } from "../repositories/taskQueries.js";
import { createAgent } from "../repositories/agent.js";
import { claimTask, startTask } from "../repositories/taskStateMachine.js";
import { workflowGateStore } from "../services/workflow/workflowGateStore.js";
import { failTaskWithEffects } from "../services/effects/failureEffects.js";
import { releaseTaskWithEffects } from "../services/effects/releaseEffects.js";
import { initWorkflowService } from "../services/workflowService.js";
import { emitTransition } from "../services/tasks/transition-emitter.js";

interface CapturedQuery {
  text: string;
  params: unknown[];
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "1" : "0";
  return `'${String(value).replaceAll("'", "''")}'`;
}

function inlineParams(text: string, params: unknown[]): string {
  let index = 0;
  return text.replace(/\?/g, () => sqlLiteral(params[index++]));
}

function capturePlans(run: () => void): { text: string; details: string[] }[] {
  const db = getDb();
  const captured: CapturedQuery[] = [];
  const session = (db as unknown as {
    session: {
      prepareQuery: (
        query: { sql: string; params: unknown[] },
        ...rest: unknown[]
      ) => {
        all?: (placeholderValues?: Record<string, unknown>) => unknown;
        get?: (placeholderValues?: Record<string, unknown>) => unknown;
      };
    };
  }).session;
  const originalPrepareQuery = session.prepareQuery.bind(session);

  session.prepareQuery = (query, ...rest) => {
    const prepared = originalPrepareQuery(query, ...rest);
    if (typeof prepared.all === "function") {
      const origAll = prepared.all.bind(prepared);
      prepared.all = (placeholderValues) => {
        captured.push({ text: query.sql, params: query.params });
        return origAll(placeholderValues);
      };
    }
    if (typeof prepared.get === "function") {
      const origGet = prepared.get.bind(prepared);
      prepared.get = (placeholderValues) => {
        captured.push({ text: query.sql, params: query.params });
        return origGet(placeholderValues);
      };
    }
    return prepared;
  };

  try {
    run();
  } finally {
    session.prepareQuery = originalPrepareQuery;
  }

  return captured.map(({ text, params }) => {
    const planRows = db.all(sql.raw(`EXPLAIN QUERY PLAN ${inlineParams(text, params)}`)) as { detail: string }[];
    return { text, details: planRows.map((row) => row.detail) };
  });
}

function seedFixture() {
  const db = getDb();
  const habitat = createHabitat({ name: "Task Gate Plan Habitat" });
  const column = createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
  const mission = createMission({ habitatId: habitat.id, columnId: column.id, title: "Plan Mission", createdBy: "human-1" });
  const upstream = createTask({ missionId: mission.id, title: "Upstream", createdBy: "human-1" });
  const downstream = createTask({ missionId: mission.id, title: "Downstream", createdBy: "human-1" });
  const failing = createTask({ missionId: mission.id, title: "Failing", createdBy: "human-1" });
  const releasing = createTask({ missionId: mission.id, title: "Releasing", createdBy: "human-1" });
  const recovery = createTask({ missionId: mission.id, title: "Recovery", createdBy: "human-1" });
  const workflowId = `wf-plan-${habitat.id}`;
  db.insert(workflows).values({ id: workflowId, missionId: mission.id, habitatId: habitat.id, status: "active", createdBy: "admin-1" }).run();
  db.insert(taskWorkflowGates).values([
    { id: `g-c-${habitat.id}`, workflowId, missionId: mission.id, habitatId: habitat.id, upstreamTaskId: upstream.id, downstreamTaskId: downstream.id, gateType: "on_complete", satisfied: false },
    { id: `g-f-${habitat.id}`, workflowId, missionId: mission.id, habitatId: habitat.id, upstreamTaskId: failing.id, downstreamTaskId: downstream.id, gateType: "on_fail", satisfied: false },
    { id: `g-r-${habitat.id}`, workflowId, missionId: mission.id, habitatId: habitat.id, upstreamTaskId: releasing.id, downstreamTaskId: downstream.id, gateType: "on_fail", satisfied: false },
  ]).run();
  db.insert(failureContexts).values({
    id: `fc-plan-${habitat.id}`, workflowId, habitatId: habitat.id, failedTaskId: upstream.id, recoveryTaskId: recovery.id, failureKind: "lifecycle_failed",
    bundle: { artifacts: [], recentLifecycleEvents: [], experienceSignals: [], retryHistory: [], experienceCategorySummary: {} },
  }).run();
  const { agent } = createAgent({ name: `plan-agent-${habitat.id}`, type: "claude-code", domain: "fullstack", capabilities: [] });
  claimTask(failing.id, agent.id);
  const startedFail = startTask(failing.id, agent.id)!;
  claimTask(releasing.id, agent.id);
  const startedRelease = startTask(releasing.id, agent.id)!;
  return { habitatId: habitat.id, upstreamId: upstream.id, recoveryId: recovery.id, failing: startedFail, releasing: startedRelease, agentId: agent.id };
}

describe.each(["sql.js", "better-sqlite3"] as const)("task-scoped workflow gate query plans on %s", (driver) => {
  let dir: string | undefined;
  let fixture: ReturnType<typeof seedFixture>;

  beforeAll(async () => {
    if (driver === "sql.js") await initTestDb();
    else {
      dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "orcy-tg-plans-"));
      await initDb(path.join(dir, "orcy.db"));
    }
    initWorkflowService();
    fixture = seedFixture();
  }, 60_000);

  afterAll(() => {
    closeDb();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("uses the upstream task-led composite index for lifecycle, freeze, and redemption gate reads", () => {
    const lifecycle = (["on_complete", "on_fail"] as const).flatMap((gateType) =>
      capturePlans(() => { workflowGateStore.findActiveLifecycleGates(fixture.upstreamId, gateType); })
        .filter((p) => p.text.includes('"task_workflow_gates"')),
    );
    expect(lifecycle).toHaveLength(2);
    for (const plan of lifecycle) {
      expect.soft(plan.details.some((d) => d.includes("idx_workflow_gates_upstream_type_satisfied (upstream_task_id=? AND gate_type=?)")), plan.details.join(" | ")).toBe(true);
    }

    const freezeFail = capturePlans(() => {
      failTaskWithEffects({ taskId: fixture.failing.id, actorId: fixture.agentId, actorType: "agent", reason: "plan-check", preImage: fixture.failing, expectedExecutionToken: fixture.failing.executionToken });
    }).filter((p) => p.text.includes('"task_workflow_gates"') && p.text.trimStart().startsWith("select"));
    const freezeRelease = capturePlans(() => {
      releaseTaskWithEffects({ taskId: fixture.releasing.id, actorId: "system", reason: "plan-check", preImage: fixture.releasing });
    }).filter((p) => p.text.includes('"task_workflow_gates"') && p.text.trimStart().startsWith("select"));
    for (const [label, plans] of [["failureEffects.freezeOnFailGateIds", freezeFail], ["releaseEffects.freezeOnFailGateIds", freezeRelease]] as const) {
      expect(plans, label).toHaveLength(1);
      expect.soft(plans[0].details.some((d) => d.includes("idx_workflow_gates_upstream_type_satisfied (upstream_task_id=? AND gate_type=?)")), `${label}: ${plans[0].details.join(" | ")}`).toBe(true);
    }

    const redemption = capturePlans(() => {
      emitTransition(fixture.recoveryId, "approved", fixture.habitatId, { actorType: "system", actorId: "plan-check" });
    }).filter((p) => p.text.includes('"task_workflow_gates"') && p.text.includes('"gate_type" in'));
    expect(redemption).toHaveLength(1);
    expect.soft(redemption[0].details.some((d) => d.includes("idx_workflow_gates_upstream_type_satisfied (upstream_task_id=? AND gate_type=? AND satisfied=?)")), redemption[0].details.join(" | ")).toBe(true);
  });

  it("uses the downstream task-led covering index for the hasUnmetWorkflowGates task list filter", () => {
    const plans = capturePlans(() => {
      getTasksByHabitatId(fixture.habitatId, { hasUnmetWorkflowGates: true });
    }).filter((p) => p.text.includes("exists (select") && p.text.includes('"task_workflow_gates"'));
    expect(plans).toHaveLength(2);
    for (const plan of plans) {
      expect.soft(plan.details.some((d) => d.includes("EXISTS USING COVERING INDEX idx_workflow_gates_downstream_satisfied (downstream_task_id=? AND satisfied=?)")), plan.details.join(" | ")).toBe(true);
    }
  });

  it("uses the recovery task-led composite index for handleRedemptionIfNeeded", () => {
    const plans = capturePlans(() => {
      emitTransition(fixture.recoveryId, "completed", fixture.habitatId, { actorType: "system", actorId: "plan-check" });
    }).filter((p) => p.text.includes('"failure_contexts"') && p.text.includes('"recovery_task_id"') && p.text.trimStart().startsWith("select"));
    expect(plans).toHaveLength(1);
    expect(
      plans[0].details.some((d) =>
        d.includes("idx_failure_contexts_recovery_resolved (recovery_task_id=? AND resolved_at=?)"),
      ),
      plans[0].details.join(" | "),
    ).toBe(true);
  });
});
