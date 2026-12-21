/**
 * Learning Loop settings/operations tab.
 *
 * Policy configuration (extractor, source types, schedule, window/lookback),
 * enable/disable toggle (feature defaults OFF — surface the disabled state
 * honestly), privacy thresholds that may only raise the floor, and manual
 * controls: ensure, fresh rerun (reason required), dry run.
 *
 * Mirrors the ReviewRulesTab pattern (inline mutations, no ref-based save).
 * React Query is the sole server-state authority (ADR-0040).
 *
 * NO Wiki publish affordance (ticket 7). NO Automation Rule create/enable.
 */
import React, { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ToggleSwitch } from "../../ui/ToggleSwitch.js";
import { Button } from "../../ui/Button.js";
import { ConfirmDialog } from "../../ui/ConfirmDialog.js";
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogContent,
  DialogFooter,
} from "../../ui/Dialog.js";
import { api } from "../../../api/index.js";
import { notify } from "../../../lib/toast.js";
import { queryKeys } from "../../../lib/queryKeys.js";
import { useSessionLiveness } from "../../../lib/sessionState.js";
import type {
  LearningLoopPolicyRow,
  ExtractionRunHistoryEntry,
  ExtractionRunDisposition,
  ExtractionWorkStatus,
  ExtractionAttemptStatus,
} from "../../../types/index.js";

interface LearningLoopTabProps {
  habitatId: string;
}

