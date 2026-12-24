import React, { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Lightbulb, Loader2 } from 'lucide-react';
import { api } from '../../api/index.js';
import { queryKeys } from '../../lib/queryKeys.js';
import { InsightCard } from './InsightCard.js';

interface InsightsPanelProps {
  habitatId: string;
}

export function InsightsPanel({ habitatId }: InsightsPanelProps) {
  const [collapsed, setCollapsed] = useState(false);
  // Click-scoped: keeps the first-read notice mounted (Retry disabled) during a retry fetch, when TanStack clears `error`.
  const [retryingFirst, setRetryingFirst] = useState(false);

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: queryKeys.insights.byHabitat(habitatId),
    queryFn: ({ signal }: { signal?: AbortSignal }) => api.insights.list(habitatId, undefined, signal),
    staleTime: 30 * 1000,
  });

  const [prevHabitatId, setPrevHabitatId] = useState(habitatId);
  const retryGenerationRef = useRef(0);
  if (prevHabitatId !== habitatId) { setPrevHabitatId(habitatId); setRetryingFirst(false); retryGenerationRef.current += 1; }
  const retryFirst = () => { if (retryingFirst) return; const generation = ++retryGenerationRef.current; setRetryingFirst(true); void refetch().finally(() => { if (retryGenerationRef.current === generation) setRetryingFirst(false); }); };

  const insights = data?.items ?? [];
  const total = data?.total ?? 0;

  return (
    <div className="glass-panel rounded-lg border border-[var(--outline-variant)] overflow-hidden">
      <button
        type="button"
        onClick={() => setCollapsed(!collapsed)}
        className="w-full flex items-center gap-2 px-3 py-2.5 bg-[var(--surface-container)]/60 hover:bg-[var(--surface-container)] transition-colors"
      >
        {collapsed ? (
          <ChevronRight className="h-4 w-4 text-[var(--on-surface-variant)]" />
        ) : (
          <ChevronDown className="h-4 w-4 text-[var(--on-surface-variant)]" />
        )}
        <Lightbulb className="h-4 w-4 text-[var(--tertiary)]" />
        <span className="text-xs font-semibold text-[var(--on-surface)] uppercase tracking-wider">
          Insights
        </span>
        <span className="text-[10px] text-[var(--on-surface-variant)] ml-auto">
          {total} insight{total !== 1 ? 's' : ''}
        </span>
      </button>

      {!collapsed && total > insights.length && (
        <p className="px-4 py-2 text-[10px] text-[var(--on-surface-variant)] border-b border-[var(--outline-variant)]">
          {`Showing the ${insights.length} most recent of ${total} insights.`}
        </p>
      )}

      {!collapsed && (
        <div className="max-h-80 overflow-y-auto p-3 space-y-2">
          {isLoading && !retryingFirst ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-5 w-5 animate-spin text-[var(--on-surface-variant)]" />
            </div>
          ) : (error || retryingFirst) && !data ? (
            <div role="alert" className="rounded border border-[var(--outline-variant)] p-3 text-xs space-y-2">
              <p>Insights unavailable.</p>
              <button
                type="button"
                disabled={isFetching || retryingFirst}
                onClick={retryFirst}
                className="text-[10px] text-[var(--primary)] hover:underline disabled:opacity-50"
              >
                Retry insights
              </button>
            </div>
          ) : (
            <>
              {error && data && (
                <div role="alert" className="rounded border border-[var(--outline-variant)] p-3 text-xs space-y-2">
                  <p>Could not refresh insights. Showing last loaded insights; they may be out of date.</p>
                  <button
                    type="button"
                    disabled={isFetching}
                    onClick={() => void refetch()}
                    className="text-[10px] text-[var(--primary)] hover:underline disabled:opacity-50"
                  >
                    Retry insights
                  </button>
                </div>
              )}
              {insights.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-8 text-[var(--on-surface-variant)] gap-2">
                  <Lightbulb className="h-6 w-6 opacity-30" />
                  <span className="text-xs">No insights yet. Promote signals from the Pulse tab.</span>
                </div>
              ) : (
                insights.map((insight) => (
                  <InsightCard key={insight.id} insight={insight} habitatId={habitatId} />
                ))
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
