import React, { useState, useEffect, useCallback, useImperativeHandle, forwardRef } from 'react';
import { ToggleSwitch } from '../../ui/ToggleSwitch.js';
import { NumberField } from '../../ui/NumberField.js';
import { useHabitatSettingsSaver } from '../../../hooks/useHabitatSettingsSaver.js';
import type { PublicHabitat, AnomalySettings } from '../../../types/index.js';

interface AnomalyDetectionTabProps {
  habitatId: string;
  boardAnomalySettings: AnomalySettings | null;
  onUpdate: (habitat: PublicHabitat) => void;
  onSavingChange?: (saving: boolean) => void;
}

export interface AnomalyDetectionTabHandle {
  save: () => Promise<void>;
}

type AnomalyNumericFieldKey =
  | 'scanIntervalMinutes'
  | 'staleInProgressMinutes'
  | 'rejectionRatePercent'
  | 'rejectionWindowTasks'
  | 'cycleTimeIncreasePercent'
  | 'backlogToAgentRatio'
  | 'agentOfflineMinutes';

interface NumericFieldSpec {
  min: number;
  max: number;
  integer: boolean;
  constraint: string;
}

const ANOMALY_NUMERIC_SPECS: Record<AnomalyNumericFieldKey, NumericFieldSpec> = {
  scanIntervalMinutes: {
    min: 1,
    max: 60,
    integer: true,
    constraint: 'Enter a whole number between 1 and 60.',
  },
  staleInProgressMinutes: {
    min: 10,
    max: Infinity,
    integer: true,
    constraint: 'Enter a safe whole number of at least 10.',
  },
  rejectionRatePercent: {
    min: 1,
    max: 100,
    integer: false,
    constraint: 'Enter a number between 1 and 100.',
  },
  rejectionWindowTasks: {
    min: 3,
    max: 100,
    integer: true,
    constraint: 'Enter a whole number between 3 and 100.',
  },
  cycleTimeIncreasePercent: {
    min: 10,
    max: 500,
    integer: false,
    constraint: 'Enter a number between 10 and 500.',
  },
  backlogToAgentRatio: {
    min: 1,
    max: 20,
    integer: false,
    constraint: 'Enter a number between 1 and 20.',
  },
  agentOfflineMinutes: {
    min: 1,
    max: 120,
    integer: true,
    constraint: 'Enter a whole number between 1 and 120.',
  },
};

function parseNumericDraft(value: string): number {
  return value.trim() === '' ? NaN : Number(value);
}

function validateNumericDraft(value: string, spec: NumericFieldSpec): number | undefined {
  const parsed = parseNumericDraft(value);
  return Number.isFinite(parsed) &&
    parsed >= spec.min &&
    parsed <= spec.max &&
    (!spec.integer || Number.isSafeInteger(parsed))
    ? parsed
    : undefined;
}

function numericFieldBounds(key: AnomalyNumericFieldKey): { min: number; max?: number } {
  const spec = ANOMALY_NUMERIC_SPECS[key];
  return {
    min: spec.min,
    max: Number.isFinite(spec.max) ? spec.max : undefined,
  };
}

