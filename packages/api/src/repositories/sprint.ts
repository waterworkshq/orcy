import { storedSprintEpochMs } from "../lib/storedSprint.js";
import { logger } from "../lib/logger.js";
import { getDb } from "../db/index.js";
import { sprints, missions } from "../db/schema/index.js";
import { eq, and, sql } from "drizzle-orm";
import type { CarryOverPolicy, Sprint } from "@orcy/shared";
import { v4 as uuid } from "uuid";
import {
  repositoryCreateError,
  repositoryNotFoundError,
  repositoryUpdateError,
  repositoryDeleteError,
  repositoryTransactionError,
} from "../errors/repository.js";

export function getByHabitatId(habitatId: string): Sprint[] {
  const db = getDb();
  return db.select().from(sprints).where(eq(sprints.habitatId, habitatId)).all() as Sprint[];
}

export function getById(id: string): Sprint | null {
  const db = getDb();
  const row = db.select().from(sprints).where(eq(sprints.id, id)).get();
  return (row as Sprint) ?? null;
}

export function getActiveForHabitat(habitatId: string): Sprint | null {
  const db = getDb();
  const row = db
    .select()
    .from(sprints)
    .where(and(eq(sprints.habitatId, habitatId), eq(sprints.status, "active")))
    .get();
  return (row as Sprint) ?? null;
}

