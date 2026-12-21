import { useState, useEffect, useCallback, useImperativeHandle, forwardRef } from "react";
import { useHabitatSettingsSaver } from "../../../hooks/useHabitatSettingsSaver.js";
import { useHabitat } from "../../../lib/useHabitatData.js";
import { DEFAULT_ROADMAP_SETTINGS } from "@orcy/shared";
import type { PublicHabitat, RoadmapSettings, RoadmapScoringAlgorithm } from "../../../types/index.js";

interface RoadmapSettingsTabProps {
  habitatId: string;
  boardRoadmapSettings: RoadmapSettings | null;
  onUpdate: (habitat: PublicHabitat) => void;
  onSavingChange?: (saving: boolean) => void;
}

export interface RoadmapSettingsTabHandle {
  save: () => Promise<void>;
}

const DEFAULTS: RoadmapSettings = DEFAULT_ROADMAP_SETTINGS;

const ALGORITHMS: Array<{ value: RoadmapScoringAlgorithm; label: string; description: string }> = [
  {
    value: "fanout",
    label: "Fan-out (default)",
    description: "Prioritise tasks that unblock the most downstream work.",
  },
  {
    value: "depth_from_root",
    label: "Depth-from-root (foundational)",
    description: "Prioritise foundational missions near the dependency-graph roots.",
  },
  {
    value: "release_proximity",
    label: "Release proximity",
    description: "Prioritise work whose release-gate just resolved (freshly unblocked).",
  },
  {
    value: "goal_directed",
    label: "Goal-directed",
    description:
      "Prioritise the prerequisite chain of a focus mission (set below, or auto-derived as the biggest bottleneck).",
  },
];

/**
 * Selectable roadmap scoring algorithm (v0.25.4). Mirrors the TriageSettingsTab
 * pattern (forwardRef + imperative save handle). Persists via PATCH /habitats/:habitatId.
 */
export const RoadmapSettingsTab = forwardRef<RoadmapSettingsTabHandle, RoadmapSettingsTabProps>(
  function RoadmapSettingsTab({ habitatId, boardRoadmapSettings, onUpdate, onSavingChange }, ref) {
    const initial = boardRoadmapSettings ?? DEFAULTS;
    const [algorithm, setAlgorithm] = useState<RoadmapScoringAlgorithm>(initial.scoringAlgorithm);
    const [mode, setMode] = useState<"release" | "feature">(initial.mode);
    const [focusMissionId, setFocusMissionId] = useState<string | null>(initial.focusMissionId);
    const { data: boardData } = useHabitat(habitatId);
    const missions = boardData?.missions ?? [];

    const { saving, saveSettings } = useHabitatSettingsSaver({ habitatId, onUpdate });

    useEffect(() => {
      const s = boardRoadmapSettings ?? DEFAULTS;
      setAlgorithm(s.scoringAlgorithm);
      setMode(s.mode);
      setFocusMissionId(s.focusMissionId);
    }, [boardRoadmapSettings]);

    useEffect(() => {
      onSavingChange?.(saving);
    }, [saving, onSavingChange]);

    const handleSave = useCallback(async () => {
      await saveSettings(
        { roadmapSettings: { scoringAlgorithm: algorithm, mode, focusMissionId } },
        "Roadmap settings saved",
      );
    }, [saveSettings, algorithm, mode, focusMissionId]);

    useImperativeHandle(ref, () => ({ save: handleSave }), [handleSave]);

    const selected = ALGORITHMS.find((a) => a.value === algorithm);

    return (
      <div className="space-y-4">
        <p className="text-xs text-muted-foreground">
          Choose how the roadmap-position bonus ranks available tasks, and whether mission forms
          offer release-gate authoring. Mode affects authoring affordances only — existing gated
          missions still display their badges.
        </p>
        <div className="space-y-2">
          <label className="block text-sm font-medium" htmlFor="roadmap-mode">
            Authoring mode
          </label>
          <select
            id="roadmap-mode"
            value={mode}
            onChange={(e) => setMode(e.target.value as "release" | "feature")}
            className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
          >
            <option value="release">Release-based (show release-gate fields in forms)</option>
            <option value="feature">Feature-based (hide release-gate fields in forms)</option>
          </select>
          <p className="text-xs text-muted-foreground">
            {mode === "release"
              ? "Mission forms show the release-gate and release-deadline selectors."
              : "Mission forms hide the release-gate and release-deadline selectors (for teams not shipping on a release cadence)."}
          </p>
        </div>
        <div className="space-y-2">
          <label className="block text-sm font-medium" htmlFor="roadmap-scoring-algorithm">
            Scoring algorithm
          </label>
          <select
            id="roadmap-scoring-algorithm"
            value={algorithm}
            onChange={(e) => setAlgorithm(e.target.value as RoadmapScoringAlgorithm)}
            className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
          >
            {ALGORITHMS.map((a) => (
              <option key={a.value} value={a.value}>
                {a.label}
              </option>
            ))}
          </select>
          {selected && <p className="text-xs text-muted-foreground">{selected.description}</p>}
        </div>
        {algorithm === "goal_directed" && (
          <div className="space-y-2">
            <label className="block text-sm font-medium" htmlFor="roadmap-focus-mission">
              Focus mission (goal)
            </label>
            <select
              id="roadmap-focus-mission"
              value={focusMissionId ?? ""}
              onChange={(e) => setFocusMissionId(e.target.value || null)}
              className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
            >
              <option value="">Auto-derive (biggest bottleneck)</option>
              {missions.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title}
                </option>
              ))}
            </select>
            <p className="text-xs text-muted-foreground">
              {focusMissionId
                ? "Tasks on this mission's prerequisite chain get a priority boost (soft — never blocks other work)."
                : "No explicit focus — the mission blocking the most downstream work is auto-derived each pass."}
            </p>
          </div>
        )}
      </div>
    );
  },
);
