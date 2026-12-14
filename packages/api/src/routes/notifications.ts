import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import * as deliveryRepo from "../repositories/notificationDelivery.js";
import * as eventRepo from "../repositories/notificationEvent.js";
import * as attemptRepo from "../repositories/notificationDeliveryAttempt.js";
import * as subscriptionRepo from "../repositories/notificationSubscription.js";
import * as retentionRepo from "../repositories/notificationRetentionPolicy.js";
import {
  migrateLegacyPreferences,
  isLegacyMigrationComplete,
} from "../services/notificationMigrationService.js";
import { updateHabitatSubscription, deleteHabitatSubscription } from "../services/notificationSubscriptionAdministration.js";
import { adminClearDeliveries } from "../services/notificationClearanceService.js";
import { projectNotificationEventData } from "../services/notificationService.js";
import { requireHabitatAccess } from "../middleware/team.js";
import { notFound, badRequest, forbidden, conflict } from "../errors.js";
import { applyDeclaredAuthPolicies } from "../authPolicy.js";

const recipientTypeSchema = z.enum(["human", "agent", "remote_human", "remote_orcy"]);

const createSubscriptionSchema = z.object({
  habitatId: z.string().min(1),
  scope: z.enum(["habitat_default", "recipient_override"]),
  recipientType: recipientTypeSchema.optional(),
  recipientId: z.string().optional(),
  eventType: z.string().min(1),
  enabled: z.boolean().optional(),
  required: z.boolean().optional(),
  channels: z.array(z.string()).optional(),
  cadence: z.enum(["immediate", "hourly", "daily", "weekly"]).optional(),
  timezone: z.string().optional(),
  localSendTime: z.string().optional(),
  muteUntil: z.string().optional(),
});

const updateSubscriptionSchema = z.object({
  enabled: z.boolean().optional(),
  required: z.boolean().optional(),
  channels: z.array(z.string()).optional(),
  cadence: z.enum(["immediate", "hourly", "daily", "weekly"]).optional(),
  timezone: z.string().nullable().optional(),
  localSendTime: z.string().nullable().optional(),
  muteUntil: z.string().nullable().optional(),
});

const retentionPolicySchema = z.object({
  acknowledgedClearAfterDays: z.number().int().nonnegative().optional(),
  resolvedClearAfterDays: z.number().int().nonnegative().optional(),
  failedClearAfterDays: z.number().int().nonnegative().optional(),
  historySummaryRetentionDays: z.number().int().nonnegative().nullable().optional(),
  updatedBy: z.string().optional(),
});

const snoozeSchema = z.object({
  // Matches the remote-shared twin (sharedApi.ts snoozeSchema): the column is
  // a declared ISO "snooze expiry", so both writers enforce one format.
  snoozedUntil: z.string().datetime(),
});

const adminClearSchema = z.object({
  deliveryIds: z.array(z.string()).min(1),
});

// Channel names stay open for plugin and historical attempts. Arrays from
// repeated query keys must fail rather than coercing to a different value.
const deliveryMonitorQuerySchema = z.object({
  channel: z.string().min(1).optional(),
  limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(100)).optional(),
});

