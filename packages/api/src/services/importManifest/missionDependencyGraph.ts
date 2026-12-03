interface MissionDependencyAliases {
  id: string;
  dependsOn: readonly string[];
  blocks: readonly string[];
}

/** Builds a graph directed from each dependent Mission to its prerequisites. */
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
