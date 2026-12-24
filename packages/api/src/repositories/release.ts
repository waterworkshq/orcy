import { getDb } from "../db/index.js";
import { releases } from "../db/schema/index.js";
import { eq, and, ne, desc, notLike, like, sql, type SQL } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { isPreRelease, parseVersion, type ReleaseType, type DetectorSource } from "@orcy/shared";
import { repositoryCreateError, repositoryNotFoundError } from "../errors/repository.js";

/** Projected release record (metadata parsed to a plain object). */
export interface Release {
  id: string;
  habitatId: string;
  version: string;
  releaseType: ReleaseType;
  detectedBy: DetectorSource;
  releaseNotes: string | null;
  detectedAt: string;
  metadata: Record<string, unknown>;
  /** Derived from stored `version` (never persisted): true iff it has a semver prerelease suffix. */
  prerelease: boolean;
}

/** Payload accepted by {@link create}. */
export interface CreateReleaseInput {
  habitatId: string;
  version: string;
  releaseType: ReleaseType;
  detectedBy: DetectorSource;
  releaseNotes?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Total prerelease check on a stored `version` (unconstrained text column).
 * Never throws: unparseable legacy/junk values fall back to `-` presence so
 * the boolean agrees with SQL `version NOT LIKE '%-%'` and reads stay total.
 */
export function isPrereleaseVersion(version: string): boolean {
  try {
    return isPreRelease(parseVersion(version));
  } catch {
    return version.includes("-");
  }
}

/** Maps a raw `releases` row to the projected {@link Release} (shared with the T7 projection repo). */
export function rowToRelease(row: Record<string, unknown>): Release {
  return {
    id: row.id as string,
    habitatId: row.habitatId as string,
    version: row.version as string,
    releaseType: row.releaseType as ReleaseType,
    detectedBy: row.detectedBy as DetectorSource,
    releaseNotes: (row.releaseNotes as string | null) ?? null,
    detectedAt: row.detectedAt as string,
    metadata: (row.metadata as Record<string, unknown>) ?? {},
    prerelease: isPrereleaseVersion(row.version as string),
  };
}

export function getById(id: string): Release | null {
  const db = getDb();
  const row = db.select().from(releases).where(eq(releases.id, id)).get();
  return row ? rowToRelease(row) : null;
}

/** Idempotency lookup — the `(habitatId, version)` unique index guarantees at most one row. */
export function findByHabitatAndVersion(habitatId: string, version: string): Release | null {
  const db = getDb();
  const row = db
    .select()
    .from(releases)
    .where(and(eq(releases.habitatId, habitatId), eq(releases.version, version)))
    .get();
  return row ? rowToRelease(row) : null;
}

/**
 * Most recent prior release for the habitat (semver-diff classification
 * baseline). Excludes `excludeVersion` so the incoming release is never
 * diffed against itself; ties on `detectedAt` (same-second releases) break
 * deterministically on `id`.
 */
export function findMostRecentPrior(habitatId: string, excludeVersion?: string): Release | null {
  const db = getDb();
  const row = db
    .select()
    .from(releases)
    .where(
      excludeVersion
        ? and(eq(releases.habitatId, habitatId), ne(releases.version, excludeVersion))
        : eq(releases.habitatId, habitatId),
    )
    .orderBy(desc(releases.detectedAt), desc(releases.id))
    .limit(1)
    .get();
  return row ? rowToRelease(row) : null;
}

/**
 * Shipped-history rule (Step 1 of #808, ready for #801): a row is shipped iff
 * it is a final (`version` has no `-`) OR it has an activation epoch. A
 * record-only prerelease has no epoch and therefore never counts as shipped.
 */
export function shippedReleasePredicate(): SQL {
  return sql`(${releases.version} NOT LIKE '%-%' OR EXISTS (SELECT 1 FROM release_activation_epochs WHERE release_activation_epochs.release_id = ${releases.id}))`;
}

/** Shipped-only type set and version list feeding `isReleaseGateSatisfied` for a habitat. */
export function shippedReleaseTypesAndVersions(habitatId: string): {
  habitatReleaseTypes: Set<ReleaseType>;
  habitatReleaseVersions: string[];
} {
  const rows = getDb()
    .select({ releaseType: releases.releaseType, version: releases.version })
    .from(releases)
    .where(and(eq(releases.habitatId, habitatId), shippedReleasePredicate()))
    .all();
  return {
    habitatReleaseTypes: new Set(rows.map((r) => r.releaseType as ReleaseType)),
    habitatReleaseVersions: rows.map((r) => r.version),
  };
}

/** Recent releases for a habitat, newest first (shipped-only when `opts.shippedOnly` is true). */
export function findRecentByHabitat(
  habitatId: string,
  limit = 10,
  opts?: { shippedOnly?: boolean },
): Release[] {
  const db = getDb();
  const rows = db
    .select()
    .from(releases)
    .where(
      and(
        eq(releases.habitatId, habitatId),
        opts?.shippedOnly ? shippedReleasePredicate() : undefined,
      ),
    )
    .orderBy(desc(releases.detectedAt), desc(releases.id))
    .limit(limit)
    .all();
  return rows.map(rowToRelease);
}

/**
 * Recorded release history for roadmap `recentReleases` (distinct from gate
 * eligibility): 10 newest finals + 10 newest prereleases, merged newest-first
 * (`detectedAt` desc, `id` desc tie-break) and capped at 20, all marked.
 */
export function findRecentWithPrereleasesByHabitat(habitatId: string): Release[] {
  const db = getDb();
  const finalRows = db
    .select()
    .from(releases)
    .where(and(eq(releases.habitatId, habitatId), notLike(releases.version, "%-%")))
    .orderBy(desc(releases.detectedAt), desc(releases.id))
    .limit(10)
    .all();
  const prereleaseRows = db
    .select()
    .from(releases)
    .where(and(eq(releases.habitatId, habitatId), like(releases.version, "%-%")))
    .orderBy(desc(releases.detectedAt), desc(releases.id))
    .limit(10)
    .all();
  return [...finalRows, ...prereleaseRows]
    .sort((a, b) =>
      a.detectedAt === b.detectedAt
        ? a.id === b.id
          ? 0
          : a.id < b.id
            ? 1
            : -1
        : a.detectedAt < b.detectedAt
          ? 1
          : -1,
    )
    .slice(0, 20)
    .map(rowToRelease);
}

export function create(input: CreateReleaseInput): Release {
  const db = getDb();
  const id = uuid();
  try {
    db.insert(releases)
      .values({
        id,
        habitatId: input.habitatId,
        version: input.version,
        releaseType: input.releaseType,
        detectedBy: input.detectedBy,
        releaseNotes: input.releaseNotes ?? null,
        metadata: input.metadata ?? {},
      })
      .run();
  } catch (err) {
    throw repositoryCreateError("releases", err as Error, id);
  }
  const created = getById(id);
  if (!created) throw repositoryNotFoundError("releases", id);
  return created;
}
