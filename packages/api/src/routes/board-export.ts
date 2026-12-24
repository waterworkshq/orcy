import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import * as habitatService from "../services/habitatService.js";
import { exportHabitatManifest } from "../services/habitatManifestExporter.js";
import { exportQuerySchema, importHabitatSchema } from "../models/schemas.js";
import { requireHabitatAccess } from "../middleware/team.js";
import * as anomalyService from "../services/anomalyService.js";
import { redactSensitiveHeaders } from "../config/integrationSecurity.js";
import { notFound, badRequest, conflictWithCode, forbidden, unprocessableEntity } from "../errors.js";
import { getDb } from "../db/index.js";
import { getHabitatById } from "../repositories/habitat.js";
import type { ImportAttemptRow } from "../repositories/importAttempts.js";
import { humanCanAccessHabitat } from "../repositories/teamMember.js";
import {
  adaptImportInput,
  prepareImport,
  runPreflightPipeline,
  LegacyImportAttemptConflictError,
  V3ImportAttemptConflictError,
  type PrepareImportInput,
  type PrepareImportOutcome,
  type PreparedImport,
} from "../services/importManifest/preflightImport.js";
import { AmbiguousLegacyTitleError, InvalidLegacyColumnPolicyError } from "../services/importManifest/legacyAdapter.js";
import { publishImportAggregateWithClient } from "../services/importManifest/importPublication.js";
import {
  ambiguousLegacyTitleErrorToAppError,
  prepareImportOutcomeToHttpResponse,
  publishImportOutcomeToHttpResponse,
} from "./helpers/importPublicationHttp.js";
import type { AuditActorRef } from "@orcy/shared";
import { applyDeclaredAuthPolicies } from "../authPolicy.js";
import { BOARD_REQUEST_COLLECTION_CAP } from "../middleware/requestCollectionCap.js";

const habitatIdParamsSchema = z.object({ habitatId: z.string() });
const V3_EXPORT_SECTIONS = new Set(["columns", "missions", "comments", "templates", "webhooks"]);

// Permissive body schema for the two import routes. Accepts BOTH:
//   - v1/v2 inputs via the legacy `importHabitatSchema` (which carries the
//     silent `z.preprocess` v1→v2 normalization),
//   - ANY other input shape (v3 manifests, version:4, etc.) via `z.any()`.
// Strict validation and version dispatch run inside `handleManifestImportRequest`.
const importRouteBodySchema = z.union([importHabitatSchema, z.any()]);

