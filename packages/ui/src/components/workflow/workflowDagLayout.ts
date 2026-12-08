import dagre from "dagre";

/** A 2D coordinate in SVG layout space. */
export interface DagLayoutPoint {
  x: number;
  y: number;
}

/** Input edge descriptor for {@link computeWorkflowDagLayout}. */
export interface DagLayoutEdgeInput<T> {
  key: string;
  upstreamId: string;
  downstreamId: string;
  label: string;
  data: T;
}

/** Positioned node output from {@link computeWorkflowDagLayout}. */
export interface DagLayoutNodeResult<T> {
  id: string;
  x: number;
  y: number;
  data: T;
}

/** Positioned edge output from {@link computeWorkflowDagLayout}. */
export interface DagLayoutEdgeResult<T> {
  key: string;
  upstreamId: string;
  downstreamId: string;
  label: string;
  points: DagLayoutPoint[];
  path: string;
  midPoint: DagLayoutPoint;
  data: T;
}

/** Complete SVG DAG layout result. */
export interface DagLayoutResult<TNode, TEdge> {
  nodes: DagLayoutNodeResult<TNode>[];
  edges: DagLayoutEdgeResult<TEdge>[];
  width: number;
  height: number;
}

/** Options controlling dagre node sizing and spacing. */
export interface DagLayoutOptions {
  nodeWidth: number;
  nodeHeight: number;
  nodeSep?: number;
  rankSep?: number;
  marginX?: number;
  marginY?: number;
}

const DEFAULT_NODE_SEP = 40;
const DEFAULT_RANK_SEP = 80;
const DEFAULT_MARGIN_X = 20;
const DEFAULT_MARGIN_Y = 20;

// Minimum vertical clearance for parallel/opposite edges so labels and pointer hit targets remain disjoint.
const PARALLEL_EDGE_HEIGHT = 24;
const EDGE_TOP_LABEL_CLEARANCE = 18;
const EDGE_SIDE_CLEARANCE = 8;

function buildUnorderedPairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

/** Formats an SVG polyline path string from ordered layout points. */
export function buildPolylinePath(points: DagLayoutPoint[]): string {
  return points.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ");
}

/** Computes the geometric midpoint along a polyline by arc length. */
export function computePolylineMidpoint(points: DagLayoutPoint[]): DagLayoutPoint {
  if (points.length === 0) return { x: 0, y: 0 };
  if (points.length === 1) return points[0];

  const segmentLengths: number[] = [];
  let totalLength = 0;
  for (let i = 1; i < points.length; i++) {
    const len = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    segmentLengths.push(len);
    totalLength += len;
  }

  if (totalLength === 0) return points[0];

  let remaining = totalLength / 2;
  for (let i = 0; i < segmentLengths.length; i++) {
    const segLen = segmentLengths[i];
    if (remaining <= segLen || i === segmentLengths.length - 1) {
      const t = segLen === 0 ? 0 : remaining / segLen;
      return {
        x: points[i].x + (points[i + 1].x - points[i].x) * t,
        y: points[i].y + (points[i + 1].y - points[i].y) * t,
      };
    }
    remaining -= segLen;
  }

  return points[Math.floor(points.length / 2)];
}

/**
 * Computes a multigraph dagre layout for workflow nodes and gate edges.
 * Preserves existing single-edge layout while routing parallel and opposite-direction
 * edges on distinct tracks with reserved label/hit-target clearance.
 */
