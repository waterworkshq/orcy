import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { and, eq, isNotNull } from "drizzle-orm";
import type { AuditActorRef, AuditSource, CausalContext } from "@orcy/shared";
import * as templateRepo from "../repositories/template.js";
import * as missionRepo from "../repositories/mission.js";
import { getHabitatById } from "../repositories/habitat.js";
import { tasks, workflows, taskCreationAttempts, taskCreationEnvelopes, missionOnlyTemplateReceipts } from "../db/schema/index.js";
import { adminOnly } from "../middleware/rbac.js";
import { requireMissionAccess } from "../middleware/team.js";
import { checkHabitatAccess } from "../middleware/realtimeAuth.js";
import { z } from "zod";
import { badRequest, notFound, forbidden, unprocessableEntity, conflict, conflictWithCode, internalError } from "../errors.js";
import { getDb } from "../db/index.js";
import { templateDefinitionSchema } from "../services/importManifest/templateDefinitionSchema.js";
import { prepareTemplateAggregate } from "../services/templateAggregatePreparation.js";
import { publishTemplateAggregateWithClient } from "../services/templateAggregatePublication.js";
import { reserveAttemptWithClient } from "../repositories/taskCreationAttempts.js";
import { stableStringify, stableHash } from "@orcy/shared";
import { applyDeclaredAuthPolicies } from "../authPolicy.js";

const createTemplateSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  titlePattern: z.string().min(1).max(200),
  descriptionPattern: z.string().max(5000).optional(),
  priority: z.enum(["low", "medium", "high", "critical"]).optional(),
  labels: z.array(z.string()).optional(),
  requiredDomain: z.string().nullable().optional(),
  requiredCapabilities: z.array(z.string()).optional(),
  tasksTemplate: z.array(z.unknown()).optional(),
  workflowTemplate: z.unknown().optional(),
});

const updateTemplateSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  description: z.string().max(500).optional(),
  titlePattern: z.string().min(1).max(200).optional(),
  descriptionPattern: z.string().max(5000).optional(),
  priority: z.enum(["low", "medium", "high", "critical"]).optional(),
  labels: z.array(z.string()).optional(),
  requiredDomain: z.string().nullable().optional(),
  requiredCapabilities: z.array(z.string()).optional(),
  tasksTemplate: z.array(z.unknown()).optional(),
  workflowTemplate: z.unknown().optional(),
});

function validateDefinition(input: unknown) {
  const result = templateDefinitionSchema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw unprocessableEntity(
      `Invalid template definition at ${issue.path.join(".") || "content"}: ${issue.message}`,
      "INVALID_TEMPLATE_DEFINITION",
    );
  }
  return result.data;
}

const applyTemplateSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(5000).optional(),
  priority: z.enum(["low", "medium", "high", "critical"]).optional(),
  labels: z.array(z.string()).optional(),
  variables: z.record(z.string(), z.string()).optional(),
  /** Client-supplied attempt identity. When present, a deliberate re-application
   *  with the same overrides but a different attemptKey creates a fresh publication
   *  instead of replaying the first. When absent, the derived fingerprint key is
   *  used (transport-retry safe). */
  attemptKey: z.string().min(1).max(100).optional(),
});

// ---------------------------------------------------------------------------
// Template application composes the aggregate publication kernel chain
// (`prepareTemplateAggregate` → reserve N attempts →
// `publishTemplateAggregateWithClient`).
// ---------------------------------------------------------------------------

/**
 * Computes the canonical request fingerprint for a route-initiated template
 * application. Covers the rendered payload identity (template + target mission
 * + the override shape) so a same-key retry with the SAME fingerprint REPLAYS;
 * a payload edit under the same key is deterministically rejected. EXCLUDES
 * provenance (actor / source) — those are stamped server-side.
 *
 * Mirrors `taskCreationPublication.computeRequestFingerprint` (stable stringify
 * + sorted keys + SHA-256 hash) so the reservation dedup contract is identical
 * across the route-level publications.
 */
