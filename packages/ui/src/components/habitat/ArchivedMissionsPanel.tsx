import React, { useId, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { Drawer } from "../ui/Drawer.js";
import { Button } from "../ui/Button.js";
import { useArchivedMissionsInfinite, useResetArchivedMissions } from "../../lib/useHabitatData.js";
import { api } from "../../api/index.js";
import { invalidateHabitatRepresentations } from "../../lib/habitatMutations.js";
import { notify } from "../../lib/toast.js";
import { useQueryClient } from "@tanstack/react-query";
import { Archive, ChevronRight } from "lucide-react";
import { Badge } from "../ui/Badge.js";
import type { MissionWithProgress } from "../../types/index.js";

interface ArchivedFeaturesPanelProps {
  habitatId: string;
  onClose: () => void;
}

const taskStatusVariant: Record<string, string> = {
  pending: "pending",
  claimed: "claimed",
  in_progress: "in_progress",
  submitted: "submitted",
  approved: "approved",
  rejected: "rejected",
  done: "done",
  failed: "failed",
};

export function ArchivedFeaturesPanel({ habitatId, onClose }: ArchivedFeaturesPanelProps) {
  const titleId = useId();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const resetArchived = useResetArchivedMissions(habitatId);
  const { data, fetchNextPage, hasNextPage, isFetchingNextPage, isLoading, refetch } =
    useArchivedMissionsInfinite(habitatId);

  const pages = data?.pages ?? [];

  const features = useMemo(() => {
    const seen = new Set<string>();
    const flattened: MissionWithProgress[] = [];
    for (const page of pages) {
      for (const mission of page.missions) {
        if (seen.has(mission.id)) continue;
        seen.add(mission.id);
        flattened.push(mission);
      }
    }
    return flattened;
  }, [pages]);

  const total = pages.length > 0 ? pages[pages.length - 1].total : 0;

  const handleLoadMore = () => {
    if (isFetchingNextPage) return;
    void fetchNextPage();
  };

  const handleFeatureClick = (missionId: string) => {
    onClose();
    navigate(`/missions/${missionId}`);
  };

  async function handleUnarchive(missionId: string) {
    try {
      const { mission } = await api.missions.unarchive(missionId);
      // Unarchive changes membership: reset the archived view and reconcile the
      // active collection via invalidation (response lacks derived progress).
      resetArchived();
      invalidateHabitatRepresentations(qc, mission.habitatId);
      void refetch();
      notify.success("Mission unarchived");
    } catch (err) {
      notify.error((err as Error).message);
    }
  }

  return (
    <Drawer open={true} onClose={onClose} aria-labelledby={titleId} className="w-full max-w-md flex flex-col">
      <div className="flex items-center justify-between px-4 py-3 border-b">
        <div className="flex items-center gap-2">
          <Archive className="h-5 w-5 text-muted-foreground" />
          <h2 id={titleId} className="font-semibold">Archived Features</h2>
        </div>
        <Button variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>

      <div className="flex-1 overflow-y-auto p-4">
        {features.length === 0 && !isLoading && !isFetchingNextPage ? (
          <div className="flex flex-col items-center justify-center h-32 text-muted-foreground text-sm gap-2">
            <Archive className="h-8 w-8 opacity-20" />
            <p>No archived features</p>
          </div>
        ) : (
          <div className="space-y-2">
            {features.map((feature) => (
              <div
                key={feature.id}
                className="w-full flex flex-col gap-1 rounded-md border p-3 text-left"
              >
                <button
                  type="button"
                  onClick={() => handleFeatureClick(feature.id)}
                  className="w-full flex items-center justify-between min-w-0 w-full gap-2"
                >
                  <span className="font-medium truncate">{feature.title}</span>
                  <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
                </button>
                <div className="flex items-center gap-2 text-xs text-muted-foreground flex-wrap">
                  <Badge
                    variant={taskStatusVariant[feature.status] as any}
                    className="text-[10px] px-1.5 py-0 shrink-0"
                  >
                    {feature.status.replace("_", " ")}
                  </Badge>
                  <Badge
                    variant={feature.priority as any}
                    className="text-[10px] px-1.5 py-0 shrink-0"
                  >
                    {feature.priority}
                  </Badge>
                  {feature.progress?.total ? (
                    <span>
                      {feature.progress.done}/{feature.progress.total} (
                      {Math.round((feature.progress.done / feature.progress.total) * 100)}%)
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="text-[10px] text-primary hover:underline ml-auto"
                    onClick={() => handleUnarchive(feature.id)}
                  >
                    Unarchive
                  </button>
                </div>
              </div>
            ))}
            {hasNextPage && (
              <div className="flex justify-center py-3">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleLoadMore}
                  disabled={isFetchingNextPage}
                  data-testid="archived-load-more"
                >
                  {isFetchingNextPage ? "Loading..." : "Load more"}
                </Button>
              </div>
            )}
            {!hasNextPage && features.length > 0 && total > 0 && (
              <p className="text-center text-xs text-muted-foreground py-2">
                {features.length} of {total} archived
              </p>
            )}
          </div>
        )}
      </div>
    </Drawer>
  );
}
