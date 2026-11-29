import type { AuditCompletenessSummary, AuditEvent } from "@orcy/shared/types";
import { existsSync, mkdirSync, readFileSync, writeFileSync, lstatSync } from "fs";
import { daysAgoISO } from "./analyticsDate.js";
import { dirname, join } from "path";
import { logger } from "../lib/logger.js";
import { queryAuditEvents, summarizeAuditCompleteness } from "./auditQueryService.js";
import {
  deleteArchivedMissionEvent,
  deleteArchivedTaskEvent,
  getHabitatEventRetention,
  listHabitatIdsForArchival,
} from "../repositories/auditArchival.js";

function findWorkspaceRoot(start: string): string {
  let dir = start;
  while (true) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

const workspaceRoot = findWorkspaceRoot(import.meta.dirname);
const ARCHIVES_DIR = process.env.ARCHIVES_DIR || join(workspaceRoot, "archives");

interface AuditArchiveFile {
  schemaVersion: 2;
  metadata: {
    habitatId: string;
    generatedAt: string;
    sourceRange: { until: string };
    eventCount: number;
    completenessSummary: AuditCompletenessSummary;
  };
  events: AuditEvent[];
}

/** Outcome of an archival run: how many events were archived and the file path they were written to. */
export interface ArchiveResult {
  archivedCount: number;
  archivePath: string;
}

function readExistingArchive(archivePath: string, habitatId: string): AuditEvent[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(archivePath, "utf-8"));
    const events = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && "schemaVersion" in parsed &&
          parsed.schemaVersion === 2 && "metadata" in parsed &&
          parsed.metadata && typeof parsed.metadata === "object" &&
          "habitatId" in parsed.metadata && parsed.metadata.habitatId === habitatId &&
          "events" in parsed
        ? parsed.events
        : null;
    if (!Array.isArray(events) || !events.every((event) =>
      event && typeof event === "object" && typeof event.id === "string" &&
      event.id.length > 0 && event.completeness &&
      ["complete", "legacy_partial", "source_unavailable"].includes(event.completeness.status) &&
      Array.isArray(event.completeness.caveats) &&
      event.completeness.caveats.every((caveat: unknown) => typeof caveat === "string")
    )) {
      throw new Error("Unsupported audit archive format");
    }
    return events as AuditEvent[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        lstatSync(archivePath); // A dangling symlink is an existing, unsafe archive path.
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw statErr;
      }
    }
    logger.warn({ err, archivePath }, "Failed to read or recognize existing audit archive");
    throw new Error("Failed to read or recognize existing audit archive", { cause: err });
  }
}

function extractProjectedSourceId(
  eventId: string,
  prefix: "task_event" | "mission_event",
): string | null {
  const fullPrefix = `${prefix}:`;
  return eventId.startsWith(fullPrefix) ? eventId.slice(fullPrefix.length) : null;
}

function buildArchiveFile(
  habitatId: string,
  cutoff: string,
  events: AuditEvent[],
): AuditArchiveFile {
  return {
    schemaVersion: 2,
    metadata: {
      habitatId,
      generatedAt: new Date().toISOString(),
      sourceRange: { until: cutoff },
      eventCount: events.length,
      completenessSummary: summarizeAuditCompleteness(events),
    },
    events,
  };
}

/** Returns the per-habitat event retention window in days, defaulting to 90 when unset. */
export function getRetentionSettings(habitatId: string): { eventRetentionDays: number } {
  const row = getHabitatEventRetention(habitatId);
  return { eventRetentionDays: row?.eventRetentionDays ?? 90 };
}

/** Archives audit events older than the habitat's retention window to a dated JSON file, then deletes them from the source tables. */
export function archiveOldEvents(habitatId: string): ArchiveResult {
  const { eventRetentionDays } = getRetentionSettings(habitatId);
  const cutoff = daysAgoISO(eventRetentionDays);
  const taskResult = queryAuditEvents({
    habitatId,
    until: cutoff,
    entityType: "task",
    order: "asc",
  });
  const missionResult = queryAuditEvents({
    habitatId,
    until: cutoff,
    entityType: "mission",
    order: "asc",
  });
  const events = [...taskResult.events, ...missionResult.events].toSorted((a, b) => {
    const time = a.occurredAt.localeCompare(b.occurredAt);
    if (time !== 0) return time;
    return a.id.localeCompare(b.id);
  });

  if (events.length === 0) {
    return { archivedCount: 0, archivePath: "" };
  }

  const habitatDir = join(ARCHIVES_DIR, habitatId);
  if (!existsSync(habitatDir)) mkdirSync(habitatDir, { recursive: true });

  const date = new Date().toISOString().split("T")[0];
  const archivePath = join(habitatDir, `${date}.json`);
  const existing = readExistingArchive(archivePath, habitatId);
  const existingIds = new Set(existing.map((event) => event.id));
  const mergedEvents = [...existing, ...events.filter((event) => !existingIds.has(event.id))];
  const archiveFile = buildArchiveFile(habitatId, cutoff, mergedEvents);

  writeFileSync(archivePath, JSON.stringify(archiveFile, null, 2));

  for (const event of events) {
    const taskEventId = extractProjectedSourceId(event.id, "task_event");
    if (taskEventId) deleteArchivedTaskEvent(taskEventId);
    const missionEventId = extractProjectedSourceId(event.id, "mission_event");
    if (missionEventId) deleteArchivedMissionEvent(missionEventId);
  }

  return { archivedCount: events.length, archivePath };
}

/** Runs archival across every habitat flagged for archival and returns the non-empty results. */
export function archiveAllHabitats(): ArchiveResult[] {
  const results: ArchiveResult[] = [];
  const habitatIds = listHabitatIdsForArchival();
  for (const habitatId of habitatIds) {
    const result = archiveOldEvents(habitatId);
    if (result.archivedCount > 0) results.push(result);
  }
  return results;
}
