/**
 * comments domain handler — portable Task and Mission comments.
 *
 * # Validation rules (accumulate, never first-error)
 *
 *   - Per-comment shape: `sourceId`, `taskSourceId`, `content`, `author`,
 *     `authorType`, `authoredAt` are well-formed.
 *   - `taskSourceId` is a non-empty string (the reference SHAPE; resolution
 *     against the tasks domain happens in resolveReferences via the idMap).
 *   - `parentCommentSourceId`, when present, is a non-empty string (same —
 *     resolution within the comments domain happens in resolveReferences).
 *   - `author.resolvedActorId` is `string | null`.
 *   - `author.importedAttribution` is a non-empty string.
 *   - `authorType` ∈ {human, agent, remote_human, remote_orcy}.
 *
 * # prepare
 *
 * Allocates one prospective server ID per comment into the idMap.
 *
 * # resolveReferences
 *
 * Rewrites each comment's `taskSourceId` → the task's server ID (from the
 * idMap, populated by the tasks handler's prepare) and `parentCommentSourceId`
 * → the parent comment's server ID (from the idMap, populated by THIS
 * handler's prepare). Explicit native parentRef values resolve to their exact
 * Task or Mission. Without parentRef, legacy comments retain the historical
 * cross-domain task-to-Mission projection. Accumulates unresolved-reference errors.
 *
 * @see packages/api/src/services/importManifest/types.ts for CommentPortable.
 */
import type { CommentParentRef, CommentPortable, DomainEnvelope } from "../types.js";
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
  resolutionErr,
  resolutionOk,
  validationErr,
  validationOk,
} from "../domainHandler.js";
import { missionComments } from "../../../db/schema/habitat.js";
import { taskComments } from "../../../db/schema/task.js";
import type { TaskPublicationDbClient } from "../../../repositories/taskPublication.js";

// ---------------------------------------------------------------------------
// Validated + prepared shapes
// ---------------------------------------------------------------------------

const AUTHOR_TYPES = new Set(["human", "agent", "remote_human", "remote_orcy"]);

export interface ValidatedComment {
  sourceId: string;
  taskSourceId: string;
  parentRef?: CommentParentRef;
  parentCommentSourceId: string | null;
  content: string;
  author: { resolvedActorId: string | null; importedAttribution: string };
  authorType: CommentPortable["authorType"];
  authoredAt: string;
}

export interface ValidatedComments {
  comments: ValidatedComment[];
}

export interface PreparedComment {
  sourceId: string;
  /** The prospective server-side comment id (allocated in prepare). */
  commentServerId: string;
  /** The source Task's sourceId (rewritten to a server id in resolveReferences). */
  taskSourceId: string;
  /** Native v3's explicit parent. Absent preserves the legacy Mission projection. */
  parentRef?: CommentParentRef;
  /** The resolved Task server id (null until resolveReferences runs). */
  taskServerId: string | null;
  /** The source parent-comment's sourceId (rewritten in resolveReferences). */
  parentCommentSourceId: string | null;
  /** The resolved parent-comment server id (null when parentCommentSourceId is null
   *  OR before resolveReferences runs). */
  parentCommentServerId: string | null;
  /** The resolved Mission server id (cross-domain lookup via
   *  `crossDomainState.tasksEnvelope` — the v3 `missionComments` table is
   *  mission-scoped, but `CommentPortable.taskSourceId` is task-scoped; the
   *  resolution bridges the two). Null until resolveReferences runs. */
  missionServerId: string | null;
  content: string;
  author: { resolvedActorId: string | null; importedAttribution: string };
  authorType: CommentPortable["authorType"];
  authoredAt: string;
}

export interface PreparedComments {
  comments: PreparedComment[];
}

// ---------------------------------------------------------------------------
// Validate
// ---------------------------------------------------------------------------

