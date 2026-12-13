import { expect, it } from "vitest";
import { MAX_REQUEST_DEPTH } from "../middleware/requestCollectionCap.js";
import { templateDefinitionSchema } from "../services/importManifest/templateDefinitionSchema.js";

it("bounds nested recovery definitions before recursive validation outside HTTP", () => {
  let task: Record<string, unknown> = { title: "Recovery" };
  for (let i = 0; i < MAX_REQUEST_DEPTH; i++) {
    task = { title: "Task", failureHandlerOverride: { recoveryTaskTemplate: task } };
  }
  expect(templateDefinitionSchema.safeParse({ tasksTemplate: [task] }).success).toBe(false);
});

it.each(["__proto__", "constructor", "prototype", "toString"])("rejects reserved join key %s", (key) => {
  const result = templateDefinitionSchema.safeParse({
    tasksTemplate: [{ title: "Task", key: "valid" }],
    workflowTemplate: { gates: [], joinSpecs: { [key]: { mode: "all_of" } } },
  });
  expect(result.success).toBe(false);
});

it("accepts zero-based ordering and optional requirements, rejecting invalid recovery estimates", () => {
  const task = { title: "Task", order: 0, estimatedMinutes: 1 };
  expect(templateDefinitionSchema.safeParse({ requiredDomain: null, tasksTemplate: [task] }).success).toBe(true);
  for (const estimatedMinutes of [0, 1.5, Infinity]) {
    const recoveryTaskTemplate = { ...task, estimatedMinutes };
    expect(templateDefinitionSchema.safeParse({
      tasksTemplate: [{ ...task, failureHandlerOverride: { recoveryTaskTemplate } }],
    }).success).toBe(false);
  }
});

it("uses evaluator field roots and only permits omitted operands for existence checks", () => {
  const parse = (field: string, operator: string) => templateDefinitionSchema.safeParse({
    tasksTemplate: [{ title: "Start" }, { title: "Finish" }],
    workflowTemplate: {
      gates: [{
        upstreamTaskKey: "task_1", downstreamTaskKey: "task_2", gateType: "on_complete",
        condition: { type: "field", field, operator },
      }],
    },
  });
  expect(parse("raw.status", "exists").success).toBe(true);
  expect(parse("task.owner", "not_exists").success).toBe(true);
  expect(parse("unknown.status", "exists").success).toBe(false);
  expect(parse("raw.status", "equals").success).toBe(false);
});
