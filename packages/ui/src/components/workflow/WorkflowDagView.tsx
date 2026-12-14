import React, { useId, useState, useMemo, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Button } from "../ui/Button.js";
import { notify } from "../../lib/toast.js";
import { api } from "../../api/index.js";
import { WorkflowGatePanel } from "./WorkflowGatePanel.js";
import { GATE_TYPE_LABELS } from "./workflowEditorUtils.js";
import { computeWorkflowDagLayout } from "./workflowDagLayout.js";
import type { Task } from "../../types/index.js";

/** Props for the {@link WorkflowDagView} component. */
interface WorkflowDagViewProps {
  missionId: string;
  tasks: Task[];
  isAdmin: boolean;
}

const NODE_WIDTH = 160;
const NODE_HEIGHT = 48;

const STATUS_BORDER_COLORS: Record<string, string> = {
  pending: "hsl(var(--border))",
  claimed: "#3b82f6",
  in_progress: "#3b82f6",
  submitted: "#eab308",
  approved: "#22c55e",
  done: "#22c55e",
  failed: "#ef4444",
  rejected: "#ef4444",
};

const STATUS_FILL_COLORS: Record<string, string> = {
  pending: "hsl(var(--card))",
  claimed: "#eff6ff",
  in_progress: "#eff6ff",
  submitted: "#fefce8",
  approved: "#f0fdf4",
  done: "#f0fdf4",
  failed: "#fef2f2",
  rejected: "#fef2f2",
};

type GateVisualState = "satisfied" | "unsatisfied" | "failed";

const EDGE_COLORS: Record<GateVisualState, string> = {
  satisfied: "#22c55e",
  unsatisfied: "hsl(var(--muted-foreground))",
  failed: "#ef4444",
};

const VISUAL_STATE_LABELS: Record<GateVisualState, string> = {
  satisfied: "Satisfied",
  unsatisfied: "Waiting",
  failed: "Failed",
};

const NO_WORKFLOW_MESSAGE = "No active workflow attached to this mission";

type WorkflowReadOutcome = "absent" | "denied" | "failed";

function classifyWorkflowReadError(error: unknown): WorkflowReadOutcome {
  const status =
    error !== null && typeof error === "object" && "status" in error
      ? (error as { status: unknown }).status
      : undefined;
  const message = error instanceof Error ? error.message : "";
  if (status === 404 && message.includes(NO_WORKFLOW_MESSAGE)) return "absent";
  if (status === 403) return "denied";
  return "failed";
}

function handleSvgButtonKeyDown(e: React.KeyboardEvent, action: () => void) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    action();
  }
}

