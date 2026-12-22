import React, { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import {
  X,
  Bookmark,
  ChevronDown,
  Trash2,
  Save,
  SlidersHorizontal,
  LayoutGrid,
  AlignJustify,
  Inbox,
} from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useIsMobile } from "../../hooks/useMediaQuery.js";
import { useAgents, useSavedFilters, useHabitat } from "../../lib/useHabitatData.js";
import { queryKeys } from "../../lib/queryKeys.js";
import { api } from "../../api/index.js";
import {
  applyHabitatPreset,
  getHabitatView,
  missionStatuses,
  priorities,
  readHabitatFilters,
  taskStatuses,
  unassignedAgent,
} from "./habitatFilters.js";

export interface SavedFilter {
  id: string;
  habitatId: string;
  userId: string;
  name: string;
  filterConfig: Record<string, unknown>;
  isBuiltin: boolean;
  createdAt: string;
}

function AssigneeFilter({ value, onChange }: { value?: string; onChange: (value: string) => void }) {
  const { data: agents = [] } = useAgents();
  return (
    <select
      aria-label="Assigned agent"
      value={value ?? ""}
      onChange={(event) => onChange(event.target.value)}
      className="h-9 rounded-md border border-outline-variant bg-surface-container px-2 py-2 text-sm text-on-surface focus:outline-hidden focus:ring-2 focus:ring-primary/40"
    >
      <option value="">All Agents</option>
      <option value={unassignedAgent}>Unassigned</option>
      {value && value !== unassignedAgent && !agents.some((agent) => agent.id === value) && (
        <option value={value}>Selected agent ({value})</option>
      )}
      {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
    </select>
  );
}

export const FilterBar = React.memo(function FilterBar({
  habitatId,
  focusSearchRef,
}: {
  habitatId?: string;
  focusSearchRef?: React.RefObject<HTMLInputElement | null>;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const view = getHabitatView(searchParams);
  const { key: locationKey } = useLocation();
  const [searchDraft, setSearchDraft] = useState<{ locationKey: string; value: string } | null>(null);
  if (searchDraft && searchDraft.locationKey !== locationKey) setSearchDraft(null);
  const pendingSearch = searchDraft && searchDraft.locationKey === locationKey ? searchDraft.value : undefined;
  const editableParams = useMemo(() => {
    if (pendingSearch === undefined) return searchParams;
    const next = new URLSearchParams(searchParams);
    if (pendingSearch) next.set("search", pendingSearch);
    else next.delete("search");
    return next;
  }, [pendingSearch, searchParams]);
  const filters = readHabitatFilters(editableParams, view);
  const activeKeys = Object.keys(filters);
  const hasFilters = activeKeys.length > 0;
  const { data: boardData } = useHabitat(habitatId);
  const board = boardData?.habitat ?? null;
  const internalSearchRef = useRef<HTMLInputElement>(null);
  const searchRef = focusSearchRef ?? internalSearchRef;
  const [viewsOpen, setViewsOpen] = useState(false);
  const [presetNotice, setPresetNotice] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [showSaveInput, setShowSaveInput] = useState(false);
  const [filtersExpanded, setFiltersExpanded] = useState(true);
  const viewsRef = useRef<HTMLDivElement>(null);
  const isMobile = useIsMobile();
  const qc = useQueryClient();

  const { data: savedFilters = [] } = useSavedFilters(view === "intake" ? undefined : habitatId);

  const createMutation = useMutation({
    mutationFn: (data: { name: string; filterConfig: Record<string, unknown> }) =>
      api.savedFilters.create(habitatId!, data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: queryKeys.savedFilters.list(habitatId!) });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.savedFilters.delete(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: queryKeys.savedFilters.list(habitatId!) });
    },
  });

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (viewsRef.current && !viewsRef.current.contains(e.target as Node)) {
        setViewsOpen(false);
        setShowSaveInput(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  useEffect(() => {
    if (pendingSearch === undefined) return;
    const timer = window.setTimeout(() => {
      setSearchDraft(null);
      setSearchParams(editableParams, { replace: true });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [pendingSearch, editableParams, setSearchParams]);

  function updateFilter(key: string, value: string | null) {
    setPresetNotice(false);
    if (key === "search" && view === "table") {
      setSearchDraft({ locationKey, value: value ?? "" });
      return;
    }
    const next = new URLSearchParams(editableParams);
    if (value === null || value === "") {
      next.delete(key);
    } else {
      next.set(key, value);
    }
    setSearchDraft(null);
    setSearchParams(next, { replace: key === "search" });
  }

  function clearFilters() {
    const next = new URLSearchParams(editableParams);
    for (const key of activeKeys) next.delete(key);
    setSearchDraft(null);
    setPresetNotice(false);
    setSearchParams(next);
  }

  function applySavedFilter(filter: SavedFilter) {
    const next = applyHabitatPreset(searchParams, filter.filterConfig);
    const applied = readHabitatFilters(next, view);
    setPresetNotice(Object.entries(filter.filterConfig).some(([key, value]) =>
      Boolean(value) && !Object.hasOwn(applied, key)));
    setSearchDraft(null);
    setSearchParams(next);
    setViewsOpen(false);
  }

  function handleSave() {
    if (!board || !saveName.trim()) return;
    createMutation.mutate(
      { name: saveName.trim(), filterConfig: { ...filters } },
      {
        onSuccess: () => {
          setSaveName("");
          setShowSaveInput(false);
        },
        onError: (err) => {
          console.warn("[FilterBar] Failed to save filter:", err);
        },
      },
    );
  }

  const handleDelete = useCallback(
    (id: string) => {
      deleteMutation.mutate(id, {
        onError: (err) => {
          console.warn("[FilterBar] Failed to delete saved filter:", err);
        },
      });
    },
    [deleteMutation],
  );

  return (
    <div className="mb-4">
      {isMobile && view !== "intake" && (
        <button
          type="button"
          onClick={() => setFiltersExpanded(!filtersExpanded)}
          className="flex w-full items-center justify-between rounded-md border border-outline-variant bg-surface-container px-3 py-2 text-sm text-on-surface mb-2"
        >
          <span className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4" />
            Filters
          </span>
          {hasFilters && (
            <span className="rounded-full bg-primary px-2 py-0.5 text-[10px] text-primary-foreground">
              Active
            </span>
          )}
        </button>
      )}
      <div
        className={`flex flex-wrap items-center gap-2 ${isMobile && view !== "intake" && !filtersExpanded ? "hidden" : ""}`}
      >
        {view !== "intake" && (
          <input
            ref={searchRef}
            type="text"
            value={editableParams.getAll("search").length === 1 ? editableParams.get("search")! : ""}
            onChange={(e) => updateFilter("search", e.target.value)}
            placeholder={view === "table" ? "Search tasks..." : "Search missions..."}
            className="h-9 flex-1 min-w-[200px] rounded-md border border-outline-variant bg-surface-container px-3 py-2 text-sm text-on-surface placeholder:text-on-surface-variant focus:outline-hidden focus:ring-2 focus:ring-primary/40 mobile-full-width"
          />
        )}

        {view === "table" && (
          <AssigneeFilter value={filters.assignedAgentId} onChange={(value) => updateFilter("assignedAgentId", value)} />
        )}

        {view !== "intake" && (
          <div className="flex gap-1">
            {priorities.map((p) => (
              <button
                type="button"
                key={p}
                aria-pressed={filters.priority === p}
                onClick={() =>
                  updateFilter("priority", filters.priority === p ? null : p)
                }
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors mobile-touch-target ${
                  filters.priority === p
                    ? "bg-primary-container text-primary border border-primary/30"
                    : "glass-badge hover:bg-surface-container-highest"
                }`}
              >
                {p}
              </button>
            ))}
          </div>
        )}

        {view === "board" && (
          <div className="flex gap-1">
            {missionStatuses.map((s) => (
              <button
                type="button"
                key={s}
                aria-pressed={filters.status === s}
                onClick={() => updateFilter("status", filters.status === s ? null : s)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium capitalize transition-colors mobile-touch-target ${
                  filters.status === s
                    ? "bg-primary-container text-primary border border-primary/30"
                    : "glass-badge hover:bg-surface-container-highest"
                }`}
              >
                {s.replace("_", " ")}
              </button>
            ))}
          </div>
        )}

        {view === "table" && (
          <>
            <select
              aria-label="Task status"
              value={filters.status ?? ""}
              onChange={(event) => updateFilter("status", event.target.value)}
              className="h-9 rounded-md border border-outline-variant bg-surface-container px-2 py-2 text-sm text-on-surface capitalize"
            >
              <option value="">All Statuses</option>
              {taskStatuses.map((status) => <option key={status} value={status}>{status.replace("_", " ")}</option>)}
            </select>
            <label className="flex items-center gap-1 text-xs">
              <input
                type="checkbox"
                checked={filters.hasUnmetWorkflowGates === true}
                onChange={(event) => updateFilter("hasUnmetWorkflowGates", event.target.checked ? "true" : null)}
              />
              Blocked by workflow
            </label>
          </>
        )}

        <div className="flex rounded-md border border-outline-variant overflow-hidden">
          <button
            type="button"
            onClick={() => updateFilter("view", null)}
            className={`flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium transition-colors ${
              view === "board"
                ? "bg-primary text-primary-foreground"
                : "bg-surface-container text-on-surface-variant hover:bg-surface-container-high"
            }`}
            data-testid="view-toggle-board"
          >
            <LayoutGrid className="h-3.5 w-3.5" />
            Board
          </button>
          <button
            type="button"
            onClick={() => updateFilter("view", "table")}
            className={`flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium transition-colors border-l border-outline-variant ${
              view === "table"
                ? "bg-primary text-primary-foreground"
                : "bg-surface-container text-on-surface-variant hover:bg-surface-container-high"
            }`}
            data-testid="view-toggle-table"
          >
            <AlignJustify className="h-3.5 w-3.5" />
            Table
          </button>
          <button
            type="button"
            onClick={() => updateFilter("view", "intake")}
            className={`flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium transition-colors border-l border-outline-variant ${
              view === "intake"
                ? "bg-primary text-primary-foreground"
                : "bg-surface-container text-on-surface-variant hover:bg-surface-container-high"
            }`}
            data-testid="view-toggle-intake"
          >
            <Inbox className="h-3.5 w-3.5" />
            Intake
          </button>
        </div>

        {view !== "intake" && (
          <div ref={viewsRef} className="relative">
            <button
              type="button"
              onClick={() => setViewsOpen(!viewsOpen)}
              className="flex h-9 items-center gap-1 rounded-md border border-outline-variant bg-surface-container px-2.5 py-1 text-sm text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface transition-colors"
            >
              <Bookmark className="h-3.5 w-3.5" />
              Views
              <ChevronDown className="h-3 w-3" />
            </button>

            {viewsOpen && (
              <div className="absolute left-0 top-full z-50 mt-1 w-56 glass-card p-1 shadow-lg">
                {savedFilters.length === 0 && (
                  <div className="px-2 py-1.5 text-xs text-muted-foreground">No saved views</div>
                )}
                {savedFilters.map((filter) => (
                  <div
                    key={filter.id}
                    className="flex items-center justify-between rounded px-2 py-1.5 text-sm text-on-surface hover:bg-surface-container-high"
                  >
                    <button
                      type="button"
                      onClick={() => applySavedFilter(filter)}
                      className="flex-1 text-left"
                    >
                      <span className="truncate">{filter.name}</span>
                      {filter.isBuiltin && (
                        <span className="ml-1 text-[10px] text-muted-foreground">built-in</span>
                      )}
                    </button>
                    {!filter.isBuiltin && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDelete(filter.id);
                        }}
                        className="ml-1 text-muted-foreground hover:text-destructive"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                ))}
                <div className="border-t border-border pt-1">
                  {showSaveInput ? (
                    <div className="flex items-center gap-1 px-1">
                      <input
                        type="text"
                        value={saveName}
                        onChange={(e) => setSaveName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") handleSave();
                        }}
                        placeholder="View name..."
                        className="h-7 flex-1 rounded border border-outline-variant bg-surface-container px-2 text-xs text-on-surface focus:outline-hidden focus:ring-1 focus:ring-primary/40"
                      />
                      <button
                        type="button"
                        onClick={handleSave}
                        className="flex h-7 items-center justify-center rounded bg-primary-container px-2 text-primary hover:bg-primary-container/80"
                      >
                        <Save className="h-3 w-3" />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setShowSaveInput(true)}
                      className="w-full rounded px-2 py-1.5 text-left text-sm text-muted-foreground hover:bg-secondary hover:text-foreground"
                    >
                      + Save Current View
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {hasFilters && (
          <button
            type="button"
            onClick={clearFilters}
            className="flex items-center gap-1 rounded px-2 py-1 text-xs text-muted-foreground hover:text-foreground mobile-touch-target"
          >
            <X className="h-3 w-3" />
            Clear
          </button>
        )}
      </div>
      {presetNotice && view !== "intake" && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          Some saved filters do not apply to this view.
        </p>
      )}
    </div>
  );
});
