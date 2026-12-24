import type { SSEEvent } from "../models/index.js";
import { dispatchWebhooks } from "../services/webhookDispatcher.js";
import { processEvent } from "../services/notificationService.js";
import type {
  NotificationEventType,
  NotificationEventInput,
} from "../services/notificationService.js";
import { processEvent as chatProcessEvent } from "../services/chatService.js";
import { ingestEvent } from "../services/automationEventService.js";
import { logger } from "../lib/logger.js";

class SSEBroadcaster {
  private habitatStreams = new Map<string, Set<(event: SSEEvent) => void>>();

  subscribe(habitatId: string, handler: (event: SSEEvent) => void): () => void {
    if (!this.habitatStreams.has(habitatId)) {
      this.habitatStreams.set(habitatId, new Set());
    }
    this.habitatStreams.get(habitatId)!.add(handler);

    return () => {
      this.habitatStreams.get(habitatId)?.delete(handler);
      if (this.habitatStreams.get(habitatId)?.size === 0) {
        this.habitatStreams.delete(habitatId);
      }
    };
  }

  publish(habitatId: string, event: SSEEvent, options?: { forwardPulseToAutomation: boolean }): void {
    const handlers = this.habitatStreams.get(habitatId);
    if (handlers) {
      for (const handler of handlers) {
        handler(event);
      }
    }

    const legacyFanOut =
      event.type.startsWith("task.") ||
      event.type.startsWith("column.") ||
      event.type.startsWith("agent.") ||
      event.type.startsWith("anomaly.") ||
      event.type.startsWith("mission.") ||
      event.type.startsWith("sprint.");
    if (legacyFanOut) {
      dispatchWebhooks(habitatId, event).catch((err) => {
        logger.error({ err }, "Webhook dispatch error");
      });
      chatProcessEvent(event.type, habitatId, event.data as Record<string, unknown>).catch(
        (err) => {
          logger.error({ err }, "Chat push error");
        },
      );
    }

    if (
      legacyFanOut ||
      event.type === "scheduled_task.failed" ||
      event.type === "code_evidence.updated" ||
      (event.type === "pulse.signal_posted" && options?.forwardPulseToAutomation)
    ) {
      // Non-blocking automation event ingestion — decoupled from SSE delivery latency
      Promise.resolve()
        .then(() =>
          ingestEvent(habitatId, {
            type: event.type,
            data: event.data as Record<string, unknown>,
          }),
        )
        .catch((err) => {
          logger.error({ err }, "Automation event ingestion error");
        });
    }

    this.triggerNotifications(habitatId, event);
  }

  /**
   * Pushes an event ONLY to directly-connected SSE clients subscribed to the
   * habitat — NO domain fan-out (no `dispatchWebhooks` / `chatProcessEvent` /
   * `ingestEvent` / `triggerNotifications`).
   *
   * This is the pure-SSE seam the creation-dispatch routing split needs: the
   * `clientStreamAdapter` must reach direct clients without double-firing the
   * generic consumers (webhook/chat/automation fire via their OWN dedicated
   * adapters — exactly once per envelope).
   *
   * Live since the Task-creation cutover (T11) landed in v0.32.0 — the
   * `clientStreamAdapter` reaches direct SSE clients without double-firing
   * the generic consumers (webhook/chat/automation fire via their OWN
   * dedicated adapters — exactly once per envelope). The legacy
   * `createTask` / `cloneTask` / transition-emitter fan-out is no longer
   * reached; `publish` remains byte-identical for the rest of its callers.
   */
  publishToClients(habitatId: string, event: SSEEvent): void {
    const handlers = this.habitatStreams.get(habitatId);
    if (handlers) {
      for (const handler of handlers) {
        handler(event);
      }
    }
  }

