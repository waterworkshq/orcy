import { getDb } from "../db/index.js";
import { notificationPreferences } from "../db/schema/index.js";
import { eq, isNull, and } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { repositoryCreateError, repositoryUpsertError } from "../errors/repository.js";

export interface NotificationPreferences {
  id: string;
  userId: string;
  habitatId: string | null;
  taskAssigned: boolean;
  taskSubmitted: boolean;
  taskApproved: boolean;
  taskRejected: boolean;
  taskOverdue: boolean;
  taskMentioned: boolean;
  taskWatching: boolean;
  taskReviewAssigned: boolean;
  taskPriorityChanged: boolean;
  createdAt: string;
  updatedAt: string;
}

export const DEFAULT_PREFS = {
  taskAssigned: 1,
  taskSubmitted: 1,
  taskApproved: 0,
  taskRejected: 1,
  taskOverdue: 1,
  taskMentioned: 1,
  taskWatching: 1,
  taskReviewAssigned: 1,
  taskPriorityChanged: 1,
} as const;

type PreferenceField = keyof typeof DEFAULT_PREFS;
type PreferenceUpdates = Partial<Pick<NotificationPreferences, PreferenceField>>;
type StoredPreferences = typeof notificationPreferences.$inferSelect;

const PREFERENCE_FIELDS = Object.keys(DEFAULT_PREFS) as PreferenceField[];

function preferenceScope(userId: string, habitatId: string | null) {
  return and(
    eq(notificationPreferences.userId, userId),
    habitatId === null ? isNull(notificationPreferences.habitatId) : eq(notificationPreferences.habitatId, habitatId),
  );
}

function findStoredPreferences(userId: string, habitatId: string | null): StoredPreferences | undefined {
  return getDb().select().from(notificationPreferences).where(preferenceScope(userId, habitatId)).all()[0];
}

function toPreferences(row: StoredPreferences): NotificationPreferences {
  return {
    ...row,
    taskAssigned: row.taskAssigned === 1,
    taskSubmitted: row.taskSubmitted === 1,
    taskApproved: row.taskApproved === 1,
    taskRejected: row.taskRejected === 1,
    taskOverdue: row.taskOverdue === 1,
    taskMentioned: row.taskMentioned === 1,
    taskWatching: row.taskWatching === 1,
    taskReviewAssigned: row.taskReviewAssigned === 1,
    taskPriorityChanged: row.taskPriorityChanged === 1,
  };
}

/** An absent row inherits global preferences. Every saved row is a complete override. */
export function getHabitatOverride(userId: string, habitatId: string): NotificationPreferences | null {
  const row = findStoredPreferences(userId, habitatId);
  return row ? toPreferences(row) : null;
}

export function clearHabitatOverride(userId: string, habitatId: string): void {
  getDb().delete(notificationPreferences).where(preferenceScope(userId, habitatId)).run();
}

export function getPreferences(userId: string, habitatId: null = null): NotificationPreferences {
  const existing = findStoredPreferences(userId, habitatId);
  if (existing) return toPreferences(existing);

  const now = new Date().toISOString();
  const row = { id: uuidv4(), userId, habitatId, ...DEFAULT_PREFS, createdAt: now, updatedAt: now };
  try {
    getDb().insert(notificationPreferences).values(row).run();
  } catch (err) {
    throw repositoryCreateError("notificationPreference", err as Error, row.id);
  }
  return toPreferences(row);
}

export function upsertPreferences(userId: string, habitatId: null | undefined, updates: PreferenceUpdates): NotificationPreferences;
export function upsertPreferences(userId: string, habitatId: string, updates: PreferenceUpdates): NotificationPreferences | null;
export function upsertPreferences(
  userId: string,
  habitatId: string | null | undefined,
  updates: PreferenceUpdates,
): NotificationPreferences | null {
  const db = getDb();
  const now = new Date().toISOString();
  const changes: Partial<Record<PreferenceField, number>> = {};
  for (const field of PREFERENCE_FIELDS) {
    if (updates[field] !== undefined) changes[field] = updates[field] ? 1 : 0;
  }

  if (habitatId == null) {
    const existing = getPreferences(userId);
    db.update(notificationPreferences).set({ ...changes, updatedAt: now })
      .where(eq(notificationPreferences.id, existing.id)).run();
    const saved = { ...existing, updatedAt: now };
    for (const field of PREFERENCE_FIELDS) {
      if (changes[field] !== undefined) saved[field] = changes[field] === 1;
    }
    return saved;
  }

  if (Object.keys(changes).length === 0) return getHabitatOverride(userId, habitatId);

  // A new override starts with the effective global values. For an existing
  // override, apply only the submitted fields in the same SQLite statement.
  const global = findStoredPreferences(userId, null) ?? DEFAULT_PREFS;
  let row: StoredPreferences;
  try {
    [row] = db.insert(notificationPreferences)
      .values({ ...global, ...changes, id: uuidv4(), userId, habitatId, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [notificationPreferences.userId, notificationPreferences.habitatId],
        set: { ...changes, updatedAt: now },
      })
      .returning()
      .all();
  } catch (err) {
    // A failed upsert may have targeted an existing row with a different ID.
    throw repositoryUpsertError("notificationPreference", err as Error);
  }
  return toPreferences(row);
}
