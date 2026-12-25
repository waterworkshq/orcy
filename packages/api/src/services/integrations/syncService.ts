import { sql } from "drizzle-orm";
import * as connectionRepo from "../../repositories/integrationConnection.js";
import * as linkRepo from "../../repositories/externalIssueLink.js";
import * as syncRunRepo from "../../repositories/integrationSyncRun.js";
import * as candidateRepo from "../../repositories/externalIntakeCandidate.js";
import * as missionRepo from "../../repositories/mission.js";
import * as taskRepo from "../../repositories/task.js";
import { getDb } from "../../db/index.js";
import { resolveImportColumn } from "../../repositories/column.js";
import {
  createMissionEventWithClient,
  hasExternalClosedLabelAddEvent,
  hasExternalClosedLabelAddEventWithClient,
} from "../../repositories/events/event-feature.js";
import { githubIssueOrdering } from "./githubIssueOrdering.js";
import { admitWorkSourceMission } from "./missionAdmission.js";
import { emitMissionAuditEvent } from "../auditEventEmitter.js";
import type { IntegrationConnection } from "@orcy/shared";
import type {
  IssueProviderAdapter,
  IntegrationSyncResult,
  ExternalIssueSyncResult,
} from "./types.js";
import type { ExternalIssue, ExternalIssueLink, IntegrationSyncTrigger } from "@orcy/shared";
import { logger } from "../../lib/logger.js";
import { badRequest, notFound } from "../../errors.js";

const TERMINAL_TASK_STATUSES = ["done", "approved", "failed"];

type LinkedSnapshotStore = {
  getLink: typeof linkRepo.getById;
  getMission: typeof missionRepo.getMissionById;
  updateMission: typeof missionRepo.updateMission;
  updateLink: typeof linkRepo.update;
  audit: typeof emitMissionAuditEvent;
  hasExternalClosedLabel: typeof hasExternalClosedLabelAddEvent;
};

/**
 * Runs a full pull sync for an integration connection, importing or updating linked
 * missions and intake candidates while recording sync run status. A pull that stopped
 * at the adapter's page cap keeps its fetched work and reports `partial`, with the
 * reason in `error`, unless nothing was committed and issues failed (`failed`).
 */
export async function syncConnection(
  connectionId: string,
  trigger: IntegrationSyncTrigger,
  adapter: IssueProviderAdapter,
): Promise<IntegrationSyncResult> {
  const connection = connectionRepo.getById(connectionId);
  if (!connection) throw notFound("Connection not found");
  if (!connection.enabled) throw badRequest("Connection is disabled");
  if (!connection.pullEnabled) throw badRequest("Pull sync is disabled for this connection");

  const syncRun = syncRunRepo.create({
    connectionId,
    habitatId: connection.habitatId,
    trigger,
  });

  let createdCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let overallError: string | undefined;

  try {
    const listed = await adapter.listIssues(connection);
    const issues = Array.isArray(listed) ? listed : listed.issues;
    // A pull that stopped at the page cap leaves provider data unfetched, so the
    // run is incomplete even when every fetched issue synced.
    const incompleteNote = Array.isArray(listed)
      ? undefined
      : `Stopped at Orcy's ${listed.pageCap}-page sync limit with more issues still at the provider; counts cover only the fetched issues. Syncing again starts from the first page.`;

    // Resolve the import column once per sync run (habitat column doesn't change between issues)
    const importColumn = resolveImportColumn(connection.habitatId);

    for (const issue of issues) {
      try {
        const result = syncExternalIssue(connection, issue, syncRun.id, importColumn);
        if (result.action === "created") createdCount++;
        else if (
          result.action === "updated" ||
          result.action === "closed" ||
          result.action === "warning"
        ) {
          updatedCount++;
        } else skippedCount++;
      } catch (err: any) {
        failedCount++;
        logger.warn({ err, externalId: issue.externalId }, "Failed to sync external issue");
      }
    }

    const status =
      failedCount > 0
        ? createdCount + updatedCount > 0
          ? "partial"
          : "failed"
        : incompleteNote
          ? "partial"
          : "success";

    syncRunRepo.finish(syncRun.id, {
      status: status as any,
      createdCount,
      updatedCount,
      skippedCount,
      failedCount,
      error: incompleteNote,
    });

    const now = new Date().toISOString();
    connectionRepo.update(connectionId, {
      lastSyncAt: now,
      lastSyncStatus: status as any,
      lastSyncError: status === "failed" ? (overallError ?? null) : null,
    });

    return {
      syncRunId: syncRun.id,
      status: status as any,
      createdCount,
      updatedCount,
      skippedCount,
      failedCount,
      ...(incompleteNote ? { error: incompleteNote } : {}),
    };
  } catch (err: any) {
    overallError = err.message ?? String(err);

    syncRunRepo.finish(syncRun.id, {
      status: "failed",
      createdCount,
      updatedCount,
      skippedCount,
      failedCount,
      error: overallError,
    });

    connectionRepo.update(connectionId, {
      lastSyncAt: new Date().toISOString(),
      lastSyncStatus: "failed",
      lastSyncError: overallError,
    });

    return {
      syncRunId: syncRun.id,
      status: "failed",
      createdCount,
      updatedCount,
      skippedCount,
      failedCount,
      error: overallError,
    };
  }
}