export const AnomalyDetectionTab = forwardRef<AnomalyDetectionTabHandle, AnomalyDetectionTabProps>(function AnomalyDetectionTab({
  habitatId,
  boardAnomalySettings,
  onUpdate,
  onSavingChange,
}, ref) {
  const [anomalyEnabled, setAnomalyEnabled] = useState(true);
  const [anomalyScanInterval, setAnomalyScanInterval] = useState('5');
  const [anomalyStaleMinutes, setAnomalyStaleMinutes] = useState('240');
  const [anomalyRejectionRate, setAnomalyRejectionRate] = useState('40');
  const [anomalyRejectionWindow, setAnomalyRejectionWindow] = useState('10');
  const [anomalyCycleTimeIncrease, setAnomalyCycleTimeIncrease] = useState('50');
  const [anomalyBacklogRatio, setAnomalyBacklogRatio] = useState('2');
  const [anomalyOfflineMinutes, setAnomalyOfflineMinutes] = useState('15');
  const [anomalyNotifyEmail, setAnomalyNotifyEmail] = useState(true);
  const [anomalyNotifySse, setAnomalyNotifySse] = useState(true);
  const [anomalyNotifyChat, setAnomalyNotifyChat] = useState(true);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<AnomalyNumericFieldKey, string>>>({});

  const { saving, error, clearError, saveSettings } = useHabitatSettingsSaver({ habitatId: habitatId, onUpdate });

  useEffect(() => {
    onSavingChange?.(saving);
  }, [saving, onSavingChange]);

  useEffect(() => {
    if (boardAnomalySettings) {
      setAnomalyEnabled(boardAnomalySettings.enabled);
      setAnomalyScanInterval(boardAnomalySettings.scanIntervalMinutes.toString());
      setAnomalyStaleMinutes(boardAnomalySettings.thresholds.staleInProgressMinutes.toString());
      setAnomalyRejectionRate(boardAnomalySettings.thresholds.rejectionRatePercent.toString());
      setAnomalyRejectionWindow(boardAnomalySettings.thresholds.rejectionWindowTasks.toString());
      setAnomalyCycleTimeIncrease(boardAnomalySettings.thresholds.cycleTimeIncreasePercent.toString());
      setAnomalyBacklogRatio(boardAnomalySettings.thresholds.backlogToAgentRatio.toString());
      setAnomalyOfflineMinutes(boardAnomalySettings.thresholds.agentOfflineMinutes.toString());
      setAnomalyNotifyEmail(boardAnomalySettings.notifications.email);
      setAnomalyNotifySse(boardAnomalySettings.notifications.sse);
      setAnomalyNotifyChat(boardAnomalySettings.notifications.chat);
    } else {
      setAnomalyEnabled(true);
    }
    setFieldErrors({});
  }, [boardAnomalySettings]);

  const handleFieldChange = useCallback(
    (key: AnomalyNumericFieldKey, setter: React.Dispatch<React.SetStateAction<string>>) =>
      (value: string) => {
        setter(value);
        clearError();
        setFieldErrors((prev) => {
          if (!prev[key]) return prev;
          const spec = ANOMALY_NUMERIC_SPECS[key];
          if (validateNumericDraft(value, spec) === undefined) {
            return { ...prev, [key]: spec.constraint };
          }
          const next = { ...prev };
          delete next[key];
          return next;
        });
      },
    [clearError],
  );

  const handleSave = useCallback(async () => {
    const drafts: Record<AnomalyNumericFieldKey, string> = {
      scanIntervalMinutes: anomalyScanInterval,
      staleInProgressMinutes: anomalyStaleMinutes,
      rejectionRatePercent: anomalyRejectionRate,
      rejectionWindowTasks: anomalyRejectionWindow,
      cycleTimeIncreasePercent: anomalyCycleTimeIncrease,
      backlogToAgentRatio: anomalyBacklogRatio,
      agentOfflineMinutes: anomalyOfflineMinutes,
    };

    const parsedValues = {} as Record<AnomalyNumericFieldKey, number | undefined>;
    const validationErrors: Partial<Record<AnomalyNumericFieldKey, string>> = {};

    for (const key of Object.keys(ANOMALY_NUMERIC_SPECS) as AnomalyNumericFieldKey[]) {
      const spec = ANOMALY_NUMERIC_SPECS[key];
      const valid = validateNumericDraft(drafts[key], spec);
      parsedValues[key] = valid;
      if (valid === undefined) {
        validationErrors[key] = spec.constraint;
      }
    }

    const hasInvalidDraft = Object.keys(validationErrors).length > 0;
    if (anomalyEnabled && hasInvalidDraft) {
      clearError();
      setFieldErrors(validationErrors);
      return;
    }

    setFieldErrors({});
    const notifications = {
      email: anomalyNotifyEmail,
      sse: anomalyNotifySse,
      chat: anomalyNotifyChat,
    };

    if (anomalyEnabled) {
      await saveSettings(
        {
          anomalySettings: {
            enabled: true,
            scanIntervalMinutes: parsedValues.scanIntervalMinutes!,
            thresholds: {
              staleInProgressMinutes: parsedValues.staleInProgressMinutes!,
              rejectionRatePercent: parsedValues.rejectionRatePercent!,
              rejectionWindowTasks: parsedValues.rejectionWindowTasks!,
              cycleTimeIncreasePercent: parsedValues.cycleTimeIncreasePercent!,
              backlogToAgentRatio: parsedValues.backlogToAgentRatio!,
              agentOfflineMinutes: parsedValues.agentOfflineMinutes!,
            },
            notifications,
          },
        },
        'Anomaly detection settings saved',
      );
      return;
    }

    await saveSettings(
      {
        anomalySettings: {
          enabled: false,
          scanIntervalMinutes: parsedValues.scanIntervalMinutes,
          thresholds: {
            staleInProgressMinutes: parsedValues.staleInProgressMinutes,
            rejectionRatePercent: parsedValues.rejectionRatePercent,
            rejectionWindowTasks: parsedValues.rejectionWindowTasks,
            cycleTimeIncreasePercent: parsedValues.cycleTimeIncreasePercent,
            backlogToAgentRatio: parsedValues.backlogToAgentRatio,
            agentOfflineMinutes: parsedValues.agentOfflineMinutes,
          },
          notifications,
        },
      },
      hasInvalidDraft
        ? 'Anomaly detection disabled; invalid numeric edits were not saved'
        : 'Anomaly detection settings saved',
    );
  }, [saveSettings, clearError, anomalyEnabled, anomalyScanInterval, anomalyStaleMinutes, anomalyRejectionRate, anomalyRejectionWindow, anomalyCycleTimeIncrease, anomalyBacklogRatio, anomalyOfflineMinutes, anomalyNotifyEmail, anomalyNotifySse, anomalyNotifyChat]);

  useImperativeHandle(ref, () => ({ save: handleSave }), [handleSave]);

  return (
    <div className="space-y-4">
      {error && (
        <div
          role="alert"
          className="rounded border border-destructive/20 bg-destructive/10 p-3 text-sm text-destructive"
        >
          {error}
        </div>
      )}
      <div className="flex items-center justify-between">
        <div>
          <p className="text-sm font-medium">Enable Anomaly Detection</p>
          <p className="text-xs text-muted-foreground">Automatically detect unusual patterns and alert</p>
        </div>
        <ToggleSwitch
          checked={anomalyEnabled}
          onChange={(val) => {
            setAnomalyEnabled(val);
            if (!val) setFieldErrors({});
          }}
        />
      </div>
      {anomalyEnabled && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <NumberField
              label="Scan Interval (min)"
              value={anomalyScanInterval}
              onChange={handleFieldChange('scanIntervalMinutes', setAnomalyScanInterval)}
              {...numericFieldBounds('scanIntervalMinutes')}
              id="anomaly-scan-interval"
              error={fieldErrors.scanIntervalMinutes}
            />
            <NumberField
              label="Stale In-Progress (min)"
              value={anomalyStaleMinutes}
              onChange={handleFieldChange('staleInProgressMinutes', setAnomalyStaleMinutes)}
              {...numericFieldBounds('staleInProgressMinutes')}
              id="anomaly-stale"
              error={fieldErrors.staleInProgressMinutes}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <NumberField
              label="Rejection Rate (%)"
              value={anomalyRejectionRate}
              onChange={handleFieldChange('rejectionRatePercent', setAnomalyRejectionRate)}
              {...numericFieldBounds('rejectionRatePercent')}
              id="anomaly-rej-rate"
              error={fieldErrors.rejectionRatePercent}
            />
            <NumberField
              label="Rejection Window (tasks)"
              value={anomalyRejectionWindow}
              onChange={handleFieldChange('rejectionWindowTasks', setAnomalyRejectionWindow)}
              {...numericFieldBounds('rejectionWindowTasks')}
              id="anomaly-rej-window"
              error={fieldErrors.rejectionWindowTasks}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <NumberField
              label="Cycle Time Increase (%)"
              value={anomalyCycleTimeIncrease}
              onChange={handleFieldChange('cycleTimeIncreasePercent', setAnomalyCycleTimeIncrease)}
              {...numericFieldBounds('cycleTimeIncreasePercent')}
              id="anomaly-cycle"
              error={fieldErrors.cycleTimeIncreasePercent}
            />
            <NumberField
              label="Backlog-to-Agent Ratio"
              value={anomalyBacklogRatio}
              onChange={handleFieldChange('backlogToAgentRatio', setAnomalyBacklogRatio)}
              {...numericFieldBounds('backlogToAgentRatio')}
              step={0.5}
              id="anomaly-backlog"
              error={fieldErrors.backlogToAgentRatio}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <NumberField
              label="Agent Offline (min)"
              value={anomalyOfflineMinutes}
              onChange={handleFieldChange('agentOfflineMinutes', setAnomalyOfflineMinutes)}
              {...numericFieldBounds('agentOfflineMinutes')}
              id="anomaly-offline"
              error={fieldErrors.agentOfflineMinutes}
            />
          </div>
          <div className="pt-2 border-t border-border">
            <p className="text-sm font-medium mb-2">Notification Channels</p>
            <div className="space-y-2">
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={anomalyNotifySse} onChange={e => setAnomalyNotifySse(e.target.checked)} className="h-4 w-4 rounded border-input text-primary focus:ring-primary" />
                <span className="text-sm">Real-time (SSE)</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={anomalyNotifyEmail} onChange={e => setAnomalyNotifyEmail(e.target.checked)} className="h-4 w-4 rounded border-input text-primary focus:ring-primary" />
                <span className="text-sm">Email (high/critical only)</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={anomalyNotifyChat} onChange={e => setAnomalyNotifyChat(e.target.checked)} className="h-4 w-4 rounded border-input text-primary focus:ring-primary" />
                <span className="text-sm">Chat (Slack/Discord)</span>
              </label>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