export function create(
  habitatId: string,
  data: {
    name: string;
    goal?: string;
    startDate: string;
    endDate: string;
    capacityMinutes?: number | null;
    notes?: string;
    createdBy: string;
  },
): Sprint {
  const db = getDb();
  const id = uuid();
  const now = new Date().toISOString();

  try {
    db.insert(sprints)
      .values({
        id,
        habitatId,
        name: data.name,
        goal: data.goal ?? "",
        startDate: data.startDate,
        endDate: data.endDate,
        status: "planning",
        committedMissionIds: [],
        completedMissionIds: [],
        capacityMinutes: data.capacityMinutes ?? null,
        notes: data.notes ?? "",
        createdBy: data.createdBy,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  } catch (err) {
    throw repositoryCreateError("sprint", err as Error, id);
  }

  const result = getById(id);
  if (!result) throw repositoryNotFoundError("sprint", id);
  return result;
}

export function update(
  id: string,
  data: {
    name?: string;
    goal?: string;
    startDate?: string;
    endDate?: string;
    capacityMinutes?: number | null;
    notes?: string;
  },
): Sprint | null {
  const db = getDb();
  const now = new Date().toISOString();

  const existing = getById(id);
  if (!existing) return null;

  const values: Partial<typeof sprints.$inferInsert> = { updatedAt: now };
  if (data.name !== undefined) values.name = data.name;
  if (data.goal !== undefined) values.goal = data.goal;
  if (data.startDate !== undefined) values.startDate = data.startDate;
  if (data.endDate !== undefined) values.endDate = data.endDate;
  if (data.capacityMinutes !== undefined) values.capacityMinutes = data.capacityMinutes;
  if (data.notes !== undefined) values.notes = data.notes;

  try {
    db.update(sprints).set(values).where(eq(sprints.id, id)).run();
  } catch (err) {
    throw repositoryUpdateError("sprint", err as Error, id);
  }
  return getById(id);
}

function isWriterContention(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_BUSY_RECOVERY") return true;
    const next = (cur as { cause?: unknown }).cause;
    if (next === cur) break;
    cur = next;
  }
  return false;
}

/** Atomically checks and starts a sprint while holding SQLite's writer reservation. */
export function start(id: string):
  | { outcome: "started"; sprint: Sprint }
  | { outcome: "not_found" }
  | { outcome: "not_planning" }
  | { outcome: "active_exists" }
  | { outcome: "busy" } {
  const db = getDb();
  try {
    return db.transaction((tx) => {
      const existing = tx.select().from(sprints).where(eq(sprints.id, id)).get();
      if (!existing) return { outcome: "not_found" } as const;
      if (existing.status !== "planning") return { outcome: "not_planning" } as const;
      const active = tx.select({ id: sprints.id }).from(sprints)
        .where(and(eq(sprints.habitatId, existing.habitatId), eq(sprints.status, "active"))).get();
      if (active) return { outcome: "active_exists" } as const;
      const updated = tx.update(sprints).set({ status: "active", updatedAt: new Date().toISOString() })
        .where(eq(sprints.id, id)).returning().get();
      return { outcome: "started", sprint: updated as Sprint } as const;
    }, { behavior: "immediate" });
  } catch (err) {
    if (isWriterContention(err)) {
      logger.warn(
        { err, sprintId: id },
        "Sprint start aborted by SQLite writer contention; returning retryable busy",
      );
      return { outcome: "busy" as const };
    }
    throw repositoryTransactionError("sprint", err as Error, id);
  }
}

export function remove(id: string): boolean {
  const db = getDb();
  try {
    const result = db.delete(sprints).where(eq(sprints.id, id)).run();
    return result.changes > 0;
  } catch (err) {
    throw repositoryDeleteError("sprint", err as Error, id);
  }
}

export function addMission(sprintId: string, missionId: string): Sprint | null {
  const db = getDb();
  const sprint = getById(sprintId);
  if (!sprint) return null;

  const committed = [...sprint.committedMissionIds];
  if (!committed.includes(missionId)) {
    committed.push(missionId);
  }

  const now = new Date().toISOString();
  try {
    db.transaction((tx) => {
      tx.update(sprints)
        .set({ committedMissionIds: committed, updatedAt: now })
        .where(eq(sprints.id, sprintId))
        .run();
      tx.update(missions).set({ sprintId }).where(eq(missions.id, missionId)).run();
    });
  } catch (err) {
    throw repositoryTransactionError("sprint", err as Error, sprintId);
  }

  return getById(sprintId);
}

export function removeMission(sprintId: string, missionId: string): Sprint | null {
  const db = getDb();
  const sprint = getById(sprintId);
  if (!sprint) return null;

  const committed = sprint.committedMissionIds.filter((id) => id !== missionId);
  const now = new Date().toISOString();

  try {
    db.transaction((tx) => {
      tx.update(sprints)
        .set({ committedMissionIds: committed, updatedAt: now })
        .where(eq(sprints.id, sprintId))
        .run();
      tx.update(missions)
        .set({ sprintId: null })
        .where(and(eq(missions.id, missionId), eq(missions.sprintId, sprintId)))
        .run();
    });
  } catch (err) {
    throw repositoryTransactionError("sprint", err as Error, sprintId);
  }

  return getById(sprintId);
}

export function getExpiredActiveSprintIds(): string[] {
  const db = getDb();
  const now = Date.now();
  // Read only the fields needed to compare instants. Completion loads the
  // selected Sprints through its normal path, including their mission lists.
  return db
    .select({ id: sprints.id, endDate: sprints.endDate })
    .from(sprints)
    .where(eq(sprints.status, "active"))
    .all()
    .flatMap(({ id, endDate }) => {
      const endMs = storedSprintEpochMs(endDate);
      return endMs !== null && endMs < now ? [id] : [];
    });
}

export function markMissionsCompleted(sprintId: string, missionIds: string[]): void {
  const db = getDb();
  const sprint = getById(sprintId);
  if (!sprint) return;

  const completed = [...new Set([...sprint.completedMissionIds, ...missionIds])];
  const now = new Date().toISOString();

  try {
    db.transaction((tx) => {
      tx.update(sprints)
        .set({ completedMissionIds: completed, updatedAt: now })
        .where(eq(sprints.id, sprintId))
        .run();
    });
  } catch (err) {
    throw repositoryTransactionError("sprint", err as Error, sprintId);
  }
}

export function getOverlappingForHabitat(
  habitatId: string,
  startDate: string,
  endDate: string,
): Sprint | null {
  const db = getDb();
  const row = db
    .select()
    .from(sprints)
    .where(
      and(
        eq(sprints.habitatId, habitatId),
        sql`${sprints.startDate} < ${endDate}`,
        sql`${sprints.endDate} > ${startDate}`,
      ),
    )
    .get();
  return (row as Sprint) ?? null;
}

export function deleteSprintAndDetachMissions(sprintId: string, missionIds: string[]): void {
  const db = getDb();
  try {
    db.transaction((tx) => {
      for (const missionId of missionIds) {
        tx.update(missions)
          .set({ sprintId: null })
          .where(and(eq(missions.id, missionId), eq(missions.sprintId, sprintId)))
          .run();
      }
      tx.delete(sprints).where(eq(sprints.id, sprintId)).run();
    });
  } catch (err) {
    throw repositoryTransactionError("sprint", err as Error, sprintId);
  }
}

export function cancelSprintAndDetachMissions(sprintId: string, missionIds: string[]): void {
  const db = getDb();
  const now = new Date().toISOString();
  try {
    db.transaction((tx) => {
      for (const missionId of missionIds) {
        tx.update(missions)
          .set({ sprintId: null })
          .where(and(eq(missions.id, missionId), eq(missions.sprintId, sprintId)))
          .run();
      }
      tx.update(sprints)
        .set({ status: "cancelled", updatedAt: now })
        .where(eq(sprints.id, sprintId))
        .run();
    });
  } catch (err) {
    throw repositoryTransactionError("sprint", err as Error, sprintId);
  }
}

export interface CompleteSprintTransactionInput {
  sprintId: string;
  completedMissionIds: string[];
  carryOver: {
    policy: CarryOverPolicy;
    habitatId: string;
    currentSprintId: string;
    nextSprintId: string | null;
    incompleteMissionIds: string[];
  };
  now: string;
}

export function completeSprintTransaction(input: CompleteSprintTransactionInput): void {
  const db = getDb();
  const { sprintId, completedMissionIds, carryOver, now } = input;
  const { policy, incompleteMissionIds, nextSprintId } = carryOver;

  try {
    db.transaction((tx) => {
      const current = tx
        .select({ status: sprints.status })
        .from(sprints)
        .where(eq(sprints.id, sprintId))
        .get();
      if (!current || current.status !== "active") {
        throw new Error("SPRINT_NOT_ACTIVE");
      }

      if (incompleteMissionIds.length > 0) {
        if (policy === "backlog") {
          for (const missionId of incompleteMissionIds) {
            tx.update(missions)
              .set({ sprintId: null })
              .where(and(eq(missions.id, missionId), eq(missions.sprintId, sprintId)))
              .run();
          }
          const sprint = tx.select().from(sprints).where(eq(sprints.id, sprintId)).get() as
            | Sprint
            | undefined;
          if (sprint) {
            const remaining = sprint.committedMissionIds.filter(
              (id) => !incompleteMissionIds.includes(id),
            );
            tx.update(sprints)
              .set({ committedMissionIds: remaining })
              .where(eq(sprints.id, sprintId))
              .run();
          }
        } else if (policy === "next_sprint" && nextSprintId) {
          for (const missionId of incompleteMissionIds) {
            const sprint = tx.select().from(sprints).where(eq(sprints.id, nextSprintId)).get() as
              | Sprint
              | undefined;
            if (!sprint) continue;
            const committed = [...sprint.committedMissionIds];
            if (!committed.includes(missionId)) committed.push(missionId);
            tx.update(sprints)
              .set({ committedMissionIds: committed })
              .where(eq(sprints.id, nextSprintId))
              .run();
            tx.update(missions)
              .set({ sprintId: nextSprintId })
              .where(eq(missions.id, missionId))
              .run();
          }
        } else if (policy === "next_sprint" && !nextSprintId) {
          for (const missionId of incompleteMissionIds) {
            tx.update(missions)
              .set({ sprintId: null })
              .where(and(eq(missions.id, missionId), eq(missions.sprintId, sprintId)))
              .run();
          }
        }
      }

      const sprint = tx.select().from(sprints).where(eq(sprints.id, sprintId)).get() as
        | Sprint
        | undefined;
      if (sprint) {
        const completed = [...new Set([...sprint.completedMissionIds, ...completedMissionIds])];
        tx.update(sprints)
          .set({ completedMissionIds: completed, updatedAt: now })
          .where(eq(sprints.id, sprintId))
          .run();
      }

      tx.update(sprints)
        .set({ status: "completed", updatedAt: now })
        .where(eq(sprints.id, sprintId))
        .run();
    });
  } catch (err) {
    throw repositoryTransactionError("sprint", err as Error, sprintId);
  }
}