/** Syncs a single external issue into Orcy, updating an existing linked mission or creating a mission or intake candidate. */
export function syncExternalIssue(
  connection: IntegrationConnection,
  issue: ExternalIssue,
  syncRunId?: string,
  importColumn?: { columnId: string } | null,
): ExternalIssueSyncResult {
  const existingLink = linkRepo.findByConnectionAndExternalId(connection.id, issue.externalId);

  if (existingLink) {
    return updateLinkedMission(
      connection,
      issue,
      existingLink.missionId,
      existingLink.id,
      syncRunId,
    );
  }

  if (connection.provider !== "github") {
    return syncAsIntakeCandidate(connection, issue);
  }

  if (!connection.autoImport) {
    return syncAsIntakeCandidate(connection, issue);
  }

  if (issue.status === "closed") {
    return { action: "skipped", missionId: "", linkId: "" };
  }

  const col = importColumn ?? resolveImportColumn(connection.habitatId);
  if (!col) {
    throw badRequest(`No non-terminal column found for habitat ${connection.habitatId}`);
  }

  const admitted = admitWorkSourceMission({ kind: "automatic", connection, issue, columnId: col.columnId });
  if (admitted.kind === "stale") {
    return { action: "skipped", missionId: "", linkId: "" };
  }
  if (admitted.kind === "existing") {
    return updateLinkedMission(connection, issue, admitted.link.missionId, admitted.link.id, syncRunId);
  }
  const { mission, link } = admitted;

  emitMissionAuditEvent({
    missionId: mission.id,
    actorType: "system",
    actorId: "system:integration-sync",
    action: "created",
    metadata: integrationAuditMetadata(connection, issue, syncRunId, {
      externalIssueLinkId: link.id,
      changedFields: ["title", "description", "labels"],
    }),
  });

  return { action: "created", missionId: mission.id, linkId: link.id };
}

export const REVIEW_DISPOSITION_ORIGIN_KEY = "_orcyReviewDispositionOrigin";