  /**
   * Runs ONLY `publish`'s non-handler external fan-out (webhooks, chat,
   * automation ingestion, notifications) with NO direct-client handler loop.
   * Mirrors `publish`'s fan-out block intentionally so `publish` and
   * `publishToClients` stay byte-identical: Mission transition outbox events
   * fan out externally once here post-commit while direct client delivery
   * goes exclusively through `publishToClients` in the outbox drain.
   */
  publishFanout(habitatId: string, event: SSEEvent, options?: { forwardPulseToAutomation: boolean }): void {
    const legacyFanOut =
      event.type.startsWith("task.") ||
      event.type.startsWith("column.") ||
      event.type.startsWith("agent.") ||
      event.type.startsWith("anomaly.") ||
      event.type.startsWith("mission.") ||
      event.type.startsWith("sprint.");
    if (legacyFanOut) {
      dispatchWebhooks(habitatId, event).catch((err) => {
        logger.error({ err }, "Webhook dispatch error");
      });
      chatProcessEvent(event.type, habitatId, event.data as Record<string, unknown>).catch(
        (err) => {
          logger.error({ err }, "Chat push error");
        },
      );
    }

    if (
      legacyFanOut ||
      event.type === "scheduled_task.failed" ||
      event.type === "code_evidence.updated" ||
      (event.type === "pulse.signal_posted" && options?.forwardPulseToAutomation)
    ) {
      // Non-blocking automation event ingestion — decoupled from SSE delivery latency
      Promise.resolve()
        .then(() =>
          ingestEvent(habitatId, {
            type: event.type,
            data: event.data as Record<string, unknown>,
          }),
        )
        .catch((err) => {
          logger.error({ err }, "Automation event ingestion error");
        });
    }

    this.triggerNotifications(habitatId, event);
  }

  private notifySafe(
    eventType: NotificationEventType,
    habitatId: string,
    data: NotificationEventInput,
    label: string,
  ): void {
    processEvent(eventType, habitatId, data).catch((err) => {
      logger.error({ err, eventType, label }, `[notifications] ${label} error`);
    });
  }

  private triggerNotifications(habitatId: string, event: SSEEvent): void {
    switch (event.type) {
      case "task.claimed":
        this.notifySafe(
          "task.assigned",
          habitatId,
          {
            taskId: event.data.taskId,
            actorId: event.data.agentId,
          },
          "task.assigned",
        );
        break;

      case "task.submitted":
        this.notifySafe(
          "task.submitted",
          habitatId,
          {
            taskId: event.data.taskId,
            actorId: event.data.agentId,
          },
          "task.submitted",
        );
        break;

      case "task.approved":
        this.notifySafe(
          "task.approved",
          habitatId,
          {
            taskId: event.data.taskId,
            actorId: event.data.reviewerId,
          },
          "task.approved",
        );
        break;

      case "task.rejected":
        this.notifySafe(
          "task.rejected",
          habitatId,
          {
            taskId: event.data.taskId,
            actorId: event.data.reviewerId,
            reason: event.data.reason,
          },
          "task.rejected",
        );
        break;

      case "task.overdue":
        this.notifySafe(
          "task.overdue",
          habitatId,
          {
            taskId: event.data.taskId,
          },
          "task.overdue",
        );
        break;

      case "task.mentioned":
        if (event.data.mentionedType === "human") {
          this.notifySafe(
            "comment.mentioned",
            habitatId,
            {
              taskId: event.data.taskId,
              mentionedUserId: event.data.mentionedId,
              actorId: event.data.authorId,
              authorType: event.data.authorType,
              commentContent: event.data.commentContent,
            },
            "comment.mentioned",
          );
        }
        break;

      case "mission.mentioned":
        if (event.data.mentionedType === "human") {
          this.notifySafe(
            "comment.mentioned",
            habitatId,
            {
              missionId: event.data.missionId,
              mentionedUserId: event.data.mentionedId,
              actorId: event.data.authorId,
              authorType: event.data.authorType,
              commentContent: event.data.commentContent,
            },
            "comment.mentioned",
          );
        }
        break;

      case "task.watcher_notify":
        this.notifySafe(
          "task.watching",
          habitatId,
          {
            taskId: event.data.taskId,
          },
          "task.watching",
        );
        break;

      case "task.review_assigned":
        this.notifySafe(
          "task.review_assigned",
          habitatId,
          {
            taskId: event.data.taskId,
            reviewerId: event.data.reviewerId,
            actorId: event.data.actorId,
          },
          "task.review_assigned",
        );
        break;

      case "task.priority_changed":
        this.notifySafe(
          "task.priority_changed",
          habitatId,
          {
            taskId: event.data.taskId,
            oldPriority: event.data.oldPriority ?? undefined,
            newPriority: event.data.newPriority,
          },
          "task.priority_changed",
        );
        break;
    }
  }

  getSubscriberCount(habitatId: string): number {
    return this.habitatStreams.get(habitatId)?.size ?? 0;
  }
}

export const sseBroadcaster = new SSEBroadcaster();