/** Renders a live workflow DAG on the mission detail page with color-coded gate states and admin gate controls. */
export function WorkflowDagView({ missionId, tasks, isAdmin }: WorkflowDagViewProps) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [selectedGateId, setSelectedGateId] = useState<string | null>(null);
  const markerPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, "");

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ["workflow", "mission", missionId],
    queryFn: () => api.workflows.getForMission(missionId),
    staleTime: 10 * 1000,
  });

  const unblockMutation = useMutation({
    mutationFn: (gateId: string) => {
      if (!data) throw new Error("No workflow loaded");
      return api.workflows.unblockGate(data.workflow.id, gateId);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["workflow", "mission", missionId] });
      notify.success("Gate unblocked");
    },
    onError: (err: Error) => notify.error(err.message),
  });

  const detachMutation = useMutation({
    mutationFn: () => {
      if (!data) throw new Error("No workflow loaded");
      return api.workflows.detach(data.workflow.id);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["workflow", "mission", missionId] });
      notify.success("Workflow detached");
    },
    onError: (err: Error) => notify.error(err.message),
  });

  const [confirmDetach, setConfirmDetach] = useState(false);

  const taskMap = useMemo(() => {
    const m = new Map<string, Task>();
    for (const t of tasks) m.set(t.id, t);
    return m;
  }, [tasks]);

  const layout = useMemo(() => {
    if (!data || data.gates.length === 0) return null;

    const nodeIds = new Set<string>();
    for (const gate of data.gates) {
      nodeIds.add(gate.upstreamTaskId);
      nodeIds.add(gate.downstreamTaskId);
    }

    const nodeList = Array.from(nodeIds, (id) => {
      const task = taskMap.get(id);
      return {
        id,
        data: {
          title: task?.title ?? id.slice(0, 8),
          status: task?.status ?? "pending",
        },
      };
    });

    const edgeList = data.gates.map((gate, index) => {
      const upstreamTask = taskMap.get(gate.upstreamTaskId);
      let visualState: GateVisualState = "unsatisfied";
      if (gate.satisfied) {
        visualState = "satisfied";
      } else if (
        upstreamTask &&
        (upstreamTask.status === "failed" || upstreamTask.status === "rejected")
      ) {
        visualState = "failed";
      }
      return {
        key: `${index}:${gate.id}`,
        upstreamId: gate.upstreamTaskId,
        downstreamId: gate.downstreamTaskId,
        label: GATE_TYPE_LABELS[gate.gateType as keyof typeof GATE_TYPE_LABELS] ?? gate.gateType,
        data: {
          gate,
          visualState,
        },
      };
    });

    return computeWorkflowDagLayout(nodeList, edgeList, {
      nodeWidth: NODE_WIDTH,
      nodeHeight: NODE_HEIGHT,
    });
  }, [data, taskMap]);

  const readOutcome = error ? classifyWorkflowReadError(error) : "failed";
  const [withheldMissionIds, setWithheldMissionIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  useEffect(() => {
    if (!error && data) {
      setWithheldMissionIds((prev) => {
        if (!prev.has(missionId)) return prev;
        const next = new Set(prev);
        next.delete(missionId);
        return next;
      });
    } else if (error && data && readOutcome !== "failed") {
      setWithheldMissionIds((prev) => {
        if (prev.has(missionId)) return prev;
        const next = new Set(prev);
        next.add(missionId);
        return next;
      });
    }
  }, [error, data, readOutcome, missionId]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center p-8 text-sm text-muted-foreground">
        Loading workflow...
      </div>
    );
  }

  const keepGraphOnRefreshFailure = Boolean(
    error && data && readOutcome === "failed" && !withheldMissionIds.has(missionId),
  );

  if ((error && !keepGraphOnRefreshFailure) || !data) {
    const outcome = readOutcome;

    if (outcome === "absent") {
      return (
        <div
          data-testid="workflow-dag-empty"
          className="flex items-center justify-center rounded-md border border-dashed border-border p-8 text-sm text-muted-foreground"
        >
          No workflow attached to this mission.
        </div>
      );
    }

    if (outcome === "denied") {
      return (
        <div
          data-testid="workflow-dag-denied"
          className="flex items-center justify-center rounded-md border border-dashed border-border p-8 text-sm text-muted-foreground"
        >
          You need administrator access to view this workflow.
        </div>
      );
    }

    const message = error instanceof Error ? error.message : "Failed to load workflow.";
    return (
      <div
        data-testid="workflow-dag-error"
        className="flex flex-col items-center justify-center gap-3 rounded-md border border-dashed border-border p-8 text-sm text-muted-foreground"
      >
        <span>Failed to load workflow: {message}</span>
        <Button
          variant="outline"
          size="sm"
          loading={isFetching}
          onClick={() => void refetch()}
          data-testid="workflow-dag-retry"
        >
          Retry
        </Button>
      </div>
    );
  }

  const selectedGate = selectedGateId ? data.gates.find((g) => g.id === selectedGateId) : null;
  const selectedUpstreamTask = selectedGate ? taskMap.get(selectedGate.upstreamTaskId) : undefined;
  const selectedDownstreamTask = selectedGate
    ? taskMap.get(selectedGate.downstreamTaskId)
    : undefined;

  return (
    <div data-testid="workflow-dag-view" className="relative">
      {keepGraphOnRefreshFailure && (
        <div
          data-testid="workflow-dag-refresh-error"
          role="alert"
          className="mb-3 flex items-center gap-2 text-sm text-muted-foreground"
        >
          <span>
            Failed to refresh workflow:{" "}
            {error instanceof Error ? error.message : "unknown error"}
          </span>
          <Button
            variant="outline"
            size="sm"
            loading={isFetching}
            onClick={() => void refetch()}
            data-testid="workflow-dag-retry"
          >
            Retry
          </Button>
        </div>
      )}
      <div className="mb-3 flex items-center justify-between">
        <h3 className="text-sm font-semibold">
          Workflow DAG
          <span className="ml-2 text-xs font-normal text-muted-foreground">
            {data.gates.length} gate{data.gates.length === 1 ? "" : "s"} · status:{" "}
            {data.workflow.status}
          </span>
        </h3>
        {isAdmin && data.workflow.status === "active" && (
          <div>
            {confirmDetach ? (
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">Stop enforcing all gates?</span>
                <Button
                  variant="destructive"
                  size="sm"
                  loading={detachMutation.isPending}
                  onClick={() => detachMutation.mutate()}
                  data-testid="detach-confirm"
                >
                  Yes, detach
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setConfirmDetach(false)}>
                  Cancel
                </Button>
              </div>
            ) : (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setConfirmDetach(true)}
                data-testid="detach-workflow-btn"
              >
                Detach Workflow
              </Button>
            )}
          </div>
        )}
      </div>

      {layout && layout.nodes.length > 0 ? (
        <div className="overflow-auto rounded-md border border-border p-2">
          <svg width={layout.width} height={layout.height} style={{ minWidth: "100%" }}>
            <defs>
              {(["satisfied", "unsatisfied", "failed"] as GateVisualState[]).map((vs) => (
                <marker
                  key={vs}
                  id={`${markerPrefix}-arrowhead-${vs}`}
                  markerWidth="10"
                  markerHeight="7"
                  refX="9"
                  refY="3.5"
                  orient="auto"
                >
                  <polygon points="0 0, 10 3.5, 0 7" fill={EDGE_COLORS[vs]} />
                </marker>
              ))}
            </defs>

            {layout.edges.map((edge) => {
              if (edge.points.length < 2) return null;
              const { gate, visualState } = edge.data;
              const isSelected = selectedGateId === gate.id;
              const upstreamTitle = taskMap.get(gate.upstreamTaskId)?.title ?? gate.upstreamTaskId;
              const downstreamTitle =
                taskMap.get(gate.downstreamTaskId)?.title ?? gate.downstreamTaskId;
              const stateLabel = gate.recoveryTaskId && !gate.satisfied
                ? "Recovery Spawned"
                : VISUAL_STATE_LABELS[visualState];
              return (
                <g
                  key={gate.id}
                  role="button"
                  tabIndex={0}
                  aria-pressed={isSelected}
                  aria-label={`${edge.label} gate from ${upstreamTitle} to ${downstreamTitle}, ${stateLabel}`}
                  onClick={() => setSelectedGateId(gate.id)}
                  onKeyDown={(e) => handleSvgButtonKeyDown(e, () => setSelectedGateId(gate.id))}
                  className="cursor-pointer focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                  data-testid={`dag-gate-${gate.id}`}
                  data-gate-id={gate.id}
                  data-gate-type={gate.gateType}
                  data-upstream={gate.upstreamTaskId}
                  data-downstream={gate.downstreamTaskId}
                >
                  <path
                    d={edge.path}
                    fill="none"
                    stroke={EDGE_COLORS[visualState]}
                    strokeWidth={isSelected ? 3 : 2}
                    strokeDasharray={visualState === "unsatisfied" ? "5,3" : undefined}
                    markerEnd={`url(#${markerPrefix}-arrowhead-${visualState})`}
                  />
                  {/* Transparent hit-target strip kept after visible stroke so querySelector("path") resolves the styled edge. */}
                  <path
                    d={edge.path}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={12}
                    strokeLinecap="butt"
                    pointerEvents="stroke"
                  />
                  <text
                    x={edge.midPoint.x}
                    y={edge.midPoint.y - 6}
                    textAnchor="middle"
                    fill={EDGE_COLORS[visualState]}
                    style={{
                      fontSize: "9px",
                      fontStyle: "italic",
                      fontWeight: isSelected ? 600 : undefined,
                    }}
                  >
                    {edge.label}
                  </text>
                </g>
              );
            })}

            {layout.nodes.map((node) => (
              <g
                key={node.id}
                role="button"
                tabIndex={0}
                aria-label={`Task ${node.data.title}, status ${node.data.status}`}
                onClick={() => navigate(`/tasks/${node.id}`)}
                onKeyDown={(e) => handleSvgButtonKeyDown(e, () => navigate(`/tasks/${node.id}`))}
                className="cursor-pointer focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                data-testid={`dag-task-${node.id}`}
              >
                <rect
                  x={node.x - NODE_WIDTH / 2}
                  y={node.y - NODE_HEIGHT / 2}
                  width={NODE_WIDTH}
                  height={NODE_HEIGHT}
                  rx={6}
                  ry={6}
                  fill={STATUS_FILL_COLORS[node.data.status] ?? "hsl(var(--card))"}
                  stroke={STATUS_BORDER_COLORS[node.data.status] ?? "hsl(var(--border))"}
                  strokeWidth={1.5}
                />
                <text
                  x={node.x}
                  y={node.y - 4}
                  textAnchor="middle"
                  fill="hsl(var(--foreground))"
                  style={{ fontSize: "11px", fontWeight: 600 }}
                >
                  {node.data.title.length > 18
                    ? `${node.data.title.slice(0, 18)}…`
                    : node.data.title}
                </text>
                <text
                  x={node.x}
                  y={node.y + 12}
                  textAnchor="middle"
                  fill="hsl(var(--muted-foreground))"
                  style={{ fontSize: "9px" }}
                >
                  {node.data.status}
                </text>
              </g>
            ))}
          </svg>
        </div>
      ) : (
        <div className="rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground">
          Workflow has no gates. Tasks are independent.
        </div>
      )}

      {selectedGate && (
        <WorkflowGatePanel
          gate={selectedGate}
          upstreamTask={
            selectedUpstreamTask
              ? {
                  id: selectedUpstreamTask.id,
                  title: selectedUpstreamTask.title,
                  status: selectedUpstreamTask.status,
                }
              : undefined
          }
          downstreamTask={
            selectedDownstreamTask
              ? {
                  id: selectedDownstreamTask.id,
                  title: selectedDownstreamTask.title,
                  status: selectedDownstreamTask.status,
                }
              : undefined
          }
          isAdmin={isAdmin}
          unblocking={unblockMutation.isPending}
          onUnblock={() => unblockMutation.mutate(selectedGate.id)}
          onClose={() => setSelectedGateId(null)}
          onNavigateTask={(taskId) => navigate(`/tasks/${taskId}`)}
        />
      )}
    </div>
  );
}
