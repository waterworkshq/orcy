import React, { useLayoutEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/index.js";
import { ApiError } from "../api/transport.js";
import { useSSE } from "../hooks/useSSE.js";
import { useSessionLiveness } from "../lib/sessionState.js";
import { queryKeys } from "../lib/queryKeys.js";
import { Button } from "../components/ui/Button.js";
import {
  ArrowLeft,
  AlertCircle,
  Activity,
  ListTodo,
  MessageSquare,
  GitBranch,
} from "lucide-react";
import {
  MissionHeader,
  formatStatus,
  formatRelativeTime,
} from "../components/habitat/MissionHeader.js";
import { FeatureMetrics } from "../components/habitat/MissionMetrics.js";
import { FeatureTaskKanban } from "../components/habitat/MissionTaskKanban.js";
import { PipelineContextSidebar } from "../components/habitat/PipelineContextSidebar.js";
import { EditMissionForm } from "../components/habitat/EditMissionForm.js";
import { CreateTaskForm } from "../components/habitat/CreateTaskForm.js";
import { RiskAnalysisSidebar } from "../components/habitat/RiskAnalysisSidebar.js";
import { CodeReviewSection } from "../components/habitat/CodeReviewSection.js";
import { AgentReasoningTrace } from "../components/habitat/AgentReasoningTrace.js";
import { MissionCommunicationBoard } from "../components/habitat/MissionCommunicationBoard.js";
import { ExternalIssueBadge } from "../components/habitat/ExternalIssueBadge.js";
import { MarkdownContent } from "../components/ui/MarkdownContent.js";
import { RichTextViewer, isHtmlContent } from "../components/ui/RichTextEditor.js";
import { useMissionExternalLinks } from "../lib/useHabitatData.js";
import DOMPurify from "dompurify";
import { WorkflowDagView } from "../components/workflow/WorkflowDagView.js";
import type { MissionEvent } from "../types/index.js";
import { ACTIVE_MISSION_STATUSES } from "@orcy/shared";

function MissionStream({ missionId, habitatId }: { missionId: string; habitatId: string }) {
  const client = useQueryClient();
  const isSessionActive = useSessionLiveness();
  const active = useRef(false);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshing = useRef(false);
  const dirty = useRef(false);
  const epoch = useRef(0);
  const trackedReads = useRef(new Set<Promise<unknown>>());
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      epoch.current++;
      if (refreshTimer.current !== null) clearTimeout(refreshTimer.current);
      refreshTimer.current = null;
      refreshing.current = false;
      dirty.current = false;
    };
  }, []);
  const scheduleRefresh = () => {
    if (!active.current || !isSessionActive() || refreshing.current || refreshTimer.current !== null) return;
    const queryKey = queryKeys.missions.details(missionId);
    const generation = epoch.current;
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      if (!active.current || !isSessionActive() || generation !== epoch.current) return;
      // If another caller already started a read, join it and retain a
      // trailing refresh: that read may have started before the event.
      dirty.current = client.isFetching({ queryKey, exact: true }) > 0;
      refreshing.current = true;
      void client.refetchQueries({ queryKey, exact: true }, { cancelRefetch: false }).finally(() => {
        if (!active.current || !isSessionActive() || generation !== epoch.current) return;
        refreshing.current = false;
        if (dirty.current) {
          // A successful read clears invalidation even if an event arrived
          // during it. Preserve staleness if this route retires before the
          // trailing window can issue its request.
          void client.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
          scheduleRefresh();
        }
      });
    }, 50);
  };
  const refresh = () => {
    if (!active.current || !isSessionActive()) return;
    const queryKey = queryKeys.missions.details(missionId);
    void client.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
    const query = client.getQueryCache().find({ queryKey, exact: true });
    const read = query?.state.fetchStatus === "fetching" ? query.promise : undefined;
    if (read && !trackedReads.current.has(read)) {
      trackedReads.current.add(read);
      // A surviving read may clear this event's invalidation after the
      // route retires; cancellation can likewise restore its pre-read state.
      // Join only the existing read and restore staleness in the same session.
      void client.refetchQueries({ queryKey, exact: true }, { cancelRefetch: false }).finally(() => {
        trackedReads.current.delete(read);
        if (isSessionActive()) {
          void client.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
        }
      });
    }
    dirty.current = true;
    scheduleRefresh();
  };
  // Cancel each list's in-flight read first so a pre-gap page cannot land
  // as current, then invalidate — only this Mission's and its Tasks' lists.
  const reconcileComments = () => {
    if (!active.current || !isSessionActive()) return;
    const current = client.getQueryData<{ tasks: { id: string }[] }>(queryKeys.missions.details(missionId));
    const keys = [
      queryKeys.missionComments.list(missionId),
      ...(current?.tasks ?? []).flatMap((task) => [
        queryKeys.tasks.comments(task.id),
        queryKeys.comments.list(task.id),
      ]),
    ];
    for (const queryKey of keys) {
      void client.cancelQueries({ queryKey });
      void client.invalidateQueries({ queryKey });
    }
  };
  useSSE(habitatId, undefined, {
    // Reconcile changes between the details read and each stream opening.
    onOpen: () => {
      reconcileComments();
      refresh();
    },
    onEvent: (event) => {
      if (!active.current) return;
      if (
        event.type !== "task.created" && event.type !== "task.updated" &&
        event.type !== "task.moved" && event.type !== "task.deleted" &&
        event.type !== "task.priority_changed" && event.type !== "task.retry_scheduled"
      ) return;
      const taskId = "id" in event.data ? event.data.id : event.data.taskId;
      const current = client.getQueryData<{ tasks: { id: string }[] }>(
        queryKeys.missions.details(missionId),
      );
      // Identity-only move/deletion and Tasks reassigned away from this Mission
      // are recognized from the last authoritative representation.
      if (
        ("missionId" in event.data && event.data.missionId === missionId) ||
        current?.tasks.some((task) => task.id === taskId)
      ) refresh();
    },
  });
  return null;
}

