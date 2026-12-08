import { applyDeclaredAuthPolicies } from "../authPolicy.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireHabitatAccess, checkHabitatAccess } from "../middleware/team.js";
import { adminOnly } from "../middleware/rbac.js";
import * as service from "../services/pluginEnrollmentService.js";
import * as pluginManager from "../plugins/pluginManager.js";
import { badRequest, unauthorized } from "../errors.js";
import type { MarkRunLostActor } from "../services/pluginEnrollmentService.js";

/**
 * Habitat authorization for a route whose `:id` names a run or an enrollment,
 * not the Habitat. `requireHabitatAccess` reads `params.id` first and would
 * look that id up as a Habitat; the enrollment mutations answered every
 * caller "Habitat not found" that way. This checks the Habitat named by the
 * route instead.
 */
async function requireHabitatIdAccess(request: FastifyRequest): Promise<void> {
  await checkHabitatAccess(request, (request.params as { habitatId: string }).habitatId);
}

const createEnrollmentBody = z.object({
  pluginId: z.string().min(1),
  contributionId: z.string().min(1),
  config: z.record(z.string(), z.unknown()).optional(),
});

const updateEnrollmentBody = z.object({
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

const listRunsQuery = z.object({
  pluginId: z.string().optional(),
  status: z.string().optional(),
  since: z.string().optional(),
  limit: z.coerce.number().int().positive().max(500).optional(),
});

const staleRunsQuery = z.object({
  thresholdMinutes: z.coerce.number().int().min(1).optional(),
});

/**
 * Plugin enrollment + run REST surface (ADR-0016). Habitat-scoped routes for
 * enrolling habitat-scoped contributions (signalDetector, lifecycleInterceptor),
 * toggling enabled state, updating config, listing runs, and un-enrolling.
 * All routes require agentOrHumanAuth + a valid habitat id, except enrollment
 * removal, which is for human administrators only.
 */
export async function pluginRoutes(fastify: FastifyInstance): Promise<void> {
  // Heterogeneous module: routes declare policy individually; this applier
  // installs their guards (a no-op on seam-constructed instances, where the
  // root installer has already done so).
  applyDeclaredAuthPolicies(fastify);

  fastify.post<{ Params: { habitatId: string } }>(
    "/habitats/:habitatId/plugins/enrollments",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" } },
    async (request, _reply) => {
      const parsed = createEnrollmentBody.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }
      const actor = request.user?.id ?? request.agent?.id ?? "unknown";
      return service.createEnrollment(request.params.habitatId, parsed.data, actor);
    },
  );

  fastify.patch<{ Params: { habitatId: string; id: string } }>(
    "/habitats/:habitatId/plugins/enrollments/:id",
    { preHandler: [requireHabitatIdAccess], config: { authPolicy: "local_actor" } },
    async (request, _reply) => {
      const parsed = updateEnrollmentBody.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }
      return service.updateEnrollment(request.params.habitatId, request.params.id, parsed.data);
    },
  );

  fastify.get<{ Params: { habitatId: string } }>(
    "/habitats/:habitatId/plugins/enrollments",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" } },
    async (request, _reply) => {
      return service.listEnrollments(request.params.habitatId);
    },
  );

  fastify.delete<{ Params: { habitatId: string; id: string } }>(
    "/habitats/:habitatId/plugins/enrollments/:id",
    // Administrator-only (ADR-0016). humanAuth refuses agent keys; the role
    // check runs before the Habitat check, so a non-administrator learns
    // nothing about a Habitat or an enrollment, and an administrator who is
    // not a member of the Habitat's Team is still refused.
    { preHandler: [adminOnly, requireHabitatIdAccess], config: { authPolicy: "human" } },
    async (request, _reply) => {
      const deleted = service.deleteEnrollment(request.params.habitatId, request.params.id);
      return { deleted };
    },
  );

  fastify.get<{ Params: { habitatId: string }; Querystring: Record<string, string | undefined> }>(
    "/habitats/:habitatId/plugins/runs",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" } },
    async (request, _reply) => {
      const parsed = listRunsQuery.safeParse(request.query);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }
      return service.listPluginRuns(request.params.habitatId, parsed.data);
    },
  );

  fastify.get<{ Params: { habitatId: string }; Querystring: Record<string, string | undefined> }>(
    "/habitats/:habitatId/plugins/stale-runs",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" } },
    async (request, _reply) => {
      const parsed = staleRunsQuery.safeParse(request.query);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }
      const thresholdMinutes =
        parsed.data.thresholdMinutes ?? service.getStalePluginRunThresholdMinutes();
      return {
        staleRuns: service.listStalePluginRuns(request.params.habitatId, thresholdMinutes),
      };
    },
  );

  fastify.post<{ Params: { habitatId: string; id: string }; Body?: { force?: boolean } }>(
    "/habitats/:habitatId/plugins/runs/:id/lost",
    { preHandler: [requireHabitatIdAccess], config: { authPolicy: "local_actor" } },
    async (request, _reply) => {
      const parsed = z.object({ force: z.boolean().optional() }).safeParse(request.body ?? {});
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }
      const actor: MarkRunLostActor | null = request.agent
        ? { type: "agent", id: request.agent.id }
        : request.user
          ? { type: "human", id: request.user.id }
          : null;
      if (!actor) {
        throw unauthorized("Authentication required", "UNAUTHORIZED");
      }
      const run = service.markPluginRunLost(request.params.habitatId, request.params.id, actor, {
        force: parsed.data.force,
      });
      return { run };
    },
  );

  // Plugin catalog: lists loaded plugins (ids, versions, descriptions) and load errors.
  // Authenticated local actor, not habitat-scoped — it's a global catalog
  // available to any authenticated human or agent (ADR-0049: the stale
  // public-regex exception was inference-only; the served behavior was always
  // local-actor auth, now declared).
  fastify.get("/plugins", { config: { authPolicy: "local_actor" } }, async (_request, _reply) => {
    return { plugins: pluginManager.getLoadedPlugins() };
  });

  // Quarantine clear: quarantine is system-global by design (a misbehaving plugin is
  // misbehaving regardless of habitat). The :habitatId param gates access via
  // requireHabitatAccess — the caller must have habitat access to manage quarantines.
  // Per-habitat quarantine would require a schema change (habitat_id on plugin_quarantines)
  // and is deferred to a future release if multi-tenant isolation demands it.
  fastify.delete<{ Params: { habitatId: string; pluginKey: string } }>(
    "/habitats/:habitatId/plugins/:pluginKey/quarantine",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" } },
    async (request, _reply) => {
      const cleared = pluginManager.clearQuarantine(request.params.pluginKey);
      return { cleared };
    },
  );
}
