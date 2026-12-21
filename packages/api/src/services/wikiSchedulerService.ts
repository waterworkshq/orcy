import { v4 as uuid } from "uuid";
import { sql } from "drizzle-orm";
import { getDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as wikiCoverageRepo from "../repositories/wikiCoverage.js";
import * as scheduledTaskRepo from "../repositories/scheduledTask.js";
import * as scheduledTaskService from "./scheduledTaskService.js";
import { validateScheduleConfiguration } from "./scheduledTaskConfiguration.js";
import * as wikiService from "./wikiService.js";
import type { WikiSettings } from "@orcy/shared";
import type { WikiCoverageMarker } from "../repositories/wikiCoverage.js";
import type { ScheduledTask } from "../models/index.js";
import { notFound, badRequest } from "../errors.js";
import { logger } from "../lib/logger.js";

import { publishHabitatUpdate } from "./habitatService.js";
import { storedDeadlineJulianday } from "../lib/storedDeadline.js";
import { normalizedTimestampSql } from "../repositories/events/stats-helpers.js";
import {
  wikiPages,
  pulses,
  habitatSkillSignals,
  projectInsights,
} from "../db/schema/index.js";

/** Default chunk size in days for {@link triggerBootstrap} when chunking the coverage gap. */
const DEFAULT_CHUNK_DAYS = 7;

/** Stable name used to identify the wiki cadence schedule for a habitat. */
const CADENCE_SCHEDULE_NAME_PREFIX = "wiki-cadence:";

/** Returns the per-habitat cadence watermark (the `coverage_to` of the latest instant) or `null` when no markers exist; no side effects. */
export function getWatermark(habitatId: string): string | null {
  return wikiCoverageRepo.getWatermark(habitatId);
}

/**
 * Returns the coverage gap for a habitat: `{ from, to }` for the next chunk to author. `from` is
 * the watermark when one exists; otherwise the earliest `recorded_at` across the four primitive
 * tables in the habitat. `to` is `now`. If `from >= to` (no gap), the returned `from` is `to`
 * so the caller can short-circuit.
 */
export function getCoverageGap(habitatId: string): { from: string; to: string } {
  const now = new Date().toISOString();
  const watermark = getWatermark(habitatId);
  if (watermark) {
    return { from: watermark, to: now };
  }
  const earliest = earliestPrimitiveTimestamp(habitatId);
  return { from: earliest ?? now, to: now };
}

/** Insert a `no_update_needed` coverage marker for a habitat; wraps {@link wikiService.postNoUpdateNeeded}. */
export function postNoUpdateNeeded(
  habitatId: string,
  input: { from: string; to: string; reason?: string },
  createdBy: string,
): WikiCoverageMarker {
  return wikiService.postNoUpdateNeeded(habitatId, input, createdBy);
}

/** Returns the cadence config for a habitat, or `null` if the habitat has no wiki cadence set. */
export function getCadence(habitatId: string): WikiSettings | null {
  const habitat = habitatRepo.getHabitatById(habitatId);
  if (!habitat) throw notFound(`Habitat not found: ${habitatId}`);
  return habitat.wikiSettings ?? null;
}

/** Input for {@link setCadence}. */
export interface SetCadenceInput {
  enabled: boolean;
  scheduleType?: "interval" | "cron";
  intervalMinutes?: number;
  cronExpression?: string;
  timezone?: string;
}

/** The schedule half of a {@link CadencePlan}: what the enabled case must register. */
type CadenceSchedulePlan = Pick<
  scheduledTaskRepo.CreateScheduledTaskInput,
  "scheduleType" | "cronExpression" | "intervalMinutes" | "timezone" | "nextRunAt"
>;

/**
 * A fully validated cadence replacement, computed before any write. `schedule` is
 * `null` when the replacement disables the cadence (no row to register).
 */
interface CadencePlan {
  settings: Omit<WikiSettings, "scheduledTaskId" | "updatedAt">;
  schedule: CadenceSchedulePlan | null;
}

/**
 * Validates a {@link SetCadenceInput} and derives everything the write needs,
 * touching no rows. Every rejection the service can express is raised HERE —
 * missing schedule shape, missing interval, cron expression or timezone the
 * generic scheduler policy refuses, and an unrepresentable next run — so a
 * rejected replacement can never leave the habitat without its prior cadence.
 */
function planCadence(input: SetCadenceInput): CadencePlan {
  const timezone = input.timezone ?? "UTC";

  if (!input.enabled) {
    return {
      settings: {
        enabled: false,
        scheduleType: undefined,
        ...(input.intervalMinutes !== undefined ? { intervalMinutes: input.intervalMinutes } : {}),
        ...(input.cronExpression !== undefined ? { cronExpression: input.cronExpression } : {}),
        timezone,
      },
      schedule: null,
    };
  }

  const scheduleType = input.scheduleType;
  if (scheduleType === "interval") {
    if (!input.intervalMinutes || input.intervalMinutes < 1) {
      throw badRequest("intervalMinutes is required and must be >= 1 for interval cadence");
    }
  } else if (scheduleType === "cron") {
    if (!input.cronExpression) {
      throw badRequest("cronExpression is required for cron cadence");
    }
  } else {
    throw badRequest("scheduleType is required when enabled is true");
  }

  // Reuse the generic scheduled-task policy unchanged: a cadence the scheduler
  // would refuse to run (invalid cron expression, unknown timezone, absurd
  // interval) is refused at save time instead of being persisted broken.
  const scheduleError = validateScheduleConfiguration({
    scheduleType,
    cronExpression: input.cronExpression ?? null,
    intervalMinutes: input.intervalMinutes ?? null,
    scheduledAt: null,
    timezone,
  });
  if (scheduleError) throw badRequest(scheduleError);

  const nextRunAt = scheduledTaskService.calculateNextRun(
    scheduleType,
    input.cronExpression ?? null,
    input.intervalMinutes ?? null,
    timezone,
  );

  return {
    settings: {
      enabled: true,
      scheduleType,
      ...(input.intervalMinutes !== undefined ? { intervalMinutes: input.intervalMinutes } : {}),
      ...(input.cronExpression !== undefined ? { cronExpression: input.cronExpression } : {}),
      timezone,
    },
    schedule: {
      scheduleType,
      cronExpression: input.cronExpression ?? null,
      intervalMinutes: input.intervalMinutes ?? null,
      timezone,
      nextRunAt,
    },
  };
}

/**
 * Persists the cadence config and (when `enabled: true`) registers a `scheduled_tasks` row that
 * runs the cadence on the configured interval/cron. When `enabled: false`, deregisters any prior
 * schedule. Mirrors the v0.18.1 `habitats.automation_settings` precedent for per-habitat config
 * (ADR-0008: cadence is habitat-wide — no per-page config).
 *
 * **Replacement is all-or-nothing.** The replacement is validated by {@link planCadence} before
 * any write, and the settings blob and its backing schedule are then swapped in ONE immediate
 * transaction. A rejected or storage-failed replacement therefore leaves the prior enabled
 * settings and its scheduled Task exactly as they were — still registered, still runnable.
 */
export function setCadence(
  habitatId: string,
  input: SetCadenceInput,
  createdBy: string,
): WikiSettings {
  const habitat = habitatRepo.getHabitatById(habitatId);
  if (!habitat) throw notFound(`Habitat not found: ${habitatId}`);

  const plan = planCadence(input);

  const next = getDb().transaction(
    (tx): WikiSettings => {
      // The prior id is NOT the one read above: a second writer can replace the
      // cadence between that read and this lock. Resolve the CURRENT pair under
      // the write lock so the swap retires whatever is live now — never a stale
      // id — and refuse outright if the Habitat is gone.
      const current = habitatRepo.getHabitatByIdWithClient(tx, habitatId);
      if (!current) throw notFound(`Habitat not found: ${habitatId}`);
      const priorScheduleId = current.wikiSettings?.scheduledTaskId ?? null;

      // The prior registration goes first: the cadence schedule carries a stable
      // per-habitat name (`wiki-cadence:<habitatId>`), so the replacement reuses
      // that identity and must release it before taking it again.
      if (priorScheduleId) {
        scheduledTaskRepo.deleteScheduledTaskWithClient(tx, priorScheduleId);
      }

      const schedule = plan.schedule
        ? scheduledTaskRepo.createScheduledTaskWithClient(tx, {
            habitatId,
            name: `${CADENCE_SCHEDULE_NAME_PREFIX}${habitatId}`,
            description: `Wiki cadence run for habitat ${habitatId}. On due, the registered handler invokes wikiSchedulerService.runCadence to spawn wiki-authoring tasks for the current coverage gap.`,
            missionTitle: "Wiki cadence run",
            missionDescription: `Run wiki cadence for habitat ${habitatId}. Invoked automatically by the scheduled-task handler registered under the wiki-cadence handlerKey.`,
            missionPriority: "low",
            missionLabels: ["wiki", "cadence"],
            missionDomain: "wiki",
            handlerKey: scheduledTaskService.WIKI_CADENCE_HANDLER_KEY,
            tasksTemplate: [],
            createdBy,
            ...plan.schedule,
          })
        : null;

      const settings: WikiSettings = {
        ...plan.settings,
        ...(schedule ? { scheduledTaskId: schedule.id } : {}),
        updatedAt: new Date().toISOString(),
      };

      // An absent write target is a refusal, not a success: the settings write
      // matching zero rows must roll the whole swap back rather than report a
      // cadence this Habitat never persisted.
      const written = habitatRepo.updateHabitatWithClient(tx, habitatId, {
        wikiSettings: settings,
      });
      if (!written) throw notFound(`Habitat not found: ${habitatId}`);

      return settings;
    },
    { behavior: "immediate" },
  );

  // External effects (SSE) stay outside the transaction: they must observe the
  // committed pair, and a rollback must publish nothing.
  const updatedHabitat = habitatRepo.getHabitatById(habitatId);
  if (updatedHabitat) {
    publishHabitatUpdate(habitatId, updatedHabitat);
  }
  return next;
}

/**
 * Removes the cadence for a habitat — deletes the registered schedule and clears `wiki_settings`.
 *
 * **Disable is all-or-nothing**, mirroring {@link setCadence}: the current schedule id is read
 * under the write lock, then the delete and the settings clear commit in ONE immediate
 * transaction. A failed delete therefore rolls the whole disable back — the cadence stays
 * enabled and runnable — instead of clearing the settings and leaving an orphaned schedule that
 * still fires and holds the cadence's stable name.
 */
export function disableCadence(habitatId: string): void {
  const habitat = habitatRepo.getHabitatById(habitatId);
  if (!habitat) throw notFound(`Habitat not found: ${habitatId}`);

  getDb().transaction(
    (tx): void => {
      // The id is resolved under the write lock, never from the read above: a second writer can
      // replace the cadence between that read and this transaction.
      const current = habitatRepo.getHabitatByIdWithClient(tx, habitatId);
      if (!current) throw notFound(`Habitat not found: ${habitatId}`);

      const priorScheduleId = current.wikiSettings?.scheduledTaskId ?? null;
      if (priorScheduleId) {
        scheduledTaskRepo.deleteScheduledTaskWithClient(tx, priorScheduleId);
      }

      const written = habitatRepo.updateHabitatWithClient(tx, habitatId, {
        wikiSettings: null,
      });
      if (!written) throw notFound(`Habitat not found: ${habitatId}`);
    },
    { behavior: "immediate" },
  );

  // External effects stay outside the transaction: they must observe the committed pair.
  const updatedHabitat = habitatRepo.getHabitatById(habitatId);
  if (updatedHabitat) {
    publishHabitatUpdate(habitatId, updatedHabitat);
  }
}

/** Returns the cadence-schedule for a habitat, or `null` if no cadence is registered. */
export function getCadenceSchedule(habitatId: string): ScheduledTask | null {
  const habitat = habitatRepo.getHabitatById(habitatId);
  if (!habitat) return null;
  const scheduleId = habitat.wikiSettings?.scheduledTaskId;
  if (!scheduleId) return null;
  return scheduledTaskRepo.getScheduledTaskById(scheduleId);
}

/** Lower bound for the cadence gap when no watermark exists. Queries the earliest instant among
 * the `created_at` / `updated_at` values across the four primitive tables in the habitat,
 * however each value is spelled (compact `±HHMM` offsets included, via the shared stored-time
 * helpers), and returns it as UTC ISO text, so the bound never depends on this process's zone
 * when consumers parse it. Per-table picks keep the julianday order with the converted key
 * as tiebreak, and the outer pick orders by the key text itself, whose order is the
 * instant order at any fraction length (julianday alone ties within a millisecond).
 * Returns `null` when no primitives exist (the caller can then treat the gap as empty). */
function earliestPrimitiveTimestamp(habitatId: string): string | null {
  const db = getDb();
  const result = db.get<{ ts: string | null }>(sql`
    SELECT ts FROM (
      SELECT (SELECT ${normalizedTimestampSql(wikiPages.createdAt)} FROM wiki_pages WHERE habitat_id = ${habitatId} AND ${storedDeadlineJulianday(wikiPages.createdAt)} IS NOT NULL ORDER BY ${storedDeadlineJulianday(wikiPages.createdAt)} ASC, ${normalizedTimestampSql(wikiPages.createdAt)} ASC LIMIT 1) AS ts
      UNION ALL
      SELECT (SELECT ${normalizedTimestampSql(pulses.createdAt)} FROM pulses WHERE habitat_id = ${habitatId} AND ${storedDeadlineJulianday(pulses.createdAt)} IS NOT NULL ORDER BY ${storedDeadlineJulianday(pulses.createdAt)} ASC, ${normalizedTimestampSql(pulses.createdAt)} ASC LIMIT 1)
      UNION ALL
      SELECT (SELECT ${normalizedTimestampSql(habitatSkillSignals.updatedAt)} FROM habitat_skill_signals WHERE habitat_id = ${habitatId} AND ${storedDeadlineJulianday(habitatSkillSignals.updatedAt)} IS NOT NULL ORDER BY ${storedDeadlineJulianday(habitatSkillSignals.updatedAt)} ASC, ${normalizedTimestampSql(habitatSkillSignals.updatedAt)} ASC LIMIT 1)
      UNION ALL
      SELECT (SELECT ${normalizedTimestampSql(projectInsights.createdAt)} FROM project_insights WHERE habitat_id = ${habitatId} AND ${storedDeadlineJulianday(projectInsights.createdAt)} IS NOT NULL ORDER BY ${storedDeadlineJulianday(projectInsights.createdAt)} ASC, ${normalizedTimestampSql(projectInsights.createdAt)} ASC LIMIT 1)
    ) WHERE ts IS NOT NULL ORDER BY ts ASC LIMIT 1
  `);
  const ts = result?.ts ?? null;
  if (ts === null) return null;
  // The converted key may carry exact beyond-millisecond digits in the next millisecond
  // slot; the coverage bound this returns has always been millisecond ISO text and must
  // contain the instant it came from, so render the slot before the one the key names
  // (Date.parse reads the key at its named slot; a .999 carry names the next second).
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return ts;
  const fraction = /\.(\d+)Z$/.exec(ts)?.[1] ?? "";
  return new Date(fraction.length > 3 ? ms - 1 : ms).toISOString();
}

/** Returns the default chunk size in days used by {@link triggerBootstrap}. */
export function getDefaultChunkDays(): number {
  return DEFAULT_CHUNK_DAYS;
}

/** Stable id generator (exported for tests). */
export function generateId(): string {
  return uuid();
}

/** Input for {@link triggerBootstrap} and {@link triggerRefresh}. */
export interface TriggerWikiInput {
  /** Optional override for the chunk size in days. Defaults to {@link DEFAULT_CHUNK_DAYS}. */
  chunkDays?: number;
  /** Optional override for the actor id (defaults to "system"). */
  createdBy?: string;
}

/** Result of a trigger call. */
export interface TriggerWikiResult {
  habitatId: string;
  /** Number of scheduled-task rows created. */
  tasksCreated: number;
  /** Coverage span the chunks cover, in ISO timestamps. */
  gap: { from: string; to: string };
  /** Per-chunk span descriptions (informational — used by tests to verify bounds). */
  chunks: Array<{ from: string; to: string; scheduledTaskId: string }>;
}

/** Stable name for the wiki-authoring mission template. Created on first use. */

/**
 * Queues chunked authoring tasks from the earliest captured signal forward, using the coverage
 * watermark as the starting point. If a watermark exists, resumes from the watermark; otherwise
 * starts from the earliest primitive. Each chunk produces a `scheduled_tasks` row with
 * `scheduleType: "once"` and `nextRunAt: now` so the next scheduler tick will instantiate a
 * mission via the wiki-authoring template.
 *
 * Returns the per-chunk spans + created task ids. Returns `{ tasksCreated: 0 }` when there is no
 * gap (watermark >= now), so callers can short-circuit.
 */
export function triggerBootstrap(
  habitatId: string,
  input: TriggerWikiInput = {},
): TriggerWikiResult {
  const gap = getCoverageGap(habitatId);
  const fromMs = Date.parse(gap.from);
  const toMs = Date.parse(gap.to);

  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
    return { habitatId, tasksCreated: 0, gap, chunks: [] };
  }

  const chunkDays = input.chunkDays ?? DEFAULT_CHUNK_DAYS;
  const chunkMs = chunkDays * 24 * 60 * 60_000;
  const createdBy = input.createdBy ?? "system";

  const chunks: Array<{ from: string; to: string; scheduledTaskId: string }> = [];
  for (let cursor = fromMs; cursor < toMs; cursor += chunkMs) {
    const chunkEnd = Math.min(cursor + chunkMs, toMs);
    const chunkFrom = new Date(cursor).toISOString();
    const chunkTo = new Date(chunkEnd).toISOString();
    const schedule = spawnAuthoringTask(habitatId, chunkFrom, chunkTo, createdBy);
    chunks.push({ from: chunkFrom, to: chunkTo, scheduledTaskId: schedule.id });
  }

  return { habitatId, tasksCreated: chunks.length, gap, chunks };
}

