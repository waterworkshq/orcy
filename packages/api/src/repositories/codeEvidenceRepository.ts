import { getDb } from "../db/index.js";
import { habitatCodeRepositories, codeEvidenceLinks, tasks, missions } from "../db/schema/index.js";
import { eq, and, desc, sql } from "drizzle-orm";
import {
  buildCoarseTimestampPredicates,
  normalizedTimestampSql,
  normalizeTimestampBound,
} from "./events/stats-helpers.js";
import { v4 as uuid } from "uuid";
import type { CodeEvidenceVerificationState } from "@orcy/shared";
import {
  repositoryCreateError,
  repositoryUpsertError,
  repositoryUpdateError,
  repositoryDeleteError,
} from "../errors/repository.js";

export function getByHabitatId(habitatId: string) {
  const db = getDb();
  const rows = db
    .select()
    .from(habitatCodeRepositories)
    .where(eq(habitatCodeRepositories.habitatId, habitatId))
    .all();
  return rows.length > 0 ? rows[0] : null;
}

/** Client accepted by the supplied-client repository-identity primitives. */
export type RepositoryIdentityDbClient = ReturnType<typeof getDb>;

/**
 * ALL repository-identity rows for a habitat. The reporting-domain selection
 * treats cardinality as load-bearing: zero rows means fresh request-local
 * unverified records, exactly one selects that configuration domain, and two
 * or more (legacy/dirty installations) refuse before any evidence write.
 */
export function getAllByHabitatId(habitatId: string) {
  const db = getDb();
  return db
    .select()
    .from(habitatCodeRepositories)
    .where(eq(habitatCodeRepositories.habitatId, habitatId))
    .all();
}

/** getAllByHabitatId on a supplied client — used for the in-transaction drift recheck. */
export function getAllByHabitatIdWithClient(client: RepositoryIdentityDbClient, habitatId: string) {
  return client
    .select()
    .from(habitatCodeRepositories)
    .where(eq(habitatCodeRepositories.habitatId, habitatId))
    .all();
}

export function getById(id: string) {
  const db = getDb();
  const rows = db
    .select()
    .from(habitatCodeRepositories)
    .where(eq(habitatCodeRepositories.id, id))
    .all();
  return rows.length > 0 ? rows[0] : null;
}

export function create(input: {
  habitatId: string;
  provider: string;
  providerBaseUrl?: string | null;
  externalId?: string | null;
  repoSlug?: string | null;
  displayName?: string | null;
  localPath?: string | null;
  verificationState?: CodeEvidenceVerificationState;
}) {
  const db = getDb();
  const id = uuid();
  const now = new Date().toISOString();

  try {
    db.insert(habitatCodeRepositories)
      .values({
        id,
        habitatId: input.habitatId,
        provider: input.provider,
        providerBaseUrl: input.providerBaseUrl ?? null,
        externalId: input.externalId ?? null,
        repoSlug: input.repoSlug ?? null,
        displayName: input.displayName ?? null,
        localPath: input.localPath ?? null,
        verificationState: input.verificationState ?? "unverified",
        createdAt: now,
        updatedAt: now,
      })
      .run();
  } catch (err) {
    throw repositoryCreateError("codeRepository", err as Error, id);
  }

  return getById(id);
}

export function upsertByHabitatId(input: {
  habitatId: string;
  provider: string;
  providerBaseUrl?: string;
  externalId?: string;
  repoSlug?: string;
  displayName?: string;
  localPath?: string;
  verificationState?: CodeEvidenceVerificationState;
}) {
  const db = getDb();
  const id = uuid();
  const now = new Date().toISOString();

  try {
    db.insert(habitatCodeRepositories)
      .values({
        id,
        habitatId: input.habitatId,
        provider: input.provider,
        providerBaseUrl: input.providerBaseUrl ?? null,
        externalId: input.externalId ?? null,
        repoSlug: input.repoSlug ?? null,
        displayName: input.displayName ?? null,
        localPath: input.localPath ?? null,
        verificationState: input.verificationState ?? "unverified",
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: habitatCodeRepositories.habitatId,
        set: {
          provider: input.provider,
          providerBaseUrl: input.providerBaseUrl ?? null,
          externalId: input.externalId ?? null,
          repoSlug: input.repoSlug ?? null,
          displayName: input.displayName ?? null,
          localPath: input.localPath ?? null,
          verificationState: input.verificationState ?? "unverified",
          updatedAt: now,
        },
      })
      .run();
  } catch (err) {
    throw repositoryUpsertError("codeRepository", err as Error, input.habitatId);
  }

  return getByHabitatId(input.habitatId);
}

