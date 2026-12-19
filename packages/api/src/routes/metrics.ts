import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { adminOnly } from "../middleware/rbac.js";
import { getExperienceMetrics } from "../services/experienceMetricsService.js";
import { getWorkflowMetrics } from "../services/workflowMetricsService.js";
import { MS_PER_DAY } from "../services/analyticsDate.js";
import { badRequest } from "../errors.js";
import { applyDeclaredAuthPolicies } from "../authPolicy.js";

const metricsDaysSchema = (raw: unknown): number => {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    throw badRequest("days must be a non-negative integer");
  }
  if (!Number.isFinite(new Date(Date.now() - n * MS_PER_DAY).getTime())) {
    throw badRequest("days is too large to represent a valid date");
  }
  return n;
};

/** Admin metrics routes — read-only dashboard aggregations gated by humanAuth + adminOnly. */
export async function metricsRoutes(fastify: FastifyInstance): Promise<void> {
  applyDeclaredAuthPolicies(fastify);

  /** GET /habitats/:id/experience-metrics - Per-agent experience signal metrics with outlier flags. Auth: humanAuth + adminOnly. Returns the aggregated metrics or an empty agent list. */
  fastify.get<{ Params: { id: string }; Querystring: { days?: string } }>(
    "/habitats/:id/experience-metrics",
    { preHandler: [adminOnly], config: { authPolicy: "human" } },
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Querystring: { days?: string };
      }>,
      _reply: FastifyReply,
    ) => {
      const days = request.query.days !== undefined ? metricsDaysSchema(request.query.days) : 30;
      return getExperienceMetrics(request.params.id, days);
    },
  );

  /** GET /habitats/:id/workflow-metrics - Workflow health metrics (active count, failure rate, recovery success rate). Auth: humanAuth + adminOnly. */
  fastify.get<{ Params: { id: string }; Querystring: { days?: string } }>(
    "/habitats/:id/workflow-metrics",
    { preHandler: [adminOnly], config: { authPolicy: "human" } },
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Querystring: { days?: string };
      }>,
      _reply: FastifyReply,
    ) => {
      const days = request.query.days !== undefined ? metricsDaysSchema(request.query.days) : 30;
      return getWorkflowMetrics(request.params.id, days);
    },
  );
}