/**
 * Agent-triggered on-demand refresh (Q2e iii). Spawns a single authoring task covering the full
 * coverage gap (`watermark → now`), no chunking. Same template + scheduler flow as
 * {@link triggerBootstrap}, just one chunk.
 */
export function triggerRefresh(habitatId: string, input: TriggerWikiInput = {}): TriggerWikiResult {
  const gap = getCoverageGap(habitatId);
  const fromMs = Date.parse(gap.from);
  const toMs = Date.parse(gap.to);

  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
    return { habitatId, tasksCreated: 0, gap, chunks: [] };
  }

  const createdBy = input.createdBy ?? "system";
  const schedule = spawnAuthoringTask(habitatId, gap.from, gap.to, createdBy);
  return {
    habitatId,
    tasksCreated: 1,
    gap,
    chunks: [{ from: gap.from, to: gap.to, scheduledTaskId: schedule.id }],
  };
}

/**
 * Shared handler for the cron-driven cadence path and the `POST /wiki/refresh` route. Reads the
 * coverage gap; if empty (watermark >= now), no-ops. Otherwise chunks and spawns authoring tasks
 * (same flow as {@link triggerBootstrap}, forwarded from the watermark).
 *
 * **ADR-0008 invariant:** this handler never writes `wiki_pages` or `wiki_page_versions` rows.
 * It only inserts `scheduled_tasks` rows. The actual page authoring is done by agents claiming
 * the spawned tasks. This invariant is exercised by `wikiSchedulerService.runCadence` test in
 * `wikiSchedulerService.test.ts` (C6c).
 */