export function updateByHabitatId(
  habitatId: string,
  updates: {
    provider?: string;
    providerBaseUrl?: string | null;
    externalId?: string | null;
    repoSlug?: string | null;
    displayName?: string | null;
    localPath?: string | null;
    verificationState?: CodeEvidenceVerificationState;
  },
) {
  const db = getDb();
  const now = new Date().toISOString();
  const setValues: Partial<typeof habitatCodeRepositories.$inferInsert> = { updatedAt: now };

  if (updates.provider !== undefined) setValues.provider = updates.provider;
  if (updates.providerBaseUrl !== undefined) setValues.providerBaseUrl = updates.providerBaseUrl;
  if (updates.externalId !== undefined) setValues.externalId = updates.externalId;
  if (updates.repoSlug !== undefined) setValues.repoSlug = updates.repoSlug;
  if (updates.displayName !== undefined) setValues.displayName = updates.displayName;
  if (updates.localPath !== undefined) setValues.localPath = updates.localPath;
  if (updates.verificationState !== undefined)
    setValues.verificationState = updates.verificationState;

  try {
    db.update(habitatCodeRepositories)
      .set(setValues)
      .where(eq(habitatCodeRepositories.habitatId, habitatId))
      .run();
  } catch (err) {
    throw repositoryUpdateError("codeRepository", err as Error, habitatId);
  }

  return getByHabitatId(habitatId);
}

export function deleteById(id: string): boolean {
  const db = getDb();
  const existing = getById(id);
  if (!existing) return false;
  try {
    db.delete(habitatCodeRepositories).where(eq(habitatCodeRepositories.id, id)).run();
  } catch (err) {
    throw repositoryDeleteError("codeRepository", err as Error, id);
  }
  return true;
}

