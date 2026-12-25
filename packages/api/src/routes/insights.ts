import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { INSIGHTS_TAG_MAX, SIGNAL_TYPES } from "@orcy/shared";
import * as insightRepo from "../repositories/insight.js";
import * as pulseRepo from "../repositories/pulse.js";
import * as missionRepo from "../repositories/mission.js";
import { badRequest, notFound, unauthorized, forbidden } from "../errors.js";
import { getCallerInfo } from "./pulse-shared.js";
import { requireHabitatAccess } from "../middleware/team.js";
import { applyDeclaredAuthPolicies } from "../authPolicy.js";

const insightsQuerySchema = z.object({
  signalType: z.enum(SIGNAL_TYPES).optional(),
  isActive: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
  tags: z.string().optional(),
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(200))
    .optional(),
  offset: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER))
    .optional()
    .default(0),
});

export async function insightsRoutes(fastify: FastifyInstance): Promise<void> {
  applyDeclaredAuthPolicies(fastify);

  fastify.post(
    "/habitats/:habitatId/insights",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" } },
    async (request, reply) => {
      const { habitatId } = request.params as { habitatId: string };
      const body = request.body as {
        sourcePulseId?: string;
        relevanceTags?: string[];
        subject?: string;
        body?: string;
      };

      const caller = getCallerInfo(request);
      if (!caller) {
        throw unauthorized("Authentication required");
      }

      if (!body.sourcePulseId) {
        throw badRequest("Missing required field: sourcePulseId");
      }

      const sourcePulse = pulseRepo.getPulseById(body.sourcePulseId);
      if (!sourcePulse) {
        throw notFound("Source pulse not found");
      }

      if (
        body.subject !== undefined &&
        (typeof body.subject !== "string" || body.subject.length > 500)
      ) {
        throw badRequest("Subject must be a string up to 500 characters");
      }
      if (body.body !== undefined && typeof body.body !== "string") {
        throw badRequest("Body must be a string");
      }
      if (body.body !== undefined && body.body.length > 50_000) {
        throw badRequest("Body exceeds maximum length");
      }

      if (sourcePulse.habitatId !== habitatId) {
        throw badRequest("Source pulse does not belong to this habitat");
      }

      let sourceMission: string | undefined;
      if (sourcePulse.missionId) {
        const mission = missionRepo.getMissionById(sourcePulse.missionId);
        sourceMission = mission?.title;
      }

      const insight = insightRepo.createInsight({
        habitatId: habitatId,
        sourcePulseId: body.sourcePulseId,
        sourceMission,
        signalType: sourcePulse.signalType,
        subject: body.subject ?? sourcePulse.subject,
        body: body.body ?? sourcePulse.body,
        relevanceTags: body.relevanceTags ?? [],
        promotedBy: caller.id,
      });

      reply.code(201).send({ insight });
    },
  );

  fastify.get(
    "/habitats/:habitatId/insights",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" } },
    async (request, _reply) => {
      const { habitatId } = request.params as { habitatId: string };
      const query = (request.query ?? {}) as {
        signalType?: string;
        isActive?: string;
        limit?: string;
        offset?: string;
        tags?: string;
      };
      const paging = insightsQuerySchema.safeParse(query);
      if (!paging.success) {
        throw badRequest("Validation failed", paging.error.flatten());
      }

      if (paging.data.tags !== undefined) {
        const tags = paging.data.tags
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);
        if (tags.length === 0) {
          throw badRequest("Validation failed", {
            formErrors: [],
            fieldErrors: { tags: ["At least one non-blank tag is required"] },
          });
        }
        if (tags.length > INSIGHTS_TAG_MAX) {
          throw badRequest("Validation failed", {
            formErrors: [],
            fieldErrors: { tags: [`At most ${INSIGHTS_TAG_MAX} tags allowed`] },
          });
        }
        const result = insightRepo.getRelevantInsights(
          habitatId,
          tags,
          paging.data.limit ?? 5,
          paging.data.offset,
        );
        return { items: result.insights, total: result.total };
      }

      const result = insightRepo.getInsightsByHabitat(habitatId, {
        signalType: paging.data.signalType,
        isActive: paging.data.isActive,
        limit: paging.data.limit ?? 50,
        offset: paging.data.offset,
      });

      return { items: result.insights, total: result.total };
    },
  );

  fastify.delete(
    "/habitats/:habitatId/insights/:insightId",
    { config: { authPolicy: "local_actor" } },
    async (request, reply) => {
      const { habitatId, insightId } = request.params as { habitatId: string; insightId: string };

      const caller = getCallerInfo(request);
      if (!caller) {
        throw unauthorized("Authentication required");
      }

      const insight = insightRepo.getInsightById(insightId);
      if (!insight) {
        throw notFound("Insight not found");
      }

      if (insight.habitatId !== habitatId) {
        throw notFound("Insight not found");
      }

      if (insight.promotedBy !== caller.id) {
        throw forbidden("Only the promoter can deactivate an insight");
      }

      insightRepo.deactivateInsight(insightId);
      reply.code(200).send({ success: true });
    },
  );
}
