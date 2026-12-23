import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { closeDb, getDb, initDb, initTestDb } from "../db/index.js";
import { getWorkflowMetrics } from "../services/workflowMetricsService.js";
import { workflowGateStore } from "../services/workflow/workflowGateStore.js";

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
      ) => { all: (placeholderValues?: Record<string, unknown>) => unknown };
    };
  }).session;
  const originalPrepareQuery = session.prepareQuery.bind(session);

  session.prepareQuery = (query, ...rest) => {
    const prepared = originalPrepareQuery(query, ...rest);
    const originalAll = prepared.all.bind(prepared);
    prepared.all = (placeholderValues) => {
      captured.push({ text: query.sql, params: query.params });
      return originalAll(placeholderValues);
    };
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

describe.each(["sql.js", "better-sqlite3"] as const)("workflow metrics and sibling gate query plans on %s", (driver) => {
  let dir: string | undefined;

  beforeAll(async () => {
    if (driver === "sql.js") await initTestDb();
    else {
      dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "orcy-wm-plans-"));
      await initDb(path.join(dir, "orcy.db"));
    }
  }, 60_000);

  afterAll(() => {
    closeDb();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("uses the habitat-led composite index for every windowed statement of getWorkflowMetrics", () => {
    const plans = capturePlans(() => {
      getWorkflowMetrics("hab-plan-check", 30);
    });
    const gatePlans = plans.filter((p) => p.text.includes('"task_workflow_gates"'));
    const contextPlans = plans.filter((p) => p.text.includes('"failure_contexts"'));

    expect(gatePlans).toHaveLength(2);
    for (const plan of gatePlans) {
      expect.soft(
        plan.details.some((d) =>
          d.includes("idx_workflow_gates_habitat_created (habitat_id=? AND created_at>?)"),
        ),
        plan.details.join(" | "),
      ).toBe(true);
    }

    expect(contextPlans).toHaveLength(3);
    for (const plan of contextPlans) {
      expect.soft(
        plan.details.some((d) =>
          d.includes("idx_failure_contexts_habitat_failed (habitat_id=? AND failed_at>?)"),
        ),
        plan.details.join(" | "),
      ).toBe(true);
    }
  });

  it("uses the habitat-led composite index for both active gate sibling reads", () => {
    const signalPlans = capturePlans(() => {
      workflowGateStore.findActiveSignalGates("hab-plan-check");
    });
    const automationPlans = capturePlans(() => {
      workflowGateStore.findActiveAutomationGates("hab-plan-check");
    });

    for (const [label, plans] of [
      ["findActiveSignalGates", signalPlans],
      ["findActiveAutomationGates", automationPlans],
    ] as const) {
      expect(plans, label).toHaveLength(1);
      expect.soft(
        plans[0].details.some((d) =>
          d.includes("idx_workflow_gates_habitat_type_satisfied (habitat_id=? AND gate_type=? AND satisfied=?)"),
        ),
        `${label}: ${plans[0].details.join(" | ")}`,
      ).toBe(true);
    }
  });
});
