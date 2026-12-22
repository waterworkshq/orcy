import * as prefRepo from "../repositories/notificationPreferences.js";
import type { NotificationPreferences } from "../repositories/notificationPreferences.js";
import * as taskRepo from "../repositories/task.js";
import * as missionRepo from "../repositories/mission.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as watcherRepo from "../repositories/watcher.js";
import * as userRepo from "../repositories/user.js";
import * as participantRepo from "../repositories/remoteParticipant.js";
import * as agentRepo from "../repositories/agent.js";
import * as emailService from "./emailService.js";
import { humansWithHabitatAccess } from "../repositories/teamMember.js";
import type {
  NotificationEvent,
  NotificationEventType as StoredNotificationEventType,
  NotificationSeverity,
} from "@orcy/shared";

/** Discriminator for notification events emitted by the task and comment lifecycle. */
export type NotificationEventType =
  | "task.assigned"
  | "task.submitted"
  | "task.approved"
  | "task.rejected"
  | "task.overdue"
  | "comment.mentioned"
  | "task.watching"
  | "task.priority_changed"
  | "task.review_assigned";

/** Context payload describing a single notification event: the actor, target task, and reason it was triggered. */
export type NotificationEventData = {
  taskId?: string;
  missionId?: string;
  actorId?: string;
  reason?: string;
  mentionedUserId?: string;
  mentionedByName?: string;
  commentContent?: string;
  oldPriority?: string;
  newPriority?: string;
  reviewerId?: string;
};

/**
 * Realtime input to {@link processEvent}: the payload plus the stored kind of a
 * mentioning comment's author. `authorType` is only read here, never stored or
 * projected: {@link EVENT_DATA_KEYS} and the agent-visible shape stay as they are.
 */
export type NotificationEventInput = NotificationEventData & {
  authorType?: "human" | "agent" | "remote_human" | "remote_orcy";
};

type EventType = NotificationEventType;

/** Field allowlist of {@link NotificationEventData} — the only event payload keys ever exposed to agents reading a delivery back. */
const EVENT_DATA_KEYS = [
  "taskId",
  "missionId",
  "actorId",
  "reason",
  "mentionedUserId",
  "mentionedByName",
  "commentContent",
  "oldPriority",
  "newPriority",
  "reviewerId",
] as const;

/**
 * The agent-visible projection of a stored notification event: the canonical
 * row fields (eventType/severity/title/body — the rendered fan-out content)
 * plus the bounded realtime `NotificationEventData` payload keys, string
 * values only. The row fields are constructed from the stored row itself, so
 * a poisoned payload key (`title`, `eventType`, …) can never override them.
 * Never exposes the raw payload, `createdBy*`, or `historySummary`.
 *
 * Payload keys are opaque string passthrough — no semantic validation of
 * their content is claimed.
 */
export type ProjectedNotificationEvent = NotificationEventData & {
  eventType: StoredNotificationEventType;
  severity: NotificationSeverity;
  title: string;
  body: string;
};

/** Projects a stored notification event row onto the agent-visible {@link ProjectedNotificationEvent} shape. */
export function projectNotificationEventData(
  event: NotificationEvent | null | undefined,
): ProjectedNotificationEvent | null {
  if (!event) return null;
  const projected: ProjectedNotificationEvent = {
    eventType: event.eventType,
    severity: event.severity,
    title: event.title,
    body: event.body,
  };
  const payload = event.payload;
  if (payload) {
    for (const key of EVENT_DATA_KEYS) {
      const value = payload[key];
      if (typeof value === "string") projected[key] = value;
    }
  }
  return projected;
}

function getPreferenceValue(prefs: NotificationPreferences, field: string): boolean | undefined {
  switch (field) {
    case "taskAssigned":
      return prefs.taskAssigned;
    case "taskSubmitted":
      return prefs.taskSubmitted;
    case "taskApproved":
      return prefs.taskApproved;
    case "taskRejected":
      return prefs.taskRejected;
    case "taskOverdue":
      return prefs.taskOverdue;
    case "taskMentioned":
      return prefs.taskMentioned;
    case "taskWatching":
      return prefs.taskWatching;
    case "taskPriorityChanged":
      return prefs.taskPriorityChanged;
    case "taskReviewAssigned":
      return prefs.taskReviewAssigned;
    default:
      return undefined;
  }
}

