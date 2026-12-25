import { INSIGHTS_TAG_MAX, normalizeMissionId } from "@orcy/shared";
import { logger } from "../logger.js";
import type { MissionContext, ProjectInsight } from "../types.js";
import type { MissionClient } from "../api/interfaces.js";
import type { PulseClient } from "../api/interfaces.js";
import type { InsightClient } from "../api/interfaces.js";
import type { SkillClient } from "../api/interfaces.js";
import type { Mission, MissionWithProgress } from "@orcy/shared";

/**
 * How many project insights the context carries. Each batch is fetched with the same limit: at most four
 * insights can rank ahead of a global top-five insight inside its own batch, so every batch returns it and
 * the merged top five is the exact global top five.
 */
const PROJECT_INSIGHTS_LIMIT = 5;

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * One `label:<segment>` tag per non-blank, trimmed label segment, deduplicated in first-seen order.
 * A label containing a comma contributes one tag per segment, and no tag contains a comma, so a batch
 * joined with "," parses back to exactly that batch on the server.
 */
function buildRelevanceTags(mission: Mission): string[] {
  const tags = new Set<string>();
  for (const label of mission.labels ?? []) {
    for (const segment of label.split(",")) {
      const value = segment.trim();
      if (value) tags.add(`label:${value}`);
    }
  }
  return [...tags];
}

/**
 * The Insights list's instant key for one timestamp: the same text the list sorts by. A millisecond
 * spelling gives its UTC ISO text; a finer fraction moves into the next millisecond slot with the digits
 * beyond it pair-encoded (`1d`) ahead of a `0`, so plain text order is instant order at any fraction
 * length. This is the API's `normalizeTimestampBound` with `Date.parse` in place of SQLite's parser.
 * ponytail: a spelling `Date.parse` cannot read has no key and sorts last, which is also where SQLite
 * puts a string its own parser rejects (a NULL key); what is left over is a spelling SQLite parses and
 * `Date.parse` does not — share the list's key through @orcy/shared to close that (#1216).
 */
function instantKey(timestamp: string): string | null {
  const epochMs = Date.parse(timestamp);
  if (Number.isNaN(epochMs)) return null;
  const iso = new Date(epochMs).toISOString();
  const dot = timestamp.indexOf(".");
  if (dot < 0) return iso;
  const isDigit = (at: number) => timestamp.charCodeAt(at) >= 48 && timestamp.charCodeAt(at) <= 57;
  let end = dot + 1;
  while (end < timestamp.length && isDigit(end)) end++;
  let extraEnd = end;
  while (extraEnd > dot + 4 && timestamp.charCodeAt(extraEnd - 1) === 48) extraEnd--;
  const extra = timestamp.slice(dot + 4, extraEnd);
  if (extra === "") return iso;
  const milliseconds = iso.slice(-4, -1);
  const encoded = [...extra].map((digit) => `1${digit}`).join("");
  if (milliseconds === "999") {
    const nextSecond = new Date(epochMs - 999 + 1000).toISOString().slice(0, -5);
    return `${nextSecond}.000${encoded}0Z`;
  }
  return `${iso.slice(0, -5)}.${String(Number(milliseconds) + 1).padStart(3, "0")}${encoded}0Z`;
}