export function validateComments(
  envelope: DomainEnvelope<unknown>,
  _ctx: ManifestContext,
  _idMap: IdentityMap,
): DomainValidationResult<ValidatedComments> {
  const errors: DomainError[] = [];
  const raw = envelope.data;

  if (!Array.isArray(raw)) {
    return validationErr([
      domainError("comments", "invalid_envelope_data", "comments envelope data must be an array", {
        actual: typeof raw,
      }),
    ]);
  }

  const validated: ValidatedComment[] = [];

  raw.forEach((entry, i) => {
    const fieldPathBase: readonly (string | number)[] = ["comments", i];
    const errs: DomainError[] = [];

    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(
        domainError("comments", "invalid_comment_shape", `comments[${i}] must be a plain object`, {
          actual: entry === null ? "null" : Array.isArray(entry) ? "array" : typeof entry,
          fieldPath: fieldPathBase,
        }),
      );
      return;
    }

    const e = entry as Record<string, unknown>;

    if (typeof e.sourceId !== "string" || e.sourceId.length === 0) {
      errs.push(
        domainError(
          "comments",
          "invalid_source_id",
          `comments[${i}].sourceId must be a non-empty string`,
          { actual: typeof e.sourceId, fieldPath: [...fieldPathBase, "sourceId"] },
        ),
      );
    }

    let parentRef: CommentParentRef | undefined;
    if (e.parentRef !== undefined) {
      const candidate = e.parentRef;
      if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) {
        errs.push(
          domainError("comments", "invalid_parent_ref", `comments[${i}].parentRef must be a plain object`, {
            fieldPath: [...fieldPathBase, "parentRef"],
          }),
        );
      } else {
        const ref = candidate as Record<string, unknown>;
        if ((ref.kind !== "task" && ref.kind !== "mission") || typeof ref.sourceId !== "string" || ref.sourceId.length === 0) {
          errs.push(
            domainError(
              "comments",
              "invalid_parent_ref",
              `comments[${i}].parentRef requires kind task|mission and a non-empty sourceId`,
              { fieldPath: [...fieldPathBase, "parentRef"] },
            ),
          );
        } else {
          parentRef = { kind: ref.kind, sourceId: ref.sourceId };
        }
      }
    }

    if (parentRef?.kind !== "mission" && (typeof e.taskSourceId !== "string" || e.taskSourceId.length === 0)) {
      errs.push(
        domainError(
          "comments",
          "invalid_task_source_id",
          `comments[${i}].taskSourceId must be a non-empty string`,
          { actual: typeof e.taskSourceId, fieldPath: [...fieldPathBase, "taskSourceId"] },
        ),
      );
    }

    if (
      e.parentCommentSourceId !== null &&
      (typeof e.parentCommentSourceId !== "string" ||
        (e.parentCommentSourceId as string).length === 0)
    ) {
      errs.push(
        domainError(
          "comments",
          "invalid_parent_comment_source_id",
          `comments[${i}].parentCommentSourceId must be a non-empty string or null`,
          {
            actual: typeof e.parentCommentSourceId,
            fieldPath: [...fieldPathBase, "parentCommentSourceId"],
          },
        ),
      );
    }

    if (typeof e.content !== "string") {
      errs.push(
        domainError("comments", "invalid_content", `comments[${i}].content must be a string`, {
          actual: typeof e.content,
          fieldPath: [...fieldPathBase, "content"],
        }),
      );
    }

    // author shape
    const author = e.author;
    if (author === null || typeof author !== "object" || Array.isArray(author)) {
      errs.push(
        domainError(
          "comments",
          "invalid_author_shape",
          `comments[${i}].author must be a plain object`,
          {
            actual: author === null ? "null" : Array.isArray(author) ? "array" : typeof author,
            fieldPath: [...fieldPathBase, "author"],
          },
        ),
      );
    } else {
      const a = author as Record<string, unknown>;
      if (a.resolvedActorId !== null && typeof a.resolvedActorId !== "string") {
        errs.push(
          domainError(
            "comments",
            "invalid_resolved_actor_id",
            `comments[${i}].author.resolvedActorId must be a string or null`,
            {
              actual: typeof a.resolvedActorId,
              fieldPath: [...fieldPathBase, "author", "resolvedActorId"],
            },
          ),
        );
      }
      if (
        typeof a.importedAttribution !== "string" ||
        (a.importedAttribution as string).length === 0
      ) {
        errs.push(
          domainError(
            "comments",
            "invalid_imported_attribution",
            `comments[${i}].author.importedAttribution must be a non-empty string`,
            {
              actual: typeof a.importedAttribution,
              fieldPath: [...fieldPathBase, "author", "importedAttribution"],
            },
          ),
        );
      }
    }

    if (typeof e.authorType !== "string" || !AUTHOR_TYPES.has(e.authorType)) {
      errs.push(
        domainError(
          "comments",
          "invalid_author_type",
          `comments[${i}].authorType must be one of human | agent | remote_human | remote_orcy`,
          {
            actual: e.authorType,
            expected: "human | agent | remote_human | remote_orcy",
            fieldPath: [...fieldPathBase, "authorType"],
          },
        ),
      );
    }

    if (typeof e.authoredAt !== "string" || (e.authoredAt as string).length === 0) {
      errs.push(
        domainError(
          "comments",
          "invalid_authored_at",
          `comments[${i}].authoredAt must be a non-empty string (ISO timestamp)`,
          { actual: typeof e.authoredAt, fieldPath: [...fieldPathBase, "authoredAt"] },
        ),
      );
    }

    if (errs.length > 0) {
      errors.push(...errs);
      return;
    }

    validated.push({
      sourceId: e.sourceId as string,
      taskSourceId: (e.taskSourceId ?? "") as string,
      ...(parentRef === undefined ? {} : { parentRef }),
      parentCommentSourceId: (e.parentCommentSourceId ?? null) as string | null,
      content: e.content as string,
      author: {
        resolvedActorId: ((author as Record<string, unknown>).resolvedActorId ?? null) as
          | string
          | null,
        importedAttribution: (author as Record<string, unknown>).importedAttribution as string,
      },
      authorType: e.authorType as CommentPortable["authorType"],
      authoredAt: e.authoredAt as string,
    });
  });

  if (errors.length > 0) return validationErr(errors);
  return validationOk({ comments: validated });
}

