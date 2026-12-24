import type { QueryClient } from "@tanstack/react-query";
import { queryKeys } from "../lib/queryKeys.js";
import {
  archiveMissionFromHabitatDetail,
  invalidateHabitatRepresentations,
  invalidateMissionRepresentations,
  patchMissionInHabitatDetail,
  removeMissionFromHabitatDetail,
  resetArchivedForHabitat,
  resetEventsInfiniteForHabitat,
  type HabitatDetailData,
} from "../lib/habitatMutations.js";
import type { SSEEvent } from "../types/index.js";
import {
  defineSSEHandler,
  type SSEEventHandler,
  type SSEEventType,
  type SSEStoreState,
  type SSENotificationResult,
  type SSEToastNotification,
  type ServerProjectionContext,
} from "./types.js";

type AssertNever<T extends never> = T;

export const SSE_EVENT_TYPES = [
  "task.created",
  "task.updated",
  "task.moved",
  "task.claimed",
  "task.submitted",
  "task.approved",
  "task.rejected",
  "task.completed",
  "task.failed",
  "task.released",
  "task.delegated",
  "task.cloned",
  "task.deleted",
  "task.overdue",
  "task.watcher_notify",
  "task.mentioned",
  "task.commented",
  "task.comment_deleted",
  "agent.status_changed",
  "agent.heartbeat",
  "column.created",
  "column.updated",
  "column.deleted",
  "column.wip_limit_reached",
  "habitat.created",
  "habitat.updated",
  "habitat.deleted",
  "subtask.created",
  "subtask.updated",
  "subtask.deleted",
  "presence.joined",
  "presence.left",
  "presence.refresh",
  "presence.summary",
  "agent.message_received",
  "pulse.signal_posted",
  "task.retry_scheduled",
  "task.retry_executed",
  "task.escalated",
  "anomaly.detected",
  "mission.created",
  "mission.updated",
  "mission.moved",
  "mission.status_changed",
  "mission.deleted",
  "mission.progress",
  "mission.commented",
  "mission.comment_deleted",
  "mission.mentioned",
  "task.priority_changed",
  "scheduled_task.executed",
  "scheduled_task.failed",
  "scheduled_task.created",
  "task.review_assigned",
  "task.review_completed",
  "sprint.created",
  "sprint.started",
  "sprint.completed",
  "code_evidence.updated",
  "effort.updated",
  "wiki_page_created",
  "wiki_page_updated",
  "wiki_page_deleted",
  "wiki_coverage_changed",
  "plugin.enrollment_toggled",
  "plugin.enrollment_removed",
  "plugin.quarantined",
  "triage.finding_created",
  "triage.finding_updated",
  "extraction.finding_proposed",
  "extraction.decision_changed",
  "extraction.finding_withdrawn",
  "webhook.delivery_failed",
] as const satisfies readonly SSEEventType[];

export type SSEEventRegistryMissingEvents = AssertNever<
  Exclude<SSEEventType, (typeof SSE_EVENT_TYPES)[number]>
>;
export type SSEEventRegistryExtraEvents = AssertNever<
  Exclude<(typeof SSE_EVENT_TYPES)[number], SSEEventType>
>;

const noopHandler = defineSSEHandler<SSEEventType>({});

function getTaskId(event: SSEEvent): string | null {
  if ("taskId" in event.data) return event.data.taskId;
  if ("id" in event.data && typeof event.data.id === "string") return event.data.id;
  return null;
}

function getAgentName(agentId: string | null): string {
  return agentId ? `Agent ${agentId.slice(0, 8)}` : "Unknown agent";
}

function getTaskTitle(taskId: string | null): string {
  return taskId ? `Task ${taskId.slice(0, 8)}` : "Unknown task";
}

function taskNotification(
  event: SSEEvent,
  level: SSEToastNotification["level"],
  message: string,
): SSENotificationResult | null {
  const taskId = getTaskId(event);
  if (!taskId) return null;

  const agentId = "agentId" in event.data ? event.data.agentId : null;
  const agentName = getAgentName(agentId);
  const taskTitle = getTaskTitle(taskId);

  return {
    app: {
      type: event.type,
      taskId,
      taskTitle,
      agentName: agentName !== "Unknown agent" ? agentName : undefined,
      message,
      timestamp: new Date().toISOString(),
    },
    toast: { level, message },
  };
}