/** The Insights list's order: instant key descending as text (no key last), then `id` descending by binary comparison. */
function newestFirst(a: ProjectInsight, b: ProjectInsight): number {
  const aKey = instantKey(a.promotedAt);
  const bKey = instantKey(b.promotedAt);
  if (aKey !== bKey) {
    if (aKey === null) return 1;
    if (bKey === null) return -1;
    return aKey < bKey ? 1 : -1;
  }
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/**
 * Reads the relevance tags in sequential batches the Insights list accepts, then merges them into the
 * context's top few in the list's own order. A failed batch is logged and reported through `status`
 * instead of passing for an empty match.
 */
async function fetchProjectInsights(
  insight: InsightClient,
  missionId: string,
  habitatId: string,
  tags: string[],
): Promise<{ items: ProjectInsight[]; status?: MissionContext["projectInsightsStatus"] }> {
  const merged = new Map<string, ProjectInsight>();
  const batches = Math.ceil(tags.length / INSIGHTS_TAG_MAX);
  let failed = 0;
  for (let start = 0; start < tags.length; start += INSIGHTS_TAG_MAX) {
    try {
      const batch = tags.slice(start, start + INSIGHTS_TAG_MAX);
      for (const item of await insight.getRelevantInsights(habitatId, batch, PROJECT_INSIGHTS_LIMIT)) {
        merged.set(item.id, item);
      }
    } catch (err) {
      failed++;
      logger.warn("mission_context_project_insights_fetch_failed", {
        missionId,
        habitatId,
        err: getErrorMessage(err),
      });
    }
  }
  const status = failed === 0 ? undefined : failed === batches ? "failed" : "partial";
  if (batches === 1 && failed === 0) {
    // One batch already arrives in the list's own order, whatever spelling its timestamps carry.
    return { items: [...merged.values()] };
  }
  return {
    items: [...merged.values()].sort(newestFirst).slice(0, PROJECT_INSIGHTS_LIMIT),
    ...(status && { status }),
  };
}

export interface MissionContextClients {
  mission: MissionClient;
  pulse: PulseClient;
  insight: InsightClient;
  skill: SkillClient;
}

export async function composeMissionContext(
  clients: MissionContextClients,
  rawMissionId: string,
): Promise<MissionContext> {
  const missionId = normalizeMissionId(rawMissionId);
  const details = await clients.mission.getMissionDetails(missionId);

  const depIds = details.dependencies?.dependsOn ?? [];
  const blockIds = details.dependencies?.blocks ?? [];

  const [depResults, blockResults, pulseDigest, insights, skillResult] = await Promise.all([
    Promise.all(
      depIds.map((id) =>
        clients.mission
          .getMission(id)
          .then((res) => res.mission)
          .catch((err) => {
            logger.warn("mission_context_dependency_fetch_failed", {
              missionId,
              dependencyMissionId: id,
              err: getErrorMessage(err),
            });
            return undefined;
          }),
      ),
    ),
    Promise.all(
      blockIds.map((id) =>
        clients.mission
          .getMission(id)
          .then((res) => res.mission)
          .catch((err) => {
            logger.warn("mission_context_blocking_fetch_failed", {
              missionId,
              blockingMissionId: id,
              err: getErrorMessage(err),
            });
            return undefined;
          }),
      ),
    ),
    clients.pulse.getPulseDigest(missionId).catch((err) => {
      logger.warn("mission_context_pulse_digest_fetch_failed", {
        missionId,
        err: getErrorMessage(err),
      });
      return undefined;
    }),
    (async () => {
      const habitatId = details.mission.habitatId;
      try {
        return await fetchProjectInsights(
          clients.insight,
          missionId,
          habitatId,
          buildRelevanceTags(details.mission),
        );
      } catch (err) {
        // Nothing could be read (e.g. a malformed label), which must not pass for "no insight matched".
        logger.warn("mission_context_project_insights_fetch_failed", {
          missionId,
          habitatId,
          err: getErrorMessage(err),
        });
        return { items: [], status: "failed" as const };
      }
    })(),
    clients.skill
      .getHabitatSkill(details.mission.habitatId)
      .then((res) =>
        res?.skill
          ? {
              content: res.skill.content,
              signalCount: res.skill.signalCount,
              avgStrength: res.skill.avgStrength,
            }
          : undefined,
      )
      .catch((err) => {
        logger.warn("mission_context_habitat_skill_fetch_failed", {
          missionId,
          habitatId: details.mission.habitatId,
          err: getErrorMessage(err),
        });
        return undefined;
      }),
  ]);

  return {
    mission: details.mission,
    tasks: details.tasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      result: t.result,
      artifacts: t.artifacts,
      assignedAgentId: t.assignedAgentId,
    })),
    dependencies: depResults.filter((m): m is MissionWithProgress => m !== undefined),
    blocking: blockResults.filter((m): m is MissionWithProgress => m !== undefined),
    pulse: pulseDigest,
    projectInsights: insights.items,
    ...(insights.status && { projectInsightsStatus: insights.status }),
    skill: skillResult,
  };
}
