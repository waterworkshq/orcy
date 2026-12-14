import { useState, useEffect, useCallback, useImperativeHandle, forwardRef } from "react";
import { NumberField } from "../../ui/NumberField.js";
import { useHabitatSettingsSaver } from "../../../hooks/useHabitatSettingsSaver.js";
import { DEFAULT_TRIAGE_SETTINGS } from "@orcy/shared";
import type { PublicHabitat, TriageSettings } from "../../../types/index.js";

interface TriageSettingsTabProps {
  habitatId: string;
  boardTriageSettings: TriageSettings | null;
  onUpdate: (habitat: PublicHabitat) => void;
  onSavingChange?: (saving: boolean) => void;
}

export interface TriageSettingsTabHandle {
  save: () => Promise<void>;
}

const DEFAULTS: TriageSettings = DEFAULT_TRIAGE_SETTINGS;

type TriageNumericFieldKey =
  | "minClusterSize"
  | "clusterWindowDays"
  | "agentQualityThreshold"
  | "agentQualityMinSample";

interface NumericFieldSpec {
  label: string;
  min: number;
  max: number;
}

const TRIAGE_NUMERIC_SPECS: Record<TriageNumericFieldKey, NumericFieldSpec> = {
  minClusterSize: { label: "Min cluster size", min: 2, max: 20 },
  clusterWindowDays: { label: "Cluster window (days)", min: 1, max: 90 },
  agentQualityThreshold: { label: "Agent quality threshold", min: 0, max: 100 },
  agentQualityMinSample: { label: "Agent quality min sample", min: 1, max: 50 },
};

function constraintFor(spec: NumericFieldSpec): string {
  return `${spec.label} must be a whole number between ${spec.min} and ${spec.max}.`;
}

function validateNumericDraft(value: string, spec: NumericFieldSpec): number | undefined {
  const parsed = value.trim() === "" ? NaN : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= spec.min && parsed <= spec.max
    ? parsed
    : undefined;
}

/**
 * Threshold configurability for the triage automation scans
 * (signal_pattern_clustered, agent_quality_degraded). Mirrors the
 * AnomalyDetectionTab pattern (forwardRef + imperative save handle).
 * Settings persist to the backend via PATCH /habitats/:habitatId.
 */