export async function habitatExportRoutes(fastify: FastifyInstance): Promise<void> {
  applyDeclaredAuthPolicies(fastify);

  /** GET /habitats/:habitatId/export - Export board data. Auth: humanAuth. Returns filtered board export */
  fastify.withTypeProvider<ZodTypeProvider>().get(
    "/habitats/:habitatId/export",
    {
      schema: { params: habitatIdParamsSchema, querystring: exportQuerySchema },
      config: { authPolicy: "human" },
    },
    async (request, _reply) => {
      const include = request.query.include.split(",");
      if (request.query.format === "v3") {
        const selected = new Set(include.filter((section) => section.length > 0));
        const unknown = [...selected].filter((section) => !V3_EXPORT_SECTIONS.has(section));
        if (unknown.length > 0) {
          throw badRequest(
            `Unknown v3 export include section(s): ${unknown.join(", ")}. Supported sections: columns, missions, comments, templates, webhooks.`,
          );
        }
        if (selected.has("comments") && !selected.has("missions")) {
          throw badRequest(
            "v3 export include=comments requires include=missions because comments cannot outlive replaced Missions or resolve without them",
          );
        }
        if (selected.has("missions") && !selected.has("columns")) {
          throw badRequest(
            "v3 export include=missions requires include=columns because Mission columnName resolution uses the artifact's columns domain",
          );
        }
        if (selected.has("columns") && !selected.has("missions")) {
          throw badRequest(
            "v3 export include=columns requires include=missions because replacing Columns cannot coexist with preserved Missions",
          );
        }
        await requireHabitatAccess(request, _reply);
        const manifest = exportHabitatManifest(request.params.habitatId, {
          mode: "replacement",
          include,
        });
        if (!manifest) {
          throw notFound("Habitat not found");
        }
        return manifest;
      }
      await requireHabitatAccess(request, _reply);
      const result = habitatService.exportHabitat(request.params.habitatId, include);
      if (!result) {
        throw notFound("Habitat not found");
      }

      const { name, description, columns, missions, comments, templates, webhooks } = result.habitat;
      return {
        version: result.version,
        exportedAt: result.exportedAt,
        habitat: {
          name,
          description,
          columns,
          missions,
          comments,
          templates,
          webhooks: webhooks.map(({ headers, ...rest }) => ({
            ...rest,
            url: "[REDACTED]",
            headers: redactSensitiveHeaders(headers),
          })),
        },
      };
    },
  );

  /** POST /boards/import - Import a new board. Auth: humanAuth. Returns { outcome, importAttempt, habitatId, importedCounts } */
  fastify
    .withTypeProvider<ZodTypeProvider>()
    .post(
      "/habitats/import",
      {
        schema: { body: importRouteBodySchema },
        // A whole exported board: a payload that outgrows the default
        // request collection cap.
        config: { authPolicy: "human", requestCollectionCap: BOARD_REQUEST_COLLECTION_CAP },
      },
      async (request, reply) => {
        await handleManifestImportRequest(request, reply, {
          targetHabitatId: null,
          routeDeclaredMode: "new",
        });
      },
    );

  /** POST /habitats/:habitatId/import - Import into existing board. Auth: humanAuth + requireHabitatAccess. Returns { outcome, importAttempt, habitatId, importedCounts } */
  fastify.withTypeProvider<ZodTypeProvider>().post(
    "/habitats/:habitatId/import",
    {
      schema: { params: habitatIdParamsSchema, body: importRouteBodySchema },
      preHandler: [requireHabitatAccess],
      config: { authPolicy: "human", requestCollectionCap: BOARD_REQUEST_COLLECTION_CAP },
    },
    async (request, reply) => {
      const habitatResult = habitatService.getHabitat(request.params.habitatId);
      if (!habitatResult) {
        throw notFound("Habitat not found");
      }

      await handleManifestImportRequest(request, reply, {
        targetHabitatId: request.params.habitatId,
        routeDeclaredMode: "replacement",
      });
    },
  );

  /** GET /habitats/:habitatId/anomalies - Detect and return current anomalies for a board. Auth: agentOrHumanAuth + board access. Returns { anomalies } */
  fastify.withTypeProvider<ZodTypeProvider>().get(
    "/habitats/:habitatId/anomalies",
    {
      schema: { params: habitatIdParamsSchema },
      preHandler: [requireHabitatAccess], config: { authPolicy: "local_actor" },
    },
    async (request, _reply) => {
      const result = habitatService.getHabitat(request.params.habitatId);
      if (!result) {
        throw notFound("Habitat not found");
      }
      const anomalies = anomalyService.detectAnomalies(request.params.habitatId);
      return { anomalies };
    },
  );
}

// ---------------------------------------------------------------------------
// Manifest-v3 import dispatch through the publication kernel.
//
// Invoked from both `/habitats/import` (mode:"new") and
// `/habitats/:habitatId/import` (mode:"replacement") when the cutover flag
// is ON. Composes `prepareImport` + `publishImportAggregateWithClient` and
// maps the closed outcome unions to HTTP via the shared helper at
// `routes/helpers/importPublicationHttp.ts`. Mirrors the precedent at
// `routes/taskClonePublication.ts` (the dispatch + actor-derivation pattern)
// + `routes/helpers/taskPublicationHttp.ts` (the mapper discipline).
//
// v1/v2 inputs are routed through `prepareImport` directly — its step 2-3
// (`detectAndAdaptInput`) runs the legacy adapter internally. The route
// does NOT call `adaptUnknown` separately. This is a divergence from the
// T10C grounding's pseudocode (which over-decomposed the dispatch into
// separate v3Pipeline / v3PipelineViaLegacyAdapter paths); the kernel's
// actual interface is `rawManifest: unknown` + internal version detection.
// ---------------------------------------------------------------------------

/**
 * Derives the {@link AuditActorRef} from the authenticated request's auth
 * context. `humanAuth` (the only preHandler on the import routes) sets
 * `request.user`; `request.agent` is set by `agentAuth` / `agentOrHumanAuth`
 * (not used here, but handled defensively per the clone-publication
 * precedent at `routes/taskClonePublication.ts:225-230`).
 */
