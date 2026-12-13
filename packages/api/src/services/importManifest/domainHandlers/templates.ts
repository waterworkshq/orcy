/**
 * templates domain handler — reusable Mission layouts.
 *
 * # Validation rules (accumulate, never first-error)
 *
 *   - Per-template shape: `sourceId`, `name`, `description`, `content`,
 *     `isDefault` are well-formed.
 *   - `isDefault` uniqueness within the manifest (at most ONE default —
 *     prior art: `repositories/template.ts:165` rejects deleting a default
 *     template; the handler enforces the dual at-import rule).
 *   - `content` is a plain object. Optional Task and Workflow definitions
 *     are validated together so gates and joins only refer to this template's Tasks.
 *
 * # Forbidden fields
 *
 * Per the C4 absorption table, no execution state is portable content. The
 * handler defensively re-verifies the absence of `usageCount`, `habitatId`,
 * `createdBy`, etc. (the legacy adapter M2 strips these; the handler is the
 * second-layer guard).
 *
 * # prepare
 *
 * Allocates one prospective server ID per template into the idMap.
 *
 * # resolveReferences
 *
 * Workflow Task references are local keys. The normal template application
 * resolves them to the IDs of the Tasks it creates.
 */
import type { DomainEnvelope, TemplateContentPortable } from "../types.js";
import type {
  AppliedDomain,
  ApplyContext,
  DomainError,
  DomainHandler,
  DomainValidationResult,
  IdentityMap,
  ManifestContext,
  ReferenceResolution,
} from "../domainHandler.js";
import {
  allocateServerId,
  domainError,
  lookupRestoreServerId,
  resolutionOk,
  validationErr,
  validationOk,
} from "../domainHandler.js";
import { missionTemplates } from "../../../db/schema/habitat.js";
import type { TaskPublicationDbClient } from "../../../repositories/taskPublication.js";
import { templateDefinitionSchema } from "../templateDefinitionSchema.js";

// ---------------------------------------------------------------------------
// Validated + prepared shapes
// ---------------------------------------------------------------------------

const FORBIDDEN_TEMPLATE_FIELDS = [
  "usageCount",
  "habitatId",
  "createdBy",
  "createdAt",
  "updatedAt",
  "id",
] as const;

export interface ValidatedTemplate {
  sourceId: string;
  name: string;
  description: string;
  content: Record<string, unknown> &
    Pick<TemplateContentPortable, "tasksTemplate" | "workflowTemplate">;
  isDefault: boolean;
}

export interface ValidatedTemplates {
  templates: ValidatedTemplate[];
}

export interface PreparedTemplate {
  sourceId: string;
  /** The prospective server-side template id (allocated in prepare). */
  templateServerId: string;
  name: string;
  description: string;
  content: ValidatedTemplate["content"];
  isDefault: boolean;
}

export interface PreparedTemplates {
  templates: PreparedTemplate[];
}

// ---------------------------------------------------------------------------
// Validate
// ---------------------------------------------------------------------------

