import type { FastifyReply } from "fastify";
import { createHash } from "node:crypto";
import type {
  AuditCompletenessSummary,
  AuditEntityType,
  AuditEvent,
  AuditExportPreset,
  AuditQueryEntityType,
  AuditSource,
  AuditWarning,
} from "@orcy/shared/types";
import {
  AUDIT_EXPORT_PRESETS,
  AUDIT_QUERY_ENTITY_TYPES,
  AUDIT_SOURCES,
} from "@orcy/shared/types";
import {
  collectAuditProjection,
  queryAuditEvents,
  summarizeAuditCompleteness,
  type AuditQueryInput,
} from "./auditQueryService.js";
import * as auditExportRepo from "../repositories/auditExport.js";
import { badRequest } from "../errors.js";
import { sanitizeFilename } from "./fileStorage.js";
import { validateUtcCronExpression } from "./scheduledTaskConfiguration.js";

/** Query parameters for an audit export: the serialization format plus an optional time window, CSV-style filters, presets, and structured-field inclusion flags. */
export interface AuditExportQuery {
  format: "csv" | "json" | "jsonl";
  since?: string;
  until?: string;
  actions?: string;
  actorType?: "human" | "agent" | "system" | "remote_human" | "remote_orcy" | "remote_pod";
  actorId?: string;
  entityTypes?: string;
  entityType?: string;
  entityId?: string;
  taskId?: string;
  missionId?: string;
  source?: string;
  provider?: string;
  preset?: string;
  includeMetadata?: string;
  includeProvenance?: string;
  includeIntegrity?: string;
  includeHealthSnapshots?: string;
}

/** Event-only query derived from {@link AuditExportQuery} without the serialization format, used when callers want the raw events rather than an export payload. */
export type AuditEventQuery = Omit<AuditExportQuery, "format"> & {
  limit?: number;
  offset?: number;
  order?: "asc" | "desc";
};

/** Canonical projection of audit events for a habitat: the filtered events, any warnings raised during projection, and a completeness summary computed from those events. */
export interface CanonicalAuditEventResult {
  events: AuditEvent[];
  warnings: AuditWarning[];
  completenessSummary: AuditCompletenessSummary;
}

/** Aggregated audit activity for a habitat over an optional time window: total event count, per-action and per-actor-type tallies, a daily series, the top ten most active missions, and projection-level degradation evidence. */
export interface AuditSummary {
  totalEvents: number;
  byAction: Record<string, number>;
  byActorType: Record<string, number>;
  byDay: { date: string; count: number }[];
  topMissions: { missionId: string; missionTitle: string | null; count: number }[];
  warnings: AuditWarning[];
  completenessSummary: AuditCompletenessSummary;
}

