interface MissionDependencyAliases {
  id: string;
  dependsOn: readonly string[];
  blocks: readonly string[];
}

interface MissionDependencyEdge {
  dependent: string;
  prerequisite: string;
}

/**
 * Builds the Mission graph for fresh-import edge normalization and cycle
 * validation. Fresh imports reverse each blocks reference so every edge
 * points from a dependent to its prerequisite. Replacement cycle validation
 * keeps the historical blocker-to-blocked direction for blocks references.
 */
export function buildMissionDependencyGraph(
  missions: Iterable<MissionDependencyAliases>,
  mode: "new" | "replacement",
): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  function prerequisites(id: string): Set<string> {
    let ids = graph.get(id);
    if (ids === undefined) {
      ids = new Set();
      graph.set(id, ids);
    }
    return ids;
  }

  for (const mission of missions) {
    const outgoing = prerequisites(mission.id);
    for (const id of mission.dependsOn) {
      outgoing.add(id);
      prerequisites(id);
    }
    for (const id of mission.blocks) {
      const blocked = prerequisites(id);
      if (mode === "new") {
        blocked.add(mission.id);
      } else {
        // Preserve the historical alias interpretation in replacement preflight.
        outgoing.add(id);
      }
    }
  }
  return graph;
}

/**
 * An edge is part of a directed cycle exactly when its endpoints are in
 * the same strongly connected component. Compare only edges missing from
 * the writable dependsOn graph so historical cycles retain their admission.
 */
export function findIntroducedMissionCycleEdge(
  missions: readonly MissionDependencyAliases[],
  graph: ReadonlyMap<string, ReadonlySet<string>>,
): MissionDependencyEdge | undefined {
  const addedEdges: MissionDependencyEdge[] = [];
  for (const mission of missions) {
    const previous = new Set(mission.dependsOn);
    for (const prerequisite of graph.get(mission.id)!) {
      if (!previous.has(prerequisite)) {
        addedEdges.push({ dependent: mission.id, prerequisite });
      }
    }
  }
  if (addedEdges.length === 0) return undefined;

  // Kosaraju's algorithm, with iterative traversal for long Mission chains.
  const reversed = new Map<string, string[]>();
  for (const id of graph.keys()) reversed.set(id, []);
  for (const [dependent, prerequisites] of graph) {
    for (const prerequisite of prerequisites) reversed.get(prerequisite)!.push(dependent);
  }

  const visited = new Set<string>();
  const finished: string[] = [];
  for (const id of graph.keys()) {
    if (visited.has(id)) continue;
    visited.add(id);
    const stack = [{ id, edges: graph.get(id)!.values() }];
    while (stack.length > 0) {
      const current = stack[stack.length - 1];
      const next = current.edges.next();
      if (next.done) {
        finished.push(current.id);
        stack.pop();
      } else if (!visited.has(next.value)) {
        visited.add(next.value);
        stack.push({ id: next.value, edges: graph.get(next.value)!.values() });
      }
    }
  }

  const component = new Map<string, string>();
  for (const root of finished.toReversed()) {
    if (component.has(root)) continue;
    component.set(root, root);
    const pending = [root];
    while (pending.length > 0) {
      const id = pending.pop()!;
      for (const dependent of reversed.get(id)!) {
        if (component.has(dependent)) continue;
        component.set(dependent, root);
        pending.push(dependent);
      }
    }
  }

  return addedEdges.find(({ dependent, prerequisite }) =>
    component.get(dependent) === component.get(prerequisite),
  );
}