// ---------------------------------------------------------------------------
// Prepare (PURE — no DB writes)
// ---------------------------------------------------------------------------

export function prepareComments(
  validated: ValidatedComments,
  ctx: ManifestContext,
  idMap: IdentityMap,
): PreparedComments {
  const comments: PreparedComment[] = validated.comments.map((c) => {
    // F5: restore preserves the existing comment's serverId.
    const restoreServerId = lookupRestoreServerId(ctx, c.sourceId);
    const commentServerId = allocateServerId(idMap, c.sourceId, restoreServerId);
    return {
      sourceId: c.sourceId,
      commentServerId,
      taskSourceId: c.taskSourceId,
      ...(c.parentRef === undefined ? {} : { parentRef: c.parentRef }),
      taskServerId: null,
      parentCommentSourceId: c.parentCommentSourceId,
      parentCommentServerId: null,
      missionServerId: null,
      content: c.content,
      author: c.author,
      authorType: c.authorType,
      authoredAt: c.authoredAt,
    };
  });
  return { comments };
}

// ---------------------------------------------------------------------------
// Resolve references (PURE — rewrite taskSourceId + parentCommentSourceId + missionServerId)
// ---------------------------------------------------------------------------

export function resolveCommentsReferences(
  prepared: PreparedComments,
  ctx: ManifestContext,
  idMap: IdentityMap,
): ReferenceResolution<PreparedComments> {
  const errors: DomainError[] = [];

  // Cross-domain lookup: for each comment, find the task (by sourceId),
  // then look up the task's missionServerId from idMap. The portable
  // CommentPortable carries taskSourceId (v2-era task-scoped attribution);
  // the v3 missionComments table is mission-scoped, so we bridge the two.
  //
  // The build a taskSourceId -> missionSourceId map from the raw tasks
  // envelope. We use ctx.crossDomainState.tasksEnvelope which the
  // orchestrator populates before iterating the comments domain.
  const taskToMissionSourceId = new Map<string, string>();
  const tasksEnv = ctx.crossDomainState?.tasksEnvelope;
  if (tasksEnv && Array.isArray(tasksEnv.data)) {
    for (const task of tasksEnv.data as Array<{ sourceId?: unknown; missionSourceId?: unknown }>) {
      if (typeof task.sourceId === "string" && typeof task.missionSourceId === "string") {
        taskToMissionSourceId.set(task.sourceId, task.missionSourceId);
      }
    }
  }

  const taskSourceIds = new Set(taskToMissionSourceId.keys());
  const missionSourceIds = new Set<string>();
  const missionsEnv = ctx.crossDomainState?.missionsEnvelope;
  if (missionsEnv && Array.isArray(missionsEnv.data)) {
    for (const mission of missionsEnv.data as Array<{ sourceId?: unknown }>) {
      if (typeof mission.sourceId === "string") missionSourceIds.add(mission.sourceId);
    }
  }
  const commentsBySourceId = new Map(prepared.comments.map((comment) => [comment.sourceId, comment]));

  const resolvedComments: PreparedComment[] = prepared.comments.map((c) => {
    let taskServerId: string | undefined;
    if (c.parentRef?.kind !== "mission") {
      const taskSourceId = c.parentRef?.kind === "task" ? c.parentRef.sourceId : c.taskSourceId;
      taskServerId =
        c.parentRef !== undefined && !taskSourceIds.has(taskSourceId)
          ? undefined
          : idMap.sourceToServer.get(taskSourceId);
      if (taskServerId === undefined) {
        errors.push(
          domainError(
            "comments",
            "unresolved_task_source_id",
            `comment '${c.sourceId}' references unknown taskSourceId '${taskSourceId}'`,
            { sourceId: c.sourceId, actual: taskSourceId },
          ),
        );
      }
    }

    let parentCommentServerId: string | null = null;
    if (c.parentCommentSourceId !== null) {
      const resolved = idMap.sourceToServer.get(c.parentCommentSourceId);
      if (resolved === undefined) {
        errors.push(
          domainError(
            "comments",
            "unresolved_parent_comment_source_id",
            `comment '${c.sourceId}' references unknown parentCommentSourceId '${c.parentCommentSourceId}'`,
            { sourceId: c.sourceId, actual: c.parentCommentSourceId },
          ),
        );
      } else {
        parentCommentServerId = resolved;
        if (c.parentRef !== undefined) {
          const parent = commentsBySourceId.get(c.parentCommentSourceId);
          if (
            parent?.parentRef?.kind !== c.parentRef.kind ||
            parent.parentRef.sourceId !== c.parentRef.sourceId
          ) {
            errors.push(
              domainError(
                "comments",
                "mismatched_parent_comment",
                `comment '${c.sourceId}' and its parent must share the same explicit ${c.parentRef.kind} parent`,
                { sourceId: c.sourceId, actual: c.parentCommentSourceId },
              ),
            );
          }
        }
      }
    }

    // Resolve the comment's mission server id. The mission lookup is
    // conditional on the cross-domain state being populated — if it isn't
    // (e.g. a malformed manifest with no tasks envelope), the comment
    // resolves to missionServerId: null and apply surfaces the gap.
    let missionServerId: string | null = null;
    if (c.parentRef?.kind === "mission") {
      const resolved = missionSourceIds.has(c.parentRef.sourceId)
        ? idMap.sourceToServer.get(c.parentRef.sourceId)
        : undefined;
      if (resolved === undefined) {
        errors.push(
          domainError(
            "comments",
            "unresolved_mission_source_id",
            `comment '${c.sourceId}' references unknown missionSourceId '${c.parentRef.sourceId}'`,
            { sourceId: c.sourceId, actual: c.parentRef.sourceId },
          ),
        );
      } else {
        missionServerId = resolved;
      }
    } else if (c.parentRef === undefined) {
      // Legacy path: preserve the historical task-to-Mission projection.
      const missionSourceId = taskToMissionSourceId.get(c.taskSourceId);
      if (missionSourceId !== undefined) {
        const resolved = idMap.sourceToServer.get(missionSourceId);
        if (resolved !== undefined) {
          missionServerId = resolved;
        } else {
          errors.push(
            domainError(
              "comments",
              "unresolved_mission_for_task",
              `comment '${c.sourceId}' parent task '${c.taskSourceId}' has unresolved missionSourceId '${missionSourceId}'`,
              { sourceId: c.sourceId, actual: missionSourceId },
            ),
          );
        }
      } else if (tasksEnv !== undefined) {
        // tasks envelope WAS populated but the lookup failed — surface as an
        // error so the apply phase can either skip or fail loudly.
        errors.push(
          domainError(
            "comments",
            "unresolved_task_for_mission_lookup",
            `comment '${c.sourceId}' references task '${c.taskSourceId}' which is not present in the tasks envelope`,
            { sourceId: c.sourceId, actual: c.taskSourceId },
          ),
        );
      }
    }

    return {
      ...c,
      taskServerId: taskServerId ?? null,
      parentCommentServerId,
      missionServerId,
    };
  });

  if (errors.length > 0) return resolutionErr(errors);
  return resolutionOk({ comments: resolvedComments });
}