export function runCadence(habitatId: string, input: TriggerWikiInput = {}): TriggerWikiResult {
  return triggerBootstrap(habitatId, input);
}

/**
 * Inserts a one-shot `scheduled_tasks` row that spawns a wiki-authoring mission via the existing
 * `scheduledTaskService.executeScheduledTask` path. The schedule's mission description mentions
 * the chunk bounds so the claiming agent knows what window to cover.
 */
function spawnAuthoringTask(
  habitatId: string,
  chunkFrom: string,
  chunkTo: string,
  createdBy: string,
): ScheduledTask {
  const now = new Date().toISOString();
  const name = `wiki-authoring:${chunkFrom}:${chunkTo}:${habitatId}`;

  // Idempotency dedupe (T9A-10 M3). The schedule name is deterministic
  // from the coverage watermark + chunk bounds, so a re-spawn of the same
  // chunk (handler re-dispatch with an unmoved watermark) returns the
  // existing row. Closes the regression T9A-10 M2 + T9B + T11 introduce:
  // a `publishing` occurrence whose lease expired gets re-driven, which
  // re-runs the cadence handler, which without this dedupe would insert
  // duplicate `wiki-authoring:` rows. The check lives in this domain
  // layer (NOT in `scheduledTaskRepo.createScheduledTask`, which stays a
  // generic primitive that other callers legitimately use without
  // dedupe semantics).
  const existing = scheduledTaskRepo.getScheduledTaskByHabitatIdAndName(habitatId, name);
  if (existing) return existing;

  // IMP-3: UNIQUE index on (habitat_id, name) catches the concurrent-insert
  // race window. If two concurrent spawnAuthoringTask calls both miss the
  // pre-insert lookup, the second INSERT hits the UNIQUE constraint. Catch it
  // and re-read the winner's row.
  try {
    return scheduledTaskRepo.createScheduledTask({
      habitatId,
      name,
      description: `Wiki authoring run for ${chunkFrom} → ${chunkTo}.`,
      scheduleType: "once",
      scheduledAt: now,
      timezone: "UTC",
      missionTitle: `Wiki authoring ${chunkFrom} → ${chunkTo}`,
      missionDescription:
        `Author wiki page(s) covering the period ${chunkFrom} to ${chunkTo} ` +
        `for habitat ${habitatId}. Use the orcy_wiki tool's get_authoring_context action ` +
        `with these date bounds, then author pages covering the surfaced primitives.`,
      missionPriority: "medium",
      missionLabels: ["wiki", "authoring"],
      missionDomain: "wiki",
      tasksTemplate: [
        {
          key: "author_chunk",
          title: `Author wiki pages for ${chunkFrom} → ${chunkTo}`,
          description:
            `Call wikiAugmentationService.getAuthoringContextForChunk with from=${chunkFrom} ` +
            `and to=${chunkTo}. The returned primitives are the authoring material. Create or ` +
            `update wiki pages via the orcy_wiki tool to cover them, then post a no_update_needed ` +
            `marker for any sub-window you decide not to author.`,
          priority: "medium",
          requiredDomain: "wiki",
          requiredCapabilities: ["wiki-authoring"],
          order: 0,
        },
      ],
      nextRunAt: now,
      createdBy,
    });
  } catch (err) {
    // UNIQUE-collision: the concurrent insert won. Re-read their row.
    const reRead = scheduledTaskRepo.getScheduledTaskByHabitatIdAndName(habitatId, name);
    if (reRead) return reRead;
    throw err;
  }
}

