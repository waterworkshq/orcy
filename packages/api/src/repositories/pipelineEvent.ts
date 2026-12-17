import { getDb } from "../db/index.js";
import { pipelineEvents, tasks, missions } from "../db/schema/index.js";
import { eq, and, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import type { PipelineEvent } from "../models/index.js";
import {
  repositoryCreateError,
  repositoryNotFoundError,
  repositoryUpdateError,
  repositoryDeleteError,
} from "../errors/repository.js";

const LEGACY_UPDATED_AT_PLACEHOLDER = "(datetime('now'))";

export function pipelineEventUpdatedAt(updatedAt: string | null, createdAt: string | null): string | null {
  if (updatedAt !== LEGACY_UPDATED_AT_PLACEHOLDER) return updatedAt;
  return createdAt !== null && Number.isFinite(Date.parse(createdAt)) ? createdAt : null;
}

function mapPipelineEvent(row: typeof pipelineEvents.$inferSelect): PipelineEvent {
  return { ...row, updatedAt: pipelineEventUpdatedAt(row.updatedAt, row.createdAt) } as PipelineEvent;
}

export function createPipelineEvent(pe: {
  taskId: string;
  provider: "github" | "gitlab";
  repo: string;
  runId: string;
  status: PipelineEvent["status"];
  branch: string;
  commitSha?: string | null;
  metadata?: Record<string, unknown> | null;
}): PipelineEvent {
  const db = getDb();
  const id = uuid();
  const now = new Date().toISOString();

  try {
    db.insert(pipelineEvents)
      .values({
        id,
        taskId: pe.taskId,
        provider: pe.provider,
        repo: pe.repo,
        runId: pe.runId,
        status: pe.status,
        branch: pe.branch,
        commitSha: pe.commitSha ?? null,
        ...(pe.metadata !== undefined ? { metadata: pe.metadata } : {}),
        createdAt: now,
        updatedAt: now,
      })
      .run();
  } catch (err) {
    throw repositoryCreateError("pipelineEvent", err as Error, id);
  }

  const created = getById(id);
  if (!created) {
    throw repositoryNotFoundError("pipelineEvent", id);
  }
  return created;
}

export function getById(id: string): PipelineEvent | null {
  const db = getDb();
  const rows = db.select().from(pipelineEvents).where(eq(pipelineEvents.id, id)).all();
  return rows.length > 0 ? mapPipelineEvent(rows[0]) : null;
}

export function getAll(options?: { limit?: number }): PipelineEvent[] {
  const db = getDb();
  const limit = options?.limit ?? 1000;
  return db
    .select()
    .from(pipelineEvents)
    .orderBy(sql`${pipelineEvents.createdAt} DESC`)
    .limit(limit)
    .all()
    .map(mapPipelineEvent);
}

export function getByTaskId(taskId: string): PipelineEvent[] {
  const db = getDb();
  return db
    .select()
    .from(pipelineEvents)
    .where(eq(pipelineEvents.taskId, taskId))
    .orderBy(sql`${pipelineEvents.createdAt} DESC`)
    .all()
    .map(mapPipelineEvent);
}

export function findByProviderAndRunId(
  provider: "github" | "gitlab",
  repo: string,
  runId: string,
): PipelineEvent | null {
  const db = getDb();
  const rows = db
    .select()
    .from(pipelineEvents)
    .where(
      and(
        eq(pipelineEvents.provider, provider),
        eq(pipelineEvents.repo, repo),
        eq(pipelineEvents.runId, runId),
      ),
    )
    .all();
  return rows.length > 0 ? mapPipelineEvent(rows[0]) : null;
}

/**
 * Looks up a pipeline event by `(provider, repo, runId)` scoped to `habitatId`
 * via authoritative `pipeline_events -> tasks -> missions` ancestry so rows
 * from other habitats with matching provider/repo/runId are never returned or
 * allowed to shadow this habitat's row.
 */
export function findByProviderAndRunIdForHabitat(
  provider: "github" | "gitlab",
  repo: string,
  runId: string,
  habitatId: string,
  taskId?: string,
): PipelineEvent | null {
  const db = getDb();
  const conditions = [
    eq(pipelineEvents.provider, provider),
    eq(pipelineEvents.repo, repo),
    eq(pipelineEvents.runId, runId),
    eq(missions.habitatId, habitatId),
  ];
  if (taskId) {
    conditions.push(eq(pipelineEvents.taskId, taskId));
  }
  const rows = db
    .select({ pipelineEvent: pipelineEvents })
    .from(pipelineEvents)
    .innerJoin(tasks, eq(pipelineEvents.taskId, tasks.id))
    .innerJoin(missions, eq(tasks.missionId, missions.id))
    .where(and(...conditions))
    .limit(1)
    .all();
  return rows.length > 0 ? mapPipelineEvent(rows[0].pipelineEvent) : null;
}

export function updatePipelineEvent(
  id: string,
  updates: {
    status?: PipelineEvent["status"];
    commitSha?: string;
    metadata?: Record<string, unknown> | null;
  },
): PipelineEvent | null {
  const db = getDb();
  const setValues: Partial<typeof pipelineEvents.$inferInsert> = {};

  if (updates.status !== undefined) setValues.status = updates.status;
  if (updates.commitSha !== undefined) setValues.commitSha = updates.commitSha;
  if (updates.metadata !== undefined) setValues.metadata = updates.metadata;

  if (Object.keys(setValues).length === 0) return getById(id);

  setValues.updatedAt = new Date().toISOString();

  try {
    db.update(pipelineEvents).set(setValues).where(eq(pipelineEvents.id, id)).run();
  } catch (err) {
    throw repositoryUpdateError("pipelineEvent", err as Error, id);
  }
  return getById(id);
}

export function deleteByTaskId(taskId: string): boolean {
  const db = getDb();
  const existing = db.select().from(pipelineEvents).where(eq(pipelineEvents.taskId, taskId)).all();
  if (existing.length === 0) return false;
  try {
    db.delete(pipelineEvents).where(eq(pipelineEvents.taskId, taskId)).run();
  } catch (err) {
    throw repositoryDeleteError("pipelineEvent", err as Error, taskId);
  }
  return true;
}