export const TriageSettingsTab = forwardRef<TriageSettingsTabHandle, TriageSettingsTabProps>(
  function TriageSettingsTab({ habitatId, boardTriageSettings, onUpdate, onSavingChange }, ref) {
    const initial = boardTriageSettings ?? DEFAULTS;
    const [minClusterSize, setMinClusterSize] = useState(String(initial.minClusterSize));
    const [clusterWindowDays, setClusterWindowDays] = useState(String(initial.clusterWindowDays));
    const [agentQualityThreshold, setAgentQualityThreshold] = useState(
      String(initial.agentQualityThreshold),
    );
    const [agentQualityMinSample, setAgentQualityMinSample] = useState(
      String(initial.agentQualityMinSample),
    );
    const [fieldErrors, setFieldErrors] = useState<
      Partial<Record<TriageNumericFieldKey, string>>
    >({});

    const { saving, saveSettings } = useHabitatSettingsSaver({ habitatId, onUpdate });

    useEffect(() => {
      const s = boardTriageSettings ?? DEFAULTS;
      setMinClusterSize(String(s.minClusterSize));
      setClusterWindowDays(String(s.clusterWindowDays));
      setAgentQualityThreshold(String(s.agentQualityThreshold));
      setAgentQualityMinSample(String(s.agentQualityMinSample));
      setFieldErrors({});
    }, [boardTriageSettings]);

    const handleFieldChange = useCallback(
      (key: TriageNumericFieldKey, setter: (value: string) => void) => (value: string) => {
        setter(value);
        setFieldErrors((prev) => {
          if (!prev[key]) return prev;
          const spec = TRIAGE_NUMERIC_SPECS[key];
          if (validateNumericDraft(value, spec) === undefined) {
            return { ...prev, [key]: constraintFor(spec) };
          }
          const next = { ...prev };
          delete next[key];
          return next;
        });
      },
      [],
    );

    useEffect(() => {
      onSavingChange?.(saving);
    }, [saving, onSavingChange]);

    const handleSave = useCallback(async () => {
      const drafts: Record<TriageNumericFieldKey, string> = {
        minClusterSize,
        clusterWindowDays,
        agentQualityThreshold,
        agentQualityMinSample,
      };
      const parsedValues = {} as Record<TriageNumericFieldKey, number | undefined>;
      const validationErrors: Partial<Record<TriageNumericFieldKey, string>> = {};
      for (const key of Object.keys(TRIAGE_NUMERIC_SPECS) as TriageNumericFieldKey[]) {
        const spec = TRIAGE_NUMERIC_SPECS[key];
        const valid = validateNumericDraft(drafts[key], spec);
        parsedValues[key] = valid;
        if (valid === undefined) {
          validationErrors[key] = constraintFor(spec);
        }
      }
      if (Object.keys(validationErrors).length > 0) {
        setFieldErrors(validationErrors);
        return;
      }
      setFieldErrors({});
      await saveSettings(
        {
          triageSettings: {
            minClusterSize: parsedValues.minClusterSize!,
            clusterWindowDays: parsedValues.clusterWindowDays!,
            agentQualityThreshold: parsedValues.agentQualityThreshold!,
            agentQualityMinSample: parsedValues.agentQualityMinSample!,
          },
        },
        "Triage settings saved",
      );
    }, [
      saveSettings,
      minClusterSize,
      clusterWindowDays,
      agentQualityThreshold,
      agentQualityMinSample,
    ]);

    useImperativeHandle(ref, () => ({ save: handleSave }), [handleSave]);

    return (
      <div className="space-y-4">
        <p className="text-xs text-muted-foreground">
          Thresholds for the triage automation scans. Clusters require a minimum signal count within
          the time window to surface; agent-quality findings require a minimum sample size and
          score.
        </p>
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <NumberField
              label="Min cluster size"
              value={minClusterSize}
              onChange={handleFieldChange("minClusterSize", setMinClusterSize)}
              min={TRIAGE_NUMERIC_SPECS.minClusterSize.min}
              max={TRIAGE_NUMERIC_SPECS.minClusterSize.max}
              id="triage-min-cluster"
              description={`Minimum signals to form a cluster (${TRIAGE_NUMERIC_SPECS.minClusterSize.min}–${TRIAGE_NUMERIC_SPECS.minClusterSize.max})`}
              error={fieldErrors.minClusterSize}
            />
            <NumberField
              label="Cluster window (days)"
              value={clusterWindowDays}
              onChange={handleFieldChange("clusterWindowDays", setClusterWindowDays)}
              min={TRIAGE_NUMERIC_SPECS.clusterWindowDays.min}
              max={TRIAGE_NUMERIC_SPECS.clusterWindowDays.max}
              id="triage-window"
              description={`Time window for clustering (${TRIAGE_NUMERIC_SPECS.clusterWindowDays.min}–${TRIAGE_NUMERIC_SPECS.clusterWindowDays.max})`}
              error={fieldErrors.clusterWindowDays}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <NumberField
              label="Agent quality threshold"
              value={agentQualityThreshold}
              onChange={handleFieldChange("agentQualityThreshold", setAgentQualityThreshold)}
              min={TRIAGE_NUMERIC_SPECS.agentQualityThreshold.min}
              max={TRIAGE_NUMERIC_SPECS.agentQualityThreshold.max}
              id="triage-quality-threshold"
              description={`Score below which a finding fires (${TRIAGE_NUMERIC_SPECS.agentQualityThreshold.min}–${TRIAGE_NUMERIC_SPECS.agentQualityThreshold.max})`}
              error={fieldErrors.agentQualityThreshold}
            />
            <NumberField
              label="Agent quality min sample"
              value={agentQualityMinSample}
              onChange={handleFieldChange("agentQualityMinSample", setAgentQualityMinSample)}
              min={TRIAGE_NUMERIC_SPECS.agentQualityMinSample.min}
              max={TRIAGE_NUMERIC_SPECS.agentQualityMinSample.max}
              id="triage-quality-sample"
              description={`Min sample size for the quality score (${TRIAGE_NUMERIC_SPECS.agentQualityMinSample.min}–${TRIAGE_NUMERIC_SPECS.agentQualityMinSample.max})`}
              error={fieldErrors.agentQualityMinSample}
            />
          </div>
        </div>
      </div>
    );
  },
);