async function sendIfEnabled(
  userId: string,
  habitatId: string,
  eventType: EventType,
  buildEmail: () => emailService.EmailPayload,
): Promise<void> {
  const prefField = eventTypeToField(eventType);
  if (!prefField) return;

  const prefs = prefRepo.getHabitatOverride(userId, habitatId) ?? prefRepo.getPreferences(userId);
  const enabled = getPreferenceValue(prefs, prefField) ?? false;
  if (!enabled) return;

  const email = userRepo.getUserEmail(userId);
  if (!email) return;

  const payload = buildEmail();
  payload.to = email;
  await emailService.sendEmail(payload);
}

function eventTypeToField(eventType: EventType): string | null {
  switch (eventType) {
    case "task.assigned":
      return "taskAssigned";
    case "task.submitted":
      return "taskSubmitted";
    case "task.approved":
      return "taskApproved";
    case "task.rejected":
      return "taskRejected";
    case "task.overdue":
      return "taskOverdue";
    case "comment.mentioned":
      return "taskMentioned";
    case "task.watching":
      return "taskWatching";
    case "task.priority_changed":
      return "taskPriorityChanged";
    case "task.review_assigned":
      return "taskReviewAssigned";
    default:
      return null;
  }
}

/**
 * Display name of a mention's author, resolved only through the record of its
 * stored kind. A remote participant answers only for its own Habitat and kind,
 * so another Habitat's participant, or a same-id local user or agent, is never
 * named. An author with no matching record reads `Unknown`.
 */
function mentionAuthorName(
  type: NonNullable<NotificationEventInput["authorType"]>,
  id: string,
  habitatId: string,
): string {
  if (type === "remote_human" || type === "remote_orcy") {
    const participant = participantRepo.getRemoteParticipantById(id);
    if (participant?.habitatId !== habitatId || participant.participantType !== type) return "Unknown";
    return participant.displayName.trim() || "Unknown";
  }
  if (type === "agent") return agentRepo.getAgentById(id)?.name.trim() || "Unknown";
  const user = userRepo.getUserById(id);
  return user?.displayName.trim() || user?.username.trim() || "Unknown";
}

