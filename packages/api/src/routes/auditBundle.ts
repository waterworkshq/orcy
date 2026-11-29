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
 * `includeHealthSnapshots` is parsed DELIBERATELY: absent means "not
 * requested"; the literal string `false` means DISABLED; `true` opts the
 * health-snapshot source in. Other lexical values keep their previous
 * `Boolean(value)` reading (`1`/`yes` opt in, the empty string does not), so
 * this fix does not re-read a documented input differently.
 *
 * This replaces `z.coerce.boolean()`, whose truthiness turned the explicit
 * `?includeHealthSnapshots=false` into TRUE and activated the real health
 * snapshot collector. Like the sibling `includeHistory` option, the value is
 * read as ONE token: repeated `includeHealthSnapshots` parameters are an
 * ambiguous boolean and are refused rather than silently read as true.
 */
const includeHealthSnapshotsSchema = z
  .string()
  .optional()
  .transform((value) => {
    if (value === undefined) return undefined;
    if (value === "false") return false;
    return Boolean(value);
  });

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