export function validateTemplates(
  envelope: DomainEnvelope<unknown>,
  _ctx: ManifestContext,
  _idMap: IdentityMap,
): DomainValidationResult<ValidatedTemplates> {
  const errors: DomainError[] = [];
  const raw = envelope.data;

  if (!Array.isArray(raw)) {
    return validationErr([
      domainError(
        "templates",
        "invalid_envelope_data",
        "templates envelope data must be an array",
        { actual: typeof raw },
      ),
    ]);
  }

  const validated: ValidatedTemplate[] = [];
  let defaultCount = 0;

  raw.forEach((entry, i) => {
    const fieldPathBase: readonly (string | number)[] = ["templates", i];
    const errs: DomainError[] = [];

    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(
        domainError(
          "templates",
          "invalid_template_shape",
          `templates[${i}] must be a plain object`,
          {
            actual: entry === null ? "null" : Array.isArray(entry) ? "array" : typeof entry,
            fieldPath: fieldPathBase,
          },
        ),
      );
      return;
    }

    const e = entry as Record<string, unknown>;

    if (typeof e.sourceId !== "string" || e.sourceId.length === 0) {
      errs.push(
        domainError(
          "templates",
          "invalid_source_id",
          `templates[${i}].sourceId must be a non-empty string`,
          { actual: typeof e.sourceId, fieldPath: [...fieldPathBase, "sourceId"] },
        ),
      );
    }

    if (typeof e.name !== "string" || e.name.length === 0) {
      errs.push(
        domainError(
          "templates",
          "invalid_name",
          `templates[${i}].name must be a non-empty string`,
          {
            actual: typeof e.name,
            fieldPath: [...fieldPathBase, "name"],
          },
        ),
      );
    }

    if (typeof e.description !== "string") {
      errs.push(
        domainError(
          "templates",
          "invalid_description",
          `templates[${i}].description must be a string`,
          { actual: typeof e.description, fieldPath: [...fieldPathBase, "description"] },
        ),
      );
    }

    const content = e.content;
    const definition =
      content !== null && typeof content === "object" && !Array.isArray(content)
        ? templateDefinitionSchema.safeParse(content)
        : null;
    if (!definition) {
      errs.push(
        domainError(
          "templates",
          "invalid_content",
          `templates[${i}].content must be a plain JSON object`,
          {
            actual: content === null ? "null" : Array.isArray(content) ? "array" : typeof content,
            fieldPath: [...fieldPathBase, "content"],
          },
        ),
      );
    } else if (!definition.success) {
      for (const issue of definition.error.issues) {
        const issuePath = issue.path.map((key) => typeof key === "symbol" ? String(key) : key);
        errs.push(
          domainError("templates", "invalid_template_definition", issue.message, {
            fieldPath: [...fieldPathBase, "content", ...issuePath],
          }),
        );
      }
    }

    if (typeof e.isDefault !== "boolean") {
      errs.push(
        domainError(
          "templates",
          "invalid_is_default",
          `templates[${i}].isDefault must be a boolean`,
          { actual: typeof e.isDefault, fieldPath: [...fieldPathBase, "isDefault"] },
        ),
      );
    }

    // Forbidden-field absence (C4 defensive re-verification)
    for (const forbidden of FORBIDDEN_TEMPLATE_FIELDS) {
      if (e[forbidden] !== undefined) {
        errs.push(
          domainError(
            "templates",
            "forbidden_field_present",
            `forbidden field '${forbidden}' must not appear on template (C4 absorption: the adapter should have stripped it)`,
            { fieldPath: [...fieldPathBase, forbidden] },
          ),
        );
      }
    }

    if (errs.length > 0 || !definition?.success) {
      errors.push(...errs);
      return;
    }

    if (e.isDefault === true) defaultCount++;

    validated.push({
      sourceId: e.sourceId as string,
      name: e.name as string,
      description: e.description as string,
      content: { ...(content as Record<string, unknown>), ...definition.data },
      isDefault: e.isDefault as boolean,
    });
  });

  // isDefault uniqueness: at most one default template per manifest.
  if (defaultCount > 1) {
    errors.push(
      domainError(
        "templates",
        "multiple_default_templates",
        `at most one template may carry isDefault:true; found ${defaultCount}`,
        { actual: defaultCount, expected: "0 or 1" },
      ),
    );
  }

  if (errors.length > 0) return validationErr(errors);
  return validationOk({ templates: validated });
}

// ---------------------------------------------------------------------------
// Prepare (PURE — no DB writes)
// ---------------------------------------------------------------------------

