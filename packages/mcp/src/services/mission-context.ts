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

// ponytail: Date.parse keeps whole milliseconds and the server writes millisecond ISO timestamps, so the
// two orders agree here; mirror the route's SQL normalization if a finer-grained writer ever appears.
function instant(timestamp: string): number {
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? -Infinity : parsed;
}

/** The Insights list's order: `promotedAt` descending, then `id` descending by binary comparison. */
function newestFirst(a: ProjectInsight, b: ProjectInsight): number {
  const aInstant = instant(a.promotedAt);
  const bInstant = instant(b.promotedAt);
  if (aInstant !== bInstant) return bInstant - aInstant;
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