function syncAsIntakeCandidate(
  connection: IntegrationConnection,
  issue: ExternalIssue,
): ExternalIssueSyncResult {
  const existingCandidate = candidateRepo.findByConnectionAndExternalId(
    connection.id,
    issue.externalId,
  );

  if (existingCandidate) {
    const { stale, watermark } = orderIssueSnapshot(issue, existingCandidate);
    if (stale) return { action: "skipped", missionId: "", linkId: "" };

    const incoming = issue.rawProviderPayload ?? null;
    let basePayload = incoming;
    if (incoming && REVIEW_DISPOSITION_ORIGIN_KEY in incoming) {
      const stripped = { ...incoming };
      delete stripped[REVIEW_DISPOSITION_ORIGIN_KEY];
      basePayload = stripped;
    }
    const existingOrigin = existingCandidate.rawProviderPayload?.[REVIEW_DISPOSITION_ORIGIN_KEY];
    const updates: Parameters<typeof candidateRepo.update>[1] = {
      sourceTitle: issue.title,
      sourceBody: issue.body,
      sourceStatus: issue.status,
      sourcePriority: issue.priority,
      sourceLabels: issue.labels,
      sourceAssignees: issue.assignees ?? [],
      externalUpdatedAt: watermark,
      rawProviderPayload: basePayload,
    };
    if (issue.status === "closed" && existingCandidate.reviewStatus === "new") {
      updates.reviewStatus = "ignored";
      const payload: Record<string, unknown> = basePayload ? { ...basePayload } : {};
      payload[REVIEW_DISPOSITION_ORIGIN_KEY] = "source_closed_auto";
      updates.rawProviderPayload = payload;
    } else if (
      issue.status !== "closed" &&
      existingCandidate.reviewStatus === "ignored" &&
      existingOrigin === "source_closed_auto"
    ) {
      updates.reviewStatus = "new";
      if (basePayload) {
        const stripped = { ...basePayload };
        delete stripped[REVIEW_DISPOSITION_ORIGIN_KEY];
        updates.rawProviderPayload = stripped;
      }
    } else if (
      existingCandidate.reviewStatus === "ignored" &&
      existingOrigin === "source_closed_auto"
    ) {
      const payload: Record<string, unknown> = basePayload ? { ...basePayload } : {};
      payload[REVIEW_DISPOSITION_ORIGIN_KEY] = "source_closed_auto";
      updates.rawProviderPayload = payload;
    }
    candidateRepo.update(existingCandidate.id, updates);
    return { action: "updated", missionId: "", linkId: "" };
  }

  if (issue.status === "closed") {
    return { action: "skipped", missionId: "", linkId: "" };
  }

  const createdPayload = issue.rawProviderPayload ?? null;
  let sanitizedPayload = createdPayload;
  if (createdPayload && REVIEW_DISPOSITION_ORIGIN_KEY in createdPayload) {
    sanitizedPayload = { ...createdPayload };
    delete sanitizedPayload[REVIEW_DISPOSITION_ORIGIN_KEY];
  }

  candidateRepo.create({
    connectionId: connection.id,
    habitatId: connection.habitatId,
    provider: issue.provider,
    externalId: issue.externalId,
    externalKey: issue.externalKey,
    externalUrl: issue.url,
    sourceKind: issue.sourceKind,
    sourceStatus: issue.status,
    sourcePriority: issue.priority,
    sourceAssignees: issue.assignees ?? [],
    sourceReporter: issue.reporter ?? null,
    sourceLabels: issue.labels,
    sourceTitle: issue.title,
    sourceBody: issue.body,
    rawProviderPayload: sanitizedPayload,
    externalUpdatedAt: orderIssueSnapshot(issue).watermark,
  });

  return { action: "created", missionId: "", linkId: "" };
}

function sameLabelSet(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const label of setA) {
    if (!setB.has(label)) return false;
  }
  return true;
}

function updateLinkedMission(
  connection: IntegrationConnection,
  issue: ExternalIssue,
  missionId: string,
  linkId: string,
  syncRunId?: string,
): ExternalIssueSyncResult {
  if (connection.provider !== "github" || issue.provider !== "github") {
    return applyLinkedSnapshot(connection, issue, missionId, linkId, {
      getLink: linkRepo.getById,
      getMission: missionRepo.getMissionById,
      updateMission: missionRepo.updateMission,
      updateLink: linkRepo.update,
      audit: emitMissionAuditEvent,
      hasExternalClosedLabel: hasExternalClosedLabelAddEvent,
    }, syncRunId);
  }

  const db = getDb();
  // The same SQLite connection owns the Mission, audit, and watermark writes.
  return db.transaction(
    () => applyLinkedSnapshot(connection, issue, missionId, linkId, {
      getLink: (id) => linkRepo.getById(id, db),
      getMission: (id) => missionRepo.getMissionByIdWithClient(db, id),
      updateMission: (id, input, expectedVersion) => {
        const result = missionRepo.updateMissionWithClient(db, id, input, expectedVersion);
        if (!result.success) throw notFound("Linked mission update failed");
        return result;
      },
      updateLink: (id, input) => {
        const link = linkRepo.update(id, input, db);
        if (!link || db.get<{ n: number }>(sql`SELECT changes() AS n`)?.n !== 1) {
          throw new Error("External issue link update did not persist");
        }
        return link;
      },
      audit: (input) => createMissionEventWithClient(db, input),
      hasExternalClosedLabel: (mid, lid) => hasExternalClosedLabelAddEventWithClient(db, mid, lid),
    }, syncRunId),
    { behavior: "immediate" },
  );
}