export function LearningLoopTab({ habitatId }: LearningLoopTabProps) {
  const isSessionActive = useSessionLiveness();
  const queryClient = useQueryClient();
  const [confirmAction, setConfirmAction] = useState<{
    type: "ensure" | "freshRerun" | "dryRun";
    policyId: string;
  } | null>(null);
  const [freshRerunReason, setFreshRerunReason] = useState("");
  const [freshRerunPolicyId, setFreshRerunPolicyId] = useState<string | null>(null);

  const { data: policies, isLoading: loadingPolicies, isError: policyError, refetch: retryPolicies } = useQuery({
    queryKey: queryKeys.extraction.policies(habitatId),
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      api.extraction.listPolicies(habitatId, signal),
    enabled: !!habitatId,
  });

  const { data: runHistory, isLoading: loadingHistory, isError: historyError, refetch: retryHistory } = useQuery({
    queryKey: queryKeys.extraction.runHistory(habitatId),
    queryFn: ({ signal }: { signal?: AbortSignal }) =>
      api.extraction.getRunHistory(habitatId, signal),
    enabled: !!habitatId,
  });

  function invalidateExtraction() {
    queryClient.invalidateQueries({ queryKey: queryKeys.extraction.all });
  }

  const toggleMutation = useMutation({
    mutationFn: ({
      policyId,
      enabled,
      version,
    }: {
      policyId: string;
      enabled: boolean;
      version: number;
    }) =>
      api.extraction.updatePolicy(habitatId, policyId, {
        expectedVersion: version,
        enabled,
      }),
    onSuccess: () => {
      invalidateExtraction();
      notify.success("Learning Loop policy updated");
    },
    onError: (err: Error) => {
      notify.error(err.message);
    },
  });

  const ensureMutation = useMutation({
    mutationFn: (policyId: string) => api.extraction.ensureRun(habitatId, policyId),
    onSuccess: (result) => {
      if (!isSessionActive()) return;
      invalidateExtraction();
      const feedback = describeEnsureOutcome(result);
      const options = feedback.description ? { description: feedback.description } : undefined;
      if (feedback.level === "success") notify.success(feedback.message, options);
      else if (feedback.level === "warning") notify.warning(feedback.message, options);
      else if (feedback.level === "error") notify.error(feedback.message, options);
      else notify.info(feedback.message, options);
    },
    onError: (err: unknown) => {
      if (!isSessionActive()) return;
      notify.error(err instanceof Error && err.message ? err.message : "Failed to run Ensure");
    },
  });

  const freshRerunMutation = useMutation({
    mutationFn: ({ policyId, reason }: { policyId: string; reason: string }) =>
      api.extraction.freshRerun(habitatId, policyId, reason),
    onSuccess: () => {
      invalidateExtraction();
      notify.success("Fresh rerun completed");
      setFreshRerunReason("");
      setFreshRerunPolicyId(null);
    },
    onError: (err: Error) => {
      notify.error(err.message);
    },
  });

  const dryRunMutation = useMutation({
    mutationFn: (policyId: string) => api.extraction.dryRun(habitatId, policyId),
    onSuccess: () => {
      invalidateExtraction();
      notify.success("Dry run completed — no findings persisted");
    },
    onError: (err: Error) => {
      notify.error(err.message);
    },
  });

  const isAnyEnabled = policies?.some((p) => p.enabled) ?? false;
  const isRunning = ensureMutation.isPending || freshRerunMutation.isPending || dryRunMutation.isPending;

  return (
    <div className="space-y-4" data-testid="learning-loop-tab">
      {loadingPolicies && <p>Loading Learning Loop settings...</p>}
      {policyError && (
        <div role="alert" className="rounded border border-border p-3 text-sm">
          <p>{policies ? "Could not refresh policies. Showing last loaded policies; they may be out of date." : "Extraction policies unavailable."}</p>
          <Button onClick={() => void retryPolicies()}>Retry policies</Button>
        </div>
      )}
      {policies && <>
      {/* Feature state banner */}
      <div
        className={`rounded border p-3 ${
          isAnyEnabled
            ? "border-border bg-muted/30"
            : "border-border bg-muted/20"
        }`}
      >
        <p className="text-sm font-medium">
          Learning Loop: {isAnyEnabled ? "Enabled" : "Disabled (off by default)"}
        </p>
        <p className="text-xs text-muted-foreground mt-1">
          The Learning Loop defaults off globally and per-habitat. No extraction
          runs occur until both layers are enabled. Enable a policy below to
          activate extraction for this habitat.
        </p>
      </div>

      {/* Policy list */}
      {policies.length === 0 && (
        <div className="rounded border border-border p-6 text-center">
          <p className="text-sm text-muted-foreground">
            No extraction policies configured. The Learning Loop is not running
            for this habitat.
          </p>
        </div>
      )}

      {policies.map((policy) => (
        <PolicyCard
          key={policy.id}
          policy={policy}
          habitatId={habitatId}
          isRunning={isRunning}
          onToggle={(enabled) =>
            toggleMutation.mutate({
              policyId: policy.id,
              enabled,
              version: policy.version,
            })
          }
          onEnsure={() => setConfirmAction({ type: "ensure", policyId: policy.id })}
          onFreshRerun={() => {
            setFreshRerunPolicyId(policy.id);
          }}
          onDryRun={() => setConfirmAction({ type: "dryRun", policyId: policy.id })}
        />
      ))}
      </>}

      {/* Fresh rerun reason dialog */}
      <Dialog
        open={freshRerunPolicyId !== null}
        onClose={() => {
          setFreshRerunPolicyId(null);
          setFreshRerunReason("");
        }}
      >
        <DialogHeader>
          <DialogTitle>Fresh Rerun — Reason Required</DialogTitle>
        </DialogHeader>
        <DialogContent>
          <p className="text-sm text-muted-foreground mb-2">
            Enter a reason for this fresh rerun. This supersedes previous work
            and cannot be undone.
          </p>
          <textarea
            id="fresh-rerun-reason"
            className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
            rows={3}
            placeholder="Why is this fresh rerun needed?"
            value={freshRerunReason}
            onChange={(e) => setFreshRerunReason(e.target.value)}
            aria-label="Fresh rerun reason"
          />
        </DialogContent>
        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => {
              setFreshRerunPolicyId(null);
              setFreshRerunReason("");
            }}
          >
            Cancel
          </Button>
          <Button
            onClick={() => {
              if (freshRerunPolicyId && freshRerunReason.trim()) {
                freshRerunMutation.mutate({
                  policyId: freshRerunPolicyId,
                  reason: freshRerunReason.trim(),
                });
              }
            }}
            disabled={!freshRerunReason.trim()}
            loading={freshRerunMutation.isPending}
          >
            {freshRerunReason.trim() ? "Run Fresh Rerun" : "Reason required"}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Ensure confirm */}
      <ConfirmDialog
        open={confirmAction?.type === "ensure"}
        onConfirm={() => {
          if (confirmAction) {
            ensureMutation.mutate(confirmAction.policyId);
          }
          setConfirmAction(null);
        }}
        onCancel={() => setConfirmAction(null)}
        title="Ensure Extraction"
        description="Replay extraction to converge on deduplicated work items. This is the same as a scheduled run."
        confirmLabel="Ensure"
      />

      {/* Dry run confirm */}
      <ConfirmDialog
        open={confirmAction?.type === "dryRun"}
        onConfirm={() => {
          if (confirmAction) {
            dryRunMutation.mutate(confirmAction.policyId);
          }
          setConfirmAction(null);
        }}
        onCancel={() => setConfirmAction(null)}
        title="Dry Run Extraction"
        description="Run extraction diagnostics without persisting any findings. No data is written."
        confirmLabel="Dry Run"
      />

      {/* Run/work history */}
      {historyError && (
        <div role="alert" className="rounded border border-border p-3 text-sm">
          <p>{runHistory ? "Could not refresh run history. Showing last loaded history; it may be out of date." : "Run history unavailable."}</p>
          <Button onClick={() => void retryHistory()}>Retry history</Button>
        </div>
      )}
      {(loadingHistory || runHistory) && <RunHistoryList runs={runHistory ?? []} loading={loadingHistory} />}

      <details className="border border-border rounded-md">
        <summary className="px-3 py-2 text-sm font-medium cursor-pointer hover:bg-muted/50">
          How the Learning Loop works
        </summary>
        <div className="px-3 pb-3 text-xs text-muted-foreground space-y-1">
          <p>
            The Learning Loop extracts lessons, conventions, risks, and rule
            recommendations from your habitat&apos;s activity. It defaults off and
            requires explicit per-habitat enablement.
          </p>
          <p>
            <strong>Ensure</strong> replays extraction to converge on deduplicated
            work — identical to a scheduled run.
          </p>
          <p>
            <strong>Fresh Rerun</strong> supersedes previous work items for a new
            extraction pass. A reason is required and recorded.
          </p>
          <p>
            <strong>Dry Run</strong> executes extraction diagnostics without
            persisting findings. Use it to validate policy configuration.
          </p>
        </div>
      </details>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Policy card