function FeatureActivity({ events }: { events: MissionEvent[] }) {
  if (events.length === 0) {
    return null;
  }

  return (
    <div className="space-y-3">
      <h4 className="text-[10px] font-bold text-[var(--on-surface-variant)] uppercase tracking-widest">
        Activity
      </h4>
      <div className="relative pl-6 border-l border-[var(--outline-variant)] space-y-4">
        {events.slice(0, 20).map((event) => (
          <div key={event.id} className="relative">
            <div className="absolute -left-[27px] top-0 w-3 h-3 rounded-full bg-[var(--primary-container)] ring-4 ring-[var(--surface)]" />
            <div className="bg-[var(--surface-container)] p-3 rounded-lg border border-[var(--outline-variant)]">
              <div className="flex items-center gap-2 mb-1">
                <span className="text-xs font-bold text-[var(--on-surface)]">
                  {event.actorType === "system" ? "System" : event.actorId.slice(0, 8)}
                </span>
                <span className="text-[9px] text-[var(--on-surface-variant)] uppercase">
                  {formatRelativeTime(event.timestamp)}
                </span>
              </div>
              <p className="text-xs text-[var(--on-surface-variant)]">
                {formatStatus(event.action)}
                {event.fromStatus && event.toStatus
                  ? `: ${formatStatus(event.fromStatus)} → ${formatStatus(event.toStatus)}`
                  : ""}
              </p>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// Stored criteria may be Tiptap HTML written via direct API calls, so it is
// DOMPurified before RichTextViewer renders it — never raw dangerouslySetInnerHTML.
function SanitizedRichTextViewer({ html }: { html: string }) {
  const sanitized = DOMPurify.sanitize(html, {
    FORBID_TAGS: ["form", "input", "button", "select", "textarea", "style", "svg", "math", "iframe", "object", "embed"],
    FORBID_ATTR: ["formaction", "xlink:href", "style"],
  });
  // RichTextViewer drops content not starting with "<"; sanitization can leave bare text.
  const trimmed = sanitized.trimStart();
  const content = trimmed.startsWith("<") ? trimmed : `<p>${sanitized}</p>`;
  return <RichTextViewer content={content} />;
}

function LoadingSkeleton() {
  return (
    <div className="h-full animate-pulse flex">
      <div className="w-72 bg-[var(--surface-container)]/20 border-r border-[var(--outline-variant)] p-4">
        <div className="h-3 w-24 bg-[var(--surface-container-high)] rounded mb-4" />
        <div className="space-y-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-12 bg-[var(--surface-container-high)] rounded" />
          ))}
        </div>
      </div>
      <div className="flex-1 p-6 space-y-6">
        <div className="h-20 bg-[var(--surface-container-high)] rounded" />
        <div className="grid grid-cols-3 gap-4">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="h-24 bg-[var(--surface-container-high)] rounded" />
          ))}
        </div>
        <div className="h-48 bg-[var(--surface-container-high)] rounded" />
      </div>
      <div className="w-80 bg-[var(--surface-container)]/20 border-l border-[var(--outline-variant)] p-6">
        <div className="h-3 w-24 bg-[var(--surface-container-high)] rounded mb-4" />
        <div className="space-y-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="h-10 bg-[var(--surface-container-high)] rounded" />
          ))}
        </div>
      </div>
    </div>
  );
}

