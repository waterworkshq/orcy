import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import * as missionService from "../services/missionService.js";
import * as taskRepo from "../repositories/task.js";
import * as missionRepo from "../repositories/mission.js";
import * as missionEventRepo from "../repositories/events/event-feature.js";
import * as decompositionService from "../services/decompositionService.js";
import {
  createMissionSchema,
  updateMissionSchema,
  missionQuerySchema,
  moveMissionSchema,
} from "../models/schemas.js";
import { requireHabitatAccess, requireMissionAccess } from "../middleware/team.js";
import {
  badRequest,
  notFound,
  forbidden,
  conflict,
  internalError,
  AppError,
} from "../errors.js";
import { applyDeclaredAuthPolicies } from "../authPolicy.js";

const habitatIdParamsSchema = z.object({ habitatId: z.string() });
const missionIdParamsSchema = z.object({ missionId: z.string() });

export async function missionRoutes(fastify: FastifyInstance): Promise<void> {
  applyDeclaredAuthPolicies(fastify);

  fastify.withTypeProvider<ZodTypeProvider>().post(
    "/habitats/:habitatId/missions",
    {
      schema: { params: habitatIdParamsSchema, body: createMissionSchema },
      preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" },
    },
    async (request, reply) => {
      const parsed = request.body;
      const actorId = request.agent?.id ?? request.user?.id ?? "anonymous";

      const mission = missionService.createMission({
        habitatId: request.params.habitatId,
        columnId: parsed.columnId,
        title: parsed.title,
        description: parsed.description,
        acceptanceCriteria: parsed.acceptanceCriteria,
        priority: parsed.priority,
        labels: parsed.labels,
        dependsOn: parsed.dependsOn,
        blocks: parsed.blocks,
        dueAt: parsed.dueAt,
        slaMinutes: parsed.slaMinutes,
        createdBy: actorId,
        releaseGateType: parsed.releaseGateType,
        releaseGateVersion: parsed.releaseGateVersion,
        releaseDeadlineType: parsed.releaseDeadlineType,
        releaseDeadlineVersion: parsed.releaseDeadlineVersion,
      });

      reply.code(201).send({ mission });
    },
  );

  fastify.withTypeProvider<ZodTypeProvider>().get(
    "/habitats/:habitatId/missions",
    {
      schema: { params: habitatIdParamsSchema, querystring: missionQuerySchema },
      preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" },
    },
    async (request, _reply) => {
      const parsed = request.query;

      const result = missionService.listMissions(request.params.habitatId, {
        status: parsed.status,
        priority: parsed.priority,
        isArchived: parsed.isArchived,
        limit: parsed.limit,
        offset: parsed.offset,
      });

      return { missions: result.missions, total: result.total };
    },
  );

  fastify
    .withTypeProvider<ZodTypeProvider>()
    .get(
      "/missions/:missionId",
      { schema: { params: missionIdParamsSchema }, preHandler: [requireMissionAccess], config: { authPolicy: "local_actor" } },
      async (request, _reply) => {
        const mission = missionService.getMissionWithProgress(request.params.missionId);
        if (!mission) {
          throw notFound("Mission not found");
        }
        return { mission };
      },
    );

  fastify
    .withTypeProvider<ZodTypeProvider>()
    .get(
      "/missions/:missionId/details",
      { schema: { params: missionIdParamsSchema }, preHandler: [requireMissionAccess], config: { authPolicy: "local_actor" } },
      async (request, _reply) => {
        const mission = missionService.getMissionWithProgress(request.params.missionId);
        if (!mission) {
          throw notFound("Mission not found");
        }

        const tasks = taskRepo.getTasksByExactMissionId(mission.id);
        const { events } = missionEventRepo.getMissionEventsByMissionId(
          mission.id,
          50,
        );
        const dependencies = {
          dependsOn: mission.dependsOn,
          blocks: mission.blocks,
        };

        const progress = missionService.getMissionProgress(request.params.missionId)!;

        return {
          mission,
          tasks,
          events,
          progress,
          dependencies,
        };
      },
    );

  fastify.withTypeProvider<ZodTypeProvider>().patch(
    "/missions/:missionId",
    {
      schema: { params: missionIdParamsSchema, body: updateMissionSchema },
      preHandler: [requireMissionAccess], config: { authPolicy: "local_actor" },
    },
    async (request, reply) => {
      const parsed = request.body;
      const actorId = request.agent?.id ?? request.user?.id ?? "anonymous";

      const mission = missionRepo.getMissionById(request.params.missionId);
      if (mission?.isArchived) {
        throw forbidden("Cannot modify an archived mission");
      }

      const result = missionService.updateMission(
        request.params.missionId,
        parsed,
        actorId,
        request.agent ? "agent" : "human",
      );
      if (!result.success) {
        if (result.notFound) {
          throw notFound("Mission not found");
        } else if (result.versionMismatch) {
          reply.header("Retry-After", "5");
          reply.header("X-Current-Version", String(result.currentVersion));
          throw new AppError(409, "VERSION_CONFLICT", "Version conflict", {
            currentVersion: result.currentVersion,
            yourVersion: parsed.version,
          });
        } else if (result.archived) {
          throw forbidden("Cannot modify an archived mission");
        } else if (result.gateGuard === "gate_clear_blocked") {
          throw new AppError(
            409,
            "MISSION_GATE_CLEAR_BLOCKED",
            "Cannot clear the release gate while linked findings are non-terminal; use POST /api/triage/findings/:id/activate to activate the corrective Mission (clears the gate and activates the group atomically).",
            { findingTriageIds: result.gateGuardFindingIds },
          );
        } else if (result.gateGuard === "gate_change_blocked") {
          throw new AppError(
            409,
            "MISSION_GATE_CHANGE_BLOCKED",
            "Cannot add or replace a release gate while linked findings are in progress.",
            { findingTriageIds: result.gateGuardFindingIds },
          );
        }
        throw internalError("Failed to update mission");
      }
      return { mission: result.mission };
    },
  );

  fastify
    .withTypeProvider<ZodTypeProvider>()
    .post(
      "/missions/:missionId/archive",
      { schema: { params: missionIdParamsSchema }, preHandler: [requireMissionAccess], config: { authPolicy: "local_actor" } },
      async (request, _reply) => {
        const actorId = request.agent?.id ?? request.user?.id ?? "anonymous";
        const result = missionService.archiveMission(request.params.missionId, actorId);
        if (!result.success) {
          if (result.reason === "not_found") throw notFound("Mission not found");
          if (result.reason === "not_done")
            throw badRequest("Only completed missions can be archived");
          if (result.reason === "already_archived") throw badRequest("Mission is already archived");
          if (result.reason === "has_non_terminal_finding_links")
            throw new AppError(
              409,
              "MISSION_ARCHIVE_HAS_NON_TERMINAL_FINDINGS",
              "Cannot archive a corrective mission while linked findings are non-terminal; resolve or wontfix every linked finding first (the link stays queryable after archive).",
            );
          throw internalError("Failed to archive mission");
        }
        return { mission: result.mission };
      },
    );

  fastify
    .withTypeProvider<ZodTypeProvider>()
    .post(
      "/missions/:missionId/unarchive",
      { schema: { params: missionIdParamsSchema }, preHandler: [requireMissionAccess], config: { authPolicy: "local_actor" } },
      async (request, _reply) => {
        const actorId = request.agent?.id ?? request.user?.id ?? "anonymous";
        const result = missionService.unarchiveMission(request.params.missionId, actorId);
        if (!result.success) {
          if (result.reason === "not_found") throw notFound("Mission not found");
          if (result.reason === "not_archived") throw badRequest("Mission is not archived");
          throw internalError("Failed to unarchive mission");
        }
        return { mission: result.mission };
      },
    );

  fastify
    .withTypeProvider<ZodTypeProvider>()
    .delete(
      "/missions/:missionId",
      { schema: { params: missionIdParamsSchema }, preHandler: [requireMissionAccess], config: { authPolicy: "local_actor" } },
      async (request, reply) => {
        const actorId = request.agent?.id ?? request.user?.id ?? "anonymous";
        const actorType = request.agent ? "agent" : "human";
        const result = missionService.deleteMission(request.params.missionId, actorId, actorType);
        if (!result.success) {
          if (result.reason === "not_found") {
            throw notFound("Mission not found");
          } else if (result.reason === "has_dependents") {
            throw conflict("Mission has dependent missions", { dependents: true });
          } else if (result.reason === "has_finding_links") {
            throw new AppError(
              409,
              "MISSION_HAS_FINDING_LINKS",
              "Mission is linked as investigation or corrective work by one or more finding triage records and cannot be deleted; archive is the reversible alternative.",
              { findingLinks: true },
            );
          }
          throw internalError("Failed to delete mission");
        }
        reply.code(204).send();
      },
    );

  fastify.withTypeProvider<ZodTypeProvider>().post(
    "/missions/:missionId/move",
    {
      schema: { params: missionIdParamsSchema, body: moveMissionSchema },
      preHandler: [requireMissionAccess], config: { authPolicy: "local_actor" },
    },
    async (request, reply) => {
      const parsed = request.body;
      const actorId = request.agent?.id ?? request.user?.id ?? "anonymous";
      const actorType = request.agent ? "agent" : "human";

      const result = missionService.moveMissionToColumn(
        request.params.missionId,
        parsed.columnId,
        actorId,
        actorType,
        parsed.expectedVersion,
      );
      if ("notFound" in result) {
        throw notFound("Mission not found");
      }
      if ("invalidTarget" in result) {
        throw notFound("Mission or column not found");
      }
      if ("staleVersion" in result) {
        reply.header("Retry-After", "5");
        reply.header("X-Current-Version", String(result.currentVersion));
        throw new AppError(409, "VERSION_CONFLICT", "Mission version conflict", {
          currentVersion: result.currentVersion,
          yourVersion: parsed.expectedVersion,
        });
      }
      return { mission: result.mission };
    },
  );

  fastify
    .withTypeProvider<ZodTypeProvider>()
    .get(
      "/missions/:missionId/tasks",
      { schema: { params: missionIdParamsSchema }, preHandler: [requireMissionAccess], config: { authPolicy: "local_actor" } },
      async (request, _reply) => {
        const mission = missionRepo.getMissionById(request.params.missionId);
        if (!mission) {
          throw notFound("Mission not found");
        }

        const tasks = taskRepo.getTasksByExactMissionId(mission.id);
        return { tasks, total: tasks.length };
      },
    );

  fastify
    .withTypeProvider<ZodTypeProvider>()
    .get(
      "/missions/:missionId/progress",
      { schema: { params: missionIdParamsSchema }, preHandler: [requireMissionAccess], config: { authPolicy: "local_actor" } },
      async (request, _reply) => {
        const mission = missionRepo.getMissionById(request.params.missionId);
        if (!mission) {
          throw notFound("Mission not found");
        }

        const progress = missionService.getMissionProgress(request.params.missionId);
        if (!progress) {
          throw notFound("Mission not found");
        }
        return progress;
      },
    );

  fastify
    .withTypeProvider<ZodTypeProvider>()
    .post(
      "/missions/:missionId/decompose",
      { schema: { params: missionIdParamsSchema }, preHandler: [requireMissionAccess], config: { authPolicy: "human" } },
      async (request, _reply) => {
        const mission = missionRepo.getMissionById(request.params.missionId);
        if (!mission) {
          throw notFound("Mission not found");
        }

        if (!mission.description || mission.description.trim().length === 0) {
          throw badRequest("Add a description before decomposing");
        }

        const result = await decompositionService.decomposeMission(request.params.missionId);
        return result;
      },
    );
}