// ---------------------------------------------------------------------------
// Apply (T10B M1 — caller-owned tx; comments are mission-scoped via the
// missionComments table; resolveReferences already bridged the v3 portable
// task-scoping into a mission server id)
// ---------------------------------------------------------------------------

/**
 * Writes comment rows for `mode:"new"` imports on the caller-owned tx.
 * Explicit native Task parents insert into `task_comments`; explicit Mission
 * parents insert into `mission_comments`. Without parentRef, the legacy
 * task-to-Mission projection remains unchanged.
 *
 * # Topological-order INSERT (the self-referential FK fix — T10C cold-review Finding 2)
 *
 * Comments are inserted in **dependency order** over the `parentId` self-
 * reference graph: roots (`parentId === null`) first, then any comment whose
 * parent is already inserted, repeat. SQLite enforces FK at INSERT time for
 * non-DEFERRABLE constraints. The `mission_comments.parent_id →
 * mission_comments.id` FK at `db/schema/habitat.ts:217-219` is
 * `ON DELETE cascade` — NOT `DEFERRABLE INITIALLY DEFERRED`. A child comment
 * appearing before its parent in `prepared.comments` would fail with
 * `FOREIGN KEY constraint failed`. The manifest's comment array follows the
 * exporter's emission order (NOT guaranteed parent-before-child), so a
 * topological sort is required. Mirrors the columns-handler precedent at
 * `domainHandlers/columns.ts` (T10B-FK-FIX).
 *
 * The parent-child graph is a tree by construction (acyclic); the defensive
 * throw below fires only if validate missed a cycle (a data-integrity bug).
 * `AppliedDomain.committedServerIds` is returned in the topological
 * insertion order (parents precede children — the natural reading order for
 * threaded replies, and a behavioral no-op since downstream consumers only
 * count + key by id, never assert array order).
 *
 * # Author resolution
 *
 * `author.resolvedActorId` maps to `authorId` when non-null. When null
 * (legacy v2 inputs that carried no local actor), we stamp the
 * `authorId` with a synthetic shape `"imported:<importedAttribution>"` —
 * the legacy import pipeline at v0.31 honored nothing structural here, so
 * preserving the attribution string is byte-faithful. (A future ticket
 * could resolve these against the local actor table at preflight time;
 * M1 preserves the v0.31 semantics.)
 *
 * # `authoredAt` → `createdAt`
 *
 * The portable's `authoredAt` (the comment's authored timestamp) maps to
 * the table's `createdAt`. The `updatedAt` defaults to `createdAt` on
 * insert (no follow-up edits during apply).
 *
 * # Caller-owned tx (load-bearing)
 *
 * Receives a {@link TaskPublicationDbClient} from the orchestrator. NEVER
 * calls `getDb()`, NEVER opens a nested transaction. Comment rows share
 * the orchestrator's tx; an exception rolls the whole aggregate back.
 */