function ErrorView({ message, onBack }: { message: string; onBack: () => void }) {
  return (
    <div className="h-full flex items-center justify-center">
      <div className="text-center space-y-4">
        <AlertCircle className="h-12 w-12 text-[var(--error)] mx-auto" />
        <h2 className="text-xl font-bold text-[var(--on-surface)]">{message}</h2>
        <Button variant="ghost" onClick={onBack}>
          <ArrowLeft className="h-4 w-4 mr-2" />
          Back to Habitat
        </Button>
      </div>
    </div>
  );
}

export function MissionDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [activeTab, setActiveTab] = useState<
    "tasks" | "communication" | "activity" | "workflow"
  >("tasks");
  const [editOpen, setEditOpen] = useState(false);
  // Each Edit opening is a distinct presentation: a save started by an
  // earlier one must not close or report into the current one.
  const [editPresentation, setEditPresentation] = useState(0);
  const [createDialog, setCreateDialog] = useState<{ missionId: string; open: boolean } | null>(null);
  const { data, isLoading, error } = useQuery({
    queryKey: queryKeys.missions.details(id ?? ""),
    queryFn: ({ signal }) => api.missions.details(id!, signal),
    enabled: !!id,
    staleTime: 30 * 1000,
  });

  const { data: userData } = useQuery({
    queryKey: queryKeys.user.profile(),
    queryFn: () => api.auth.me(),
    enabled: activeTab === "workflow",
    staleTime: 5 * 60 * 1000,
  });
  const isAdmin = userData?.user?.role === "admin";

  const { data: externalLinksData } = useMissionExternalLinks(id);

  const canAddTask = Boolean(data?.mission && !data.mission.isArchived && ACTIVE_MISSION_STATUSES.has(data.mission.status));
  const [prevCreateMissionId, setPrevCreateMissionId] = useState(id);
  const [prevCanAddTask, setPrevCanAddTask] = useState(canAddTask);
  if (prevCreateMissionId !== id) {
    setPrevCreateMissionId(id);
    setPrevCanAddTask(canAddTask);
    setCreateDialog(null);
  } else if (prevCanAddTask !== canAddTask) {
    setPrevCanAddTask(canAddTask);
    if (!canAddTask) {
      setCreateDialog((current) => (current && current.missionId === id ? { ...current, open: false } : current));
    }
  }

  if (isLoading) {
    return <LoadingSkeleton />;
  }

  const accessLost = error instanceof ApiError && [401, 403, 404].includes(error.status);
  if (!data || accessLost) {
    const isNotFound =
      (error instanceof ApiError && error.status === 404) ||
      error?.message?.includes("404") ||
      error?.message?.includes("not found") ||
      error?.message?.includes("Not Found");
    return (
      <ErrorView
        message={isNotFound ? "Mission not found" : "Failed to load mission"}
        onBack={() => window.history.back()}
      />
    );
  }

  const { mission: feature, tasks, events, progress, dependencies } = data;
  const activeCreateDialog = createDialog?.missionId === id ? createDialog : null;

  const tabs = [
    { key: "tasks" as const, label: "Tasks", icon: ListTodo },
    { key: "workflow" as const, label: "Workflow", icon: GitBranch },
    { key: "communication" as const, label: "Communication", icon: MessageSquare },
    { key: "activity" as const, label: "Activity", icon: Activity },
  ];

  return (
    <div className="h-full flex flex-col bg-[var(--surface)]">
      <MissionStream
        key={`${id}:${feature.habitatId}`}
        missionId={id!}
        habitatId={feature.habitatId}
      />
      <div className="flex flex-1 min-h-0">
        <PipelineContextSidebar mission={feature} tasks={tasks} />

        <section className="flex-1 flex flex-col min-w-0">
          <MissionHeader mission={feature} onEdit={() => { setEditPresentation((p) => p + 1); setEditOpen(true); }} onAddTask={canAddTask ? () => setCreateDialog({ missionId: feature.id, open: true }) : undefined} />

          {/* ponytail: criteria/link display lives here, not in MissionHeader, so the shared header stays unchanged; move it there if a second caller needs it. */}
          {((feature.acceptanceCriteria ?? "").trim() || (externalLinksData?.externalLinks?.length ?? 0) > 0) && (
            <div className="px-6 py-4 border-b border-[var(--outline-variant)] space-y-3">
              {!!(feature.acceptanceCriteria ?? "").trim() && (
                <div>
                  <h2 className="text-xs font-semibold text-[var(--on-surface-variant)] uppercase tracking-wider">
                    Acceptance Criteria
                  </h2>
                  <div className="mt-1 text-sm text-[var(--on-surface-variant)]">
                    {isHtmlContent(feature.acceptanceCriteria) ? (
                      <SanitizedRichTextViewer html={feature.acceptanceCriteria} />
                    ) : (
                      <MarkdownContent content={feature.acceptanceCriteria} />
                    )}
                  </div>
                </div>
              )}
              <ExternalIssueBadge links={externalLinksData?.externalLinks ?? []} />
            </div>
          )}

          <div className="flex border-b border-[var(--outline-variant)] bg-[var(--surface-container)]/50">
            {tabs.map(({ key, label, icon: Icon }) => (
              <button
                key={key}
                onClick={() => setActiveTab(key)}
                className={`flex items-center gap-2 px-5 py-2.5 text-xs font-semibold uppercase tracking-wider transition-colors relative ${
                  activeTab === key
                    ? "text-[var(--primary)]"
                    : "text-[var(--on-surface-variant)] hover:text-[var(--on-surface)]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {label}
                {activeTab === key && (
                  <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-[var(--primary)]" />
                )}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-y-auto">
            {activeTab === "tasks" && (
              <div className="p-6">
                <div className="max-w-4xl mx-auto space-y-6">
                  <FeatureMetrics progress={progress} tasks={tasks} dependencies={dependencies} />

                  <CodeReviewSection tasks={tasks} />

                  <AgentReasoningTrace tasks={tasks} />

                  <FeatureTaskKanban tasks={tasks} />
                </div>
              </div>
            )}

            {activeTab === "workflow" && id && (
              <div className="p-6">
                <div className="max-w-5xl mx-auto">
                  <WorkflowDagView missionId={id} tasks={tasks} isAdmin={isAdmin} />
                </div>
              </div>
            )}

            {activeTab === "communication" && id && (
              <MissionCommunicationBoard missionId={id} />
            )}

            {activeTab === "activity" && (
              <div className="p-6">
                <div className="max-w-4xl mx-auto">
                  {events.length > 0 ? (
                    <FeatureActivity events={events} />
                  ) : (
                    <div className="flex items-center justify-center h-32 text-[var(--on-surface-variant)] text-sm">
                      No activity yet
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {activeTab === "tasks" && (
            <p className="border-t border-[var(--outline-variant)] bg-[var(--surface-container)]/40 px-4 py-2 text-xs text-[var(--on-surface-variant)]">
              Task comments are read-only. To add a note of your own, use the Communication tab.
            </p>
          )}
        </section>

        <RiskAnalysisSidebar mission={feature}
          tasks={tasks}
          events={events}
          dependencies={dependencies}
        />
      </div>

      <EditMissionForm presentationId={editPresentation} open={editOpen} onClose={() => setEditOpen(false)} mission={feature} />
      {activeCreateDialog && (
        <CreateTaskForm
          key={activeCreateDialog.missionId}
          open={activeCreateDialog.open && canAddTask}
          onClose={() => setCreateDialog((current) => (current === activeCreateDialog ? null : current))}
          onCloseForNow={() => setCreateDialog((current) => (current && current.missionId === id ? { ...current, open: false } : current))}
          habitatId={feature.habitatId}
          missionId={feature.id}
        />
      )}
    </div>
  );
}