function deriveImportActor(request: FastifyRequest): AuditActorRef {
  if (request.agent) {
    return { type: "agent", id: request.agent.id };
  }
  if (request.user) {
    return { type: "human", id: request.user.id };
  }
  // humanAuth always sets request.user — defensive fallback.
  throw badRequest("Authenticated actor not found on request");
}

function requireV3ReceiptAccess(actor: AuditActorRef, attempt: ImportAttemptRow): void {
  if (actor.type !== "human" || !actor.id || attempt.actorType !== actor.type || attempt.actorId !== actor.id) {
    throw conflictWithCode("V3_IMPORT_ATTEMPT_CONFLICT", new V3ImportAttemptConflictError().message);
  }

  // Only an unpublished new import can legitimately lack a Habitat.
  const habitatId = attempt.mode === "replacement" ? attempt.habitatId : attempt.createdHabitatId;
  if (habitatId === null && attempt.mode === "new" && attempt.state !== "published") return;
  if (habitatId && humanCanAccessHabitat(habitatId, actor.id)) return;
  if (!habitatId || !getHabitatById(habitatId)) throw notFound("Habitat not found");
  throw forbidden("You do not have access to this habitat", "BOARD_ACCESS_DENIED");
}

/**
 * The shared dispatch body for both import routes (flag ON path). Resolves
 * the manifest version + the route's declared mode + the target habitat,
 * constructs the `PrepareImportInput`, runs the kernel, and maps the
 * outcome to HTTP.
 *
 * `targetHabitatId` is `null` for `mode:"new"` (the new-habitat route);
 * the live habitat id for `mode:"replacement"` (the replacement route).
 *
 * `routeDeclaredMode` is the mode the route's URL declares (`/habitats/
 * import` → "new"; `/habitats/:habitatId/import` → "replacement"). For v3
 * inputs the manifest's declared mode is authoritative — the route rejects
 * a mismatch with 400. For v1/v2 inputs (which have no mode field) the
 * route's declared mode overrides the adapter's default.
 */
