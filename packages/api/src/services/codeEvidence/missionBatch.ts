import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import type {
  CodeEvidenceCompatibility,
  CodeEvidenceCompletenessInfo,
  CodeEvidenceResponse,
  CodeEvidenceSummary,
} from "@orcy/shared";
import { getDb } from "../../db/index.js";
import {
  codeEvidenceLinks,
  codeEvidenceGaps,
  codeEvidenceCompleteness,
  tasks,
} from "../../db/schema/index.js";
import { groupByEvidenceType, mapGapToItem, mapLinkToItem } from "./mappers.js";

// Two stored target IDs per Task; keep the SQL parameter count below SQLite's
// conservative 999-variable limit. Output collections remain capped per pair.
const CHUNK_SIZE = 200;
const LIMIT = 100;
type Link = typeof codeEvidenceLinks.$inferSelect;
type Gap = typeof codeEvidenceGaps.$inferSelect;
type Override = typeof codeEvidenceCompleteness.$inferSelect;
type TargetData = {
  links: Link[];
  gaps: Gap[];
  override?: Override;
  summary: CodeEvidenceSummary;
  resolvedGaps: number;
};

function emptyTarget(): TargetData {
  return {
    links: [],
    gaps: [],
    resolvedGaps: 0,
    summary: {
      totalLinks: 0,
      activeLinks: 0,
      historyCount: 0,
      correctedCount: 0,
      byType: {},
      byVerificationState: {},
      hasExternalRepositoryEvidence: false,
      activeGapCount: 0,
    },
  };
}

function overrideInfo(row: Override): CodeEvidenceCompletenessInfo {
  return {
    status: "not_applicable",
    reasonCode: row.reasonCode ?? undefined,
    reasonNote: row.reasonNote ?? undefined,
    updatedAt: row.updatedAt,
    actor: { type: row.markedByType as never, id: row.markedById },
  };
}
function completeness(
  links: number,
  gaps: number,
): CodeEvidenceCompletenessInfo {
  return {
    status: links
      ? gaps
        ? "partial"
        : "complete"
      : gaps
        ? "missing"
        : "unknown",
  };
}

/** Batch the same canonical and verified-legacy target sections used by Task reads. */
export function getMissionChildEvidence(
  ids: string[],
  includeHistory: boolean,
): Map<
  string,
  Pick<
    CodeEvidenceResponse,
    "groups" | "summary" | "completeness" | "history" | "compatibility"
  >
