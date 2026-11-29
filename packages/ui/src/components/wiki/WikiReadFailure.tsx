import { AlertTriangle, RotateCw } from "lucide-react";

interface WikiReadFailureProps {
  /** What could not be read, without an article — e.g. "the page list". */
  label: string;
  /** True when a previous result is still on screen and only the refresh failed. */
  refreshing?: boolean;
  onRetry: () => void;
  /**
   * `block` replaces a surface that has nothing to show; `banner` sits above
   * data that is still displayed so a failed refresh never blanks the view.
   */
  variant?: "block" | "banner";
}

/**
 * The one read-failure receipt for the Wiki surfaces: a failed read is never
 * rendered as a successfully empty result.
 */
export function WikiReadFailure({
  label,
  refreshing = false,
  onRetry,
  variant = "block",
}: WikiReadFailureProps) {
  const message = `${refreshing ? "Failed to refresh" : "Failed to load"} ${label}.`;

  if (variant === "banner") {
    return (
      <div
        role="alert"
        className="flex items-center justify-between gap-2 rounded-md border border-[var(--error)]/40 bg-[var(--error)]/5 px-2.5 py-2"
      >
        <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--error)]">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          {message}
        </span>
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex items-center gap-1 shrink-0 rounded px-1.5 py-0.5 text-[11px] font-semibold text-[var(--error)] hover:bg-[var(--error)]/10 transition-colors"
        >
          <RotateCw className="h-3 w-3" />
          Retry
        </button>
      </div>
    );
  }

  return (
    <div
      role="alert"
      className="flex flex-col items-center justify-center gap-2 py-10 text-[var(--on-surface-variant)]"
    >
      <AlertTriangle className="h-6 w-6 text-[var(--error)] opacity-60" />
      <span className="text-xs">{message}</span>
      <button
        type="button"
        onClick={onRetry}
        className="inline-flex items-center gap-1 rounded-md border border-[var(--outline-variant)] bg-[var(--surface-container-low)] px-2.5 py-1 text-xs font-semibold text-[var(--on-surface-variant)] hover:bg-[var(--surface-container-high)] transition-colors"
      >
        <RotateCw className="h-3 w-3" />
        Retry
      </button>
    </div>
  );
}
