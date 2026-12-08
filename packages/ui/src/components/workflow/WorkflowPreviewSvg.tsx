import React, { useId, useMemo } from "react";
import type { WorkflowTemplateGate, TaskTemplateEntry } from "../../types/index.js";
import { resolveTaskKey, GATE_TYPE_LABELS } from "./workflowEditorUtils.js";
import { computeWorkflowDagLayout } from "./workflowDagLayout.js";

/** Props for the {@link WorkflowPreviewSvg} component. */
interface WorkflowPreviewSvgProps {
  tasks: TaskTemplateEntry[];
  gates: WorkflowTemplateGate[];
}

const NODE_WIDTH = 160;
const NODE_HEIGHT = 44;

/** Renders a read-only SVG DAG of the workflow, with tasks as labeled rectangles and gates as arrowed edges. */
export function WorkflowPreviewSvg({ tasks, gates }: WorkflowPreviewSvgProps) {
  const rawId = useId();
  const arrowheadId = `preview-arrowhead-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const layout = useMemo(() => {
    if (tasks.length === 0) return null;

    const nodeMap = new Map<string, { title: string; index: number }>();
    for (let i = 0; i < tasks.length; i++) {
      const key = resolveTaskKey(tasks[i], i);
      const title = tasks[i].title || "(untitled)";
      nodeMap.set(key, { title, index: i });
    }

    const nodeList = Array.from(nodeMap.entries(), ([id, data]) => ({ id, data }));
    const edgeList = gates.map((gate, index) => ({
      key: `gate-${index}`,
      upstreamId: gate.upstreamTaskKey,
      downstreamId: gate.downstreamTaskKey,
      label: GATE_TYPE_LABELS[gate.gateType] ?? gate.gateType,
      data: { gate, index },
    }));

    return computeWorkflowDagLayout(nodeList, edgeList, {
      nodeWidth: NODE_WIDTH,
      nodeHeight: NODE_HEIGHT,
    });
  }, [tasks, gates]);

  if (!layout || layout.nodes.length === 0) {
    return (
      <div
        data-testid="workflow-preview-empty"
        className="flex items-center justify-center rounded-md border border-dashed border-border p-8 text-sm text-muted-foreground"
      >
        Add tasks and gates to see the workflow preview
      </div>
    );
  }

  return (
    <div
      data-testid="workflow-preview-svg"
      className="overflow-auto rounded-md border border-border p-2"
    >
      <svg width={layout.width} height={layout.height} style={{ minWidth: "100%" }}>
        <defs>
          <marker
            id={arrowheadId}
            markerWidth="10"
            markerHeight="7"
            refX="9"
            refY="3.5"
            orient="auto"
          >
            <polygon points="0 0, 10 3.5, 0 7" fill="hsl(var(--muted-foreground))" />
          </marker>
        </defs>

        {layout.edges.map((edge) => {
          if (edge.points.length < 2) return null;
          return (
            <g
              key={edge.key}
              data-testid={`preview-gate-${edge.data.index}`}
              data-upstream={edge.upstreamId}
              data-downstream={edge.downstreamId}
              data-gate-type={edge.data.gate.gateType}
              aria-label={`${edge.label}: ${edge.upstreamId} to ${edge.downstreamId}`}
            >
              <path
                d={edge.path}
                fill="none"
                stroke="hsl(var(--muted-foreground))"
                strokeWidth={1.5}
                markerEnd={`url(#${arrowheadId})`}
              />
              <text
                x={edge.midPoint.x}
                y={edge.midPoint.y - 6}
                textAnchor="middle"
                className="fill-muted-foreground"
                style={{ fontSize: "9px", fontStyle: "italic" }}
              >
                {edge.label}
              </text>
            </g>
          );
        })}

        {layout.nodes.map((node) => (
          <g key={node.id}>
            <rect
              x={node.x - NODE_WIDTH / 2}
              y={node.y - NODE_HEIGHT / 2}
              width={NODE_WIDTH}
              height={NODE_HEIGHT}
              rx={6}
              ry={6}
              fill="hsl(var(--card))"
              stroke="hsl(var(--border))"
              strokeWidth={1.5}
            />
            <text
              x={node.x}
              y={node.y - 4}
              textAnchor="middle"
              className="fill-foreground"
              style={{ fontSize: "11px", fontWeight: 600 }}
            >
              {node.id}
            </text>
            <text
              x={node.x}
              y={node.y + 10}
              textAnchor="middle"
              className="fill-muted-foreground"
              style={{ fontSize: "9px" }}
            >
              {node.data.title.length > 20 ? `${node.data.title.slice(0, 20)}…` : node.data.title}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}