function computeTemplateApplicationFingerprint(input: {
  templateId: string;
  missionId: string;
  overrides: z.infer<typeof applyTemplateSchema>;
}): string {
  const sortedOverrides = {
    title: input.overrides.title ?? "",
    description: input.overrides.description ?? "",
    priority: input.overrides.priority ?? "medium",
    labels: [...(input.overrides.labels ?? [])].toSorted(),
    variables: sortRecordKeys(input.overrides.variables ?? {}),
  };
  const payload = {
    templateId: input.templateId,
    missionId: input.missionId,
    overrides: sortedOverrides,
  };
  return "route_template:" + stableHash(stableStringify(payload));
}

/** Drizzle may wrap a driver error in its query error's cause. */
function isReceiptConflict(error: unknown): boolean {
  let current = error;
  while (current instanceof Error) {
    if (/UNIQUE constraint failed: mission_only_template_receipts\.identity/.test(current.message)) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

/** Deterministic JSON serializer — sorted object keys, stable array order. */
/** Recursively sorts a string-keyed record for deterministic fingerprinting. */
function sortRecordKeys(record: Record<string, string>): Record<string, string> {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(record).toSorted()) sorted[key] = record[key];
  return sorted;
}

async function loadAccessibleTemplate(request: FastifyRequest, id: string) {
  const template = templateRepo.getTemplateById(id);
  if (!template) throw notFound("Template not found");
  if (template.habitatId !== null) {
    await checkHabitatAccess(request, template.habitatId);
  }
  return template;
}

/**
 * Task template management — create, list, update, delete, and track usage.
 */
export async function templateRoutes(fastify: FastifyInstance): Promise<void> {
  applyDeclaredAuthPolicies(fastify);

  /** GET /habitats/:habitatId/templates - List templates for a board. Auth: agentOrHumanAuth. Returns { templates } */
  fastify.get<{ Params: { habitatId: string } }>(
    "/habitats/:habitatId/templates",
    { config: { authPolicy: "local_actor" } },
    async (request: FastifyRequest<{ Params: { habitatId: string } }>, _reply: FastifyReply) => {
      const { habitatId } = request.params;
      if (!getHabitatById(habitatId)) {
        return { templates: templateRepo.getGlobalTemplates() };
      }
      await checkHabitatAccess(request, habitatId);
      const templates = templateRepo.getTemplatesByHabitatId(habitatId);
      return { templates };
    },
  );

  /** POST /habitats/:habitatId/templates - Create a template. Auth: humanAuth. Returns { template } */
  fastify.post<{ Params: { habitatId: string }; Body: z.infer<typeof createTemplateSchema> }>(
    "/habitats/:habitatId/templates",
    { config: { authPolicy: "human" } },
    async (
      request: FastifyRequest<{
        Params: { habitatId: string };
        Body: z.infer<typeof createTemplateSchema>;
      }>,
      reply: FastifyReply,
    ) => {
      const parsed = createTemplateSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }

      const userId = request.user?.id ?? "anonymous";

      await checkHabitatAccess(request, request.params.habitatId);
      const definition = validateDefinition(parsed.data);
      const template = templateRepo.createTemplate({
        habitatId: request.params.habitatId,
        name: parsed.data.name,
        titlePattern: parsed.data.titlePattern,
        descriptionPattern: parsed.data.descriptionPattern,
        priority: parsed.data.priority,
        labels: parsed.data.labels,
        ...definition,
        createdBy: userId,
      });

      reply.code(201).send({ template });
    },
  );

  /** PATCH /templates/:id - Update a template. Auth: humanAuth. Returns { template } or 404 */
  fastify.patch<{ Params: { id: string }; Body: z.infer<typeof updateTemplateSchema> }>(
    "/templates/:id",
    { config: { authPolicy: "human" } },
    async (
      request: FastifyRequest<{
        Params: { id: string };
        Body: z.infer<typeof updateTemplateSchema>;
      }>,
      _reply: FastifyReply,
    ) => {
      const parsed = updateTemplateSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }

      const { id } = request.params;
      await loadAccessibleTemplate(request, id);

      const { tasksTemplate, workflowTemplate, ...fields } = parsed.data;
      if (tasksTemplate === undefined && workflowTemplate === undefined &&
          fields.requiredDomain === undefined && fields.requiredCapabilities === undefined) {
        const template = templateRepo.updateTemplate(id, fields);
        if (!template) throw notFound("Template not found");
        return { template };
      }

      // Reserve the writer before reading the other half of a partial definition.
      return getDb().transaction(() => {
        const existing = templateRepo.getTemplateById(id);
        if (!existing) throw notFound("Template not found");
        const definition = validateDefinition({ ...existing, ...parsed.data });
        const template = templateRepo.updateTemplate(id, {
          ...fields,
          tasksTemplate: tasksTemplate === undefined ? undefined : definition.tasksTemplate,
          workflowTemplate: workflowTemplate === undefined ? undefined : definition.workflowTemplate,
        });
        if (!template) throw notFound("Template not found");
        return { template };
      }, { behavior: "immediate" });
    },
  );

  /** DELETE /templates/:id - Delete a template. Auth: humanAuth + adminOnly. Returns 204 or 404/403 */
  fastify.delete<{ Params: { id: string } }>(
    "/templates/:id",
    { preHandler: [adminOnly], config: { authPolicy: "human" } },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      const template = await loadAccessibleTemplate(request, request.params.id);

      if (template.isDefault) {
        throw forbidden("Cannot delete default template");
      }

      const deleted = templateRepo.deleteTemplate(request.params.id);
      if (!deleted) {
        throw notFound("Template not found");
      }

      reply.code(204).send();
    },
  );

  /** POST /templates/:id/usage - Increment template usage count. Auth: agentOrHumanAuth. Returns { success: true } */
  fastify.post<{ Params: { id: string } }>(
    "/templates/:id/usage",
    { config: { authPolicy: "local_actor" } },
    async (request: FastifyRequest<{ Params: { id: string } }>, _reply: FastifyReply) => {
      await loadAccessibleTemplate(request, request.params.id);
      templateRepo.incrementUsageCount(request.params.id);
      return { success: true };
    },
  );

  /** POST /missions/:missionId/apply-template/:templateId - Apply template to create feature+tasks. Auth: humanAuth. Returns { feature, tasks } */
  fastify.post<{
    Params: { missionId: string; templateId: string };
    Body: z.infer<typeof applyTemplateSchema>;
  }>(
    "/missions/:missionId/apply-template/:templateId",
    { preHandler: [requireMissionAccess], config: { authPolicy: "human" } },
    async (
      request: FastifyRequest<{
        Params: { missionId: string; templateId: string };
        Body: z.infer<typeof applyTemplateSchema>;
      }>,
      reply: FastifyReply,
    ) => {
      const parsed = applyTemplateSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw badRequest("Validation failed", parsed.error.flatten());
      }

      const existingMission = missionRepo.getMissionById(request.params.missionId);
      if (!existingMission) {
        throw notFound("Mission not found");
      }

      const template = templateRepo.getTemplateById(request.params.templateId);
      if (!template) {
        throw notFound("Template not found");
      }

      if (template.habitatId !== null && template.habitatId !== existingMission.habitatId) {
        throw forbidden("Template does not belong to this habitat");
      }

      // The middleware guarantees `request.user?.id`; defensive fallback
      // mirrors the taskPublication route's guard (`routes/taskPublication.ts:163-166`).
      const actorId = request.user?.id;
      if (!actorId) {
        throw forbidden("Authentication required", "INSUFFICIENT_PERMISSIONS");
      }

      const db = getDb();

      // No Task means no envelope from which to reconstruct a committed result.
      // Keep this receipt separate from the Task lifecycle and only use it for
      // explicit keys. Equivalent URL spellings share the persisted context ID.
      const receiptIdentity = parsed.data.attemptKey
        ? stableHash(stableStringify({
            missionId: existingMission.id,
            templateId: request.params.templateId,
            requestFingerprint: computeTemplateApplicationFingerprint({
              templateId: request.params.templateId,
              missionId: existingMission.id,
              overrides: parsed.data,
            }),
            attemptKey: parsed.data.attemptKey,
          }))
        : null;
      const readMissionOnlyReceipt = async () => {
        if (!receiptIdentity) return null;
        const receipt = db.select().from(missionOnlyTemplateReceipts)
          .where(eq(missionOnlyTemplateReceipts.identity, receiptIdentity)).get();
        if (!receipt) return null;
        // Receipts store a persisted ID. A surviving route alias cannot replace
        // a deleted result or make the consumed key available again.
        const mission = missionRepo.getMissionByIdWithClient(db, receipt.missionId);
        if (!mission) throw notFound("Mission not found");
        await checkHabitatAccess(request, mission.habitatId);
        return {
          mission,
          tasks: [],
          workflow: receipt.workflowId
            ? (db.select().from(workflows).where(eq(workflows.id, receipt.workflowId)).get() ?? null)
            : null,
        };
      };
      const committedReceipt = await readMissionOnlyReceipt();
      if (committedReceipt) {
        reply.code(200).send(committedReceipt);
        return;
      }

      // Server-constructed provenance — untrusted body fields cannot assert
      // privileged identities. The `auditSource` enum is the ORIGIN CHANNEL
      // (REST API = `"rest_api"`); the human-vs-API surface lives in the
      // causal-root.type (`"human"` for human via rest_api — matches
      // `services/taskCreationPublication.ts:304-308`).
      const actor: AuditActorRef = { type: "human", id: actorId };
      const auditSource: AuditSource = "rest_api";
      const causalContext: CausalContext = {
        root: { type: "human", id: actorId },
      };

      // 1. PREPARE (PURE validation + canonicalization)
      const prepared = prepareTemplateAggregate(
        request.params.templateId,
        existingMission.habitatId,
        parsed.data,
        { actor, auditSource, causalContext },
      );

      if (prepared.outcome === "rejected_validation") {
        throw unprocessableEntity(
          "Template preparation rejected",
          "TEMPLATE_PREPARATION_REJECTED",
          { errors: prepared.errors },
        );
      }

      const aggregate = prepared.aggregate;
      const { missionId: rawMissionId, templateId } = request.params;
      const clientAttemptKey = parsed.data.attemptKey;
      const sourceScopeId = clientAttemptKey ? existingMission.id : rawMissionId;
      const fingerprintFor = (missionId: string) => computeTemplateApplicationFingerprint({
        templateId,
        missionId,
        overrides: parsed.data,
      });
      const requestFingerprint = fingerprintFor(sourceScopeId);
      const slotKey = (index: number, fingerprint: string, identity: "literal" | "resolved") => {
        const prefix = identity === "resolved" ? "resolved:" : "";
        const derivedKey = `${prefix}${templateId}-${index}-${fingerprint}`;
        return clientAttemptKey ? `${derivedKey}-${clientAttemptKey}` : derivedKey;
      };

      const readCommittedAttempts = (scopeId: string, identity: "literal" | "resolved") => {
        const fingerprint = fingerprintFor(scopeId);
        return aggregate.tasks.flatMap((_, i) => {
          const row = db.select({
            id: taskCreationAttempts.id,
            committedMissionId: taskCreationAttempts.committedMissionId,
          }).from(taskCreationAttempts)
            .where(and(
              eq(taskCreationAttempts.source, auditSource),
              eq(taskCreationAttempts.sourceScopeKind, "mission"),
              eq(taskCreationAttempts.sourceScopeId, scopeId),
              eq(taskCreationAttempts.attemptKey, slotKey(i, fingerprint, identity)),
              eq(taskCreationAttempts.requestFingerprint, fingerprint),
              identity === "literal" ? eq(taskCreationAttempts.habitatId, existingMission.habitatId) : undefined,
              isNotNull(taskCreationAttempts.committedMissionId),
            )).get();
          return row ? [row] : [];
        });
      };

      // Older applications used the literal URL spelling in both parts of
      // their identity. For a currently admitted bare alias, the prefixed
      // spelling always resolved exactly, so its old receipt belongs to
      // this context. A bare spelling could have previously selected a shadow.
      let replayAttempts: Array<{ id: string; committedMissionId: string | null }> = [];
      if (clientAttemptKey && aggregate.tasks.length > 0) {
        replayAttempts = readCommittedAttempts(rawMissionId, "literal");
        if (replayAttempts.length === 0 && rawMissionId !== sourceScopeId) {
          replayAttempts = readCommittedAttempts(sourceScopeId, "literal");
        }
        if (replayAttempts.length === 0 && rawMissionId.startsWith("mission-")) {
          const bareId = rawMissionId.slice("mission-".length);
          if (
            bareId &&
            readCommittedAttempts(bareId, "literal").length > 0 &&
            missionRepo.getMissionById(bareId)?.id === sourceScopeId
          ) {
            // The old bare receipt might have belonged to a deleted exact
            // Mission. A committed resolved reservation still wins, and an
            // unresolved request must stop before the first reservation write.
            replayAttempts = readCommittedAttempts(sourceScopeId, "resolved");
            if (replayAttempts.length === 0) {
              throw conflictWithCode(
                "TEMPLATE_APPLICATION_LEGACY_AMBIGUOUS",
                "An older application used the bare Mission URL, and its original Mission cannot be verified. Use the original admitted URL spelling to retry.",
              );
            }
          }
        }
      }

      // 2. RESERVE N attempts (one per prepared Task). The attemptKey is
      //    DERIVED from `(templateId, taskIndex, requestFingerprint)` so it
      //    is STABLE across retries of the SAME request — a response-loss
      //    retry hits the same reservation key and replays (no duplicate
      //    Mission/Task). A DIFFERENT overrides set produces a different
      //    fingerprint → a different key → a fresh publication (a legitimate
      //    distinct application). Mirrors the deterministic key derivation
      //    in the triage adapter (`triageMissionPublication.ts:780`) and
      //    the scheduled-occurrence path (which derives its attempt identity
      //    from the occurrence + schedule).
      const attemptIds: string[] = [];
      if (replayAttempts.length === 0) {
        for (let i = 0; i < aggregate.tasks.length; i++) {
          // Keep resolved identities distinct from historical literal keys,
          // even when the literal spelling equals the persisted context ID.
          const attemptKey = slotKey(i, requestFingerprint, clientAttemptKey ? "resolved" : "literal");
          const reservation = reserveAttemptWithClient(db, {
            source: auditSource,
            sourceScopeKind: "mission",
            sourceScopeId,
            attemptKey,
            requestFingerprint,
            publicationKind: "create",
            habitatId: existingMission.habitatId,
            actorType: "human",
            actorId,
            causalContext,
          });

          // With deterministic keys embedding the fingerprint, a
          // `rejected_fingerprint` is a hash-collision anomaly
          // (astronomically unlikely with SHA-256). Surface as an internal
          // error so the operator notices rather than masking it.
          if (reservation.outcome === "rejected_fingerprint") {
            throw new Error(
              `templates route: deterministic attempt reservation rejected on fingerprint (templateId="${request.params.templateId}", missionId="${request.params.missionId}", taskIndex=${i})`,
            );
          }

          const attempt = reservation.attempt;

          if (attempt.state === "pending") {
            // Fresh or pending-resume → collect for publication.
            attemptIds.push(attempt.id);
          } else {
            // Non-pending: the aggregate already committed under this key
            // set (response-loss retry). The kernel's per-Task checkpoint
            // protocol forbids re-publishing a non-pending attempt, so
            // collect the attemptId for envelope-based reconstruction
            // instead of re-publishing.
            replayAttempts.push({
              id: attempt.id,
              committedMissionId: attempt.committedMissionId,
            });
          }
        }
      }

      // 2a. REPLAY — the aggregate already committed (response-loss retry).
      //     Reconstruct the published result from the durable
      //     `task_creation_envelopes` rows (keyed by `attemptId`) — the
      //     same pattern as the blocker adapter's
      //     `readCommittedBlockerPublication`. Return 200 (the resource
      //     already existed). The kernel's replay/fingerprint mechanism
      //     ensures a same-key retry returns `replayed` (no duplicate
      //     Mission/Task).
      if (replayAttempts.length > 0) {
        const replayedTasks = replayAttempts
          .map(({ id }) => {
            const envelope = db
              .select()
              .from(taskCreationEnvelopes)
              .where(eq(taskCreationEnvelopes.attemptId, id))
              .get();
            if (!envelope) return undefined;
            return db.select().from(tasks).where(eq(tasks.id, envelope.taskId)).get();
          })
          .filter((t): t is typeof tasks.$inferSelect => t !== undefined);
        const committedMissionIds = new Set(
          replayAttempts
            .map((attempt) => attempt.committedMissionId)
            .filter((id): id is string => id !== null),
        );
        const taskMissionIds = new Set(replayedTasks.map((t) => t.missionId));
        if (
          committedMissionIds.size > 1 ||
          taskMissionIds.size > 1 ||
          (committedMissionIds.size === 1 &&
            taskMissionIds.size === 1 &&
            [...committedMissionIds][0] !== [...taskMissionIds][0])
        ) {
          request.log.error(
            {
              committedMissionIds: [...committedMissionIds],
              taskMissionIds: [...taskMissionIds],
            },
            "Template replay attempts reference inconsistent committed Missions",
          );
          throw internalError("Template replay attempts reference inconsistent committed Missions");
        }
        const candidateMissionId = replayedTasks[0]?.missionId ?? [...committedMissionIds][0] ?? null;
        const replayedMission = candidateMissionId
          ? missionRepo.getMissionByIdWithClient(db, candidateMissionId)
          : null;
        if (replayedMission && replayedMission.habitatId !== existingMission.habitatId) {
          throw notFound("Mission not found");
        }
        const replayMissionId = replayedMission?.id ?? null;
        const replayedWorkflow = replayMissionId
          ? (db
              .select()
              .from(workflows)
              .where(and(eq(workflows.missionId, replayMissionId), eq(workflows.status, "active")))
              .get() ?? null)
          : null;
        reply.code(200).send({
          mission: replayedMission,
          tasks: replayedTasks,
          workflow: replayedWorkflow,
        });
        return;
      }

      // 3. PUBLISH (atomic, inside the publisher's caller-owned tx)
      let outcome: ReturnType<typeof publishTemplateAggregateWithClient>;
      try {
        outcome = publishTemplateAggregateWithClient(db, {
          attemptIds,
          prepared: aggregate,
          ...(receiptIdentity && aggregate.tasks.length === 0 ? {
            participants: (tx, ctx) => {
              tx.insert(missionOnlyTemplateReceipts).values({
                identity: receiptIdentity,
                missionId: ctx.mission.id,
                workflowId: aggregate.workflow?.workflowId ?? null,
              }).run();
            },
          } : {}),
        });
      } catch (error) {
        // A competing publication may have committed the same identity after
        // our pre-check. Its unique receipt aborts this whole transaction.
        if (receiptIdentity && isReceiptConflict(error)) {
          const winner = await readMissionOnlyReceipt();
          if (winner) {
            reply.code(200).send(winner);
            return;
          }
        }
        throw error;
      }

      // 4. MAP the closed outcome to HTTP. Mirrors the legacy
      //    `{mission, tasks, workflow}` return shape (tasks flatten to Task
      //    rows via `CommittedPublication.task`).
      switch (outcome.outcome) {
        case "published":
          reply.code(201).send({
            mission: outcome.mission,
            tasks: outcome.tasks.map((p) => p.task),
            workflow: outcome.workflow,
          });
          return;
        case "vetoed":
          // Visible blocked outcome — NET-NEW for template-application (the
          // legacy path bypasses governance entirely; this gate removes the
          // exemption). Preserve the typed publication outcome instead of
          // collapsing it into the generic AppError envelope.
          reply.code(403).send({
            outcome: "vetoed",
            vetoes: outcome.vetoes,
          });
          return;
        case "guard_mismatch":
          throw conflict("Template application guard mismatch", {
            taskIndex: outcome.taskIndex,
            reasons: outcome.reasons,
          });
        case "governance_denied":
          throw forbidden("Template application denied by governance", "GOVERNANCE_DENIED", {
            taskIndex: outcome.taskIndex,
            kind: outcome.kind,
            reason: outcome.reason,
            ...(outcome.interceptorKey !== undefined
              ? { interceptorKey: outcome.interceptorKey }
              : {}),
          });
      }
    },
  );
}
