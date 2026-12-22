import { sql } from "drizzle-orm";
import type { getDb } from "../../db/index.js";
import { taskEvents } from "../../db/schema/index.js";
import { buildCoarseTimestampPredicates, normalizeTimestampBound, normalizedTimestampSql } from "./stats-helpers.js";

interface ReviewScope {
  habitatId?: string;
  startDate?: string;
  endDate?: string;
  agentId?: string;
}

interface ReviewCounts {
  submissions: number;
  approvals: number;
  rejections: number;
}

export function reviewRates(counts: ReviewCounts | undefined) {
  if (!counts?.submissions) return { approvalRate: null, rejectionRate: null };
  const { approvals, rejections, submissions } = counts;
  return {
    approvalRate: Math.round((approvals / submissions) * 100) / 100,
    rejectionRate: Math.round((rejections / submissions) * 100) / 100,
  };
}

const humanOrAgentDecision = sql`action IN ('approved', 'rejected')
  AND actor_type IN ('agent', 'human') AND (to_status IS NULL OR to_status = action)`;

function scopedReviewTasks({ habitatId, startDate, endDate, agentId }: ReviewScope) {
  if (agentId) {
    return sql`SELECT DISTINCT task_id FROM task_events
      WHERE action = 'submitted' AND actor_type = 'agent' AND actor_id = ${agentId}`;
  }
  if (!habitatId && !startDate && !endDate) return undefined;

  const decisionAt = normalizedTimestampSql(taskEvents.timestamp);
  const decisionBounds = buildCoarseTimestampPredicates(taskEvents.timestamp, { since: startDate });
  if (endDate) {
    // An offset can place an in-scope UTC instant on the next stored calendar day.
    decisionBounds.push(sql`${taskEvents.timestamp} < date(${endDate}, '+2 days')`);
  }
  const decisionHabitat = sql`CASE WHEN json_valid(task_events.metadata)
    THEN json_extract(task_events.metadata, '$.reviewAttempt.habitatId') END`;

  return sql`
    SELECT task_id FROM task_events
    WHERE action = 'submitted' AND actor_type = 'agent'
      AND from_status = 'in_progress' AND to_status = 'submitted'
      AND CASE WHEN json_valid(metadata) THEN
        1 = 1
        ${habitatId ? sql`AND json_extract(metadata, '$.reviewAttempt.habitatId') = ${habitatId}` : sql.empty()}
        ${startDate ? sql`AND json_extract(metadata, '$.reviewAttempt.submittedAt') >= ${normalizeTimestampBound(startDate)}` : sql.empty()}
        ${endDate ? sql`AND json_extract(metadata, '$.reviewAttempt.submittedAt') <= ${normalizeTimestampBound(endDate)}` : sql.empty()}
      END
    UNION
    SELECT task_events.task_id
    FROM task_events ${decisionBounds.length ? sql`INDEXED BY idx_task_events_timestamp` : sql.empty()}
    ${habitatId ? sql`LEFT JOIN tasks t ON t.id = task_events.task_id
      LEFT JOIN missions m ON m.id = t.mission_id` : sql.empty()}
    WHERE ${humanOrAgentDecision}
      ${decisionBounds.length ? sql`AND ${sql.join(decisionBounds, sql` AND `)}` : sql.empty()}
      ${startDate ? sql`AND ${decisionAt} >= ${normalizeTimestampBound(startDate)}` : sql.empty()}
      ${endDate ? sql`AND ${decisionAt} <= ${normalizeTimestampBound(endDate)}` : sql.empty()}
      ${habitatId ? sql`AND COALESCE(${decisionHabitat}, m.habitat_id) = ${habitatId}` : sql.empty()}
  `;
}

/**
 * One denominator entry per identifiable Agent submission. The scope filter
 * is applied after linkage, so an out-of-scope linked decision never becomes
 * an unresolved decision. The separate diagnostic uses decision scope.
 * The scoped seed narrows Tasks only. Read all relevant events on those Tasks
 * to retain later decisions and conflicts outside the requested window.
 */
