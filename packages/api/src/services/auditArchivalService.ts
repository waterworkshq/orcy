import { AUDIT_ENTITY_TYPES, AUDIT_SOURCES, type AuditCompletenessSummary, type AuditEvent } from "@orcy/shared/types";
import { chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { daysAgoISO } from "./analyticsDate.js";
import { dirname, join } from "path";
import { isDeepStrictEqual } from "node:util";
import { logger } from "../lib/logger.js";
import { normalizeAuditActorAndSource } from "./auditProjectionNormalizer.js";
import { queryAuditEvents, summarizeAuditCompleteness } from "./auditQueryService.js";
import {
  deleteArchivedMissionEvent,
  deleteArchivedTaskEvent,
  getHabitatEventRetention,
  getArchiveSourceActor,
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

class ArchiveFileError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "ArchiveFileError";
  }
}

function readArchiveFile(archivePath: string): { contents: string; mode: number } | undefined {
  let fd: number;
  try {
    // Preserve the previous writer's requirement for write access to existing archives.
    fd = openSync(archivePath, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Expected a regular audit archive file");
    return { contents: readFileSync(fd, "utf-8"), mode: stat.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

function readExistingArchive(archivePath: string, habitatId: string): { events: AuditEvent[]; mode?: number } {
  try {
    const file = readArchiveFile(archivePath);
    if (!file) return { events: [] };
    const parsed: unknown = JSON.parse(file.contents);
    const wrapper = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
    const metadata = wrapper?.metadata;
    const validMetadata = metadata === undefined || (
      metadata !== null && typeof metadata === "object" && !Array.isArray(metadata) &&
      (!("habitatId" in metadata) || metadata.habitatId === habitatId)
    );
    const events = Array.isArray(parsed) ? parsed :
      wrapper && (wrapper.schemaVersion === undefined || wrapper.schemaVersion === 2) &&
      validMetadata && (wrapper.schemaVersion !== 2 || (
        metadata !== null && typeof metadata === "object" && "habitatId" in metadata &&
        metadata.habitatId === habitatId
      )) ? wrapper.events : null;
    const isRecord = (value: unknown): value is Record<string, unknown> =>
      value !== null && typeof value === "object" && !Array.isArray(value);
    const isEntity = (value: unknown): boolean => isRecord(value) &&
      typeof value.type === "string" && (AUDIT_ENTITY_TYPES as readonly string[]).includes(value.type) &&
      typeof value.id === "string" && value.id.length > 0 &&
      (value.title === undefined || value.title === null || typeof value.title === "string");
    if (!Array.isArray(events) || !events.every((event) =>
      isRecord(event) && typeof event.id === "string" && event.id.length > 0 &&
      event.habitatId === habitatId && typeof event.occurredAt === "string" &&
      event.occurredAt.length > 0 && isEntity(event.entity) &&
      typeof event.action === "string" && event.action.length > 0 &&
      isRecord(event.actor) && typeof event.actor.type === "string" &&
      ["human", "agent", "system", "remote_pod", "remote_orcy", "remote_human"].includes(event.actor.type) &&
      (typeof event.actor.id === "string" || event.actor.id === null) &&
      (event.actor.name === undefined || event.actor.name === null || typeof event.actor.name === "string") &&
      typeof event.source === "string" && (AUDIT_SOURCES as readonly string[]).includes(event.source) &&
      isRecord(event.provenance) && Array.isArray(event.linkedEntities) && event.linkedEntities.every(isEntity) &&
      typeof event.summary === "string" && isRecord(event.metadata) && isRecord(event.completeness) &&
      typeof event.completeness.status === "string" &&
      ["complete", "legacy_partial", "source_unavailable"].includes(event.completeness.status) &&
      Array.isArray(event.completeness.caveats) &&
      event.completeness.caveats.every((caveat: unknown) => typeof caveat === "string")
    )) {
      throw new Error("Unsupported audit archive format");
    }
    return { events: events as AuditEvent[], mode: file.mode };
  } catch (err) {
    logger.warn({ err, archivePath }, "Failed to read or recognize existing audit archive");
    throw new ArchiveFileError("Failed to read or recognize existing audit archive", err);
  }
}

function publishArchive(archivePath: string, contents: string, mode?: number): void {
  let stagingDir: string | undefined;
  try {
    stagingDir = mkdtempSync(join(dirname(archivePath), ".audit-archive-"));
    const replacement = join(stagingDir, "replacement");
    writeFileSync(replacement, contents, { mode });
    if (mode !== undefined) chmodSync(replacement, mode);
    // Rename within the same filesystem makes the completed file visible in one step.
    renameSync(replacement, archivePath);
  } catch (err) {
    throw new ArchiveFileError("Failed to write audit archive", err);
  } finally {
    if (stagingDir) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch (err) {
        logger.warn({ err, stagingDir }, "Failed to clean up staged audit archive");
      }
    }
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

// Compare source-backed fields; projection-derived values and display fields can evolve.
function stableEventFields(event: AuditEvent) {
  return {
    subject: { type: event.entity.type, id: event.entity.id },
    occurredAt: event.occurredAt,
    action: event.action,
    actor: {
      type: event.actor.type,
      id: normalizeAuditActorAndSource({ actorType: event.actor.type, actorId: event.actor.id }).actor.id,
    },
    metadata: event.metadata,
  };
}

// Supported normalizer eras, from the first canonical writer through the current mapping.
// Each candidate keeps source, provenance and actor mapping from one era together.
function matchesArchivedAttribution(
  archived: AuditEvent,
  live: AuditEvent,
  sourceActor: { type: AuditEvent["actor"]["type"]; id: string | null },
): boolean {
  const normalized = normalizeAuditActorAndSource({ actorType: sourceActor.type, actorId: sourceActor.id });
  if (normalized.actor.type !== live.actor.type || normalized.actor.id !== live.actor.id) return false;
  if (archived.actor.id === normalized.actor.id && archived.source === live.source &&
      isDeepStrictEqual(archived.provenance, live.provenance)) return true;

  const audit = live.metadata.audit;
  const metadataSource = audit && typeof audit === "object" && !Array.isArray(audit) &&
    "source" in audit && typeof audit.source === "string" ? audit.source : undefined;
  const baseSources = ["rest_api", "mcp_tool", "webhook", "daemon", "system", "integration_sync", "scheduler", "migration", "unknown"];
  const eras = [
    { sources: baseSources, remote: false, transition: false },
    { sources: baseSources, remote: true, transition: false },
    { sources: [...baseSources, "workflow"], remote: true, transition: false },
    { sources: [...baseSources, "workflow", "plugin"], remote: true, transition: false },
    { sources: [...baseSources, "workflow", "plugin", "automation", "notification"], remote: true, transition: false },
    { sources: [...baseSources, "workflow", "plugin", "automation", "notification", "learning_loop"], remote: true, transition: false },
    { sources: [...baseSources, "workflow", "plugin", "automation", "notification", "learning_loop"], remote: true, transition: true },
  ];
  for (const era of eras) {
    const oldTransition = sourceActor.type === "system" && sourceActor.id === "transition-budget" && !era.transition;
    const actorId = oldTransition ? sourceActor.id : normalized.actor.id;
    const fallback = oldTransition ? "unknown" : normalized.source;
    const source = metadataSource && era.sources.includes(metadataSource) ? metadataSource : fallback;
    const provenance = { ...live.provenance };
    if (!era.remote) delete provenance.remote;
    if (archived.actor.id === actorId && archived.source === source &&
        isDeepStrictEqual(archived.provenance, provenance)) return true;
  }
  return false;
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
    instantTimeBounds: true,
  });
  const missionResult = queryAuditEvents({
    habitatId,
    until: cutoff,
    entityType: "mission",
    order: "asc",
    instantTimeBounds: true,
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
  try {
    if (!existsSync(habitatDir)) mkdirSync(habitatDir, { recursive: true });
  } catch (err) {
    throw new ArchiveFileError("Failed to create audit archive directory", err);
  }

  const date = new Date().toISOString().split("T")[0];
  const archivePath = join(habitatDir, `${date}.json`);
  const { events: existing, mode } = readExistingArchive(archivePath, habitatId);
  const liveById = new Map(events.map((event) => [event.id, event]));
  for (const archived of existing) {
    const live = liveById.get(archived.id);
    if (!live) continue;
    const taskId = extractProjectedSourceId(live.id, "task_event");
    const missionId = extractProjectedSourceId(live.id, "mission_event");
    const sourceActor = taskId ? getArchiveSourceActor("task_event", taskId) :
      missionId ? getArchiveSourceActor("mission_event", missionId) : undefined;
    if (!sourceActor) throw new Error(`Audit source row unavailable for ${live.id}`);
    if (!isDeepStrictEqual(stableEventFields(archived), stableEventFields(live)) ||
        !matchesArchivedAttribution(archived, live, sourceActor)) {
      throw new ArchiveFileError("Archived audit event conflicts with live source", new Error(archived.id));
    }
  }
  const existingIds = new Set(existing.map((event) => event.id));
  const mergedEvents = [...existing, ...events.filter((event) => !existingIds.has(event.id))];
  const archiveFile = buildArchiveFile(habitatId, cutoff, mergedEvents);

  publishArchive(archivePath, JSON.stringify(archiveFile, null, 2), mode);

  for (const event of events) {
    const taskEventId = extractProjectedSourceId(event.id, "task_event");
    if (taskEventId) deleteArchivedTaskEvent(taskEventId);
    const missionEventId = extractProjectedSourceId(event.id, "mission_event");
    if (missionEventId) deleteArchivedMissionEvent(missionEventId);
  }

  return { archivedCount: events.length, archivePath };
}

/** Runs archival across habitats, reporting isolated file failures while propagating other failures. */
export function archiveAllHabitats(
  onFileFailure: (failure: { habitatId: string; error: Error }) => void,
): ArchiveResult[] {
  const results: ArchiveResult[] = [];
  const habitatIds = listHabitatIdsForArchival();
  mkdirSync(ARCHIVES_DIR, { recursive: true });
  for (const habitatId of habitatIds) {
    try {
      const result = archiveOldEvents(habitatId);
      if (result.archivedCount > 0) results.push(result);
    } catch (error) {
      if (!(error instanceof ArchiveFileError)) throw error;
      onFileFailure({ habitatId, error });
    }
  }
  return results;
}