export function applyComments(
  tx: TaskPublicationDbClient,
  prepared: PreparedComments,
  ctx: ApplyContext,
): AppliedDomain {
  if (ctx.mode === "replacement") {
    throw new Error(
      "comments.apply: mode:'replacement' in-place logic is M2's scope; M1 ships the mode:'new' INSERT path only",
    );
  }

  // Topological-order insertion over the parentId self-reference graph
  // (parents first, then children whose parent is already inserted). SQLite
  // enforces the self-referential `parent_id` FK at INSERT time for non-
  // DEFERRABLE constraints — a child appearing before its parent in
  // `prepared.comments` would fail. Mirrors the columns-handler precedent.
  const insertedIds = new Set<string>();
  const remaining = [...prepared.comments];
  const committedServerIds: string[] = [];

  while (remaining.length > 0) {
    let progress = false;
    // Walk remaining front-to-back, inserting any comment whose parent is
    // already satisfied (null OR present in `insertedIds`). Mutating
    // `remaining` via splice during the walk is safe because we bump `i`
    // only on skip.
    for (let i = 0; i < remaining.length;) {
      const c = remaining[i];
      if (c.parentRef?.kind === "task" && c.taskServerId === null) {
        throw new Error(
          `comments.apply: comment '${c.sourceId}' has unresolved taskServerId — resolveReferences did not run or failed`,
        );
      }
      if (c.parentRef?.kind !== "task" && c.missionServerId === null) {
        throw new Error(
          `comments.apply: comment '${c.sourceId}' has unresolved missionServerId — resolveReferences did not run or failed`,
        );
      }
      if (c.parentCommentServerId !== null && !insertedIds.has(c.parentCommentServerId)) {
        i++;
        continue;
      }
      const authorId =
        c.author.resolvedActorId !== null
          ? c.author.resolvedActorId
          : `imported:${c.author.importedAttribution}`;

      if (c.parentRef?.kind === "task") {
        tx.insert(taskComments)
          .values({
            id: c.commentServerId,
            taskId: c.taskServerId!,
            parentId: c.parentCommentServerId,
            authorType: c.authorType,
            authorId,
            content: c.content,
            createdAt: c.authoredAt,
            updatedAt: c.authoredAt,
          })
          .run();
      } else {
        tx.insert(missionComments)
          .values({
            id: c.commentServerId,
            missionId: c.missionServerId!,
            parentId: c.parentCommentServerId,
            authorType: c.authorType,
            authorId,
            content: c.content,
            // `createdAt` carries the portable's `authoredAt` so the row's
            // timestamp matches the source intent. `updatedAt` matches
            // `createdAt` (no follow-up edits during apply).
            createdAt: c.authoredAt,
            updatedAt: c.authoredAt,
          })
          .run();
      }
      insertedIds.add(c.commentServerId);
      committedServerIds.push(c.commentServerId);
      remaining.splice(i, 1);
      progress = true;
    }
    if (!progress) {
      // Defensive: the parent-child graph is a tree by construction
      // (acyclic). Reaching here implies a validate gap (a cycle validate
      // should have caught). Throw loudly rather than infinite-looping.
      throw new Error(
        "comments.apply: no valid insertion order — cyclic parentId chain " +
          "(parent-child graph must be acyclic); stuck on: " +
          remaining.map((c) => c.sourceId).join(", "),
      );
    }
  }

  return {
    domain: "comments",
    mode: "new",
    committedServerIds,
    inserted: committedServerIds.length,
  };
}

// ---------------------------------------------------------------------------
// The handler object
// ---------------------------------------------------------------------------

export const commentsHandler: DomainHandler<ValidatedComments, PreparedComments> = {
  domainName: "comments",
  validate: validateComments,
  prepare: prepareComments,
  resolveReferences: resolveCommentsReferences,
  apply: applyComments,
};