export function computeWorkflowDagLayout<TNode, TEdge>(
  nodeList: Array<{ id: string; data: TNode }>,
  edgeList: Array<DagLayoutEdgeInput<TEdge>>,
  options: DagLayoutOptions,
): DagLayoutResult<TNode, TEdge> {
  if (nodeList.length === 0) {
    return { nodes: [], edges: [], width: 0, height: 0 };
  }

  const {
    nodeWidth,
    nodeHeight,
    nodeSep = DEFAULT_NODE_SEP,
    rankSep = DEFAULT_RANK_SEP,
    marginX = DEFAULT_MARGIN_X,
    marginY = DEFAULT_MARGIN_Y,
  } = options;

  const g = new dagre.graphlib.Graph({ multigraph: true });
  g.setGraph({ rankdir: "LR", nodesep: nodeSep, ranksep: rankSep, marginx: marginX, marginy: marginY });
  g.setDefaultEdgeLabel(() => ({}));

  const nodeDataMap = new Map<string, TNode>();
  for (const node of nodeList) {
    g.setNode(node.id, { width: nodeWidth, height: nodeHeight });
    nodeDataMap.set(node.id, node.data);
  }

  const validEdges = edgeList.filter(
    (edge) => g.hasNode(edge.upstreamId) && g.hasNode(edge.downstreamId),
  );

  const pairCounts = new Map<string, number>();
  for (const edge of validEdges) {
    const pairKey = buildUnorderedPairKey(edge.upstreamId, edge.downstreamId);
    pairCounts.set(pairKey, (pairCounts.get(pairKey) ?? 0) + 1);
  }

  for (const edge of validEdges) {
    const pairKey = buildUnorderedPairKey(edge.upstreamId, edge.downstreamId);
    const isMultiEdge = (pairCounts.get(pairKey) ?? 0) > 1;
    const edgeAttrs = isMultiEdge
      ? { label: edge.label, labelpos: "c", width: 1, height: PARALLEL_EDGE_HEIGHT }
      : { label: edge.label };
    g.setEdge(edge.upstreamId, edge.downstreamId, edgeAttrs, edge.key);
  }

  dagre.layout(g);

  const rawNodes = g.nodes().map((id) => {
    const node = g.node(id);
    return {
      id,
      x: node.x,
      y: node.y,
      data: nodeDataMap.get(id)!,
    };
  });

  const rawEdges = validEdges.map((edgeInput) => {
    const layoutEdge = g.edge({
      v: edgeInput.upstreamId,
      w: edgeInput.downstreamId,
      name: edgeInput.key,
    });
    const points: DagLayoutPoint[] = (layoutEdge?.points ?? []).map((p) => ({ x: p.x, y: p.y }));
    return {
      edgeInput,
      points,
    };
  });

  // Shift and expand bounds only if edge bends or top labels extend outside dagre's node-driven box.
  let minEdgeX = Infinity;
  let minEdgeY = Infinity;
  let maxX = 0;
  let maxY = 0;

  for (const n of rawNodes) {
    maxX = Math.max(maxX, n.x + nodeWidth / 2);
    maxY = Math.max(maxY, n.y + nodeHeight / 2);
  }
  for (const { points } of rawEdges) {
    for (const p of points) {
      minEdgeX = Math.min(minEdgeX, p.x);
      minEdgeY = Math.min(minEdgeY, p.y);
      maxX = Math.max(maxX, p.x + EDGE_SIDE_CLEARANCE);
      maxY = Math.max(maxY, p.y + EDGE_SIDE_CLEARANCE);
    }
  }

  const shiftX = minEdgeX < EDGE_SIDE_CLEARANCE ? EDGE_SIDE_CLEARANCE - minEdgeX : 0;
  const shiftY = minEdgeY < EDGE_TOP_LABEL_CLEARANCE ? EDGE_TOP_LABEL_CLEARANCE - minEdgeY : 0;

  const nodes: DagLayoutNodeResult<TNode>[] = rawNodes.map((n) => ({
    ...n,
    x: n.x + shiftX,
    y: n.y + shiftY,
  }));

  const edges: DagLayoutEdgeResult<TEdge>[] = rawEdges.map(({ edgeInput, points }) => {
    const shiftedPoints =
      shiftX === 0 && shiftY === 0
        ? points
        : points.map((p) => ({ x: p.x + shiftX, y: p.y + shiftY }));
    return {
      key: edgeInput.key,
      upstreamId: edgeInput.upstreamId,
      downstreamId: edgeInput.downstreamId,
      label: edgeInput.label,
      points: shiftedPoints,
      path: buildPolylinePath(shiftedPoints),
      midPoint: computePolylineMidpoint(shiftedPoints),
      data: edgeInput.data,
    };
  });

  const graph = g.graph();
  const width = Math.max((graph?.width ?? 0) + shiftX, maxX + shiftX + marginX);
  const height = Math.max((graph?.height ?? 0) + shiftY, maxY + shiftY + marginY);

  return { nodes, edges, width, height };
}