function invalidateTaskDetail<T extends SSEEventType>(context: ServerProjectionContext<T>): void {
  const taskId = getTaskId(context.event);
  if (taskId) {
    context.queryClient.invalidateQueries({ queryKey: queryKeys.tasks.detail(taskId) });
    context.queryClient.invalidateQueries({ queryKey: queryKeys.tasks.details(taskId) });
    context.queryClient.invalidateQueries({ queryKey: queryKeys.tasks.events(taskId) });
  }
}

/**
 * Refresh every cached comment list of the event's Task — the Mission Code
 * Review / Agent Reasoning Trace panels and the `tasks.comments` list — and
 * no other Task's. A list still on its first read is cancelled first: an
 * invalidation would only join that read, and it may have started before the
 * comment changed, so its page could land as current.
 */
function invalidateTaskComments<T extends SSEEventType>(context: ServerProjectionContext<T>): void {
  const taskId = getTaskId(context.event);
  if (!taskId) return;
  for (const queryKey of [queryKeys.tasks.comments(taskId), queryKeys.comments.list(taskId)]) {
    void context.queryClient.cancelQueries({ queryKey });
    void context.queryClient.invalidateQueries({ queryKey });
  }
}

function invalidateMissionComments<T extends SSEEventType>(context: ServerProjectionContext<T>): void {
  const missionId =
    "missionId" in context.event.data
      ? (context.event.data as { missionId?: string }).missionId
      : undefined;
  if (!missionId) return;
  const queryKey = queryKeys.missionComments.list(missionId);
  void context.queryClient.cancelQueries({ queryKey });
  void context.queryClient.invalidateQueries({ queryKey });
}

/**
 * Coalesce the habitat-scoped invalidation pair across task-lifecycle bursts:
 * one trailing-window flush per habitat per QueryClient instead of one
 * cancel-restart refetch per event. Timer — not `queueMicrotask` — because a
 * microtask checkpoint runs between every SSE listener, so microtasks
 * coalesce nothing; the timer is armed once per generation, bounding each
 * event's wait to one window. Two-phase semantics: an event ACCEPTED by a
 * live generation marks the scope's cached entries stale synchronously at
 * reception (`refetchType: "none"`, no request), while the REQUEST is
 * deferred to the flush and runs only while at least one of the habitat's
 * enqueued source subscriptions (`isActive`) is still active — a retired
 * generation never issues a request, and an accepted invalidation is never
 * lost: the next mount of the scope refetches fresh despite a long
 * staleTime.
 */
const HABITAT_SCOPE_COALESCE_WINDOW_MS = 50;

interface HabitatScopeBatch {
  pending: Set<string>;
  /** Per habitat: the isActive fence of every source generation enqueued in the current window. */
  guards: Map<string, Set<() => boolean>>;
  timer: ReturnType<typeof setTimeout> | null;
}

const habitatScopeBatches = new WeakMap<QueryClient, HabitatScopeBatch>();

