import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { applyDeclaredAuthPolicies } from "../authPolicy.js";
import * as agentService from "../services/agentService.js";
import { getAgentStats, getAllAgentStats } from "../repositories/event.js";
import { createAgentSchema, updateAgentSchema, heartbeatSchema } from "../models/schemas.js";
import type { CreateAgentInput, UpdateAgentInput, HeartbeatInput } from "../models/schemas.js";
import { adminOnly } from "../middleware/rbac.js";
import { checkHabitatAccess } from "../middleware/team.js";
import { badRequest, notFound, unauthorized, forbidden } from "../errors.js";
import { normalizeAgentApiUrl } from "@orcy/shared";
import { getSuggestionsForAgent } from "../services/taskSuggestion.js";
import { getBaseUrl } from "../services/shareHabitatReadinessService.js";

/**
 * Agent registration, heartbeat, status updates, and per-agent / aggregate stats.
 */
export async function agentRoutes(fastify: FastifyInstance): Promise<void> {
  // Heterogeneous module: agent registration declares policy; the remaining
  // routes keep route-local middleware until the exhaustive route-policy
  // migration.
  applyDeclaredAuthPolicies(fastify);

  /** GET /agents - List all registered agents. Auth: agentOrHumanAuth. Returns { agents } */
  fastify.get(
    "/agents",
    { config: { authPolicy: "local_actor" } },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const query = request.query as { status?: string; domain?: string; include?: string };
      if (query.include === "currentTask") {
        const agents = agentService.listAgentsWithTasks(query.status, query.domain);
        return { agents };
      }
      const agents = agentService.listAgents(query.status, query.domain);
      return { agents };
    },
  );

  /** POST /agents - Register a new agent. Auth: registration policy. Returns { agent, apiKey, apiUrl? } */
  fastify.post<{ Body: CreateAgentInput }>(
    "/agents",
    { config: { authPolicy: "registration" } },
    async (request: FastifyRequest<{ Body: CreateAgentInput }>, reply: FastifyReply) => {
      const parsed = createAgentSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }

      const { agent, plainApiKey } = agentService.createAgent(parsed.data);
      const apiUrl = normalizeAgentApiUrl(getBaseUrl() || process.env.ORCY_BASE_URL) ?? undefined;
      reply.code(201).send(
        apiUrl ? { agent, apiKey: plainApiKey, apiUrl } : { agent, apiKey: plainApiKey },
      );
    },
  );

  /** GET /agents/:id - Get agent details with current task. Auth: agentOrHumanAuth. Returns agent+task or 404 */
  fastify.get<{ Params: { id: string } }>(
    "/agents/:id",
    { config: { authPolicy: "local_actor" } },
    async (request: FastifyRequest<{ Params: { id: string } }>, _reply: FastifyReply) => {
      const result = agentService.getAgentWithTask(request.params.id);
      if (!result) {
        throw notFound("Agent not found");
      }
      return result;
    },
  );

  /** PATCH /agents/:id - Update an agent. Auth: humanAuth + adminOnly. Returns { agent } or 404 */
  fastify.patch<{ Params: { id: string }; Body: UpdateAgentInput }>(
    "/agents/:id",
    { preHandler: [adminOnly], config: { authPolicy: "human" } },
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: UpdateAgentInput }>,
      _reply: FastifyReply,
    ) => {
      const parsed = updateAgentSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }

      const agent = agentService.updateAgent(request.params.id, parsed.data);
      if (!agent) {
        throw notFound("Agent not found");
      }
      return { agent };
    },
  );

  /**
   * DELETE /agents/:id - Delete an agent (atomic, REC-06). Auth: humanAuth +
   * adminOnly. The transition actor is the REAL authenticated human
   * (`request.user.id`, from request auth — never a body flag): unmetered by
   * the human exemption; blocks assigned submitted/rejected tasks with typed
   * 409 `deletion_blocked_review_in_flight`. Returns 204 (nonexistent id is
   * a 204 no-op, preserved) or 409.
   */
  fastify.delete<{ Params: { id: string } }>(
    "/agents/:id",
    { preHandler: [adminOnly], config: { authPolicy: "human" } },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      agentService.deleteAgent(request.params.id, {
        actorType: "human",
        actorId: request.user!.id,
      });
      reply.code(204).send();
    },
  );

  /**
   * DELETE /agents/:id/self - Agent self-deletion (uninstall compensation).
   * Auth: agentAuth. Agent can only delete itself (`:id` must equal its own
   * id). The transition actor is the agent's own id (metered — a budget
   * refusal REFUSES the deletion with typed 409 `deletion_blocked_budget`;
   * an admin cleanup is then required). Returns 204 (nonexistent id is a 204
   * no-op, preserved) or 409.
   */
  fastify.delete<{ Params: { id: string } }>(
    "/agents/:id/self",
    { config: { authPolicy: "agent" } },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      if (!request.agent) {
        throw unauthorized("Authentication required");
      }
      if (request.params.id !== request.agent.id) {
        throw forbidden("Agent can only delete itself");
      }
      agentService.deleteAgent(request.params.id, {
        actorType: "agent",
        actorId: request.agent.id,
      });
      reply.code(204).send();
    },
  );

  /** POST /agents/:id/heartbeat - Send agent heartbeat. Auth: agentAuth. Returns heartbeat result or 404 */
  fastify.post<{ Params: { id: string }; Body: HeartbeatInput }>(
    "/agents/:id/heartbeat",
    { config: { authPolicy: "agent" } },
    async (
      request: FastifyRequest<{ Params: { id: string }; Body: HeartbeatInput }>,
      _reply: FastifyReply,
    ) => {
      const parsed = heartbeatSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }

      const agentId = request.agent?.id ?? request.params.id;
      const result = agentService.heartbeat(agentId, parsed.data.taskId);
      if (!result) {
        throw notFound("Agent not found");
      }
      return result;
    },
  );

  /** GET /agents/:id/stats - Get stats for a specific agent. Auth: agentOrHumanAuth. Returns stats or 404 */
  fastify.get<{ Params: { id: string } }>(
    "/agents/:id/stats",
    { config: { authPolicy: "local_actor" } },
    async (request: FastifyRequest<{ Params: { id: string } }>, _reply: FastifyReply) => {
      const stats = getAgentStats(request.params.id);
      if (!stats) {
        throw notFound("Agent not found");
      }
      return stats;
    },
  );

  /** GET /agents/stats - Get aggregate stats across all agents. Auth: agentOrHumanAuth. Returns stats array */
  fastify.get("/agents/stats", { config: { authPolicy: "local_actor" } }, async () => {
    return getAllAgentStats();
  });

  /** GET /agents/:id/suggestions - Get task suggestions for an agent. Auth: agentOrHumanAuth. Returns scored suggestions */
  fastify.get<{ Params: { id: string } }>(
    "/agents/:id/suggestions",
    { config: { authPolicy: "local_actor" } },
    async (request: FastifyRequest<{ Params: { id: string } }>, _reply: FastifyReply) => {
      const query = request.query as { habitatId?: unknown; limit?: string };
      const { habitatId } = query;
      if (typeof habitatId !== "string" || !habitatId) {
        throw badRequest("habitatId query parameter is required");
      }
      await checkHabitatAccess(request, habitatId);
      const limit = Math.min(Math.max(parseInt(query.limit ?? "5", 10) || 5, 1), 20);
      return getSuggestionsForAgent(habitatId, request.params.id, limit);
    },
  );
}
