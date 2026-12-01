import React, { useState, useEffect, useRef, useId, useImperativeHandle, forwardRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '../../ui/Button.js';
import { ToggleSwitch } from '../../ui/ToggleSwitch.js';
import { api } from '../../../api/index.js';
import { notify } from '../../../lib/toast.js';
import { useNotificationPrefs } from '../../../lib/useHabitatData.js';
import { queryKeys } from '../../../lib/queryKeys.js';
import { useSessionLiveness } from '../../../lib/sessionState.js';
import type { NotificationPreferences } from '../../../types/index.js';

const PREF_LABELS: Array<{ key: keyof NotificationPreferences; label: string; description: string }> = [
  { key: 'taskAssigned', label: 'Task Assigned', description: 'When a task is assigned to you' },
  { key: 'taskSubmitted', label: 'Task Submitted', description: 'When a task is submitted for review' },
  { key: 'taskApproved', label: 'Task Approved', description: 'When your task is approved' },
  { key: 'taskRejected', label: 'Task Rejected', description: 'When your task is rejected' },
  { key: 'taskOverdue', label: 'Task Overdue', description: 'When a task passes its deadline' },
  { key: 'taskMentioned', label: 'Mentioned', description: 'When you are @mentioned in a comment' },
  { key: 'taskWatching', label: 'Watched Tasks', description: 'When a watched task is updated' },
  { key: 'taskReviewAssigned', label: 'Review Assigned', description: 'When you are assigned as a reviewer' },
  { key: 'taskPriorityChanged', label: 'Priority Changed', description: 'When a task priority is changed by a rule' },
];

interface NotificationsTabProps {
  habitatId: string;
  onSavingChange?: (saving: boolean) => void;
}

export interface NotificationsTabHandle {
  save: () => Promise<void>;
}

export const NotificationsTab = forwardRef<NotificationsTabHandle, NotificationsTabProps>(function NotificationsTab({
  habitatId,
  onSavingChange,
}, ref) {
  const isSessionActive = useSessionLiveness();
  const { global, board } = useNotificationPrefs(habitatId);
  const qc = useQueryClient();
  const emailId = useId();

  const [emailDraft, setEmailDraft] = useState<string>();
  const [confirmedEmail, setConfirmedEmail] = useState<string>();
  const [globalDraft, setGlobalDraft] = useState<Partial<NotificationPreferences>>();
  const [boardDraft, setBoardDraft] = useState<Partial<NotificationPreferences>>();
  const [useBoardPrefs, setUseBoardPrefs] = useState(false);
  const [prefsSaving, setPrefsSaving] = useState(false);
  const saveInFlight = useRef(false);

  const savedEmail = global.data ? global.data.email ?? '' : confirmedEmail;
  const activeQuery = useBoardPrefs ? board : global;
  const activeDraft = useBoardPrefs ? boardDraft : globalDraft;
  const setActiveDraft = useBoardPrefs ? setBoardDraft : setGlobalDraft;
  const activePrefs = activeQuery.data?.preferences;
  const scopeName = useBoardPrefs ? 'Habitat' : 'global';
  const inactiveDraft = useBoardPrefs ? globalDraft : boardDraft;
  const inactiveDraftHint = useBoardPrefs
    ? 'Turn Per-Habitat Settings off to save your global changes.'
    : 'Turn Per-Habitat Settings on to save your Habitat changes.';

  useEffect(() => {
    onSavingChange?.(prefsSaving);
  }, [prefsSaving, onSavingChange]);

  function handlePrefToggle(key: keyof NotificationPreferences) {
    if (!activePrefs || saveInFlight.current) return;
    setActiveDraft((current) => {
      const saved = activePrefs[key];
      const next = !(current?.[key] ?? saved);
      if (next !== saved) return { ...current, [key]: next };
      const remaining = { ...current };
      delete remaining[key];
      return Object.keys(remaining).length ? remaining : undefined;
    });
  }

  async function handleSave() {
    if (saveInFlight.current || !isSessionActive()) return;
    if (emailDraft === undefined && !activeDraft) {
      if (inactiveDraft) notify.info(inactiveDraftHint);
      return;
    }
    saveInFlight.current = true;
    setPrefsSaving(true);
    const saved: string[] = [];
    const failures: string[] = [];
    const globalKey = queryKeys.notificationPrefs.global;

    try {
      if (emailDraft !== undefined) {
        try {
          const result = await api.notifications.updateEmail(emailDraft || null);
          if (!isSessionActive()) return;
          await qc.cancelQueries({ queryKey: globalKey });
          if (!isSessionActive()) return;
          const email = result.email ?? null;
          const cached = qc.setQueryData<typeof global.data>(globalKey, (current) =>
            current && { ...current, email }
          );
          setConfirmedEmail(email ?? '');
          setEmailDraft(undefined);
          saved.push('Email address');
          if (!cached) void qc.invalidateQueries({ queryKey: globalKey });
        } catch (err) {
          failures.push(`Could not save email address. ${(err as Error).message}`);
        }
      }

      if (!isSessionActive()) return;
      if (activeDraft) {
        try {
          const result = useBoardPrefs
            ? await api.notifications.updateHabitatPrefs(habitatId, activeDraft)
            : await api.notifications.updateGlobalPrefs(activeDraft);
          if (!isSessionActive()) return;
          const key = useBoardPrefs ? queryKeys.notificationPrefs.habitat(habitatId) : globalKey;
          await qc.cancelQueries({ queryKey: key });
          if (!isSessionActive()) return;
          if (useBoardPrefs) {
            qc.setQueryData(key, result);
          } else {
            const cached = qc.setQueryData<typeof global.data>(key, (current) =>
              current && { ...current, preferences: result.preferences }
            );
            // A long write can outlive a closed dialog and its cached read.
            if (!cached) void qc.invalidateQueries({ queryKey: key });
          }
          setActiveDraft(undefined);
          saved.push(useBoardPrefs ? 'Habitat notification preferences' : 'Global notification preferences');
        } catch (err) {
          failures.push(`Could not save ${scopeName} notification preferences. ${(err as Error).message}`);
        }
      }

      if (!isSessionActive()) return;
      const savedMessage = saved.map((item) => `${item} saved`).join('. ');
      if (failures.length) {
        notify.error([savedMessage && `${savedMessage}.`, ...failures].filter(Boolean).join(' '));
      } else {
        notify.success(inactiveDraft ? `${savedMessage}. ${inactiveDraftHint}` : savedMessage);
      }
    } finally {
      saveInFlight.current = false;
      if (isSessionActive()) setPrefsSaving(false);
    }
  }

  useImperativeHandle(ref, () => ({ save: handleSave }));

  return (
    <div className="space-y-4">
      <div>
        <label htmlFor={emailId} className="mb-1 block text-sm font-medium">Email Address</label>
        <input
          id={emailId}
          type="email"
          value={emailDraft ?? savedEmail ?? ''}
          disabled={prefsSaving}
          onChange={(e) => {
            const value = e.target.value;
            setEmailDraft(value === (savedEmail ?? '') ? undefined : value);
          }}
          placeholder="your@email.com"
          className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary"
        />
        <p className="mt-1 text-xs text-muted-foreground">Required for receiving email notifications</p>
        {global.isError && !global.data && (
          <div className="mt-2 flex items-center gap-2 text-sm">
            <p role="status">Could not load account notification settings.</p>
            <Button type="button" size="sm" variant="outline" disabled={prefsSaving || global.isFetching}
              onClick={() => void global.refetch()}>Retry account settings</Button>
          </div>
        )}
      </div>

      <div className="flex items-center justify-between border-b border-border pb-3">
        <div>
          <p className="text-sm font-medium">Per-Habitat Settings</p>
          <p className="text-xs text-muted-foreground">Override global settings for this habitat</p>
        </div>
        <ToggleSwitch
          aria-label="Per-Habitat Settings"
          checked={useBoardPrefs}
          disabled={prefsSaving}
          onChange={(val) => setUseBoardPrefs(val)}
        />
      </div>

      {inactiveDraft && <p role="status" className="text-sm text-muted-foreground">{inactiveDraftHint}</p>}

      {!activePrefs && activeQuery.isFetching ? (
        <div className="py-4 text-center text-sm text-muted-foreground">Loading...</div>
      ) : !activePrefs && useBoardPrefs && board.isError ? (
        <div className="flex items-center gap-2 text-sm">
          <p role="status">Could not load Habitat notification preferences.</p>
          <Button type="button" size="sm" variant="outline" disabled={prefsSaving}
            onClick={() => void board.refetch()}>Retry Habitat preferences</Button>
        </div>
      ) : activePrefs && (
        <div className="space-y-3">
          {PREF_LABELS.map(({ key, label, description }) => (
            <label key={key} className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={!!(activeDraft?.[key] ?? activePrefs[key])}
                disabled={prefsSaving}
                onChange={() => handlePrefToggle(key)}
                className="mt-0.5 h-4 w-4 rounded border-input text-primary focus:ring-primary"
              />
              <div>
                <p className="text-sm font-medium">{label}</p>
                <p className="text-xs text-muted-foreground">{description}</p>
              </div>
            </label>
          ))}
        </div>
      )}
    </div>
  );
});

export { PREF_LABELS };
