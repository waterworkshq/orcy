import { SIGNAL_TYPES, type WorkflowFailureHandlerConfig } from "@orcy/shared";
import { z } from "zod";
import { BOARD_REQUEST_COLLECTION_CAP, findOversizedCollection } from "../../middleware/requestCollectionCap.js";
import { automationConditionSchema } from "../../models/automationConditionSchema.js";

function isTemplateKey(key: string): boolean {
  return key.length > 0 && key !== "prototype" && !Object.hasOwn(Object.prototype, key);
}

const templateKeySchema = z.string().refine(isTemplateKey, "Empty or reserved template key");
const capabilitiesSchema = z.array(z.string()).max(BOARD_REQUEST_COLLECTION_CAP);

const taskTemplateEntrySchema = z.object({
  key: templateKeySchema.optional(),
  title: z.string().min(1),
  description: z.string().optional(),
  priority: z.enum(["low", "medium", "high", "critical"]).optional(),
  requiredDomain: z.string().optional(),
  requiredCapabilities: capabilitiesSchema.optional(),
  estimatedMinutes: z.number().int().positive().optional(),
  order: z.number().int().nonnegative().optional(),
  initialStatus: z.enum([
    "pending", "claimed", "in_progress", "submitted", "approved", "rejected", "done", "failed",
  ]).optional(),
  failureHandlerOverride: z.lazy((): z.ZodType<WorkflowFailureHandlerConfig> => failureHandlerSchema)
    .nullable().optional(),
});

const failureHandlerSchema = z.object({
  recoveryTaskTemplate: taskTemplateEntrySchema,
  agentSelector: z.object({
    requiredCapabilities: capabilitiesSchema.optional(),
    requiredDomain: z.string().nullable().optional(),
    assignedAgentId: z.string().optional(),
  }).optional(),
});

const matchScopeSchema = z.enum(["task", "mission", "either"]).optional();
const signalMatchSchema = z.object({
  signalType: z.enum(SIGNAL_TYPES),
  experience: z.enum([
    "stuck", "confused", "backtrack", "surprised", "ambiguous", "sidetracked", "smooth",
  ]).optional(),
  subjectContains: z.string().optional(),
  matchScope: matchScopeSchema,
});
const automationMatchSchema = z.object({
  ruleId: z.string().min(1),
  outcome: z.enum(["succeeded", "failed", "skipped"]).optional(),
  matchScope: matchScopeSchema,
});

const gateSchema = z.object({
  upstreamTaskKey: z.string().min(1),
  downstreamTaskKey: z.string().min(1),
  gateType: z.enum(["on_complete", "on_approve", "on_signal", "on_automation", "on_manual", "on_fail"]),
  matchConfig: z.union([signalMatchSchema, automationMatchSchema]).optional(),
  condition: automationConditionSchema.nullable().optional(),
}).superRefine((gate, ctx) => {
  const match = gate.matchConfig;
  if (match && gate.gateType === "on_signal" && !("signalType" in match)) {
    ctx.addIssue({ code: "custom", path: ["matchConfig"], message: "Expected a signal match" });
  }
  if (match && gate.gateType === "on_automation" && !("ruleId" in match)) {
    ctx.addIssue({ code: "custom", path: ["matchConfig"], message: "Expected an automation match" });
  }
});

const workflowTemplateSchema = z.object({
  gates: z.array(gateSchema).max(BOARD_REQUEST_COLLECTION_CAP),
  // Check raw keys first because record parsing can discard __proto__.
  joinSpecs: z.unknown().refine(
    value => !value || typeof value !== "object" || Object.keys(value).every(isTemplateKey),
    "Empty or reserved join key",
  ).pipe(z.record(z.string(), z.object({
    mode: z.enum(["all_of", "any_of", "n_of"]),
    n: z.number().int().positive().optional(),
  }))).optional(),
  failureHandler: failureHandlerSchema.optional(),
  variables: z.array(z.object({
    key: templateKeySchema,
    description: z.string(),
    default: z.string().optional(),
    required: z.boolean().optional(),
  })).max(BOARD_REQUEST_COLLECTION_CAP).optional(),
});

/** Remove acyclic nodes in dependency order without recursing down long chains. */
function hasGateCycle(outgoing: Map<string, string[]>, incoming: Map<string, number>): boolean {
  const ready = [...incoming].filter(([, count]) => count === 0).map(([key]) => key);
  for (let i = 0; i < ready.length; i++) {
    for (const downstream of outgoing.get(ready[i]) ?? []) {
      const count = incoming.get(downstream)! - 1;
      incoming.set(downstream, count);
      if (count === 0) ready.push(downstream);
    }
  }
  return ready.length < incoming.size;
}

/** Optional v3 additions, validated independently of the historical template layout. */
const definitionSchema = z.object({
  requiredDomain: z.string().nullable().optional(),
  requiredCapabilities: capabilitiesSchema.optional(),
  tasksTemplate: z.array(taskTemplateEntrySchema).max(BOARD_REQUEST_COLLECTION_CAP).optional(),
  workflowTemplate: workflowTemplateSchema.nullable().optional(),
}).superRefine(({ tasksTemplate, workflowTemplate }, ctx) => {
  const taskKeys = new Set<string>();
  tasksTemplate?.forEach((entry, index) => {
    // Same positional default as prepareTemplateAggregate.
    const key = entry.key ?? `task_${index + 1}`;
    if (taskKeys.has(key)) {
      ctx.addIssue({
        code: "custom",
        path: ["tasksTemplate", index, "key"],
        message: `Duplicate Task key "${key}"`,
      });
    }
    taskKeys.add(key);
  });
  if (!workflowTemplate) return;

  for (const key of Object.keys(workflowTemplate.joinSpecs ?? {})) {
    if (!taskKeys.has(key)) {
      ctx.addIssue({
        code: "custom",
        path: ["workflowTemplate", "joinSpecs", key],
        message: `Join spec references unknown Task key "${key}"`,
      });
    }
  }

  const incoming = new Map([...taskKeys].map((key) => [key, 0]));
  const outgoing = new Map<string, string[]>();
  workflowTemplate.gates.forEach((gate, index) => {
    const endpoints = ["upstreamTaskKey", "downstreamTaskKey"] as const;
    const missing = endpoints.filter((field) => !taskKeys.has(gate[field]));
    for (const field of missing) {
      ctx.addIssue({
        code: "custom",
        path: ["workflowTemplate", "gates", index, field],
        message: `Gate references unknown Task key "${gate[field]}"`,
      });
    }
    if (missing.length > 0) return;

    const { upstreamTaskKey, downstreamTaskKey } = gate;
    const downstream = outgoing.get(upstreamTaskKey) ?? [];
    downstream.push(downstreamTaskKey);
    outgoing.set(upstreamTaskKey, downstream);
    incoming.set(downstreamTaskKey, incoming.get(downstreamTaskKey)! + 1);
  });
  if (hasGateCycle(outgoing, incoming)) {
    ctx.addIssue({ code: "custom", path: ["workflowTemplate", "gates"], message: "Workflow gates form a cycle" });
  }
});

// Direct preflight callers also need the HTTP bounds before Zod follows recursive handlers.
export const templateDefinitionSchema = z.unknown().refine(
  value => findOversizedCollection(value, BOARD_REQUEST_COLLECTION_CAP) === null,
  "Template content exceeds collection or nesting limits",
).pipe(definitionSchema);
