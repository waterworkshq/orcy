import React, { useState, useCallback } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Plus, Loader2 } from "lucide-react";
import { api } from "../../api/index.js";
import { queryKeys } from "../../lib/queryKeys.js";
import { notify } from "../../lib/toast.js";
import { PulseFilterBar } from "./PulseFilterBar.js";
import { PulseSignalCard } from "./PulseSignalCard.js";
import { SIGNAL_LABELS, SIGNAL_COLORS, SIGNAL_TYPES } from "../../lib/signalConfig.js";
import { Dialog, DialogHeader, DialogTitle, DialogDescription } from "../ui/Dialog.js";
import type { SignalType, PostPulseInput } from "../../types/index.js";

interface HabitatPulsePanelProps {
  habitatId: string;
}

export function HabitatPulsePanel({ habitatId }: HabitatPulsePanelProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [activeTypes, setActiveTypes] = useState<SignalType[]>([]);
  const [hideAuto, setHideAuto] = useState(false);
  const [showExperience, setShowExperience] = useState(true);
  const [composeOpen, setComposeOpen] = useState(false);
  // Click-scoped: keeps the first-read notice mounted (Retry disabled) during a retry fetch, when TanStack clears `error`.
  const [retryingFirst, setRetryingFirst] = useState(false);

  const queryKey = [
    ...queryKeys.pulse.byHabitat(habitatId),
    { activeTypes, hideAuto, showExperience },
  ];

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey,
    queryFn: ({ signal }: { signal?: AbortSignal }) => {
      const params: Record<string, string | number> = {};
      const filteredTypes = activeTypes.filter((type) => showExperience || type !== "experience");
      if (filteredTypes.length > 0) {
        params.signalTypes = filteredTypes.join(",");
      } else if (!showExperience) {
        params.signalTypes = SIGNAL_TYPES.filter((type) => type !== "experience").join(",");
      }
      if (hideAuto) {
        params.isAuto = "false";
      }
      return api.pulse.listByHabitat(habitatId, params, signal);
    },
    staleTime: 30 * 1000,
  });

  const pulses = data?.items ?? [];
  const total = data?.total ?? 0;

  const filtered = pulses.filter((p) => !p.replyToId);

  React.useEffect(() => {
    if (collapsed && composeOpen) setComposeOpen(false);
  }, [collapsed]);


  const queryIdentity = `${habitatId}|${activeTypes.join(",")}|${hideAuto}|${showExperience}`;
  const [prevQueryIdentity, setPrevQueryIdentity] = useState(queryIdentity);
  const retryGenerationRef = React.useRef(0);
  if (prevQueryIdentity !== queryIdentity) { setPrevQueryIdentity(queryIdentity); setRetryingFirst(false); retryGenerationRef.current += 1; }
  const retryFirst = () => { if (retryingFirst) return; const generation = ++retryGenerationRef.current; setRetryingFirst(true); void refetch().finally(() => { if (retryGenerationRef.current === generation) setRetryingFirst(false); }); };

  const toggleType = useCallback((type: SignalType) => {
    setActiveTypes((prev) =>
      prev.includes(type) ? prev.filter((t) => t !== type) : [...prev, type],
    );
  }, []);

  const clearAll = useCallback(() => {
    setActiveTypes([]);
    setHideAuto(false);
    setShowExperience(true);
  }, []);

  return (
    <div className="glass-panel rounded-lg border border-[var(--outline-variant)] overflow-hidden">
      <div className="flex items-center bg-[var(--surface-container)]/60 hover:bg-[var(--surface-container)] transition-colors">
        <button
          type="button"
          onClick={() => setCollapsed(!collapsed)}
          aria-expanded={!collapsed}
          className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2.5"
        >
          {collapsed ? (
            <ChevronRight className="h-4 w-4 text-[var(--on-surface-variant)]" />
          ) : (
            <ChevronDown className="h-4 w-4 text-[var(--on-surface-variant)]" />
          )}
          <span className="text-xs font-semibold text-[var(--on-surface)] uppercase tracking-wider">
            Habitat Signals
          </span>
          <span className="text-[10px] font-normal normal-case tracking-normal text-[var(--on-surface-variant)]">
            Shared by humans and agents.
          </span>
          <span className="text-[10px] text-[var(--on-surface-variant)] ml-auto">
            {total} signal{total !== 1 ? "s" : ""}, including replies
          </span>
        </button>
        {!collapsed && (
          <button
            type="button"
            onClick={() => setComposeOpen(true)}
            className="mr-3 inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[var(--primary)] text-[var(--on-primary)] text-[10px] font-semibold hover:opacity-90 transition-opacity"
          >
            <Plus className="h-3 w-3" />
            Post
          </button>
        )}
      </div>

      {!collapsed && (
        <>
          <PulseFilterBar
            activeTypes={activeTypes}
            onToggleType={toggleType}
            hideAuto={hideAuto}
            onToggleHideAuto={() => setHideAuto(!hideAuto)}
            showExperience={showExperience}
            onToggleShowExperience={() => setShowExperience(!showExperience)}
            resultCount={total}
            onClearAll={clearAll}
          />

          {total > pulses.length && (
            <p className="px-4 py-2 text-[10px] text-[var(--on-surface-variant)] border-b border-[var(--outline-variant)]">
              {`${filtered.length === 0 ? "No top-level signal among" : "Showing top-level signals from"} the ${pulses.length} most recent of ${total} Pulse rows; ${total - pulses.length} older row${total - pulses.length !== 1 ? "s" : ""} not shown.`}
            </p>
          )}

          <div className="max-h-80 overflow-y-auto p-3 space-y-2">
            {isLoading && !retryingFirst ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 className="h-5 w-5 animate-spin text-[var(--on-surface-variant)]" />
              </div>
            ) : (error || retryingFirst) && !data ? (
              <div role="alert" className="rounded border border-[var(--outline-variant)] p-3 text-xs space-y-2">
                <p>Habitat signals unavailable.</p>
                <button
                  type="button"
                  disabled={isFetching || retryingFirst}
                  onClick={retryFirst}
                  className="text-[10px] text-[var(--primary)] hover:underline disabled:opacity-50"
                >
                  Retry habitat signals
                </button>
              </div>
            ) : (
              <>
                {error && data && (
                  <div role="alert" className="rounded border border-[var(--outline-variant)] p-3 text-xs space-y-2">
                    <p>Could not refresh habitat signals. Showing last loaded signals; they may be out of date.</p>
                    <button
                      type="button"
                      disabled={isFetching}
                      onClick={() => void refetch()}
                      className="text-[10px] text-[var(--primary)] hover:underline disabled:opacity-50"
                    >
                      Retry habitat signals
                    </button>
                  </div>
                )}
                {filtered.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-8 text-[var(--on-surface-variant)] gap-2">
                    <span className="text-xs">No habitat signals yet</span>
                    <button
                      type="button"
                      onClick={() => setComposeOpen(true)}
                      className="text-[10px] text-[var(--primary)] hover:underline"
                    >
                      Post the first signal
                    </button>
                  </div>
                ) : (
                  filtered.map((pulse) => (
                    <PulseSignalCard
                      key={pulse.id}
                      pulse={pulse}
                      missionId={pulse.missionId ?? habitatId}
                      habitatId={habitatId}
                    />
                  ))
                )}
              </>
            )}
          </div>
        </>
      )}

      <HabitatPulseComposeDialog
        habitatId={habitatId}
        open={composeOpen}
        onClose={() => setComposeOpen(false)}
      />
    </div>
  );
}