// ---------------------------------------------------------------------------

interface PolicyCardProps {
  policy: LearningLoopPolicyRow;
  habitatId: string;
  isRunning: boolean;
  onToggle: (enabled: boolean) => void;
  onEnsure: () => void;
  onFreshRerun: () => void;
  onDryRun: () => void;
}

function PolicyCard({
  policy,
  isRunning,
  onToggle,
  onEnsure,
  onFreshRerun,
  onDryRun,
}: PolicyCardProps) {
  return (
    <div className="rounded border border-border p-4 space-y-3" data-testid={`policy-${policy.id}`}>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <ToggleSwitch
            checked={policy.enabled}
            onChange={() => onToggle(!policy.enabled)}
            aria-label={`Toggle policy ${policy.extractorKey}`}
          />
          <div>
            <p className="text-sm font-medium">{policy.extractorKey}</p>
            <p className="text-xs text-muted-foreground">
              Schedule: {policy.schedule} · Window: {formatDuration(policy.windowSeconds)} ·
              Lookback: {formatDuration(policy.lookbackSeconds)}
            </p>
          </div>
        </div>
        <span
          className={`text-xs px-2 py-1 rounded ${
            policy.enabled
              ? "bg-green-500/10 text-green-600"
              : "bg-muted text-muted-foreground"
          }`}
        >
          {policy.enabled ? "Enabled" : "Disabled"}
        </span>
      </div>

      <div className="text-xs text-muted-foreground space-y-1">
        <p>
          Sources: {policy.sourceTypes.join(", ")}
          {policy.minConfidence !== null && ` · Min confidence: ${policy.minConfidence}`}
          {policy.minSampleSize !== null && ` · Min sample: ${policy.minSampleSize}`}
        </p>
        <p>Version: {policy.version}</p>
      </div>

      <div className="flex gap-2 pt-2 border-t border-border">
        <Button
          variant="ghost"
          size="sm"
          onClick={onEnsure}
          disabled={isRunning || !policy.enabled}
          aria-label={`Ensure run for ${policy.extractorKey}`}
        >
          Ensure
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={onFreshRerun}
          disabled={isRunning}
          aria-label={`Fresh rerun for ${policy.extractorKey}`}
        >
          Fresh Rerun
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={onDryRun}
          disabled={isRunning}
          aria-label={`Dry run for ${policy.extractorKey}`}
        >
          Dry Run
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Run history list
// ---------------------------------------------------------------------------

function RunHistoryList({
  runs,
  loading,
}: {
  runs: ExtractionRunHistoryEntry[];
  loading: boolean;
}) {
  if (loading) {
    return (
      <div className="py-4 text-center text-sm text-muted-foreground">
        Loading run history...
      </div>
    );
  }

  if (runs.length === 0) {
    return (
      <div className="rounded border border-border p-4 text-center">
        <p className="text-xs text-muted-foreground">No extraction runs recorded.</p>
      </div>
    );
  }

  return (
    <div className="space-y-2" data-testid="run-history">
      <p className="text-sm font-medium">Run History</p>
      {runs.map((run) => (
        <div
          key={run.id}
          className={`rounded border p-2 text-xs ${
            run.status === "failed"
              ? "border-red-500/30 bg-red-500/5"
              : run.status === "partial"
                ? "border-yellow-500/30 bg-yellow-500/5"
                : run.status === "skipped"
                  ? "border-border bg-muted/20"
                  : "border-border"
          }`}
          data-testid={`run-${run.id}`}
          data-run-status={run.status}
        >
          <div className="flex items-center justify-between">
            <span className="font-medium">
              {run.extractorKey} · {run.status}
            </span>
            <span className="text-muted-foreground">
              {run.deliveryMode}
            </span>
          </div>
          <div className="text-muted-foreground mt-1">
            Candidates: {run.candidateCount} · Persisted: {run.persistedCount} ·
            Deduplicated: {run.deduplicatedCount}
            {run.completedAt && ` · Completed: ${new Date(run.completedAt).toLocaleString()}`}
          </div>
          {run.error && (
            <p className="text-red-600 mt-1" data-testid={`run-error-${run.id}`}>
              Error: {run.error}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type EnsureFeedback = {
  level: "success" | "info" | "warning" | "error";
  message: string;
  description?: string;
};

function formatPositiveCandidateDetails(candidates: {
  emitted?: unknown;
  validated?: unknown;
  rejected?: unknown;
}): string | null {
  const details: string[] = [];
  if (
    typeof candidates.rejected === "number" &&
    Number.isFinite(candidates.rejected) &&
    candidates.rejected > 0
  ) {
    details.push(`${candidates.rejected} rejected`);
  }
  if (
    typeof candidates.emitted === "number" &&
    Number.isFinite(candidates.emitted) &&
    candidates.emitted > 0
  ) {
    details.push(`${candidates.emitted} emitted`);
  }
  if (
    typeof candidates.validated === "number" &&
    Number.isFinite(candidates.validated) &&
    candidates.validated > 0
  ) {
    details.push(`${candidates.validated} validated`);
  }
  return details.length > 0 ? details.join(", ") : null;
}

function formatExecutedCounts(
  persisted: number,
  deduplicated: number,
  rejected: unknown,
): string {
  const base = `${persisted} persisted, ${deduplicated} deduplicated`;
  if (typeof rejected === "number" && Number.isFinite(rejected) && rejected > 0) {
    return `${base}, ${rejected} rejected`;
  }
  return base;
}

function resolveDeduplicatedStatus(
  workStatus: ExtractionWorkStatus | undefined,
  attemptStatus: ExtractionAttemptStatus | undefined,
): ExtractionWorkStatus | undefined {
  if (workStatus === "failed" || attemptStatus === "failed") return "failed";
  if (workStatus === "partial" || attemptStatus === "partial") return "partial";
  if (workStatus === "skipped" || attemptStatus === "skipped") return "skipped";
  if (workStatus === "running" || attemptStatus === "running") return "running";
  if (workStatus === "pending") return "pending";
  if (
    workStatus === "succeeded" &&
    (attemptStatus === undefined || attemptStatus === "succeeded")
  ) {
    return "succeeded";
  }
  return workStatus ?? attemptStatus;
}

/**
 * Map a resolved Ensure disposition to user-facing feedback without
 * inventing completion or inferring which enable switch caused a skip.
 */
function describeEnsureOutcome(result: ExtractionRunDisposition | unknown): EnsureFeedback {
  if (!result || typeof result !== "object" || !("kind" in result)) {
    return {
      level: "warning",
      message: "Ensure outcome could not be confirmed; check run history.",
    };
  }

  const disposition = result as ExtractionRunDisposition;

  switch (disposition.kind) {
    case "executed": {
      const c = disposition.candidates;
      const hasCounts =
        c != null &&
        typeof c.persisted === "number" &&
        typeof c.deduplicated === "number";

      if (disposition.outcome === "succeeded") {
        if (!hasCounts) {
          return { level: "success", message: "Ensure run completed" };
        }
        if (c.persisted === 0 && c.deduplicated === 0) {
          const detail = formatPositiveCandidateDetails(c);
          return {
            level: "success",
            message: detail
              ? `Ensure run completed — 0 findings (${detail})`
              : "Ensure run completed — 0 findings",
          };
        }
        return {
          level: "success",
          message: `Ensure run completed (${formatExecutedCounts(c.persisted, c.deduplicated, c.rejected)})`,
        };
      }

      if (disposition.outcome === "partial") {
        const partialSources = Array.isArray(disposition.sources)
          ? disposition.sources.filter(
              (s) =>
                s !== null &&
                typeof s === "object" &&
                (s.completeness === "partial" || s.watermarkAdvanced === false),
            )
          : [];
        const description =
          partialSources.length > 0
            ? `${partialSources.length} source(s) incomplete; some findings or watermarks were not updated.`
            : "Some sources or extractors did not complete cleanly.";
        return {
          level: "warning",
          message: hasCounts
            ? `Ensure run partially executed (${formatExecutedCounts(c.persisted, c.deduplicated, c.rejected)})`
            : "Ensure run partially executed",
          description,
        };
      }

      return {
        level: "warning",
        message: "Ensure finished with an unrecognized execution outcome.",
      };
    }

    case "skipped": {
      switch (disposition.reason) {
        case "disabled":
          return {
            level: "info",
            message: "Ensure skipped — extraction is disabled; no new work ran.",
          };
        case "no_enabled_policy":
          return {
            level: "info",
            message: "Ensure skipped — no enabled policy; no new work ran.",
          };
        case "window_invalid":
          return {
            level: "warning",
            message: "Ensure skipped — policy configuration is invalid; no new work ran.",
          };
        default:
          return {
            level: "warning",
            message: "Ensure skipped — no new extraction work ran.",
          };
      }
    }

    case "deduplicated": {
      const hasAttempt = disposition.attempt !== null && disposition.attempt !== undefined;
      const existingStatus = resolveDeduplicatedStatus(
        disposition.workItem?.status,
        disposition.attempt?.status,
      );
      const attemptError =
        typeof disposition.attempt?.error === "string"
          ? disposition.attempt.error.trim()
          : "";

      switch (existingStatus) {
        case "failed":
          return {
            level: "error",
            message: "Ensure deduplicated — existing extraction work failed; no new run started.",
            ...(attemptError ? { description: attemptError } : {}),
          };
        case "partial":
          return {
            level: "warning",
            message: "Ensure deduplicated — existing extraction work was partial; no new run started.",
            ...(attemptError ? { description: attemptError } : {}),
          };
        case "pending":
          return {
            level: "info",
            message: hasAttempt
              ? "Ensure deduplicated — matching extraction work is already pending; no new run started."
              : "Ensure deduplicated — matching extraction work is already pending (no attempt yet); no new run started.",
          };
        case "running":
          return {
            level: "info",
            message: "Ensure deduplicated — matching extraction work is already running; no new run started.",
          };
        case "skipped":
          return {
            level: "info",
            message: "Ensure deduplicated — matching extraction work was skipped; no new run started.",
          };
        case "succeeded":
          return {
            level: "info",
            message: "Ensure deduplicated — existing extraction work already succeeded; no new run started.",
          };
        default:
          return {
            level: "info",
            message: hasAttempt
              ? "Ensure deduplicated — matching extraction work already exists; no new run started."
              : "Ensure deduplicated — matching extraction work already exists (no attempt recorded); no new run started.",
          };
      }
    }

    case "failed": {
      const errorText =
        typeof disposition.error === "string" ? disposition.error.trim() : "";
      const stageText =
        typeof disposition.stage === "string" ? disposition.stage.trim() : "";
      let message = "Ensure run failed";
      if (errorText && stageText) {
        message = `Ensure run failed (${stageText}): ${errorText}`;
      } else if (errorText) {
        message = `Ensure run failed: ${errorText}`;
      } else if (stageText) {
        message = `Ensure run failed at ${stageText}`;
      }
      return { level: "error", message };
    }

    default:
      return {
        level: "warning",
        message: "Ensure outcome was not recognized; check run history.",
      };
  }
}

function formatDuration(seconds: number): string {
  if (seconds >= 86400) return `${Math.round(seconds / 86400)}d`;
  if (seconds >= 3600) return `${Math.round(seconds / 3600)}h`;
  if (seconds >= 60) return `${Math.round(seconds / 60)}m`;
  return `${seconds}s`;
}
