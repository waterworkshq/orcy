/**
 * Direct-SSE drain, retry/ack, lifecycle, and delivered-row retention for the
 * durable Mission transition broadcast outbox.
 *
 * Scope: ONLY `mission.status_changed`, `mission.moved`, `mission.progress`.
 * Drain delivers direct SSE exclusively through `sseBroadcaster.publishToClients`
 * (never `publish`) so external webhook/chat/automation fanout — fired ONCE
 * post-commit via `publishFanout` — is never replayed by drain.
 *
 * Acknowledgment = synchronous client handler invocation returning without
 * throw, persisted via guarded `acknowledged_at` UPDATE with NO `await`
 * between `SELECT` → `publishToClients` → `ack UPDATE` on the single JS
 * thread. Handler-returned promises are not awaited: ack is invocation, never
 * browser receipt. Passes are per-Mission bounded loops, serialized per
 * Mission in-process against re-entrant kicks, while independent Missions run
 * independently in the same pass. No cross-Mission order is claimed.
 *
 * No module-load timer: the interval is created only by `startMissionOutboxDrain()`
 * (wired to server startup in `index.ts`) and cleared by `stopMissionOutboxDrain()`
 * on server close, with `unref()` and a `stopping` flag.
 */
import { isDatabaseInitialized } from "../db/index.js";
import { logger } from "../lib/logger.js";
import { getHabitatEventRetention } from "../repositories/auditArchival.js";
import {
  acknowledgeMissionOutbox,
  getNextUnackedMissionOutbox,
  listDeliveredOutboxHabitatIds,
  listPendingOutboxMissionIds,
  pruneDeliveredMissionOutboxBefore,
  recordMissionOutboxFailure,
  type EnqueuedMissionOutbox,
  type MissionOutboxRow,
} from "../repositories/missionOutbox.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import type { SSEEvent } from "../models/index.js";
import { daysAgoISO } from "./analyticsDate.js";

const DRAIN_INTERVAL_MS = 1_000;
const RETENTION_INTERVAL_MS = 60_000;
const MAX_ROWS_PER_MISSION_PER_PASS = 100;

let timer: ReturnType<typeof setInterval> | null = null;
let stopping = false;
let lastRetentionAt = 0;
const activeMissions = new Set<string>();

function buildOutboxSseEvent(row: MissionOutboxRow): SSEEvent {
  const base = JSON.parse(row.payload) as Record<string, unknown>;
  return {
    type: row.eventType,
    data: { ...base, eventId: row.id },
  } as SSEEvent;
}

function buildFanoutSseEvent(item: EnqueuedMissionOutbox): SSEEvent {
  const { id, event } = item;
  switch (event.type) {
    case "mission.status_changed":
      return { type: event.type, data: { ...event.data, eventId: id } };
    case "mission.moved":
      return { type: event.type, data: { ...event.data, eventId: id } };
    case "mission.progress":
      return { type: event.type, data: { ...event.data, eventId: id } };
  }
}

/** Direct client publish then guarded ack — synchronous, zero `await` between. */
function publishAndAck(row: MissionOutboxRow): void {
  const event = buildOutboxSseEvent(row);
  sseBroadcaster.publishToClients(row.habitatId, event);
  acknowledgeMissionOutbox(row.id, new Date().toISOString());
}

function drainOneMission(missionId: string): void {
  for (let i = 0; i < MAX_ROWS_PER_MISSION_PER_PASS; i++) {
    const row = getNextUnackedMissionOutbox(missionId);
    if (!row) return;
    try {
      publishAndAck(row);
    } catch (err) {
      const cause = (err as { cause?: unknown } | null)?.cause;
      const rawMessage = cause instanceof Error ? cause.message : err instanceof Error ? err.message : String(err);
      const message = rawMessage.slice(0, 500);
      try {
        recordMissionOutboxFailure(row.id, message);
      } catch (persistErr) {
        logger.warn({ err: persistErr, outboxId: row.id, missionId: row.missionId }, "Mission outbox failure update failed");
      }
      logger.warn(
        { err, outboxId: row.id, missionId: row.missionId, attempts: row.attempts + 1, eventType: row.eventType },
        "Mission outbox direct SSE delivery failed",
      );
      throw err;
    }
  }
}

