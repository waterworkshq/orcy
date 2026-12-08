import * as React from "react";
import {
  type RowSelectionState,
  type SortingState,
} from "@tanstack/react-table";
import { DataTable } from "../ui/DataTable.js";
import { getTaskTableColumns } from "./TaskTableColumns.js";
import { TaskBulkActionBar } from "./TaskBulkActionBar.js";
import { useHabitatStore } from "../../store/habitatStore.js";
import { useHabitatTasks, type HabitatTasksFilters } from "../../lib/useHabitatData.js";
import { useIsMobile } from "../../hooks/useMediaQuery.js";
import { TaskCardList } from "./TaskCardList.js";
import { unassignedAgent, type HabitatFilters } from "./habitatFilters.js";

interface TaskTableViewProps {
  habitatId: string;
  filters?: HabitatFilters;
}

const noFilters: HabitatFilters = {};

export function TaskTableView({ habitatId, filters = noFilters }: TaskTableViewProps) {
  const isMobile = useIsMobile();
  const columns = React.useMemo(() => getTaskTableColumns(), []);
  const mobileScrollRef = React.useRef<HTMLDivElement>(null);

  const [sorting, setSorting] = React.useState<SortingState>([]);
  const [rowSelection, setRowSelection] = React.useState<RowSelectionState>(() => {
    const ids = useHabitatStore.getState().selectedTaskIds;
    const mapping: RowSelectionState = {};
    ids.forEach((id) => {
      mapping[id] = true;
    });
    return mapping;
  });
  // A changed predicate starts a new selection before the new results render.
  const filterKey = JSON.stringify(filters);
  const [selectionFilterKey, setSelectionFilterKey] = React.useState(filterKey);
  if (selectionFilterKey !== filterKey) {
    setSelectionFilterKey(filterKey);
    setRowSelection({});
  }

  const selectedTaskIds = useHabitatStore((s) => s.selectedTaskIds);
  const activeSelection = selectedTaskIds.filter((id) => rowSelection[id]);
  const selectTaskIds = useHabitatStore((s) => s.selectTaskIds);

  const query: HabitatTasksFilters = {
    ...filters,
    // The Habitat Tasks route interprets an explicit empty value as unassigned.
    assignedAgentId: filters.assignedAgentId === unassignedAgent ? "" : filters.assignedAgentId,
  };
  if (sorting.length > 0) {
    query.sortBy = sorting[0].id;
    query.sortDir = sorting[0].desc ? "desc" : "asc";
  }

  const { data, isLoading, isError } = useHabitatTasks(habitatId, query);
  const tasks = data?.tasks ?? [];

  React.useEffect(() => {
    const ids = Object.keys(rowSelection).filter((k) => rowSelection[k]);
    selectTaskIds(ids);
  }, [rowSelection, selectTaskIds]);

  function handleRowSelectionChange(updaterOrValue: React.SetStateAction<RowSelectionState>) {
    const next =
      typeof updaterOrValue === "function" ? updaterOrValue(rowSelection) : updaterOrValue;
    setRowSelection(next);
  }

  return (
    <div className="flex flex-col gap-3">
      {isError ? (
        <div className="flex items-center justify-center py-12 text-sm text-red-500" role="alert">
          Failed to load tasks. Please try again.
        </div>
      ) : isLoading ? (
        <div className="flex items-center justify-center py-12 text-sm text-[var(--on-surface-variant)]">
          Loading tasks...
        </div>
      ) : isMobile ? (
        <div className="flex flex-col gap-2">
          {sorting.length > 0 && (
            <div className="flex items-center gap-1 text-xs text-[var(--on-surface-variant)]">
              <span>
                Sorted by {sorting[0].id} {sorting[0].desc ? "↓" : "↑"}
              </span>
            </div>
          )}
          <div
            ref={mobileScrollRef}
            className="overflow-y-auto"
            style={{ maxHeight: "600px" }}
          >
            <TaskCardList
              tasks={tasks}
              selectedIds={activeSelection}
              onSelectionChange={(ids) => {
                const mapping: RowSelectionState = {};
                ids.forEach((id) => {
                  mapping[id] = true;
                });
                setRowSelection(mapping);
              }}
              scrollRef={mobileScrollRef}
            />
          </div>
        </div>
      ) : (
        <DataTable
          columns={columns}
          data={tasks}
          sorting={sorting}
          onSortingChange={setSorting}
          manualSorting
          enableRowSelection
          rowSelection={rowSelection}
          onRowSelectionChange={handleRowSelectionChange}
          getRowId={(row) => row.id}
          emptyMessage="No tasks found"
        />
      )}

      {activeSelection.length > 0 && <TaskBulkActionBar habitatId={habitatId} />}
    </div>
  );
}
