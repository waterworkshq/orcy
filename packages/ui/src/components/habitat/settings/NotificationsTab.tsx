import React, { useState, useEffect, useRef, useId, useImperativeHandle, forwardRef } from 'react';
import { hashKey, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query';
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

// The account query client outlives any one settings dialog.
const pendingNotificationWrites = new WeakMap<QueryClient, Set<{ key: string; overlapped: boolean }>>();

async function saveNotificationWrite<T>(
  qc: QueryClient,
  queryKey: QueryKey,
  isSessionActive: () => boolean,
  send: () => Promise<T>,
  accept: (result: T, refreshRevision: number | undefined) => boolean,
): Promise<void> {
  let pending = pendingNotificationWrites.get(qc);
  if (!pending) {
    pending = new Set();
    pendingNotificationWrites.set(qc, pending);
  }
  const write = { key: hashKey(queryKey), overlapped: false };
  for (const other of pending) {
    if (other.key !== write.key) continue;
    other.overlapped = true;
    write.overlapped = true;
  }
  pending.add(write);

  try {
    const outcome = await send().then(
      (result) => ({ ok: true, result } as const),
      (error: unknown) => ({ ok: false, error } as const),
    );
    if (isSessionActive()) {
      await qc.cancelQueries({ queryKey });
      if (isSessionActive()) {
        const state = qc.getQueryState(queryKey);
        // An overlap invalidates the whole read until it succeeds, even after the writes settle.
        const refreshRevision = write.overlapped || state?.isInvalidated ? state?.dataUpdateCount ?? 0 : undefined;
        if (!outcome.ok || !accept(outcome.result, refreshRevision)) {
          // A failed response can also follow a committed write.
          void qc.invalidateQueries({ queryKey });
        }
      }
    }
    if (!outcome.ok) throw outcome.error;
  } finally {
    pending.delete(write);
  }
}

interface AcknowledgedEdit<T> {
  value: T;
  refreshRevision: number;
}

function editAwaitingRefresh<T>(edit: AcknowledgedEdit<T> | undefined, revision: number | undefined) {
  return edit?.refreshRevision === (revision ?? 0) ? edit.value : undefined;
}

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
  const [emailEdit, setEmailEdit] = useState<AcknowledgedEdit<string>>();
  const [globalEdit, setGlobalEdit] = useState<AcknowledgedEdit<Partial<NotificationPreferences>>>();
  const [boardEdit, setBoardEdit] = useState<AcknowledgedEdit<Partial<NotificationPreferences> | null>>();
  const [useBoardPrefs, setUseBoardPrefs] = useState(false);
  const [pendingAction, setPendingAction] = useState<'save' | 'restore'>();
  const prefsSaving = pendingAction !== undefined;
  const restoring = pendingAction === 'restore';
  const saveInFlight = useRef(false);

  const globalKey = queryKeys.notificationPrefs.global;
  const boardKey = queryKeys.notificationPrefs.habitat(habitatId);
  const accountRevision = qc.getQueryState(globalKey)?.dataUpdateCount;
  const pendingEmail = editAwaitingRefresh(emailEdit, accountRevision);
  const pendingGlobalPrefs = editAwaitingRefresh(globalEdit, accountRevision);
  const pendingBoardPrefs = editAwaitingRefresh(boardEdit, qc.getQueryState(boardKey)?.dataUpdateCount);
  const savedEmail = pendingEmail ?? (global.data ? global.data.email ?? '' : confirmedEmail);
  const hasBoardOverride = pendingBoardPrefs === undefined
    ? board.data && board.data.preferences !== null
    : pendingBoardPrefs !== null;
  const activeQuery = useBoardPrefs && hasBoardOverride !== false ? board : global;
  const activeDraft = useBoardPrefs ? boardDraft : globalDraft;
  const setActiveDraft = useBoardPrefs ? setBoardDraft : setGlobalDraft;
  const activePrefs = activeQuery.data?.preferences ?? (activeQuery === board ? pendingBoardPrefs : undefined);
  const pendingPrefs = activeQuery === board ? pendingBoardPrefs : pendingGlobalPrefs;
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
      const saved = pendingPrefs?.[key] ?? activePrefs[key];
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
    setPendingAction('save');
    const saved: string[] = [];
    const failures: string[] = [];

    try {
      if (emailDraft !== undefined) {
        try {
          await saveNotificationWrite(qc, globalKey, isSessionActive,
            () => api.notifications.updateEmail(emailDraft || null),
            (result, refreshRevision) => {
              const email = result.email ?? null;
              if (refreshRevision !== undefined) {
                setEmailEdit({ value: email ?? '', refreshRevision });
                return false;
              }
              setEmailEdit(undefined);
              const cached = qc.setQueryData<typeof global.data>(globalKey, (current) =>
                current && { ...current, email }
              );
              setConfirmedEmail(email ?? '');
              return !!cached;
            },
          );
          if (!isSessionActive()) return;
          setEmailDraft(undefined);
          saved.push('Email address');
        } catch (err) {
          failures.push(`Could not save email address. ${(err as Error).message}`);
        }
      }

      if (!isSessionActive()) return;
      if (activeDraft) {
        try {
          const key = useBoardPrefs ? boardKey : globalKey;
          await saveNotificationWrite(qc, key, isSessionActive,
            () => useBoardPrefs
              ? api.notifications.updateHabitatPrefs(habitatId, activeDraft)
              : api.notifications.updateGlobalPrefs(activeDraft),
            (result, refreshRevision) => {
              if (refreshRevision !== undefined) {
                if (useBoardPrefs) {
                  setBoardEdit((previous) => ({
                    value: hasBoardOverride && board.data?.preferences
                      ? { ...editAwaitingRefresh(previous, refreshRevision), ...activeDraft }
                      : result.preferences,
                    refreshRevision,
                  }));
                } else {
                  setGlobalEdit((previous) => ({
                    value: { ...editAwaitingRefresh(previous, refreshRevision), ...activeDraft },
                    refreshRevision,
                  }));
                }
                return false;
              }
              if (useBoardPrefs) {
                setBoardEdit(undefined);
                return !!qc.setQueryData(key, result);
              }
              setGlobalEdit(undefined);
              // A long write can outlive a closed dialog and its cached read.
              if (!result.preferences) return false;
              const preferences = result.preferences;
              return !!qc.setQueryData<typeof global.data>(key, (current) =>
                current && { ...current, preferences }
              );
            },
          );
          if (!isSessionActive()) return;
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
      if (isSessionActive()) setPendingAction(undefined);
    }
  }

  async function restoreInheritance() {
    if (saveInFlight.current || !isSessionActive()) return;
    saveInFlight.current = true;
    setPendingAction('restore');
    try {
      await saveNotificationWrite(qc, boardKey, isSessionActive,
        () => api.notifications.restoreHabitatInheritance(habitatId),
        (result, refreshRevision) => {
          if (refreshRevision !== undefined) {
            setBoardEdit({ value: null, refreshRevision });
            return false;
          }
          setBoardEdit(undefined);
          return !!qc.setQueryData(boardKey, result);
        },
      );
      if (!isSessionActive()) return;
      setBoardDraft(undefined);
      notify.success('Habitat now uses global preferences');
    } catch (error) {
      if (isSessionActive()) notify.error(`Could not restore global preferences. ${(error as Error).message}`);
    } finally {
      saveInFlight.current = false;
      if (isSessionActive()) setPendingAction(undefined);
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
          className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
        />
        <p className="mt-1 text-xs text-muted-foreground">Required for receiving email notifications</p>
        {(pendingEmail !== undefined || pendingGlobalPrefs) && (
          <p role="status" className="mt-2 text-sm text-muted-foreground">
            {global.isFetching ? 'Refreshing account settings. Showing your saved edits.' : 'Showing your saved edits until account settings reload.'}
          </p>
        )}
        {global.isError && (
          <div className="mt-2 flex items-center gap-2 text-sm">
            <p role="status">
              {global.data ? 'Could not refresh account notification settings.' : 'Could not load account notification settings.'}
            </p>
            <Button type="button" size="sm" variant="outline" disabled={prefsSaving || global.isFetching}
              onClick={() => void global.refetch()}>Retry account settings</Button>
          </div>
        )}
      </div>

      <div className="flex items-center justify-between border-b border-border pb-3">
        <div>
          <p className="text-sm font-medium">Per-Habitat Settings</p>
          <p className="text-xs text-muted-foreground">Edit email preferences for this Habitat</p>
        </div>
        <ToggleSwitch
          aria-label="Per-Habitat Settings"
          checked={useBoardPrefs}
          disabled={prefsSaving}
          onChange={(val) => setUseBoardPrefs(val)}
        />
      </div>

      {useBoardPrefs && (hasBoardOverride !== undefined || restoring) && (
        <div className="flex items-center justify-between gap-2 text-sm">
          <p className="text-muted-foreground">
            {hasBoardOverride ? 'Using a saved Habitat override' : 'Using global preferences'}
          </p>
          {(hasBoardOverride || restoring) && (
            <Button type="button" size="sm" variant="outline" disabled={prefsSaving}
              onClick={() => void restoreInheritance()}>
              {restoring ? 'Restoring…' : 'Use global preferences'}
            </Button>
          )}
        </div>
      )}

      {inactiveDraft && <p role="status" className="text-sm text-muted-foreground">{inactiveDraftHint}</p>}

      {useBoardPrefs && pendingBoardPrefs !== undefined && (
        <p role="status" className="text-sm text-muted-foreground">
          {board.isFetching ? 'Refreshing Habitat preferences. Showing your saved edits.' : 'Showing your saved edits until Habitat preferences reload.'}
        </p>
      )}

      {useBoardPrefs && board.isError && (
        <div className="flex items-center gap-2 text-sm">
          <p role="status">Could not load Habitat notification preferences.</p>
          <Button type="button" size="sm" variant="outline" disabled={prefsSaving || board.isFetching}
            onClick={() => void board.refetch()}>Retry Habitat preferences</Button>
        </div>
      )}

      {!activePrefs && activeQuery.isFetching ? (
        <div className="py-4 text-center text-sm text-muted-foreground">Loading...</div>
      ) : activePrefs && (
        <div className="space-y-3">
          {PREF_LABELS.map(({ key, label, description }) => (
            <label key={key} className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={!!(activeDraft?.[key] ?? pendingPrefs?.[key] ?? activePrefs[key])}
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