/**
 * Registers the wiki cadence handler with the scheduled-task service so that due wiki-cadence
 * schedules (those carrying `handlerKey: WIKI_CADENCE_HANDLER_KEY`) invoke {@link runCadence}
 * automatically — spawning the next chunk of wiki-authoring tasks — instead of creating a meta
 * "call runCadence" mission that an agent would have to claim manually. Idempotent: re-registration
 * overwrites the prior handler. Called once at API boot (see `packages/api/src/index.ts`).
 *
 * Dispatch is explicit: setCadence stamps `handler_key = "wiki-cadence"` on the schedule row, and
 * executeScheduledTask looks up the handler by that key. If this init runs after the first due tick
 * (or not at all), the fail-loud guard in executeScheduledTask surfaces "No handler registered for
 * handlerKey wiki-cadence" rather than silently creating the wrong artifact.
 */
export function initWikiScheduler(): void {
  scheduledTaskService.registerScheduledTaskHandler(
    scheduledTaskService.WIKI_CADENCE_HANDLER_KEY,
    (schedule) => {
      try {
        const result = runCadence(schedule.habitatId);
        return {
          success: true,
          ...(result.tasksCreated > 0 ? { missionId: result.chunks[0]?.scheduledTaskId } : {}),
        };
      } catch (err) {
        logger.error(
          { err, scheduleId: schedule.id, habitatId: schedule.habitatId },
          "Wiki cadence handler failed",
        );
        return { success: false, error: (err as Error).message };
      }
    },
  );
}