function HabitatPulseComposeDialog({
  habitatId,
  open,
  onClose,
}: {
  habitatId: string;
  open: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [signalType, setSignalType] = useState<SignalType>("finding");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [error, setError] = useState<string | null>(null);
  const sessionRef = React.useRef(0);
  const submittedSessionRef = React.useRef<number | null>(null);
  const openRef = React.useRef(open);
  const [, countSession] = React.useReducer((n: number) => n + 1, 0);

  React.useLayoutEffect(() => {
    openRef.current = open;
    if (open) {
      sessionRef.current += 1;
      countSession();
      setSignalType("finding");
      setSubject("");
      setBody("");
      setError(null);
    }
    return () => {
      openRef.current = false;
    };
  }, [open]);

  const mutation = useMutation({
    mutationFn: (input: PostPulseInput) => api.pulse.postHabitat(habitatId, input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.pulse.byHabitat(habitatId) });
      if (submittedSessionRef.current === sessionRef.current) {
        setError(null);
        onClose();
      }
    },
    onError: (err: Error) => {
      if (submittedSessionRef.current === sessionRef.current && openRef.current) {
        setError(err.message || "Failed to post signal");
      } else {
        notify.error("An earlier Habitat signal failed to post.");
      }
    },
  });

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!subject.trim()) return;
    submittedSessionRef.current = sessionRef.current;
    mutation.mutate({
      signalType,
      subject: subject.trim(),
      body: body.trim() || undefined,
    });
  }

  const isOwnPending = mutation.isPending && submittedSessionRef.current === sessionRef.current;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      contentClassName="max-w-md! p-0! border border-[var(--outline-variant)] bg-[var(--surface)]/95 shadow-xl"
    >
      <div className="p-6" style={{ backdropFilter: "blur(12px)" }}>
        <DialogHeader className="mb-4 space-y-1! text-left!">
          <DialogTitle className="text-sm! font-semibold text-[var(--on-surface)]">Post Habitat Signal</DialogTitle>
          <DialogDescription className="text-[11px]! text-[var(--on-surface-variant)]!">
            Broadcast a signal to the entire habitat
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="flex flex-wrap gap-1.5">
            {(
              ["finding", "blocker", "warning", "directive", "context", "question"] as SignalType[]
            ).map((type) => (
              <button
                key={type}
                type="button"
                onClick={() => setSignalType(type)}
                className={`px-2 py-1 rounded text-[10px] font-semibold uppercase tracking-wider transition-all ${
                  signalType === type
                    ? "ring-1"
                    : "bg-[var(--surface-container)] text-[var(--on-surface-variant)]"
                }`}
                style={
                  signalType === type
                    ? {
                        backgroundColor: `color-mix(in srgb, ${SIGNAL_COLORS[type]} 15%, transparent)`,
                        color: SIGNAL_COLORS[type],
                        borderColor: SIGNAL_COLORS[type],
                      }
                    : undefined
                }
              >
                {SIGNAL_LABELS[type]}
              </button>
            ))}
          </div>

          <input
            type="text"
            value={subject}
            onChange={(e) => setSubject(e.target.value.slice(0, 80))}
            placeholder="Signal subject..."
            maxLength={80}
            className="w-full bg-[var(--surface-container)] border border-[var(--outline-variant)] rounded-lg px-3 py-2 text-sm text-[var(--on-surface)] placeholder:text-[var(--on-surface-variant)] focus:ring-1 focus:ring-[var(--primary)] focus:border-[var(--primary)]"
          />

          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="Describe the signal..."
            rows={3}
            className="w-full bg-[var(--surface-container)] border border-[var(--outline-variant)] rounded-lg px-3 py-2 text-sm text-[var(--on-surface)] placeholder:text-[var(--on-surface-variant)] focus:ring-1 focus:ring-[var(--primary)] focus:border-[var(--primary)] resize-none"
          />

          {error && <p className="text-[11px] text-[var(--error)]">{error}</p>}

          <div className="flex justify-end gap-2 pt-1">
            {mutation.isPending && !isOwnPending && (
              <span className="mr-auto self-center text-[11px] text-[var(--on-surface-variant)]">
                Posting an earlier signal...
              </span>
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-lg text-xs text-[var(--on-surface-variant)] hover:bg-[var(--surface-container-high)] transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!subject.trim() || mutation.isPending}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--primary)] text-[var(--on-primary)] text-xs font-semibold hover:opacity-90 transition-opacity disabled:opacity-50"
            >
              {isOwnPending ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Posting...
                </>
              ) : (
                "Post Signal"
              )}
            </button>
          </div>
        </form>
      </div>
    </Dialog>
  );
}