async function handleManifestImportRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  options: {
    targetHabitatId: string | null;
    routeDeclaredMode: "new" | "replacement";
  },
): Promise<void> {
  const { targetHabitatId, routeDeclaredMode } = options;

  // Version dispatch. v3 + v1 + v2 all flow through `prepareImport` (which
  // detects + adapts internally); anything else is a 400.
  const body = request.body as { version?: unknown; mode?: unknown } | null;
  const version = body?.version;
  if (version !== 1 && version !== 2 && version !== 3) {
    throw badRequest(
      `Unsupported export version: ${JSON.stringify(version)}. Only versions 1, 2, and 3 are supported.`,
    );
  }

  // Mode reconciliation. For v3, the manifest's declared mode is
  // authoritative — reject a mismatch. For v1/v2 (no mode field), the
  // route supplies the override so `prepareImport`'s `input.mode ??`
  // resolution picks up the route's intent.
  let modeOverride: "new" | "replacement" | undefined;
  if (version === 3) {
    const manifestMode = body?.mode;
    if (manifestMode !== routeDeclaredMode) {
      throw badRequest(
        `Manifest mode ${JSON.stringify(manifestMode)} does not match the route's declared mode ${JSON.stringify(routeDeclaredMode)}. Use the ${routeDeclaredMode === "new" ? "/habitats/import" : "/habitats/:habitatId/import"} route for ${routeDeclaredMode} imports.`,
      );
    }
    // Manifest is authoritative — no override.
    modeOverride = undefined;
  } else {
    // v1/v2 legacy input — adapter defaults mode to "new"; the route
    // overrides to the path's declared mode so replacement imports reach
    // the replacement pipeline.
    modeOverride = routeDeclaredMode;
  }

  // Authority construction — server-derived from the authenticated caller
  // (untrusted body fields cannot assert privileged identities). The
  // `auditSource` enum is the ORIGIN CHANNEL — REST routes always carry
  // `"rest_api"` (the UI/API distinction surfaces in `actorType`, not the
  // auditSource enum — mirrors the clone-publication precedent).
  const actor = deriveImportActor(request);
  const auditSource = "rest_api" as const;

  // Kernel composition: prepare (PURE 6-step pipeline) → publish (atomic
  // BEGIN IMMEDIATE tx). The route forwards the outcomes to HTTP verbatim.
  // Pre-reservation legacy title ambiguity is mapped to a bounded 400 error.
  const prepareInput: PrepareImportInput = {
    rawManifest: request.body,
    habitatId: targetHabitatId,
    mode: modeOverride,
    actor,
    auditSource,
  };
  let prepareResult: PrepareImportOutcome;
  try {
    prepareResult = prepareImport(prepareInput);
  } catch (err) {
    if (err instanceof InvalidLegacyColumnPolicyError) {
      throw unprocessableEntity(err.message, "INVALID_LEGACY_COLUMN_POLICY");
    }
    if (err instanceof AmbiguousLegacyTitleError) {
      throw ambiguousLegacyTitleErrorToAppError(err);
    }
    if (err instanceof LegacyImportAttemptConflictError) {
      throw conflictWithCode(
        "LEGACY_IMPORT_ATTEMPT_CONFLICT",
        "Legacy import attempt identity cannot be established safely; no import was performed.",
        { reason: err.reason },
      );
    }
    if (err instanceof V3ImportAttemptConflictError) {
      throw conflictWithCode("V3_IMPORT_ATTEMPT_CONFLICT", err.message);
    }
    throw err;
  }

  if (prepareResult.outcome === "already_exists") {
    const { attempt } = prepareResult;
    // Native v3 routes check current access before receipt reuse. A legacy
    // retry needs no separate check: preparation answers only for the stored
    // reservation's own actor, mode, target and manifest digest, and the
    // replacement route already checked access to that target.
    if (version === 3) requireV3ReceiptAccess(actor, attempt);
    if (
      attempt.state === "publishing" &&
      attempt.attemptId !== null &&
      attempt.leaseExpiresAt !== null &&
      attempt.leaseExpiresAt < new Date().toISOString()
    ) {
      // Preparation checked the stored evidence against this request. The
      // kernel addresses the reservation by `prepared.manifest.manifestId`, so
      // a legacy retry is adapted again, exactly as preparation adapted it,
      // under the reserved id.
      const adapted = adaptImportInput(prepareInput);
      const manifest =
        version === 3 ? adapted.manifest : { ...adapted.manifest, manifestId: attempt.id };
      const pipelineResult = runPreflightPipeline(
        manifest,
        attempt.habitatId || null,
        attempt.mode,
        actor,
        auditSource,
        attempt.attemptId,
        adapted.warnings,
        adapted.wasLegacyInput,
      );

      if (pipelineResult.outcome === "prepared") {
        const prepared: PreparedImport = {
          manifest: pipelineResult.manifest,
          manifestDigest: attempt.manifestDigest,
          identityMap: pipelineResult.identityMap,
          preparedDomains: pipelineResult.preparedDomains,
          nativeCommentParents: !adapted.wasLegacyInput,
          guard: pipelineResult.guard,
          governanceDecisions: pipelineResult.governanceDecisions,
          authority: {
            caller: actor,
            auditSource,
            governingPolicy: attempt.mode === "new" ? "installation" : "persisted_habitat",
          },
          prefilledAttemptId: attempt.attemptId,
          existingHabitatSnapshot: pipelineResult.existingHabitatSnapshot,
        };
        prepareResult = { outcome: "prepared", prepared };
      } else if (pipelineResult.outcome === "rejected") {
        // No lease is held here (the publication kernel claims it), so the
        // reservation is left as it is: answered with the refusal, a later
        // retry can still complete it once preflight passes again.
        prepareResult = {
          outcome: "rejected_preflight",
          errors: pipelineResult.errors.map((err) => ({
            field: err.fieldPath && err.fieldPath.length > 0 ? err.fieldPath.join(".") : err.domain,
            code: err.kind,
            message: err.message,
          })),
          importAttemptId: attempt.id,
        };
      }
    }
  }

  if (prepareResult.outcome === "prepared") {
    const publishResult = publishImportAggregateWithClient(getDb(), {
      prepared: prepareResult.prepared,
    });
    // Access can change between admission and publication. Check the final
    // receipt even when this request committed the import.
    if (version === 3 && "importAttempt" in publishResult) {
      requireV3ReceiptAccess(actor, publishResult.importAttempt);
    }
    const { statusCode, body: publishBody } = publishImportOutcomeToHttpResponse(publishResult);
    reply.code(statusCode).send(publishBody);
    return;
  }

  const { statusCode, body: prepareBody } = prepareImportOutcomeToHttpResponse(prepareResult);
  reply.code(statusCode).send(prepareBody);
}
