import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import * as prefRepo from '../repositories/notificationPreferences.js';
import * as userRepo from '../repositories/user.js';
import { badRequest } from '../errors.js';
import { z } from 'zod';
import { applyDeclaredAuthPolicies } from "../authPolicy.js";
import { requireHabitatAccess } from "../middleware/team.js";

const preferencesSchema = z.object({
  taskAssigned: z.boolean().optional(),
  taskSubmitted: z.boolean().optional(),
  taskApproved: z.boolean().optional(),
  taskRejected: z.boolean().optional(),
  taskOverdue: z.boolean().optional(),
  taskMentioned: z.boolean().optional(),
  taskWatching: z.boolean().optional(),
  taskReviewAssigned: z.boolean().optional(),
  taskPriorityChanged: z.boolean().optional(),
});

const updateEmailSchema = z.object({
  email: z.string().email().nullable().optional(),
});

const restoreInheritanceSchema = z.strictObject({ inherit: z.literal(true) });
const habitatPreferencesSchema = preferencesSchema.extend({ inherit: z.never().optional() });

export async function notificationPrefRoutes(fastify: FastifyInstance): Promise<void> {
  applyDeclaredAuthPolicies(fastify);

  fastify.get(
    '/users/me/notification-preferences',
    { config: { authPolicy: "human" } },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const userId = request.user!.id;
      const prefs = prefRepo.getPreferences(userId, null);
      const user = userRepo.getUserById(userId);
      return { preferences: prefs, email: user?.email ?? null };
    }
  );

  fastify.put(
    '/users/me/notification-preferences',
    { config: { authPolicy: "human" } },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const parsed = preferencesSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest('Validation failed', parsed.error.flatten());
      }

      const userId = request.user!.id;
      const prefs = prefRepo.upsertPreferences(userId, null, parsed.data);
      return { preferences: prefs };
    }
  );

  fastify.put(
    '/users/me/email',
    { config: { authPolicy: "human" } },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const parsed = updateEmailSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest('Validation failed', parsed.error.flatten());
      }

      const userId = request.user!.id;
      userRepo.updateUserEmail(userId, parsed.data.email ?? '');
      return { success: true, email: parsed.data.email };
    }
  );

  fastify.get<{ Params: { habitatId: string } }>(
    '/habitats/:habitatId/notification-preferences',
    { preHandler: [requireHabitatAccess], config: { authPolicy: "human" } },
    async (request: FastifyRequest<{ Params: { habitatId: string } }>, _reply: FastifyReply) => {
      const userId = request.user!.id;
      const prefs = prefRepo.getHabitatOverride(userId, request.params.habitatId);
      return { preferences: prefs };
    }
  );

  fastify.put<{ Params: { habitatId: string } }>(
    '/habitats/:habitatId/notification-preferences',
    { preHandler: [requireHabitatAccess], config: { authPolicy: "human" } },
    async (request: FastifyRequest<{ Params: { habitatId: string } }>, _reply: FastifyReply) => {
      const userId = request.user!.id;
      const { habitatId } = request.params;
      if (restoreInheritanceSchema.safeParse(request.body).success) {
        prefRepo.clearHabitatOverride(userId, habitatId);
        return { preferences: null };
      }

      const parsed = habitatPreferencesSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest('Validation failed', parsed.error.flatten());
      }

      const prefs = prefRepo.upsertPreferences(userId, habitatId, parsed.data);
      return { preferences: prefs };
    }
  );
}