export function prepareTemplates(
  validated: ValidatedTemplates,
  ctx: ManifestContext,
  idMap: IdentityMap,
): PreparedTemplates {
  const templates: PreparedTemplate[] = validated.templates.map((t) => {
    // F5: restore preserves the existing template's serverId.
    const restoreServerId = lookupRestoreServerId(ctx, t.sourceId);
    const templateServerId = allocateServerId(idMap, t.sourceId, restoreServerId);
    return {
      sourceId: t.sourceId,
      templateServerId,
      name: t.name,
      description: t.description,
      content: t.content,
      isDefault: t.isDefault,
    };
  });
  return { templates };
}

// ---------------------------------------------------------------------------
// Resolve references (PURE — template content is template-scoped; no-op)
// ---------------------------------------------------------------------------

/**
 * Resolves template references. Template content is template-SCOPED — the
 * internal columns/missions are anonymous (no cross-domain sourceIds to
 * rewrite). The phase is a structural no-op for interface uniformity.
 */
export function resolveTemplatesReferences(
  prepared: PreparedTemplates,
  _ctx: ManifestContext,
  _idMap: IdentityMap,
): ReferenceResolution<PreparedTemplates> {
  return resolutionOk(prepared);
}

// ---------------------------------------------------------------------------
// Apply (T10B M1 — caller-owned tx; `mode:"new"` INSERT path with best-effort
// v3 → v0.31-schema mapping)
// ---------------------------------------------------------------------------

/**
 * Inserts template rows for new imports and the insert phase of replacements. Each prepared
 * {@link PreparedTemplate} becomes one INSERT into `mission_templates` on
 * the caller-owned tx client.
 *
 * The historical layout mapping uses the template name as `titlePattern`
 * and description as `descriptionPattern`. Task and Workflow definitions are
 * stored as authored configuration and instantiated only on template application.
 *
 * # Caller-owned tx (load-bearing)
 *
 * Receives a {@link TaskPublicationDbClient} from the orchestrator.
 * NEVER calls `getDb()`. A throw at any handler aborts the orchestrator's
 * tx; the whole aggregate rolls back.
 */
export function applyTemplates(
  tx: TaskPublicationDbClient,
  prepared: PreparedTemplates,
  ctx: ApplyContext,
): AppliedDomain {
  if (ctx.mode === "replacement") {
    throw new Error(
      "templates.apply: mode:'replacement' in-place logic is M2's scope; M1 ships the mode:'new' INSERT path only",
    );
  }

  const now = new Date().toISOString();
  const committedServerIds: string[] = [];
  for (const t of prepared.templates) {
    const labels = Array.isArray(t.content?.["labels"])
      ? (t.content["labels"] as unknown[]).filter((l): l is string => typeof l === "string")
      : [];

    tx.insert(missionTemplates)
      .values({
        id: t.templateServerId,
        habitatId: ctx.targetHabitatId,
        name: t.name,
        titlePattern: t.name,
        descriptionPattern: t.description,
        labels,
        requiredDomain: (t.content?.["requiredDomain"] as string | null | undefined) ?? null,
        requiredCapabilities: Array.isArray(t.content?.["requiredCapabilities"])
          ? (t.content!["requiredCapabilities"] as unknown[]).filter(
              (c): c is string => typeof c === "string",
            )
          : [],
        tasksTemplate: t.content.tasksTemplate ?? [],
        workflowTemplate: t.content.workflowTemplate ?? null,
        isDefault: t.isDefault,
        createdBy: "import",
        createdAt: now,
      })
      .run();
    committedServerIds.push(t.templateServerId);
  }

  return {
    domain: "templates",
    mode: "new",
    committedServerIds,
    inserted: committedServerIds.length,
  };
}

// ---------------------------------------------------------------------------
// The handler object
// ---------------------------------------------------------------------------

export const templatesHandler: DomainHandler<ValidatedTemplates, PreparedTemplates> = {
  domainName: "templates",
  validate: validateTemplates,
  prepare: prepareTemplates,
  resolveReferences: resolveTemplatesReferences,
  apply: applyTemplates,
};