function scheduleHabitatScopeInvalidation(
  qc: QueryClient,
  habitatId: string,
  isActive: () => boolean,
): void {
  // Accepted by a live generation (fence rechecked before the effect, per
  // ADR 0040 item 4): mark the scope's cached entries stale NOW with
  // `refetchType: "none"` — a pure cache-state transition, no request. The
  // window below then decides only whether a REQUEST runs, so retiring
  // before the flush loses the request, never the accepted invalidation: a
  // later mount refetches fresh despite a long staleTime instead of reading
  // the pre-event revision until staleness expires. Events already stale at
  // reception fail this fence (and the message handler's earlier check) and
  // mark nothing — zero effects for a stale generation.
  if (isActive()) {
    qc.invalidateQueries({
      queryKey: queryKeys.habitats.detail(habitatId),
      refetchType: "none",
    });
    qc.invalidateQueries({
      queryKey: [...queryKeys.habitats.all, "tasks", habitatId],
      refetchType: "none",
    });
  }
  let batch = habitatScopeBatches.get(qc);
  if (!batch) {
    habitatScopeBatches.set(qc, (batch = { pending: new Set(), guards: new Map(), timer: null }));
  }
  batch.pending.add(habitatId);
  // Accumulate (never replace) fences: a retired source generation must not
  // suppress a live one enqueued for the same habitat.
  let habitatGuards = batch.guards.get(habitatId);
  if (!habitatGuards) batch.guards.set(habitatId, (habitatGuards = new Set()));
  habitatGuards.add(isActive);
  if (batch.timer !== null) return; // trailing flush of this generation covers it
  batch.timer = setTimeout(() => {
    // Fence discipline: release the timer and swap out pending state BEFORE
    // any side effect — events arriving during this flush start the NEXT
    // generation instead of being dropped.
    batch.timer = null;
    const flushing = batch.pending;
    const flushingGuards = batch.guards;
    batch.pending = new Set();
    batch.guards = new Map();
    for (const pendingHabitatId of flushing) {
      const pendingGuards = flushingGuards.get(pendingHabitatId);
      // Stale-generation fence: every enqueued source subscription retired —
      // the queued REQUEST dies here instead of firing. Only the request is
      // dropped: live-reception events already marked the scope's cache
      // entries stale (refetchType "none") at enqueue time, so the next
      // mount refetches fresh rather than serving the stale revision.
      if (!pendingGuards?.size) continue;
      if (!Array.from(pendingGuards).some((fence) => fence())) continue;
      qc.invalidateQueries({ queryKey: queryKeys.habitats.detail(pendingHabitatId) });
      qc.invalidateQueries({
        queryKey: [...queryKeys.habitats.all, "tasks", pendingHabitatId],
      });
    }
  }, HABITAT_SCOPE_COALESCE_WINDOW_MS);
}

/**
 * Invalidate the Task representations, the owning Mission progress/detail, the
 * Habitat detail (complete active collection), and the subscription Habitat's
 * task-list family for a task-lifecycle SSE. The task-list invalidation uses
 * the PREFIX `["habitats","tasks",habitatId]` — not the exact
 * `queryKeys.habitats.tasks(habitatId)` key, whose trailing `undefined`
 * filters element would fail prefix matching against filtered/paginated
 * variants — so every active TaskTableView/SprintDashboard variant refetches.
 * The habitat-scoped pair (detail + task-list prefix) is window-coalesced per
 * QueryClient per habitat — see `scheduleHabitatScopeInvalidation`: accepted
 * events mark the cached pair stale immediately (no fetch); the refetch
 * request runs at the window flush only while a source generation is live.
 * Invalidate
 * only — no speculative patch. Does NOT reset the events-infinite family:
 * that ownership belongs to exactly one canonical SSE per transition (see
 * `projectTaskServer`).
 */
function invalidateTaskLifecycle<T extends SSEEventType>(
  context: ServerProjectionContext<T>,
): void {
  invalidateTaskDetail(context);
  const taskId = getTaskId(context.event);
  if (taskId) {
    const missionId =
      "missionId" in context.event.data
        ? (context.event.data as { missionId?: string }).missionId
        : undefined;
    if (missionId) {
      context.queryClient.invalidateQueries({
        queryKey: queryKeys.missions.progress(missionId),
      });
      context.queryClient.invalidateQueries({
        queryKey: queryKeys.missions.detail(missionId),
      });
    }
  }
  scheduleHabitatScopeInvalidation(
    context.queryClient,
    context.subscriptionHabitatId,
    context.isActive,
  );
}

/**
 * Canonical activity-feed reset owner for a task transition.
 *
 * The backend emits BOTH a specific task SSE (e.g. `task.completed`) AND a
 * co-emitted `task.updated` for a single transition. Assigning the
 * events-infinite reset to exactly one SSE per transition avoids the
 * double-reset refetch (N3) while keeping coverage: every transition that
 * writes a habitat event row resets exactly once.
 *
 *   - `task.updated` (this handler) owns the reset for every transition whose
 *     backend action co-emits it (claimed, submitted, approved, rejected,
 *     completed, failed, released, updated, delegated, retry_executed,
 *     escalated, ...). The specific SSEs for those transitions use
 *     `invalidateTaskLifecycle` only.
 *   - Sole-emission actions that write a row but emit NO `task.updated`
 *     (`task.created`, `task.retry_scheduled`) own their own reset via this
 *     handler.
 */