function runSerializedMission(missionId: string): void {
  if (activeMissions.has(missionId)) return;
  activeMissions.add(missionId);
  try {
    drainOneMission(missionId);
  } finally {
    activeMissions.delete(missionId);
  }
}

function drainMissions(ids: readonly string[]): void {
  for (const missionId of ids) {
    try {
      runSerializedMission(missionId);
    } catch {
      continue;
    }
  }
}

/**
 * Runs one bounded drain pass over pending Missions (or one named Mission).
 * Side effects complete synchronously before the returned promise resolves;
 * never rejects on a row failure (failure is recorded in DB + `logger.warn`).
 */
export function drainMissionOutboxOnce(missionId?: string): Promise<void> {
  if (!isDatabaseInitialized()) return Promise.resolve();
  try {
    const ids = missionId ? [missionId] : listPendingOutboxMissionIds();
    drainMissions(ids);
  } catch (err) {
    logger.warn({ err }, "Mission outbox drain pass failed");
  }
  return Promise.resolve();
}

/** Immediate post-commit drain kick for committed unacknowledged rows. */
export function kickMissionOutboxDrain(missionId?: string): Promise<void> {
  return drainMissionOutboxOnce(missionId);
}

/**
 * Post-commit external fanout ONCE per committed outbox item on the existing
 * best-effort non-handler bus (`publishFanout`), then an immediate drain kick
 * scoped to the committed Mission (`items` all belong to one Mission unit's
 * `missionId`; empty `items` does not kick). External fanout errors never block
 * the kick. The 1s worker tick and boot recovery pass drain ALL pending
 * Missions; a commit's synchronous kick never touches other Missions' rows.
 */
export function fanOutCommittedMissionEvents(
  habitatId: string,
  items: readonly EnqueuedMissionOutbox[],
): void {
  for (const item of items) {
    try {
      sseBroadcaster.publishFanout(habitatId, buildFanoutSseEvent(item));
    } catch (err) {
      logger.warn(
        { err, outboxId: item.id, missionId: item.event.data.missionId },
        "Mission outbox external fanout failed",
      );
    }
  }
  if (items.length > 0) {
    void kickMissionOutboxDrain(items[0].event.data.missionId);
  }
}

/**
 * Prunes delivered outbox rows strictly older than each Habitat's existing
 * `eventRetentionDays` window (same `getHabitatEventRetention` default of 90
 * and `daysAgoISO` cutoff computation as `archiveOldEvents`). Never deletes
 * `acknowledged_at IS NULL` rows.
 */
export function pruneDeliveredMissionOutbox(now: Date = new Date()): number {
  if (!isDatabaseInitialized()) return 0;
  let pruned = 0;
  let habitatIds: string[];
  try {
    habitatIds = listDeliveredOutboxHabitatIds();
  } catch (err) {
    logger.warn({ err }, "Mission outbox delivered-row habitat listing failed");
    return 0;
  }
  for (const habitatId of habitatIds) {
    try {
      const days = getHabitatEventRetention(habitatId)?.eventRetentionDays ?? 90;
      const cutoff = daysAgoISO(days, now);
      pruned += pruneDeliveredMissionOutboxBefore(habitatId, cutoff);
    } catch (err) {
      logger.warn({ err, habitatId }, "Mission outbox retention sweep failed for habitat");
    }
  }
  return pruned;
}

/** Starts the explicit lifecycle worker (idempotent, `unref()`d, boot drain pass). */
export function startMissionOutboxDrain(): void {
  if (timer !== null) return;
  stopping = false;
  lastRetentionAt = 0;
  void drainMissionOutboxOnce();
  timer = setInterval(() => {
    if (stopping || !isDatabaseInitialized()) return;
    void drainMissionOutboxOnce();
    const nowMs = Date.now();
    if (nowMs - lastRetentionAt >= RETENTION_INTERVAL_MS) {
      lastRetentionAt = nowMs;
      pruneDeliveredMissionOutbox(new Date(nowMs));
    }
  }, DRAIN_INTERVAL_MS);
  timer.unref?.();
}

/** Stops the worker interval and resets in-memory drain bookkeeping. */
export function stopMissionOutboxDrain(): void {
  stopping = true;
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
  activeMissions.clear();
  lastRetentionAt = 0;
}