function applyLinkedSnapshot(
  connection: IntegrationConnection,
  issue: ExternalIssue,
  missionId: string,
  linkId: string,
  store: LinkedSnapshotStore,
  syncRunId?: string,
): ExternalIssueSyncResult {
  const existingLink = store.getLink(linkId);
  if (!existingLink) throw notFound("External issue link not found");

  const { stale, watermark } = orderIssueSnapshot(issue, existingLink);
  if (stale) return { action: "skipped", missionId, linkId };

  const mission = store.getMission(missionId);
  const currentLabels = mission?.labels ?? [];
  const previousProviderLabels = existingLink.providerLabels ?? [];
  const state = issue.rawProviderPayload?.state;
  const canceledLinear = issue.provider === "linear" && typeof state === "object" &&
    state !== null && "type" in state && state.type === "canceled";
  const allTerminal = issue.status === "closed" &&
    taskRepo.getTasksByMissionId(missionId).every((t) => TERMINAL_TASK_STATUSES.includes(t.status));
  let orcyOnlyLabels = currentLabels.filter((l) => !previousProviderLabels.includes(l));
  // On reopen, drop the integration-added marker from the Orcy-only part; a
  // provider label of the same name still passes through via issue.labels.
  const removedClosedLabel = issue.status !== "closed" &&
    orcyOnlyLabels.includes("external-closed") &&
    store.hasExternalClosedLabel(missionId, linkId);
  if (removedClosedLabel) {
    orcyOnlyLabels = orcyOnlyLabels.filter((l) => l !== "external-closed");
  }
  const newLabels = [...orcyOnlyLabels, ...issue.labels];
  if (!newLabels.includes(`external:${issue.provider}`)) {
    newLabels.push(`external:${issue.provider}`);
  }

  const nextDescription = issue.body || "";
  const missionFieldsChanged =
    !mission ||
    mission.title !== issue.title ||
    mission.description !== nextDescription ||
    !sameLabelSet(currentLabels, newLabels);

  // Closed issues (ordinary or guarded) only write Mission fields when they
  // would change; open issues keep the always-write behaviour.
  if (issue.status !== "closed" || missionFieldsChanged) {
    store.updateMission(missionId, {
      title: issue.title,
      description: nextDescription,
      labels: newLabels,
    });

    store.audit({
      missionId,
      actorType: "system",
      actorId: "system:integration-sync",
      action: "updated",
      metadata: integrationAuditMetadata(connection, issue, syncRunId, {
        externalIssueLinkId: linkId,
        changedFields: ["title", "description", "labels"],
      }),
    });
  }

  if (removedClosedLabel && !newLabels.includes("external-closed")) {
    auditExternalClosedRemoval(store, connection, issue, syncRunId, missionId, linkId);
  }

  if (issue.status === "closed") {
    return handleExternalClose(
      connection,
      issue,
      existingLink,
      watermark,
      missionFieldsChanged,
      allTerminal,
      canceledLinear,
      store,
      syncRunId,
    );
  }

  store.updateLink(linkId, {
    externalStatus: issue.status,
    externalUpdatedAt: watermark,
    providerLabels: issue.labels,
    syncStatus: "synced",
    syncWarning: null,
    lastSyncedAt: new Date().toISOString(),
  });

  return { action: "updated", missionId, linkId };
}