function projectTaskServer<T extends SSEEventType>(context: ServerProjectionContext<T>): void {
  invalidateTaskLifecycle(context);
  resetEventsInfiniteForHabitat(context.queryClient, context.subscriptionHabitatId);
}

const taskServerHandler = defineSSEHandler<SSEEventType>({ server: projectTaskServer });

/**
 * Cancel the in-flight Queries whose queryFns forward the AbortSignal to fetch,
 * so an older HTTP response cannot replace the event patch applied afterwards.
 * Cancellation is only real because the domain queryFns are signal-aware.
 */
async function cancelAffectedQueries(
  qc: QueryClient,
  habitatId: string,
  missionId?: string,
): Promise<void> {
  const keys: readonly (readonly string[])[] = [
    queryKeys.habitats.detail(habitatId),
    ...(missionId
      ? [queryKeys.missions.detail(missionId), queryKeys.missions.details(missionId)]
      : []),
  ];
  await Promise.all(keys.map((k) => qc.cancelQueries({ queryKey: k })));
}

const sprintServerHandler = defineSSEHandler<SSEEventType>({
  server: ({ event, queryClient, subscriptionHabitatId }) => {
    // Cancel in-flight data-less Sprint reads before invalidating so a pre-event
    // request cannot satisfy the refresh after the event arrives.
    for (const queryKey of [
      queryKeys.sprints.list(subscriptionHabitatId),
      queryKeys.sprints.active(subscriptionHabitatId),
    ]) {
      void queryClient.cancelQueries({ queryKey });
      void queryClient.invalidateQueries({ queryKey });
    }
    queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(subscriptionHabitatId) });
    queryClient.invalidateQueries({
      queryKey: queryKeys.habitats.detail(subscriptionHabitatId),
    });
    if ("sprintId" in event.data && typeof event.data.sprintId === "string") {
      queryClient.invalidateQueries({ queryKey: queryKeys.sprints.detail(event.data.sprintId) });
    }
  },
});

