import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { forbidden, notFound } from "../errors.js";
import { getHabitatById } from "../repositories/habitat.js";
import { isTeamMemberByHabitatId } from "../repositories/teamMember.js";
import * as auditBundleService from "../services/auditBundleService.js";
import { applyDeclaredAuthPolicies } from "../authPolicy.js";

const taskIdParamsSchema = z.object({ taskId: z.string() });
const missionIdParamsSchema = z.object({ missionId: z.string() });

// Reject conflicting documented tokens; otherwise retain legacy coercion for
// values outside the identical documented boolean repetitions.
const includeHealthSnapshotsSchema = z
  .any()
  .refine(
    (value) =>
      !Array.isArray(value) ||
      !value.includes("true") ||
      !value.includes("false"),
    "Conflicting includeHealthSnapshots values",
  )
  .pipe(
    z.preprocess(
      (value) =>
        value === "false" || (Array.isArray(value) && value.every((token) => token === "false"))
          ? false
          : value,
      z.coerce.boolean(),
    ),
  )
  .optional();

const bundleQuerySchema = z.object({ includeHealthSnapshots: includeHealthSnapshotsSchema });

function requireEntityHabitatAccess(request: FastifyRequest, habitatId: string): void {
  if (request.agent) return;
  const habitat = getHabitatById(habitatId);
  if (!habitat) throw notFound("Habitat not found");
  if (!habitat.teamId) return;
  if (request.user && isTeamMemberByHabitatId(habitatId, request.user.id)) return;
  throw forbidden("You do not have access to this habitat", "BOARD_ACCESS_DENIED");
}

export async function auditBundleRoutes(fastify: FastifyInstance): Promise<void> {
  applyDeclaredAuthPolicies(fastify);

  fastify.withTypeProvider<ZodTypeProvider>().get(
    "/tasks/:taskId/audit/bundle",
    {
      schema: { params: taskIdParamsSchema, querystring: bundleQuerySchema },
      config: { authPolicy: "local_actor" },
    },
    async (request) => {
      const bundle = auditBundleService.getTaskAuditBundle(request.params.taskId, {
        includeHealthSnapshots: request.query.includeHealthSnapshots,
      });
      requireEntityHabitatAccess(request, bundle.target.habitatId);
      return bundle;
    },
  );

  fastify.withTypeProvider<ZodTypeProvider>().get(
    "/missions/:missionId/audit/bundle",
    {
      schema: { params: missionIdParamsSchema, querystring: bundleQuerySchema },
      config: { authPolicy: "local_actor" },
    },
    async (request) => {
      const bundle = auditBundleService.getMissionAuditBundle(request.params.missionId, {
        includeHealthSnapshots: request.query.includeHealthSnapshots,
      });
      requireEntityHabitatAccess(request, bundle.target.habitatId);
      return bundle;
    },
  );
}