function handleExternalClose(
  connection: IntegrationConnection,
  issue: ExternalIssue,
  existingLink: ExternalIssueLink,
  watermark: string | null | undefined,
  missionFieldsChanged: boolean,
  allTerminal: boolean,
  canceledLinear: boolean,
  store: LinkedSnapshotStore,
  syncRunId?: string,
): ExternalIssueSyncResult {
  const { missionId, id: linkId } = existingLink;
  if (allTerminal && !canceledLinear) {
    const fromStatus = store.getMission(missionId)?.status;
    const transition = fromStatus !== "done";
    const linkChanged =
      existingLink.externalStatus !== "closed" ||
      (existingLink.externalUpdatedAt ?? null) !== (watermark ?? null) ||
      !sameLabelSet(existingLink.providerLabels ?? [], issue.labels) ||
      existingLink.syncStatus !== "synced" ||
      existingLink.syncWarning !== null;
    const currentLabels = store.getMission(missionId)?.labels ?? [];
    const removeClosedLabel = !issue.labels.includes("external-closed") &&
      currentLabels.includes("external-closed") &&
      store.hasExternalClosedLabel(missionId, linkId);

    if (!transition && !missionFieldsChanged && !linkChanged && !removeClosedLabel) {
      return { action: "skipped", missionId, linkId };
    }

    if (transition) {
      store.updateMission(missionId, { status: "done" });

      store.audit({
        missionId,
        actorType: "system",
        actorId: "system:integration-sync",
        action: "status_changed",
        fromStatus: fromStatus ?? null,
        toStatus: "done",
        metadata: integrationAuditMetadata(connection, issue, syncRunId, {
          externalIssueLinkId: linkId,
          externalStatus: "closed",
        }),
      });
    }

    if (removeClosedLabel) {
      const latestMission = store.getMission(missionId);
      if (latestMission?.labels.includes("external-closed")) {
        const updated = store.updateMission(
          missionId,
          { labels: latestMission.labels.filter((l) => l !== "external-closed") },
          latestMission.version,
        );
        if (!updated.success) {
          store.updateLink(linkId, {
            syncStatus: "warning",
            syncWarning: "Failed to remove external-closed label from Orcy mission; the next sync retries",
          });
          return { action: "warning", missionId, linkId };
        }
        auditExternalClosedRemoval(store, connection, issue, syncRunId, missionId, linkId);
      }
    }

    store.updateLink(linkId, {
      externalStatus: "closed",
      externalUpdatedAt: watermark,
      providerLabels: issue.labels,
      syncStatus: "synced",
      syncWarning: null,
      lastSyncedAt: new Date().toISOString(),
    });

    return { action: transition ? "closed" : "updated", missionId, linkId };
  }

  const warning = canceledLinear
    ? "Linear issue canceled; Orcy mission status was preserved"
    : "External issue closed while Orcy mission has active tasks";
  const currentLabels = store.getMission(missionId)?.labels ?? [];
  const addedClosedLabel = !canceledLinear && !currentLabels.includes("external-closed");
  if (addedClosedLabel) {
    store.updateMission(missionId, { labels: [...currentLabels, "external-closed"] });
    store.audit({
      missionId,
      actorType: "system",
      actorId: "system:integration-sync",
      action: "updated",
      metadata: integrationAuditMetadata(connection, issue, syncRunId, {
        externalIssueLinkId: linkId,
        externalStatus: "closed",
        changedFields: ["labels"],
        warning,
      }),
    });
  }

  const linkChanged =
    existingLink.externalStatus !== "closed" ||
    (existingLink.externalUpdatedAt ?? null) !== (watermark ?? null) ||
    !sameLabelSet(existingLink.providerLabels ?? [], issue.labels) ||
    existingLink.syncStatus !== "warning" ||
    existingLink.syncWarning !== warning;

  if (!linkChanged && !missionFieldsChanged && !addedClosedLabel) {
    return { action: "skipped", missionId, linkId };
  }

  store.updateLink(linkId, {
    externalStatus: "closed",
    externalUpdatedAt: watermark,
    providerLabels: issue.labels,
    syncStatus: "warning",
    syncWarning: warning,
    lastSyncedAt: new Date().toISOString(),
  });

  return { action: "warning", missionId, linkId };
}

function orderIssueSnapshot(
  issue: ExternalIssue,
  existing?: Pick<ExternalIssueLink, "provider" | "externalUpdatedAt">,
) {
  if (issue.provider !== "github" || (existing && existing.provider !== "github")) {
    return { stale: false, watermark: issue.updatedAt };
  }
  return githubIssueOrdering(issue.updatedAt, existing?.externalUpdatedAt);
}

function auditExternalClosedRemoval(
  store: LinkedSnapshotStore,
  connection: IntegrationConnection,
  issue: ExternalIssue,
  syncRunId: string | undefined,
  missionId: string,
  linkId: string,
): void {
  store.audit({
    missionId,
    actorType: "system",
    actorId: "system:integration-sync",
    action: "updated",
    metadata: integrationAuditMetadata(connection, issue, syncRunId, {
      externalIssueLinkId: linkId,
      changedFields: ["labels"],
    }),
  });
}

function integrationAuditMetadata(
  connection: IntegrationConnection,
  issue: ExternalIssue,
  syncRunId: string | undefined,
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...metadata,
    provider: issue.provider,
    externalId: issue.externalId,
    externalKey: issue.externalKey,
    externalUrl: issue.url,
    audit: {
      source: "integration_sync",
      provider: issue.provider,
      externalId: issue.externalId,
      ...(syncRunId ? { integrationSyncRunId: syncRunId } : {}),
      reason: `integration:${connection.provider}`,
    },
  };
}

/** Input shape for promoting an external intake candidate into a mission. */
export interface PromoteIntakeCandidateInput {
  candidateId: string;
  createdBy: string;
  verifyAccess: (habitatId: string) => void;
}

/** Result of promoting an intake candidate into a mission. */
export interface PromoteIntakeCandidateResult {
  mission: ReturnType<typeof missionRepo.createMission>;
  link: ReturnType<typeof linkRepo.create>;
  candidate: ReturnType<typeof candidateRepo.getById>;
}

/** Promotes an external intake candidate into a mission and links it to the external issue. */
export function promoteIntakeCandidate(
  input: PromoteIntakeCandidateInput,
): PromoteIntakeCandidateResult {
  const result = admitWorkSourceMission({ kind: "promotion", ...input });
  if (result.kind !== "created") throw new Error("Unexpected existing admission");
  return { mission: result.mission, link: result.link, candidate: result.candidate };
}
