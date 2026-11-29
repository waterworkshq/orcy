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

/**
 * `includeHealthSnapshots` keeps its legacy optional boolean coercion with one
 * literal exception: the single token `false` means DISABLED. Everything else
 * still reads as `Boolean(value)` — `true`, `1`, and `yes` opt in, the empty
 * string does not, and repeated parameters stay truthy exactly as before
 * (`?includeHealthSnapshots=true&includeHealthSnapshots=false` was, and
 * remains, an opt-in because the repeated value is an array).
 *
 * This replaces the plain `z.coerce.boolean()`, whose truthiness turned the
 * explicit `?includeHealthSnapshots=false` into TRUE and activated the real
 * health snapshot collector. Only that single documented token changes
 * reading; other lexical compatibility choices are a separate decision.
 */
const includeHealthSnapshotsSchema = z.preprocess(
  (value) => (value === "false" ? false : value),
  z.coerce.boolean().optional(),
);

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