> {
  const db = getDb();
  const result = new Map<
    string,
    Pick<
      CodeEvidenceResponse,
      "groups" | "summary" | "completeness" | "history" | "compatibility"
    >
  >();
  for (let offset = 0; offset < ids.length; offset += CHUNK_SIZE) {
    const chunk = ids.slice(offset, offset + CHUNK_SIZE);
    const aliases = chunk.map((id) => `feat-${id}`);
    const occupied = new Set(
      db
        .select({ id: tasks.id })
        .from(tasks)
        .where(inArray(tasks.id, aliases))
        .all()
        .map((row) => row.id),
    );
    const legacy = new Map(
      chunk.map((id) => [id, occupied.has(`feat-${id}`) ? null : `feat-${id}`]),
    );
    const pairs = [
      ...new Set([
        ...chunk,
        ...[...legacy.values()].filter((v): v is string => v !== null),
      ]),
    ];
    const targets = new Map(pairs.map((id) => [id, emptyTarget()]));

    const linkCounts = db
      .select({
        targetId: codeEvidenceLinks.targetId,
        status: codeEvidenceLinks.status,
        type: codeEvidenceLinks.evidenceType,
        verification: codeEvidenceLinks.verificationState,
        external: codeEvidenceLinks.allowExternalRepository,
        n: sql<number>`count(*)`,
      })
      .from(codeEvidenceLinks)
      .where(
        and(
          eq(codeEvidenceLinks.targetType, "task"),
          inArray(codeEvidenceLinks.targetId, pairs),
        ),
      )
      .groupBy(
        codeEvidenceLinks.targetId,
        codeEvidenceLinks.status,
        codeEvidenceLinks.evidenceType,
        codeEvidenceLinks.verificationState,
        codeEvidenceLinks.allowExternalRepository,
      )
      .all();
    for (const row of linkCounts) {
      const summary = targets.get(row.targetId)!.summary;
      if (row.status === "active") {
        summary.activeLinks += row.n;
        summary.totalLinks += row.n;
        summary.byType[row.type] = (summary.byType[row.type] ?? 0) + row.n;
        summary.byVerificationState[row.verification] =
          (summary.byVerificationState[row.verification] ?? 0) + row.n;
        summary.hasExternalRepositoryEvidence ||= row.external;
      } else {
        summary.historyCount += row.n;
        summary.correctedCount += row.n;
      }
    }
    const gapCounts = db
      .select({
        targetId: codeEvidenceGaps.targetId,
        status: codeEvidenceGaps.status,
        n: sql<number>`count(*)`,
      })
      .from(codeEvidenceGaps)
      .where(
        and(
          eq(codeEvidenceGaps.targetType, "task"),
          inArray(codeEvidenceGaps.targetId, pairs),
        ),
      )
      .groupBy(codeEvidenceGaps.targetId, codeEvidenceGaps.status)
      .all();
    for (const row of gapCounts) {
      const target = targets.get(row.targetId)!;
      if (row.status === "active") target.summary.activeGapCount = row.n;
      if (row.status === "resolved") target.resolvedGaps = row.n;
    }
    const rankedLinks = db
      .select({
        ...getTableColumns(codeEvidenceLinks),
        rank: sql<number>`row_number() over (partition by ${codeEvidenceLinks.targetId}, case when ${codeEvidenceLinks.status} = 'active' then 0 else 1 end order by case when ${codeEvidenceLinks.status} = 'active' then ${codeEvidenceLinks.linkedAt} else coalesce(${codeEvidenceLinks.correctedAt}, ${codeEvidenceLinks.linkedAt}) end desc, ${codeEvidenceLinks.id} asc)`.as(
          "rank",
        ),
      })
      .from(codeEvidenceLinks)
      .where(
        and(
          eq(codeEvidenceLinks.targetType, "task"),
          inArray(codeEvidenceLinks.targetId, pairs),
          includeHistory ? undefined : eq(codeEvidenceLinks.status, "active"),
        ),
      )
      .as("ranked_links");
    for (const row of db
      .select()
      .from(rankedLinks)
      .where(sql`${rankedLinks.rank} <= ${LIMIT}`)
      .orderBy(rankedLinks.targetId, sql`${rankedLinks.rank}`)
      .all())
      targets.get(row.targetId)!.links.push(row);
    const rankedGaps = db
      .select({
        ...getTableColumns(codeEvidenceGaps),
        rank: sql<number>`row_number() over (partition by ${codeEvidenceGaps.targetId}, ${codeEvidenceGaps.status} order by case when ${codeEvidenceGaps.status} = 'active' then ${codeEvidenceGaps.reportedAt} else ${codeEvidenceGaps.resolvedAt} end desc, ${codeEvidenceGaps.id} asc)`.as(
          "rank",
        ),
      })
      .from(codeEvidenceGaps)
      .where(
        and(
          eq(codeEvidenceGaps.targetType, "task"),
          inArray(codeEvidenceGaps.targetId, pairs),
          includeHistory ? undefined : eq(codeEvidenceGaps.status, "active"),
        ),
      )
      .as("ranked_gaps");
    for (const row of db
      .select()
      .from(rankedGaps)
      .where(sql`${rankedGaps.rank} <= ${LIMIT}`)
      .orderBy(rankedGaps.targetId, sql`${rankedGaps.rank}`)
      .all())
      targets.get(row.targetId)!.gaps.push(row);
    for (const row of db
      .select()
      .from(codeEvidenceCompleteness)
      .where(
        and(
          eq(codeEvidenceCompleteness.targetType, "task"),
          inArray(codeEvidenceCompleteness.targetId, pairs),
        ),
      )
      .all())
      targets.get(row.targetId)!.override = row;

    for (const id of chunk) {
      const canonical = targets.get(id)!;
      const legacyId = legacy.get(id)!;
      const old = legacyId ? targets.get(legacyId)! : undefined;
      const overrides: CodeEvidenceCompatibility["overrides"] = [];
      if (canonical.override?.status === "not_applicable")
        overrides.push({
          storedTarget: { type: "task", id },
          classification: "canonical",
          value: overrideInfo(canonical.override),
        });
      if (old?.override?.status === "not_applicable")
        overrides.push({
          storedTarget: { type: "task", id: legacyId! },
          classification: "verified_legacy",
          value: overrideInfo(old.override),
        });
      const truncation: CodeEvidenceCompatibility["truncation"] = {
        canonicalActiveLinks: canonical.summary.activeLinks > LIMIT,
        canonicalActiveGaps: canonical.summary.activeGapCount > LIMIT,
      };
      if (old) {
        truncation.legacyActiveLinks = old.summary.activeLinks > LIMIT;
        truncation.legacyActiveGaps = old.summary.activeGapCount > LIMIT;
      }
      if (includeHistory) {
        truncation.canonicalHistoryLinks =
          canonical.summary.historyCount > LIMIT;
        truncation.canonicalResolvedGaps = canonical.resolvedGaps > LIMIT;
        if (old) {
          truncation.legacyHistoryLinks = old.summary.historyCount > LIMIT;
          truncation.legacyResolvedGaps = old.resolvedGaps > LIMIT;
        }
      }
      const history = (target: TargetData) =>
        includeHistory
          ? {
              links: target.links
                .filter((x) => x.status !== "active")
                .map(mapLinkToItem),
              resolvedGaps: target.gaps
                .filter((x) => x.status === "resolved")
                .map(mapGapToItem),
            }
          : undefined;
      const compatibility: CodeEvidenceCompatibility = {
        legacy: old
          ? {
              label: "Verified legacy evidence",
              storedTarget: { type: "task", id: legacyId! },
              groups: groupByEvidenceType(
                old.links.filter((x) => x.status === "active"),
              ),
              activeGaps: old.gaps
                .filter((x) => x.status === "active")
                .map(mapGapToItem),
              history: history(old),
              summary: old.summary,
            }
          : undefined,
        overrides,
        truncation,
        effectiveCompleteness:
          overrides.length > 1
            ? { status: "unknown" }
            : overrides.length === 1
              ? overrides[0]!.value
              : completeness(
                  canonical.summary.activeLinks +
                    (old?.summary.activeLinks ?? 0),
                  canonical.summary.activeGapCount +
                    (old?.summary.activeGapCount ?? 0),
                ),
      };
      result.set(id, {
        groups: groupByEvidenceType(
          canonical.links.filter((x) => x.status === "active"),
        ),
        summary: canonical.summary,
        completeness:
          canonical.override?.status === "not_applicable"
            ? overrideInfo(canonical.override)
            : completeness(
                canonical.summary.activeLinks,
                canonical.summary.activeGapCount,
              ),
        history: history(canonical),
        compatibility,
      });
    }
  }
  return result;
}