function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return "";
  const raw = String(value);
  // Control characters are deliberately included to catch spreadsheet prefixes after them.
  // eslint-disable-next-line no-control-regex
  const str = /^[\s\x00-\x1f\x7f]*[=+\-@]/u.test(raw) ? `'${raw}` : raw;
  if (str.includes(",") || str.includes('"') || str.includes("\n") || str.includes("\r")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function parseCsvFilter(value: string | undefined): string[] {
  return value
    ? value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
}

function includeStructuredField(value: string | undefined): boolean {
  return value === "true" || value === "1";
}

function isAuditEntityType(value: string | undefined): value is AuditQueryEntityType {
  if (!value) return false;
  return (AUDIT_QUERY_ENTITY_TYPES as readonly string[]).includes(value);
}

function isAuditSource(value: string | undefined): value is AuditSource {
  if (!value) return false;
  return (AUDIT_SOURCES as readonly string[]).includes(value);
}

function parseEntityTypesCsv(value: string | undefined): AuditQueryEntityType[] | undefined {
  if (!value) return undefined;
  const items = parseCsvFilter(value);
  if (items.length === 0) return undefined;
  const filtered: AuditQueryEntityType[] = [];
  for (const item of items) {
    if (isAuditEntityType(item)) filtered.push(item);
  }
  return filtered.length > 0 ? filtered : undefined;
}

function toAuditQuery(habitatId: string, query: AuditEventQuery, instantTimeBounds: boolean): AuditQueryInput {
  const entityType = isAuditEntityType(query.entityType) ? query.entityType : undefined;
  const source = isAuditSource(query.source) ? query.source : undefined;
  const entityTypes = parseEntityTypesCsv(query.entityTypes);
  const actions = parseCsvFilter(query.actions);
  const requestedEntityTypes = parseCsvFilter(query.entityTypes);
  return {
    habitatId,
    since: query.since,
    until: query.until,
    instantTimeBounds,
    entityType,
    entityTypes,
    entityId: query.entityId,
    taskId: query.taskId,
    missionId: query.missionId,
    actorType: query.actorType,
    actorId: query.actorId,
    source,
    order: "asc",
    includeHealthSnapshots: includeStructuredField(query.includeHealthSnapshots),
    eventFilter: (event) => eventMatchesExportFilters(event, actions, requestedEntityTypes, query),
  };
}

function eventMatchesExportFilters(
  event: AuditEvent,
  actions: string[],
  entityTypes: string[],
  query: AuditEventQuery,
): boolean {
  if (actions.length > 0 && !actions.includes(event.action)) return false;

  if (entityTypes.length > 0 && !entityTypes.includes(event.entity.type)) return false;

  if (query.provider) {
    const provider = event.provenance.provider ?? event.metadata.provider;
    if (provider !== query.provider) return false;
  }

  const preset = AUDIT_EXPORT_PRESETS.find((candidate) => candidate === query.preset);
  // No preset, or one an older stored schedule holds that this version does not know.
  return preset === undefined || presetMatches(preset, event);
}

/** Whether `event` is selected by `preset`. Every preset is a case, so a listed preset without one fails to typecheck. */
function presetMatches(preset: AuditExportPreset, event: AuditEvent): boolean {
  switch (preset) {
    case "effort_corrections":
      return event.entity.type === "effort_entry" && event.action === "corrected";
    case "code_evidence_changes":
      return event.entity.type === "code_evidence_link" || event.entity.type === "code_evidence_gap";
    case "failed_pipelines":
      return event.entity.type === "pipeline_event" && event.action === "failure";
  }
}

/**
 * Returns the canonical {@link CanonicalAuditEventResult} for a habitat after
 * applying export filters, including the events, any warnings, and a
 * completeness summary. `instantTimeBounds` is set by the served reporting
 * routes and by the scheduled export's window; other callers keep text order.
 */
export function getCanonicalAuditEvents(
  habitatId: string,
  query: AuditEventQuery,
  instantTimeBounds = false,
): CanonicalAuditEventResult {
  return queryAuditEvents({
    ...toAuditQuery(habitatId, query, instantTimeBounds),
    limit: query.limit,
    offset: query.offset,
    order: query.order ?? "asc",
  });
}

function canonicalEventsToCsv(events: AuditEvent[], query: AuditExportQuery): string {
  const includeMetadata = includeStructuredField(query.includeMetadata);
  const includeProvenance = includeStructuredField(query.includeProvenance);
  const includeIntegrity = includeStructuredField(query.includeIntegrity);
  const headers = [
    "id",
    "occurredAt",
    "habitatId",
    "entityType",
    "entityId",
    "action",
    "actorType",
    "actorId",
    "source",
    "summary",
    "completenessStatus",
    ...(includeProvenance ? ["provenanceJson"] : []),
    ...(includeIntegrity ? ["integrityJson"] : []),
    ...(includeMetadata ? ["metadataJson"] : []),
  ];
  const lines = [headers.join(",")];
  for (const event of events) {
    lines.push(
      [
        event.id,
        event.occurredAt,
        event.habitatId,
        event.entity.type,
        event.entity.id,
        event.action,
        event.actor.type,
        event.actor.id,
        event.source,
        event.summary,
        event.completeness.status,
        ...(includeProvenance ? [JSON.stringify(event.provenance)] : []),
        ...(includeIntegrity ? [JSON.stringify(event.integrity ?? null)] : []),
        ...(includeMetadata ? [JSON.stringify(event.metadata)] : []),
      ]
        .map(csvEscape)
        .join(","),
    );
  }
  return lines.join("\n") + "\n";
}

function canonicalEventsToJson(events: AuditEvent[]): string {
  return JSON.stringify(events, null, 2);
}

function canonicalEventsToJsonl(events: AuditEvent[]): string {
  return events.map((event) => JSON.stringify(event)).join("\n") + (events.length > 0 ? "\n" : "");
}

/** Renders the audit export payload (CSV, JSON, or JSONL) for the given {@link AuditExportQuery} by serializing the filtered canonical events. */
export function generateAuditExportContent(habitatId: string, query: AuditExportQuery): string {
  return generateAuditExport(habitatId, query).content;
}

/**
 * Renders the audit export payload for a file. `instantTimeBounds` is set by
 * the served export route and the scheduled export; other callers keep text order.
 */
export function generateAuditExport(
  habitatId: string,
  query: AuditExportQuery,
  instantTimeBounds = false,
): { content: string; warnings: AuditWarning[] } {
  const { events, warnings } = getCanonicalAuditEvents(habitatId, query, instantTimeBounds);

  if (query.format === "csv") {
    return { content: canonicalEventsToCsv(events, query), warnings };
  }
  if (query.format === "jsonl") {
    return { content: canonicalEventsToJsonl(events), warnings };
  }
  return { content: canonicalEventsToJson(events), warnings };
}

const OMITTED_ROW_WARNING_CODES = ["collector_unavailable", "code_evidence_projection_partial", "notification_delivery_orphan", "webhook_delivery_orphan"] as const;
const EXPORT_WARNING_CODES = [...OMITTED_ROW_WARNING_CODES, "result_truncated", "legacy_partial_history", "source_unavailable", "inferred_presence_source_unavailable", "notification_event_reference_unresolved", "automation_run_reference_unresolved"] as const;

/** Fixed-size summary for logs and download headers; warnings may contain one entry per source row. */
export function summarizeExportWarnings(warnings: AuditWarning[]): { warningCodes: string[]; warningCount: number; partial: boolean; truncated: boolean } {
  const warningCodes = EXPORT_WARNING_CODES.filter((code) => warnings.some((warning) => warning.code === code));
  return {
    warningCodes,
    warningCount: warnings.length,
    partial: OMITTED_ROW_WARNING_CODES.some((code) => warningCodes.includes(code)),
    truncated: warningCodes.includes("result_truncated"),
  };
}

/** Returns a date-stamped download filename of the form `audit-<habitatPrefix>-<YYYY-MM-DD>.<format>` for an audit export. */
export function getExportFilename(habitatId: string, format: string): string {
  const date = new Date().toISOString().split("T")[0];
  return `audit-${habitatId.slice(0, 8)}-${date}.${format}`;
}

/**
 * Returns a deterministic, filesystem-safe artifact filename for a scheduled
 * audit export occurrence, keyed by habitat prefix, schedule ID, and the stored
 * UTC due occurrence so distinct schedules and distinct due runs never collide
 * while same-occurrence retries map to the same artifact path.
 */
export function getScheduledExportFilename(
  habitatId: string,
  scheduleId: string,
  scheduledFor: string,
  format: string,
): string {
  const safeHabitatPrefix = sanitizeFilename(habitatId).slice(0, 8) || "habitat";
  const safeScheduleId = sanitizeFilename(scheduleId) || "schedule";
  const parsedDue = new Date(scheduledFor);
  const isExactCanonicalUtc =
    Number.isFinite(parsedDue.getTime()) && parsedDue.toISOString() === scheduledFor;
  const occurrenceToken = isExactCanonicalUtc
    ? scheduledFor.replace(/:/g, "-")
    : sanitizeFilename(scheduledFor) || "occurrence";
  const needsCollisionHash = safeScheduleId !== scheduleId || !isExactCanonicalUtc;
  const suffix = needsCollisionHash
    ? `-${createHash("sha256").update(`${scheduleId}\0${scheduledFor}`).digest("hex").slice(0, 8)}`
    : "";
  return `audit-${safeHabitatPrefix}-${safeScheduleId}-${occurrenceToken}${suffix}.${format}`;
}

/** Returns the relative `exports/<sanitizedHabitatId>/<filename>` path for a scheduled audit export occurrence. */
export function getScheduledExportRelativePath(
  habitatId: string,
  scheduleId: string,
  scheduledFor: string,
  format: string,
): string {
  const safeHabitatDir = sanitizeFilename(habitatId) || "habitat";
  return `exports/${safeHabitatDir}/${getScheduledExportFilename(habitatId, scheduleId, scheduledFor, format)}`;
}

/** Returns the HTTP `Content-Type` header value for the given export format, falling back to `application/octet-stream` when the format is unknown. */
export function getExportContentType(format: string): string {
  switch (format) {
    case "csv":
      return "text/csv; charset=utf-8";
    case "json":
      return "application/json; charset=utf-8";
    case "jsonl":
      return "application/x-ndjson; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

/** Streams the requested audit export to a {@link FastifyReply}; side effects: sets the `Content-Type` and `Content-Disposition: attachment` response headers and writes the body, parsing JSON payloads back into objects so Fastify emits pretty-printed JSON. */
export async function streamAuditExport(
  habitatId: string,
  query: AuditExportQuery,
  reply: FastifyReply,
): Promise<void> {
  const format = query.format;

  reply.header("Content-Type", getExportContentType(format));
  reply.header(
    "Content-Disposition",
    `attachment; filename="${getExportFilename(habitatId, format)}"`,
  );
  const { content, warnings } = generateAuditExport(habitatId, query, true);
  const { truncated, partial } = summarizeExportWarnings(warnings);
  reply.header("X-Audit-Result-Truncated", String(truncated));
  reply.header("X-Audit-Result-Partial", String(partial));
  reply.header("Access-Control-Expose-Headers", "X-Audit-Result-Truncated, X-Audit-Result-Partial");
  return reply.send(format === "json" ? JSON.parse(content) : content);
}

/** Aggregates audit events for a habitat within an optional time window into a {@link AuditSummary} containing total counts, per-action and per-actor-type tallies, a per-day series, the top ten most active missions, plus projection-level warnings and a completeness summary. */
export function getAuditSummary(habitatId: string, since?: string, until?: string): AuditSummary {
  const projection = collectAuditProjection({
    habitatId,
    since,
    until,
    instantTimeBounds: true,
    order: "asc",
  });

  const byAction: Record<string, number> = {};
  const byActorType: Record<string, number> = {};
  const byDayMap = new Map<string, number>();
  const missionMap = new Map<string, { missionId: string; missionTitle: string | null; count: number }>();

  for (const event of projection.events) {
    byAction[event.action] = (byAction[event.action] ?? 0) + 1;
    byActorType[event.actor.type] = (byActorType[event.actor.type] ?? 0) + 1;

    const day = event.occurredAt.slice(0, 10);
    byDayMap.set(day, (byDayMap.get(day) ?? 0) + 1);

    const primaryMission = event.entity.type === ("mission" as AuditEntityType) ? event.entity : null;
    const linkedMission = event.linkedEntities.find((l) => l.type === "mission") ?? null;
    const missionRef = primaryMission ?? linkedMission;
    if (missionRef) {
      const existing = missionMap.get(missionRef.id);
      if (existing) {
        existing.count++;
      } else {
        missionMap.set(missionRef.id, {
          missionId: missionRef.id,
          missionTitle: missionRef.title ?? null,
          count: 1,
        });
      }
    }
  }

  const byDay = Array.from(byDayMap.entries())
    .map(([date, eventCount]) => ({ date, count: eventCount }))
    .toSorted((a, b) => a.date.localeCompare(b.date));

  const topMissions = Array.from(missionMap.values())
    .toSorted((a, b) => b.count - a.count)
    .slice(0, 10);

  return {
    totalEvents: projection.events.length,
    byAction,
    byActorType,
    byDay,
    topMissions,
    warnings: projection.warnings,
    completenessSummary: summarizeAuditCompleteness(projection.events, projection.caveats),
  };
}

/** A persisted recurring audit export job that serializes filtered events to a destination on a cron schedule. */
export interface AuditExportSchedule {
  id: string;
  habitatId: string;
  name: string;
  format: "csv" | "json" | "jsonl";
  filters: Record<string, unknown>;
  schedule: string;
  destination: string;
  destinationConfig: Record<string, unknown>;
  enabled: boolean;
  lastRunAt: string | null;
  lastScheduledFor: string | null;
  lastExportPath: string | null;
  nextRunAt: string;
  createdBy: string;
  createdAt: string;
}

/** Persists and returns a new {@link AuditExportSchedule} for the given habitat using the supplied name, format, filters, and cron expression; side effect: validates the UTC cron expression and inserts a schedule row via the repository. */
export function createSchedule(
  habitatId: string,
  input: {
    name: string;
    format: "csv" | "json" | "jsonl";
    filters?: Record<string, unknown>;
    schedule: string;
  },
): AuditExportSchedule {
  const scheduleError = validateUtcCronExpression(input.schedule);
  if (scheduleError) {
    throw badRequest("Invalid schedule configuration", scheduleError);
  }
  return auditExportRepo.createScheduleRecord(habitatId, input);
}

/** Returns the {@link AuditExportSchedule} with the given id, or null when no row matches. */
export function getScheduleById(id: string): AuditExportSchedule | null {
  return auditExportRepo.getScheduleById(id);
}

/** Returns every {@link AuditExportSchedule} belonging to the given habitat. */
export function listSchedules(habitatId: string): AuditExportSchedule[] {
  return auditExportRepo.listSchedules(habitatId);
}

/** Deletes the audit export schedule with the given id and returns true; side effect: removes the underlying row via the repository. */
export function deleteSchedule(id: string): boolean {
  auditExportRepo.deleteSchedule(id);
  return true;
}