export function queryReviewRates(
  db: ReturnType<typeof getDb>,
  scope: ReviewScope = {},
) {
  const { habitatId, startDate, endDate, agentId } = scope;
  const candidateTasks = scopedReviewTasks(scope);
  const rows = db.all<ReviewCounts & { agentId: string | null; unresolved: number }>(sql`
    WITH
    ${candidateTasks ? sql`candidate_tasks AS MATERIALIZED (${candidateTasks}),` : sql.empty()}
    review_events AS MATERIALIZED (
      SELECT id, task_events.task_id, action, actor_type, actor_id, from_status, to_status,
        ${normalizedTimestampSql(taskEvents.timestamp)} AS event_at,
        CASE WHEN json_valid(metadata) THEN
          CASE WHEN json_type(metadata, '$.reviewAttempt') = 'object'
            THEN json_extract(metadata, '$.reviewAttempt') END END AS attempt
      FROM ${candidateTasks
        ? sql`candidate_tasks CROSS JOIN task_events INDEXED BY idx_task_events_task_id
            ON task_events.task_id = candidate_tasks.task_id`
        : sql`task_events`}
      WHERE (action = 'submitted' AND actor_type IN ('agent', 'remote_orcy', 'remote_human'))
        OR (${humanOrAgentDecision})
    ), evidence AS MATERIALIZED (
      SELECT *,
        CASE WHEN json_type(attempt, '$.generation') = 'integer'
          THEN json_extract(attempt, '$.generation') END AS generation,
        CASE WHEN json_type(attempt, '$.round') = 'integer'
          THEN json_extract(attempt, '$.round') END AS round,
        json_extract(attempt, '$.habitatId') AS habitat_id,
        json_extract(attempt, '$.submittedAt') AS submitted_at
      FROM review_events
    ), distinct_submissions AS (
      SELECT DISTINCT task_id, generation, round, actor_type, actor_id, habitat_id, submitted_at
      FROM evidence
      WHERE action = 'submitted' AND from_status = 'in_progress' AND to_status = 'submitted'
        AND generation >= 0 AND round >= 0 AND actor_id <> ''
        AND typeof(submitted_at) = 'text' AND strftime('%Y-%m-%dT%H:%M:%fZ', submitted_at) = submitted_at
    ), submissions AS (
      SELECT task_id, generation, round, actor_type, actor_id, habitat_id, submitted_at
      FROM distinct_submissions
      GROUP BY task_id, generation, round
      HAVING COUNT(*) = 1
    ), terminal_outcomes AS (
      SELECT task_id, generation, round, MIN(action) AS outcome,
        COUNT(DISTINCT action) = 1
          AND COUNT(DISTINCT actor_type) = 1
          AND COUNT(DISTINCT actor_id) = 1 AND MIN(actor_id) <> '' AS unambiguous
      FROM evidence
      WHERE action IN ('approved', 'rejected') AND from_status = 'submitted' AND to_status = action
        AND generation >= 0 AND round >= 0
      GROUP BY task_id, generation, round
    )
    SELECT s.actor_id AS agentId, COUNT(*) AS submissions,
      COUNT(CASE WHEN d.unambiguous AND d.outcome = 'approved' THEN 1 END) AS approvals,
      COUNT(CASE WHEN d.unambiguous AND d.outcome = 'rejected' THEN 1 END) AS rejections,
      0 AS unresolved
    FROM submissions s
    LEFT JOIN terminal_outcomes d USING (task_id, generation, round)
    WHERE s.actor_type = 'agent'
      ${agentId ? sql`AND s.actor_id = ${agentId}` : sql.empty()}
      ${habitatId ? sql`AND s.habitat_id = ${habitatId}` : sql.empty()}
      ${startDate ? sql`AND s.submitted_at >= ${normalizeTimestampBound(startDate)}` : sql.empty()}
      ${endDate ? sql`AND s.submitted_at <= ${normalizeTimestampBound(endDate)}` : sql.empty()}
    GROUP BY s.actor_id
    ${agentId ? sql.empty() : sql`
      UNION ALL
      SELECT NULL, 0, 0, 0, COUNT(*)
      FROM (
        SELECT DISTINCT e.task_id, e.generation, e.round,
          CASE WHEN e.generation IS NULL OR e.round IS NULL
            OR e.from_status IS NOT 'submitted' OR e.to_status IS NOT e.action THEN e.id END AS unkeyed_id
        FROM evidence e
        LEFT JOIN submissions s USING (task_id, generation, round)
        LEFT JOIN terminal_outcomes d USING (task_id, generation, round)
        LEFT JOIN tasks t ON t.id = e.task_id
        LEFT JOIN missions m ON m.id = t.mission_id
        WHERE e.action IN ('approved', 'rejected')
          AND (s.task_id IS NULL OR d.unambiguous IS NOT 1
            OR e.from_status IS NOT 'submitted' OR e.to_status IS NOT e.action)
          ${habitatId ? sql`AND COALESCE(e.habitat_id, m.habitat_id) = ${habitatId}` : sql.empty()}
          ${startDate ? sql`AND e.event_at >= ${normalizeTimestampBound(startDate)}` : sql.empty()}
          ${endDate ? sql`AND e.event_at <= ${normalizeTimestampBound(endDate)}` : sql.empty()}
      )
    `}
  `);

  const byAgent = new Map<string, ReviewCounts>();
  let unresolvedReviewDecisions = 0;
  for (const row of rows) {
    if (row.agentId === null) unresolvedReviewDecisions = row.unresolved;
    else byAgent.set(row.agentId, row);
  }
  return { byAgent, unresolvedReviewDecisions };
}