export const SSE_EVENT_REGISTRY = {
  "task.created": taskServerHandler,
  "task.updated": taskServerHandler,
  "task.moved": taskServerHandler,
  "task.claimed": defineSSEHandler<"task.claimed">({
    server: invalidateTaskLifecycle,
    notification: ({ event }) => {
      const agentName = getAgentName(event.data.agentId);
      const taskTitle = getTaskTitle(event.data.taskId);
      return taskNotification(event, "info", `Agent ${agentName} claimed "${taskTitle}"`);
    },
  }),
  "task.submitted": defineSSEHandler<"task.submitted">({
    server: invalidateTaskLifecycle,
    notification: ({ event }) => {
      const agentName = getAgentName(event.data.agentId);
      const taskTitle = getTaskTitle(event.data.taskId);
      return taskNotification(
        event,
        "info",
        `Agent ${agentName} submitted "${taskTitle}" for review`,
      );
    },
  }),
  "task.approved": defineSSEHandler<"task.approved">({
    server: invalidateTaskLifecycle,
    notification: ({ event }) => {
      const taskTitle = getTaskTitle(event.data.taskId);
      return taskNotification(event, "success", `Task "${taskTitle}" approved`);
    },
  }),
  "task.rejected": defineSSEHandler<"task.rejected">({
    server: invalidateTaskLifecycle,
    notification: ({ event }) => {
      const taskTitle = getTaskTitle(event.data.taskId);
      const message = `Task "${taskTitle}" rejected${event.data.reason ? `: ${event.data.reason}` : ""}`;
      return taskNotification(event, "warning", message);
    },
  }),
  "task.completed": defineSSEHandler<"task.completed">({
    server: invalidateTaskLifecycle,
    notification: ({ event }) => {
      const taskTitle = getTaskTitle(event.data.taskId);
      return taskNotification(event, "success", `Task "${taskTitle}" completed`);
    },
  }),
  "task.failed": defineSSEHandler<"task.failed">({
    server: invalidateTaskLifecycle,
    notification: ({ event }) => {
      const taskTitle = getTaskTitle(event.data.taskId);
      const message = `Task "${taskTitle}" failed${event.data.reason ? `: ${event.data.reason}` : ""}`;
      return taskNotification(event, "error", message);
    },
  }),
  "task.released": defineSSEHandler<"task.released">({
    server: invalidateTaskLifecycle,
    notification: ({ event }) => {
      const taskTitle = getTaskTitle(event.data.taskId);
      return taskNotification(event, "info", `Task "${taskTitle}" released`);
    },
  }),
  "task.delegated": defineSSEHandler<"task.delegated">({
    server: invalidateTaskLifecycle,
  }),
  "task.cloned": noopHandler,
  "task.deleted": defineSSEHandler<"task.deleted">({
    server: projectTaskServer,
  }),
  "task.overdue": taskServerHandler,
  "task.watcher_notify": defineSSEHandler<"task.watcher_notify">({
    notification: ({ event, currentUserId }) => {
      if (!currentUserId || !event.data.watcherUserIds.includes(currentUserId)) return null;
      const actionLabel = event.data.eventType.replace("task.", "").replace("_", " ");
      return {
        toast: {
          level: "info",
          message: `Watched task "${event.data.taskTitle}" was ${actionLabel}`,
        },
      };
    },
  }),
  "task.mentioned": defineSSEHandler<"task.mentioned">({
    notification: ({ event, currentUserId }) => {
      if (
        !currentUserId ||
        event.data.mentionedType !== "human" ||
        currentUserId !== event.data.mentionedId
      )
        return null;
      const taskTitle = getTaskTitle(event.data.taskId);
      return {
        toast: {
          level: "info",
          message: `You were mentioned on "${taskTitle}"`,
        },
      };
    },
  }),
  "task.commented": defineSSEHandler<"task.commented">({
    server: (context) => {
      invalidateTaskComments(context);
      resetEventsInfiniteForHabitat(context.queryClient, context.subscriptionHabitatId);
    },
  }),
  "task.comment_deleted": defineSSEHandler<"task.comment_deleted">({
    server: invalidateTaskComments,
  }),
  "agent.status_changed": defineSSEHandler<"agent.status_changed">({
    server: ({ event, queryClient }) => {
      if (!("agentId" in event.data)) return;
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(event.data.agentId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.list() });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.listWithTasks() });
    },
    notification: ({ event }) => ({
      toast: {
        level: "info",
        message: `Agent ${getAgentName(event.data.agentId)} is now ${event.data.status}`,
      },
    }),
  }),
  "agent.heartbeat": defineSSEHandler<"agent.heartbeat">({
    server: ({ event, queryClient }) => {
      if (!("agentId" in event.data)) return;
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.detail(event.data.agentId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.list() });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.listWithTasks() });
    },
  }),
  "column.created": defineSSEHandler<"column.created">({
    server: ({ queryClient, subscriptionHabitatId }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.habitats.detail(subscriptionHabitatId) });
    },
  }),
  "column.updated": defineSSEHandler<"column.updated">({
    server: ({ queryClient, subscriptionHabitatId }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.habitats.detail(subscriptionHabitatId) });
    },
  }),
  "column.deleted": defineSSEHandler<"column.deleted">({
    server: ({ queryClient, subscriptionHabitatId }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.habitats.detail(subscriptionHabitatId) });
    },
  }),
  "column.wip_limit_reached": defineSSEHandler<"column.wip_limit_reached">({
    ephemeral: ({ event, state, set }) => {
      set({
        wipAlerts: {
          ...state.wipAlerts,
          [event.data.columnId]: { limit: event.data.limit, timestamp: Date.now() },
        },
      });
    },
    notification: ({ event }) => ({
      toast: { level: "warning", message: `WIP limit (${event.data.limit}) reached for column` },
    }),
  }),
  "habitat.created": noopHandler,
  "habitat.updated": defineSSEHandler<"habitat.updated">({
    server: ({ queryClient, subscriptionHabitatId }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.habitats.detail(subscriptionHabitatId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.habitats.list() });
    },
  }),
  "habitat.deleted": defineSSEHandler<"habitat.deleted">({
    server: ({ event, queryClient, routeHabitatId, navigateHome }) => {
      const deletedId = event.data.habitatId;
      queryClient.removeQueries({ queryKey: queryKeys.habitats.detail(deletedId) });
      queryClient.removeQueries({ queryKey: queryKeys.habitats.stats(deletedId) });
      queryClient.removeQueries({ queryKey: queryKeys.habitats.events(deletedId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.habitats.list() });
      if (routeHabitatId === deletedId) navigateHome();
    },
  }),
  "subtask.created": noopHandler,
  "subtask.updated": noopHandler,
  "subtask.deleted": noopHandler,
  "presence.joined": defineSSEHandler<"presence.joined">({
    ephemeral: ({ event, state, set }) => {
      set({
        presence: state.presence.some((p) => p.sessionId === event.data.presence.sessionId)
          ? state.presence
          : [...state.presence, event.data.presence],
      });
    },
  }),
  "presence.left": defineSSEHandler<"presence.left">({
    ephemeral: ({ event, state, set }) => {
      set({ presence: state.presence.filter((p) => p.sessionId !== event.data.sessionId) });
    },
  }),
  "presence.refresh": defineSSEHandler<"presence.refresh">({
    ephemeral: ({ event, state, set }) => {
      set({
        presence: state.presence.map((p) =>
          p.sessionId === event.data.presence.sessionId ? event.data.presence : p,
        ),
      });
    },
  }),
  "presence.summary": defineSSEHandler<"presence.summary">({
    ephemeral: ({ event, set }) => {
      set({ presence: event.data.viewers });
    },
  }),
  "agent.message_received": defineSSEHandler<"agent.message_received">({
    server: ({ event, queryClient }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.agentMail.list(event.data.habitatId) });
    },
  }),
  "pulse.signal_posted": defineSSEHandler<"pulse.signal_posted">({
    server: ({ queryClient, subscriptionHabitatId }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.pulse.byHabitat(subscriptionHabitatId) });
      queryClient.invalidateQueries({
        queryKey: queryKeys.insights.byHabitat(subscriptionHabitatId),
      });
      queryClient.invalidateQueries({ queryKey: ["wiki", "signalSurface", subscriptionHabitatId] });
    },
  }),
  "task.retry_scheduled": defineSSEHandler<"task.retry_scheduled">({
    server: projectTaskServer,
  }),
  "task.retry_executed": defineSSEHandler<"task.retry_executed">({
    server: invalidateTaskLifecycle,
  }),
  "task.escalated": defineSSEHandler<"task.escalated">({
    server: invalidateTaskLifecycle,
  }),
  "anomaly.detected": noopHandler,
  "mission.created": defineSSEHandler<"mission.created">({
    server: ({ event, queryClient }) => {
      const habitatId = event.data.habitatId;
      invalidateHabitatRepresentations(queryClient, habitatId);
      invalidateMissionRepresentations(queryClient, event.data.id);
    },
  }),
  "mission.updated": defineSSEHandler<"mission.updated">({
    server: async (ctx) => {
      const mission = ctx.event.data;
      const habitatId = mission.habitatId;
      const detail = ctx.queryClient.getQueryData<HabitatDetailData>(
        queryKeys.habitats.detail(habitatId),
      );
      const present = !!detail?.missions.some((m) => m.id === mission.id);

      if (mission.isArchived) {
        await cancelAffectedQueries(ctx.queryClient, habitatId, mission.id);
        if (!ctx.isActive()) return;
        archiveMissionFromHabitatDetail(ctx.queryClient, habitatId, mission);
        ctx.queryClient.removeQueries({ queryKey: queryKeys.missions.detail(mission.id) });
        invalidateHabitatRepresentations(ctx.queryClient, habitatId);
        resetArchivedForHabitat(ctx.queryClient, habitatId);
        invalidateMissionRepresentations(ctx.queryClient, mission.id);
        return;
      }

      if (present) {
        await cancelAffectedQueries(ctx.queryClient, habitatId, mission.id);
        if (!ctx.isActive()) return;
        patchMissionInHabitatDetail(ctx.queryClient, habitatId, mission);
        invalidateHabitatRepresentations(ctx.queryClient, habitatId);
        invalidateMissionRepresentations(ctx.queryClient, mission.id);
        return;
      }

      invalidateHabitatRepresentations(ctx.queryClient, habitatId);
      resetArchivedForHabitat(ctx.queryClient, habitatId);
      invalidateMissionRepresentations(ctx.queryClient, mission.id);
    },
  }),
  "mission.moved": defineSSEHandler<"mission.moved">({
    server: ({ queryClient, subscriptionHabitatId, event }) => {
      invalidateHabitatRepresentations(queryClient, subscriptionHabitatId);
      invalidateMissionRepresentations(queryClient, event.data.missionId);
    },
  }),
  "mission.status_changed": defineSSEHandler<"mission.status_changed">({
    server: ({ queryClient, subscriptionHabitatId, event }) => {
      invalidateHabitatRepresentations(queryClient, subscriptionHabitatId);
      invalidateMissionRepresentations(queryClient, event.data.missionId);
    },
  }),
  "mission.deleted": defineSSEHandler<"mission.deleted">({
    server: async (ctx) => {
      const missionId = ctx.event.data.missionId;
      const habitatId = ctx.subscriptionHabitatId;
      await cancelAffectedQueries(ctx.queryClient, habitatId, missionId);
      if (!ctx.isActive()) return;
      removeMissionFromHabitatDetail(ctx.queryClient, habitatId, missionId);
      ctx.queryClient.removeQueries({ queryKey: queryKeys.missions.detail(missionId) });
      invalidateHabitatRepresentations(ctx.queryClient, habitatId);
      resetArchivedForHabitat(ctx.queryClient, habitatId);
      invalidateMissionRepresentations(ctx.queryClient, missionId);
    },
  }),
  "mission.progress": defineSSEHandler<"mission.progress">({
    server: ({ event, queryClient }) => {
      invalidateMissionRepresentations(queryClient, event.data.missionId);
    },
  }),
  "mission.commented": defineSSEHandler<"mission.commented">({
    server: invalidateMissionComments,
  }),
  "mission.comment_deleted": defineSSEHandler<"mission.comment_deleted">({
    server: invalidateMissionComments,
  }),
  "mission.mentioned": noopHandler,
  "task.priority_changed": defineSSEHandler<"task.priority_changed">({
    server: (context) => {
      invalidateTaskDetail(context);
      context.queryClient.invalidateQueries({
        queryKey: queryKeys.habitats.detail(context.subscriptionHabitatId),
      });
    },
  }),
  "scheduled_task.executed": noopHandler,
  "scheduled_task.failed": noopHandler,
  "scheduled_task.created": noopHandler,
  "task.review_assigned": defineSSEHandler<"task.review_assigned">({
    server: ({ event, queryClient }) => {
      const taskId = getTaskId(event);
      if (taskId) queryClient.invalidateQueries({ queryKey: queryKeys.tasks.reviewers(taskId) });
    },
  }),
  "task.review_completed": defineSSEHandler<"task.review_completed">({
    server: (context) => {
      invalidateTaskDetail(context);
      const taskId = getTaskId(context.event);
      if (taskId)
        context.queryClient.invalidateQueries({ queryKey: queryKeys.tasks.reviewers(taskId) });
      context.queryClient.invalidateQueries({
        queryKey: queryKeys.habitats.detail(context.subscriptionHabitatId),
      });
    },
  }),
  "sprint.created": sprintServerHandler,
  "sprint.started": sprintServerHandler,
  "sprint.completed": sprintServerHandler,
  "code_evidence.updated": noopHandler,
  "effort.updated": noopHandler,
  wiki_page_created: defineSSEHandler<"wiki_page_created">({
    server: ({ event, queryClient }) => {
      if (event.type !== "wiki_page_created") return;
      queryClient.invalidateQueries({ queryKey: queryKeys.wiki.pages(event.data.habitatId) });
      queryClient.invalidateQueries({ queryKey: ["wiki", "search", event.data.habitatId] });
    },
  }),
  wiki_page_updated: defineSSEHandler<"wiki_page_updated">({
    server: ({ event, queryClient }) => {
      if (event.type !== "wiki_page_updated") return;
      const { habitatId, pageId } = event.data;
      queryClient.invalidateQueries({ queryKey: queryKeys.wiki.page(habitatId, pageId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.wiki.pages(habitatId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.wiki.versions(habitatId, pageId) });
      queryClient.invalidateQueries({ queryKey: ["wiki", "search", habitatId] });
    },
  }),
  wiki_page_deleted: defineSSEHandler<"wiki_page_deleted">({
    server: ({ event, queryClient }) => {
      if (event.type !== "wiki_page_deleted") return;
      const { habitatId, pageId } = event.data;
      queryClient.removeQueries({ queryKey: queryKeys.wiki.page(habitatId, pageId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.wiki.pages(habitatId) });
      queryClient.invalidateQueries({ queryKey: ["wiki", "search", habitatId] });
    },
  }),
  wiki_coverage_changed: defineSSEHandler<"wiki_coverage_changed">({
    server: ({ event, queryClient }) => {
      if (event.type !== "wiki_coverage_changed") return;
      queryClient.invalidateQueries({ queryKey: queryKeys.wiki.cadence(event.data.habitatId) });
    },
  }),
  "plugin.enrollment_toggled": defineSSEHandler<"plugin.enrollment_toggled">({
    server: ({ event, queryClient }) => {
      if (event.type !== "plugin.enrollment_toggled") return;
      queryClient.invalidateQueries({
        queryKey: queryKeys.plugins.enrollments(event.data.habitatId),
      });
    },
  }),
  "plugin.enrollment_removed": defineSSEHandler<"plugin.enrollment_removed">({
    server: ({ event, queryClient }) => {
      if (event.type !== "plugin.enrollment_removed") return;
      queryClient.invalidateQueries({
        queryKey: queryKeys.plugins.enrollments(event.data.habitatId),
      });
    },
  }),
  "plugin.quarantined": defineSSEHandler<"plugin.quarantined">({
    server: ({ event, queryClient }) => {
      if (event.type !== "plugin.quarantined") return;
      queryClient.invalidateQueries({
        queryKey: queryKeys.plugins.enrollments(event.data.habitatId),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.plugins.runs(event.data.habitatId),
      });
    },
  }),
  "triage.finding_created": defineSSEHandler<"triage.finding_created">({
    server: ({ queryClient }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.triage.all });
    },
  }),
  "triage.finding_updated": defineSSEHandler<"triage.finding_updated">({
    server: ({ queryClient }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.triage.all });
    },
  }),
  "extraction.finding_proposed": defineSSEHandler<"extraction.finding_proposed">({
    server: ({ queryClient, subscriptionHabitatId }) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.extraction.reviewQueue(subscriptionHabitatId),
      });
    },
  }),
  "extraction.decision_changed": defineSSEHandler<"extraction.decision_changed">({
    server: ({ queryClient, subscriptionHabitatId }) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.extraction.reviewQueue(subscriptionHabitatId),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.extraction.acceptedFindings(subscriptionHabitatId),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.extraction.all,
      });
    },
  }),
  "webhook.delivery_failed": defineSSEHandler<"webhook.delivery_failed">({
    server: () => {},
    notification: ({ event }) => ({
      toast: {
        level: "warning" as const,
        message: `Webhook delivery failed: ${event.data.error} (endpoint ${event.data.endpointId})`,
      },
    }),
  }),
  "extraction.finding_withdrawn": defineSSEHandler<"extraction.finding_withdrawn">({
    server: ({ queryClient, subscriptionHabitatId }) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.extraction.reviewQueue(subscriptionHabitatId),
      });
      queryClient.invalidateQueries({
        queryKey: queryKeys.extraction.all,
      });
    },
  }),
} satisfies Record<SSEEventType, SSEEventHandler>;

export function getSSEEventHandler(type: SSEEventType): SSEEventHandler | undefined {
  return SSE_EVENT_REGISTRY[type];
}

export function applySSEEphemeralUpdate(
  event: SSEEvent,
  state: SSEStoreState,
  set: (partial: Partial<SSEStoreState>) => void,
): void {
  getSSEEventHandler(event.type)?.ephemeral?.({ event, state, set });
}

export function projectSSEServerEvent(
  event: SSEEvent,
  context: ServerProjectionContext,
): void | Promise<void> {
  return getSSEEventHandler(event.type)?.server?.(context);
}

export function getSSEEventDedupeKey(event: SSEEvent): string {
  const taskId = getTaskId(event);
  return taskId ? `${event.type}:${taskId}` : event.type;
}

export function getSSENotification(
  event: SSEEvent,
  state: SSEStoreState,
  currentUserId: string | null,
): SSENotificationResult | null {
  return getSSEEventHandler(event.type)?.notification?.({ event, state, currentUserId }) ?? null;
}