/** Resolves who should be notified for an event and sends preference-gated emails to each eligible recipient. */
export async function processEvent(
  eventType: NotificationEventType,
  habitatId: string,
  data: NotificationEventInput,
): Promise<void> {
  if (!emailService.isConfigured()) return;

  const task = data.taskId ? taskRepo.getTaskById(data.taskId) : null;
  if (!task && !(eventType === "comment.mentioned" && data.missionId)) return;

  const taskMissionId = task?.missionId ?? data.missionId;
  const mission = taskMissionId ? missionRepo.getMissionById(taskMissionId) : null;
  if (!task && !mission) return;

  const habitat = habitatRepo.getHabitatById(habitatId);
  const habitatName = habitat?.name ?? "Unknown Habitat";
  const taskTitle = task ? task.title : mission?.title ?? "";
  // A mention carries the stored kind of its author and resolves by that kind
  // alone. Every other event carries no authorType and keeps the agent-first lookup.
  const actorName = data.authorType
    ? mentionAuthorName(data.authorType, data.actorId ?? "", habitatId)
    : data.actorId
      ? userRepo.getActorName(data.actorId)
      : "System";

  const queue: Array<{
    userId: string;
    eventType: EventType;
    buildEmail: () => emailService.EmailPayload;
  }> = [];

  switch (eventType) {
    case "task.assigned": {
      if (task?.assignedAgentId) {
        queue.push({
          userId: task.assignedAgentId,
          eventType: "task.assigned",
          buildEmail: () => emailService.taskAssignedTemplate(taskTitle, habitatName, actorName),
        });
      }
      break;
    }
    case "task.submitted": {
      const adminRows = userRepo.getAdmins();
      for (const row of adminRows) {
        queue.push({
          userId: row.id,
          eventType: "task.submitted",
          buildEmail: () => emailService.taskSubmittedTemplate(taskTitle, habitatName, actorName),
        });
      }
      break;
    }
    case "task.approved": {
      if (task?.assignedAgentId) {
        queue.push({
          userId: task.assignedAgentId,
          eventType: "task.approved",
          buildEmail: () => emailService.taskApprovedTemplate(taskTitle, habitatName, actorName),
        });
      }
      break;
    }
    case "task.rejected": {
      if (task?.assignedAgentId) {
        queue.push({
          userId: task.assignedAgentId,
          eventType: "task.rejected",
          buildEmail: () =>
            emailService.taskRejectedTemplate(
              taskTitle,
              habitatName,
              actorName,
              data.reason ?? "No reason provided",
            ),
        });
      }
      break;
    }
    case "task.overdue": {
      if (task?.assignedAgentId) {
        queue.push({
          userId: task.assignedAgentId,
          eventType: "task.overdue",
          buildEmail: () =>
            emailService.taskOverdueTemplate(
              taskTitle,
              habitatName,
              mission?.dueAt ?? mission?.slaDeadlineAt ?? "Unknown",
            ),
        });
      }
      const adminRows2 = userRepo.getAdmins();
      for (const row of adminRows2) {
        queue.push({
          userId: row.id,
          eventType: "task.overdue",
          buildEmail: () =>
            emailService.taskOverdueTemplate(
              taskTitle,
              habitatName,
              mission?.dueAt ?? mission?.slaDeadlineAt ?? "Unknown",
            ),
        });
      }
      break;
    }
    case "comment.mentioned": {
      if (data.mentionedUserId) {
        queue.push({
          userId: data.mentionedUserId,
          eventType: "comment.mentioned",
          buildEmail: () =>
            emailService.commentMentionedTemplate(
              taskTitle,
              habitatName,
              // A typed stored author wins; an untyped caller keeps its own name as before.
              data.authorType !== undefined ? actorName : (data.mentionedByName ?? actorName),
              data.commentContent ?? "",
              task ? "Task" : "Mission",
            ),
        });
      }
      break;
    }
    case "task.watching": {
      if (!data.taskId) break;
      const watcherUserIds = watcherRepo.getWatcherUserIdsForTask(data.taskId);
      for (const userId of watcherUserIds) {
        if (userId === data.actorId) continue;
        queue.push({
          userId,
          eventType: "task.watching",
          buildEmail: () => emailService.taskWatchingTemplate(taskTitle, habitatName, eventType),
        });
      }
      break;
    }
    case "task.priority_changed": {
      // Notify the assigned agent
      if (task?.assignedAgentId) {
        queue.push({
          userId: task.assignedAgentId,
          eventType: "task.priority_changed",
          buildEmail: () =>
            emailService.priorityChangedTemplate(
              taskTitle,
              habitatName,
              data.oldPriority ?? "medium",
              data.newPriority ?? "medium",
            ),
        });
      }
      // Also notify admins
      const adminRows3 = userRepo.getAdmins();
      for (const row of adminRows3) {
        if (row.id !== task?.assignedAgentId) {
          // avoid duplicate
          queue.push({
            userId: row.id,
            eventType: "task.priority_changed",
            buildEmail: () =>
              emailService.priorityChangedTemplate(
                taskTitle,
                habitatName,
                data.oldPriority ?? "medium",
                data.newPriority ?? "medium",
              ),
          });
        }
      }
      break;
    }
    case "task.review_assigned": {
      if (data.reviewerId) {
        queue.push({
          userId: data.reviewerId,
          eventType: "task.review_assigned",
          buildEmail: () => emailService.reviewAssignedTemplate(taskTitle, habitatName, actorName),
        });
      }
      break;
    }
  }

  // Habitat-content disclosure gate: every email recipient must satisfy the
  // same human admission rule as the read surface (checkHabitatAccess). A
  // deployment-wide admin role alone must not receive a private team
  // habitat's task content, and a missing habitat/recipient admits nobody.
  // Applied BEFORE any template is composed or sent (buildEmail runs inside
  // sendIfEnabled, after this filter). Batched once per event: one habitat
  // read + one habitat-keyed membership query, so query work is independent
  // of the recipient count (exact statement counts are pinned in
  // notificationEmailAuthorization.test.ts).
  const authorizedUserIds = humansWithHabitatAccess(habitatId, queue.map((item) => item.userId));
  const authorizedQueue = queue.filter((item) => authorizedUserIds.has(item.userId));

  await Promise.allSettled(
    authorizedQueue.map((item) => sendIfEnabled(item.userId, habitatId, item.eventType, item.buildEmail)),
  );
}
