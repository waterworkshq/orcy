/**
 * Dependency-free nesting depth bound for recursive automation condition trees.
 * Shared by `models/automationConditionSchema.ts` and
 * `services/automationEvaluator.ts` so model validation does not import the
 * service/plugin graph and the evaluator does not pull in Zod.
 */
export const MAX_CONDITION_DEPTH = 5;