const recipientListQuerySchema = z.object({
  limit: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(200))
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

/**
 * The authenticated recipient principal. `request.agent` wins when the
 * caller presented an agent API key (policy `local_actor`); otherwise the
 * human JWT user. Recipient identity is never taken from the request data.
 */
function requestPrincipal(request: FastifyRequest): { id: string; type: "human" | "agent" } {
  return request.agent
    ? { id: request.agent.id, type: "agent" }
    : { id: request.user!.id, type: "human" };
}

export async function notificationRoutes(fastify: FastifyInstance): Promise<void> {
  applyDeclaredAuthPolicies(fastify);

  // ============= Recipient Routes =============
  // Recipient-bound self-service: the principal (local agent or human) is the
  // recipient — identity derives ONLY from the authenticated caller, never
  // from query or body. Scope is the per-route SQL conjunction on
  // (habitatId, recipientType, recipientId); the habitat middleware admits
  // any authenticated agent, so the repo predicates are the cross-habitat
  // authority (an owned delivery in habitat A does not surface under
  // habitat B's route — habitat-mismatch answers 404, wrong recipient 403).

  fastify.get<{
    Params: { habitatId: string };
    Querystring: { limit?: string; offset?: string };
  }>(
    "/habitats/:habitatId/notifications/inbox",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" } },
    async (request, _reply) => {
      const { habitatId } = request.params;
      const principal = requestPrincipal(request);
      const parsed = recipientListQuerySchema.safeParse(request.query ?? {});
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }
      const result = deliveryRepo.getActiveInbox(habitatId, principal.type, principal.id, {
        limit: parsed.data.limit,
        offset: parsed.data.offset,
      });
      return result;
    },
  );

  fastify.get<{
    Params: { habitatId: string };
    Querystring: { limit?: string; offset?: string };
  }>(
    "/habitats/:habitatId/notifications/history",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" } },
    async (request, _reply) => {
      const { habitatId } = request.params;
      const principal = requestPrincipal(request);
      const parsed = recipientListQuerySchema.safeParse(request.query ?? {});
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }
      const result = deliveryRepo.getDeliveryHistory(habitatId, principal.type, principal.id, {
        limit: parsed.data.limit,
        offset: parsed.data.offset,
      });
      return result;
    },
  );

  fastify.get<{ Params: { habitatId: string; deliveryId: string } }>(
    "/habitats/:habitatId/notifications/deliveries/:deliveryId",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" } },
    async (request, _reply) => {
      const { habitatId, deliveryId } = request.params;
      const principal = requestPrincipal(request);
      const delivery = deliveryRepo.getNotificationDeliveryById(deliveryId);
      if (!delivery || delivery.habitatId !== habitatId) {
        throw notFound("Delivery not found");
      }
      if (delivery.recipientId !== principal.id || delivery.recipientType !== principal.type) {
        throw forbidden("You can only access your own deliveries");
      }
      const event = eventRepo.getNotificationEventById(delivery.eventId);
      // Agents read the bounded projection — canonical row fields
      // (eventType/severity/title/body) plus the allowlisted realtime
      // NotificationEventData payload keys; never the raw payload,
      // createdBy*, or historySummary. Humans keep the full raw event row.
      if (request.agent) {
        return { delivery, event: projectNotificationEventData(event) };
      }
      return { delivery, event };
    },
  );

  fastify.post<{ Params: { habitatId: string; deliveryId: string } }>(
    "/habitats/:habitatId/notifications/deliveries/:deliveryId/ack",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" } },
    async (request, _reply) => {
      const { habitatId, deliveryId } = request.params;
      const principal = requestPrincipal(request);
      const delivery = deliveryRepo.getNotificationDeliveryById(deliveryId);
      if (!delivery || delivery.habitatId !== habitatId) {
        throw notFound("Delivery not found");
      }
      if (delivery.recipientId !== principal.id || delivery.recipientType !== principal.type) {
        throw forbidden("You can only acknowledge your own deliveries");
      }
      if (deliveryRepo.USER_TERMINAL_DELIVERY_STATUSES.includes(delivery.status)) {
        throw conflict("This delivery was already cleared");
      }
      const updated = deliveryRepo.acknowledgeDelivery(deliveryId);
      if (!updated) {
        throw conflict("This delivery was already cleared");
      }
      return updated;
    },
  );

  fastify.post<{ Params: { habitatId: string; deliveryId: string } }>(
    "/habitats/:habitatId/notifications/deliveries/:deliveryId/snooze",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" } },
    async (request, _reply) => {
      const { habitatId, deliveryId } = request.params;
      const principal = requestPrincipal(request);
      const parsed = snoozeSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }
      const delivery = deliveryRepo.getNotificationDeliveryById(deliveryId);
      if (!delivery || delivery.habitatId !== habitatId) {
        throw notFound("Delivery not found");
      }
      if (delivery.recipientId !== principal.id || delivery.recipientType !== principal.type) {
        throw forbidden("You can only snooze your own deliveries");
      }
      if (deliveryRepo.USER_TERMINAL_DELIVERY_STATUSES.includes(delivery.status)) {
        throw conflict("This delivery was already cleared");
      }
      const updated = deliveryRepo.snoozeDelivery(deliveryId, parsed.data.snoozedUntil);
      if (!updated) {
        throw conflict("This delivery was already cleared");
      }
      return updated;
    },
  );

  fastify.post<{ Params: { habitatId: string; deliveryId: string } }>(
    "/habitats/:habitatId/notifications/deliveries/:deliveryId/clear",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" } },
    async (request, _reply) => {
      const { habitatId, deliveryId } = request.params;
      const principal = requestPrincipal(request);
      const delivery = deliveryRepo.getNotificationDeliveryById(deliveryId);
      if (!delivery || delivery.habitatId !== habitatId) {
        throw notFound("Delivery not found");
      }
      if (delivery.recipientId !== principal.id || delivery.recipientType !== principal.type) {
        throw forbidden("You can only clear your own deliveries");
      }
      if (deliveryRepo.USER_TERMINAL_DELIVERY_STATUSES.includes(delivery.status)) {
        throw conflict("This delivery was already cleared");
      }
      const updated = deliveryRepo.clearDelivery(deliveryId);
      if (!updated) {
        throw conflict("This delivery was already cleared");
      }
      return updated;
    },
  );

  // Own subscription state
  fastify.get<{ Params: { habitatId: string } }>(
    "/habitats/:habitatId/notifications/subscriptions",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" } },
    async (request, _reply) => {
      const { habitatId } = request.params;
      const principal = requestPrincipal(request);
      return {
        overrides: subscriptionRepo.getRecipientOverrides(habitatId, principal.type, principal.id),
        defaults: subscriptionRepo.getHabitatDefaults(habitatId),
      };
    },
  );

  // ============= Admin Routes =============

  // List all subscriptions for a habitat (admin)
  fastify.get<{ Params: { habitatId: string } }>(
    "/habitats/:habitatId/notifications/admin/subscriptions",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "human" } },
    async (request, _reply) => {
      const { habitatId } = request.params;
      const all = subscriptionRepo.getAllSubscriptionsByHabitat(habitatId);
      return { subscriptions: all };
    },
  );

  // Create subscription
  fastify.post<{ Params: { habitatId: string } }>(
    "/habitats/:habitatId/notifications/admin/subscriptions",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "human" } },
    async (request, _reply) => {
      const parsed = createSubscriptionSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }
      if (parsed.data.habitatId !== request.params.habitatId) {
        throw badRequest("habitatId mismatch");
      }
      // Admin-only: required flag
      if (parsed.data.required && request.user!.role !== "admin") {
        throw forbidden("Only admins can set required flag");
      }
      return subscriptionRepo.createSubscription({
        ...parsed.data,
        createdBy: request.user!.id,
      } as any);
    },
  );

  // Update subscription
  fastify.put<{ Params: { habitatId: string; subscriptionId: string } }>(
    "/habitats/:habitatId/notifications/admin/subscriptions/:subscriptionId",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "human" } },
    async (request, _reply) => {
      const { habitatId, subscriptionId } = request.params;
      const parsed = updateSubscriptionSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }
      if (parsed.data.required !== undefined && request.user!.role !== "admin") {
        throw forbidden("Only admins can change required flag");
      }
      return updateHabitatSubscription(habitatId, subscriptionId, request.user!.id, parsed.data);
    },
  );

  // Delete subscription
  fastify.delete<{ Params: { habitatId: string; subscriptionId: string } }>(
    "/habitats/:habitatId/notifications/admin/subscriptions/:subscriptionId",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "human" } },
    async (request, _reply) => {
      const { habitatId, subscriptionId } = request.params;
      const deleted = deleteHabitatSubscription(habitatId, subscriptionId, request.user!.id);
      return { deleted };
    },
  );

  // Retention policy
  fastify.get<{ Params: { habitatId: string } }>(
    "/habitats/:habitatId/notifications/admin/retention",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "human" } },
    async (request, _reply) => {
      return retentionRepo.getRetentionPolicyByHabitat(request.params.habitatId);
    },
  );

  fastify.put<{ Params: { habitatId: string } }>(
    "/habitats/:habitatId/notifications/admin/retention",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "human" } },
    async (request, _reply) => {
      if (request.user!.role !== "admin") {
        throw forbidden("Only admins can change retention policy");
      }
      const parsed = retentionPolicySchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }
      return retentionRepo.upsertRetentionPolicy(request.params.habitatId, {
        ...parsed.data,
        updatedBy: request.user!.id,
      });
    },
  );

  // Admin-triggered clearance
  fastify.post<{ Params: { habitatId: string } }>(
    "/habitats/:habitatId/notifications/admin/clear",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "human" } },
    async (request, _reply) => {
      if (request.user!.role !== "admin") {
        throw forbidden("Only admins can clear deliveries");
      }
      const parsed = adminClearSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }
      return adminClearDeliveries(request.params.habitatId, parsed.data.deliveryIds);
    },
  );

  // Migration from legacy preferences
  fastify.post<{ Params: { habitatId: string } }>(
    "/habitats/:habitatId/notifications/admin/migrate-legacy",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "human" } },
    async (request, _reply) => {
      const userId = request.user!.id;
      const result = migrateLegacyPreferences(userId, request.params.habitatId);
      return result;
    },
  );

  fastify.get<{ Params: { habitatId: string } }>(
    "/habitats/:habitatId/notifications/admin/migrate-legacy/status",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "human" } },
    async (request, _reply) => {
      const userId = request.user!.id;
      const complete = isLegacyMigrationComplete(userId, request.params.habitatId);
      return { complete };
    },
  );

  // ============= Delivery Monitor =============

  fastify.get<{ Params: { habitatId: string }; Querystring: { channel?: string; limit?: string } }>(
    "/habitats/:habitatId/notifications/admin/delivery-monitor",
    { preHandler: [requireHabitatAccess], config: { authPolicy: "human" } },
    async (request, _reply) => {
      if (request.user!.role !== "admin") {
        throw forbidden("Only admins can view delivery monitor");
      }
      const parsed = deliveryMonitorQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }
      return {
        attempts: attemptRepo.getDeliveryAttemptsByHabitat(request.params.habitatId, {
          channel: parsed.data.channel,
          limit: parsed.data.limit ?? 50,
        }),
      };
    },
  );
}
