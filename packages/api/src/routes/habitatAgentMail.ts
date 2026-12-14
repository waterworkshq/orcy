import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireHabitatAccess } from "../middleware/team.js";
import { badRequest, forbidden } from "../errors.js";
import * as agentMessageRepo from "../repositories/agentMessage.js";
import { applyDeclaredAuthPolicies } from "../authPolicy.js";

const habitatAgentMailQuerySchema = z.object({
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(100))
    .optional()
    .default(50),
  offset: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER))
    .optional()
    .default(0),
});

function rejectNonLocalHuman(request: FastifyRequest): void {
  if (request.agent) {
    throw forbidden("Agent mail projection is local-human only", "AGENT_MAIL_HUMAN_ONLY");
  }
  if (request.remoteParticipant) {
    throw forbidden("Remote participants cannot read agent mail bodies", "AGENT_MAIL_LOCAL_ONLY");
  }
}

export async function habitatAgentMailRoutes(fastify: FastifyInstance): Promise<void> {
  applyDeclaredAuthPolicies(fastify);

  fastify.get<{
    Params: { habitatId: string };
    Querystring: { limit?: string; offset?: string };
  }>(
    "/habitats/:habitatId/agent-messages",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "human" } },
    async (request: FastifyRequest<{
      Params: { habitatId: string };
      Querystring: { limit?: string; offset?: string };
    }>) => {
      rejectNonLocalHuman(request);
      const { habitatId } = request.params;
      const parsed = habitatAgentMailQuerySchema.safeParse(request.query ?? {});
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }
      return agentMessageRepo.getMessagesByHabitat(habitatId, {
        limit: parsed.data.limit,
        offset: parsed.data.offset,
      });
    },
  );
}