function compareByInstantDesc(
  a: { instant: string | null; id: string },
  b: { instant: string | null; id: string },
): number {
  if (a.instant !== b.instant) {
    if (a.instant === null) return 1;
    if (b.instant === null) return -1;
    return a.instant < b.instant ? 1 : -1;
  }
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/**
 * Returns active `code_evidence_links` rows in a habitat with `linked_at > since` compared as
 * normalized UTC instants (excluding non-timestamp values), scoped via
 * `code_evidence_links.target_id → tasks.id` (for `target_type='task'`) or
 * `code_evidence_links.target_id → missions.id` (for `target_type='mission'`) and
 * `missions.habitat_id = habitatId`. Backs the `wikiAugmentationService` delta + chunk modes.
 * `limit` defaults to 100; ordered newest-first by normalized instant, then `id` descending.
 * No side effects.
 *
 * The result rows are the raw code-evidence link records (title/description/url/etc.), not the
 * habitat code-repository metadata. The shape is intentionally permissive — augmentation panels
 * group these under `evidence[]` regardless of the underlying target type.
 */
export function listByHabitatSince(
  habitatId: string,
  since: string,
  limit = 100,
): Array<Record<string, unknown>> {
  const db = getDb();
  const linkedAtInstant = normalizedTimestampSql(codeEvidenceLinks.linkedAt);
  const sinceBound = normalizeTimestampBound(since);
  const coarsePredicates = buildCoarseTimestampPredicates(codeEvidenceLinks.linkedAt, { since });

  const taskRows = db
    .select({ row: codeEvidenceLinks, instant: linkedAtInstant.as("linked_at_instant") })
    .from(codeEvidenceLinks)
    .innerJoin(tasks, eq(tasks.id, codeEvidenceLinks.targetId))
    .innerJoin(missions, eq(missions.id, tasks.missionId))
    .where(
      and(
        eq(codeEvidenceLinks.targetType, "task"),
        eq(missions.habitatId, habitatId),
        ...coarsePredicates,
        sql`${linkedAtInstant} > ${sinceBound}`,
      ),
    )
    .orderBy(desc(linkedAtInstant), desc(codeEvidenceLinks.id))
    .limit(limit)
    .all();

  const missionRows = db
    .select({ row: codeEvidenceLinks, instant: linkedAtInstant.as("linked_at_instant") })
    .from(codeEvidenceLinks)
    .innerJoin(missions, eq(missions.id, codeEvidenceLinks.targetId))
    .where(
      and(
        eq(codeEvidenceLinks.targetType, "mission"),
        eq(missions.habitatId, habitatId),
        ...coarsePredicates,
        sql`${linkedAtInstant} > ${sinceBound}`,
      ),
    )
    .orderBy(desc(linkedAtInstant), desc(codeEvidenceLinks.id))
    .limit(limit)
    .all();

  const combined = [...taskRows, ...missionRows].map((r) => ({
    row: r.row as unknown as Record<string, unknown>,
    instant: r.instant,
    id: r.row.id,
  }));
  combined.sort(compareByInstantDesc);
  return combined.slice(0, limit).map((item) => item.row);
}

/**
 * Returns code-evidence links in a habitat with `linked_at` in the inclusive window `[from, to]`
 * compared as normalized UTC instants (excluding non-timestamp values), scoped via
 * `code_evidence_links → tasks/missions → missions.habitat_id`. Backs the
 * `wikiAugmentationService` chunk mode (SQL-bounded window instead of newest-`limit*4`-since-1970
 * filtered in memory). Result rows are the raw link records (title/description/url/etc.). `limit`
 * is a soft cap on the combined result (per-source caps are `limit` each; combined then sorted by
 * normalized instant descending and `id` descending before trimming). No side effects.
 */
export function listByHabitatBetween(
  habitatId: string,
  from: string,
  to: string,
  limit = 100,
): Array<Record<string, unknown>> {
  const db = getDb();
  const linkedAtInstant = normalizedTimestampSql(codeEvidenceLinks.linkedAt);
  const fromBound = normalizeTimestampBound(from);
  const toBound = normalizeTimestampBound(to);
  const coarsePredicates = buildCoarseTimestampPredicates(codeEvidenceLinks.linkedAt, {
    since: from,
    until: to,
  });

  const taskRows = db
    .select({ row: codeEvidenceLinks, instant: linkedAtInstant.as("linked_at_instant") })
    .from(codeEvidenceLinks)
    .innerJoin(tasks, eq(tasks.id, codeEvidenceLinks.targetId))
    .innerJoin(missions, eq(missions.id, tasks.missionId))
    .where(
      and(
        eq(codeEvidenceLinks.targetType, "task"),
        eq(missions.habitatId, habitatId),
        ...coarsePredicates,
        sql`${linkedAtInstant} >= ${fromBound}`,
        sql`${linkedAtInstant} <= ${toBound}`,
      ),
    )
    .orderBy(desc(linkedAtInstant), desc(codeEvidenceLinks.id))
    .limit(limit)
    .all();

  const missionRows = db
    .select({ row: codeEvidenceLinks, instant: linkedAtInstant.as("linked_at_instant") })
    .from(codeEvidenceLinks)
    .innerJoin(missions, eq(missions.id, codeEvidenceLinks.targetId))
    .where(
      and(
        eq(codeEvidenceLinks.targetType, "mission"),
        eq(missions.habitatId, habitatId),
        ...coarsePredicates,
        sql`${linkedAtInstant} >= ${fromBound}`,
        sql`${linkedAtInstant} <= ${toBound}`,
      ),
    )
    .orderBy(desc(linkedAtInstant), desc(codeEvidenceLinks.id))
    .limit(limit)
    .all();

  const combined = [...taskRows, ...missionRows].map((r) => ({
    row: r.row as unknown as Record<string, unknown>,
    instant: r.instant,
    id: r.row.id,
  }));
  combined.sort(compareByInstantDesc);
  return combined.slice(0, limit).map((item) => item.row);
}
