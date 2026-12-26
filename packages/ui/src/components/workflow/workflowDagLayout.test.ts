// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  computeWorkflowDagLayout,
  computePolylineMidpoint,
  buildPolylinePath,
} from "./workflowDagLayout.js";

describe("workflowDagLayout", () => {
  it("returns empty layout when nodes are empty", () => {
    const result = computeWorkflowDagLayout([], [], { nodeWidth: 160, nodeHeight: 48 });
    expect(result).toEqual({ nodes: [], edges: [], width: 0, height: 0 });
  });

  it("preserves single-edge layout dimensions and coordinates", () => {
    const result = computeWorkflowDagLayout(
      [
        { id: "a", data: { title: "A" } },
        { id: "b", data: { title: "B" } },
      ],
      [
        {
          key: "g1",
          upstreamId: "a",
          downstreamId: "b",
          label: "On Complete",
          data: { id: "g1" },
        },
      ],
      { nodeWidth: 160, nodeHeight: 48 },
    );

    expect(result.width).toBe(440);
    expect(result.height).toBe(88);
    expect(result.edges).toHaveLength(1);
    expect(result.edges[0].points).toEqual([
      { x: 180, y: 44 },
      { x: 220, y: 44 },
      { x: 260, y: 44 },
    ]);
    expect(result.edges[0].midPoint).toEqual({ x: 220, y: 44 });
  });

  it("assigns distinct separated paths to parallel same-pair gates and preserves unrelated edges", () => {
    const result = computeWorkflowDagLayout(
      [
        { id: "a", data: {} },
        { id: "b", data: {} },
        { id: "c", data: {} },
      ],
      [
        { key: "g1", upstreamId: "a", downstreamId: "b", label: "On Complete", data: "g1" },
        { key: "g2", upstreamId: "a", downstreamId: "b", label: "On Manual", data: "g2" },
        { key: "g3", upstreamId: "b", downstreamId: "c", label: "On Approve", data: "g3" },
      ],
      { nodeWidth: 160, nodeHeight: 48 },
    );

    expect(result.edges).toHaveLength(3);
    const [e1, e2, e3] = result.edges;
    expect(e1.path).not.toBe(e2.path);
    expect(Math.abs(e1.midPoint.y - e2.midPoint.y)).toBeGreaterThanOrEqual(40);
    expect(e3.label).toBe("On Approve");
    expect(e3.upstreamId).toBe("b");
    expect(e3.downstreamId).toBe("c");
  });

  it("separates reverse-direction and parallel mixed edges without clipping bounds", () => {
    const result = computeWorkflowDagLayout(
      [
        { id: "a", data: {} },
        { id: "b", data: {} },
      ],
      [
        { key: "g1", upstreamId: "a", downstreamId: "b", label: "On Complete", data: "g1" },
        { key: "g2", upstreamId: "a", downstreamId: "b", label: "On Manual", data: "g2" },
        { key: "g3", upstreamId: "b", downstreamId: "a", label: "On Fail", data: "g3" },
      ],
      { nodeWidth: 160, nodeHeight: 44 },
    );

    expect(result.edges).toHaveLength(3);
    const paths = new Set(result.edges.map((e) => e.path));
    expect(paths.size).toBe(3);

    const ys = result.edges.map((e) => e.midPoint.y).sort((x, y) => x - y);
    expect(ys[1] - ys[0]).toBeGreaterThanOrEqual(40);
    expect(ys[2] - ys[1]).toBeGreaterThanOrEqual(40);

    for (const edge of result.edges) {
      for (const pt of edge.points) {
        expect(pt.x).toBeGreaterThanOrEqual(0);
        expect(pt.x).toBeLessThanOrEqual(result.width);
        expect(pt.y).toBeGreaterThanOrEqual(18);
        expect(pt.y).toBeLessThanOrEqual(result.height);
      }
    }
  });

  it("skips invalid edges without shifting data onto subsequent edges", () => {
    const result = computeWorkflowDagLayout(
      [
        { id: "a", data: {} },
        { id: "b", data: {} },
      ],
      [
        { key: "bad", upstreamId: "missing", downstreamId: "b", label: "Bad", data: "bad" },
        { key: "good", upstreamId: "a", downstreamId: "b", label: "Good", data: "good" },
      ],
      { nodeWidth: 160, nodeHeight: 44 },
    );

    expect(result.edges).toHaveLength(1);
    expect(result.edges[0].key).toBe("good");
    expect(result.edges[0].label).toBe("Good");
    expect(result.edges[0].data).toBe("good");
  });

  it("computes geometric arc-length midpoints for 2-point and asymmetric polylines", () => {
    expect(
      computePolylineMidpoint([
        { x: 0, y: 0 },
        { x: 100, y: 0 },
      ]),
    ).toEqual({ x: 50, y: 0 });

    expect(
      computePolylineMidpoint([
        { x: 0, y: 0 },
        { x: 30, y: 0 },
        { x: 100, y: 0 },
      ]),
    ).toEqual({ x: 50, y: 0 });

    expect(
      buildPolylinePath([
        { x: 10, y: 20 },
        { x: 30, y: 40 },
      ]),
    ).toBe("M 10 20 L 30 40");
  });
});
