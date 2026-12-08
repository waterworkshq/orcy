import type { MissionStatus, TaskPriority, TaskStatus } from "../../types/index.js";

export const missionStatuses: readonly MissionStatus[] = ["not_started", "in_progress", "review", "done", "failed"];
export const taskStatuses: readonly TaskStatus[] = ["pending", "claimed", "in_progress", "submitted", "approved", "rejected", "done", "failed"];
export const priorities: readonly TaskPriority[] = ["critical", "high", "medium", "low"];
export const unassignedAgent = "unassigned";

export type HabitatView = "board" | "table" | "intake";

export interface HabitatFilters {
  search?: string;
  priority?: TaskPriority;
  status?: MissionStatus | TaskStatus;
  assignedAgentId?: string;
  hasUnmetWorkflowGates?: true;
}

export function getHabitatView(params: URLSearchParams): HabitatView {
  const view = params.get("view");
  return view === "table" || view === "intake" ? view : "board";
}

function normalizeFilters(values: Record<string, unknown>): HabitatFilters {
  const { search, priority, status, assignedAgentId, hasUnmetWorkflowGates } = values;
  const filters: HabitatFilters = {};
  if (typeof search === "string" && search.trim()) filters.search = search.trim();
  const validPriority = priorities.find((value) => value === priority);
  if (validPriority) filters.priority = validPriority;
  const validStatus = missionStatuses.find((value) => value === status)
    ?? taskStatuses.find((value) => value === status);
  if (validStatus) filters.status = validStatus;
  if (typeof assignedAgentId === "string" && assignedAgentId.trim() &&
      assignedAgentId.trim() === assignedAgentId && assignedAgentId !== "all") {
    filters.assignedAgentId = assignedAgentId;
  }
  if (hasUnmetWorkflowGates === true || hasUnmetWorkflowGates === "true") {
    filters.hasUnmetWorkflowGates = true;
  }
  return filters;
}

function filtersForView(filters: HabitatFilters, view: HabitatView): HabitatFilters {
  if (view === "intake") return {};
  const { assignedAgentId, hasUnmetWorkflowGates, ...shared }: HabitatFilters = filters;
  const statuses: readonly string[] = view === "board" ? missionStatuses : taskStatuses;
  if (shared.status && !statuses.includes(shared.status)) delete shared.status;
  if (view === "board") return shared;
  return { ...shared, ...(assignedAgentId && { assignedAgentId }),
    ...(hasUnmetWorkflowGates && { hasUnmetWorkflowGates }) };
}

const filterKeys = ["search", "priority", "status", "assignedAgentId", "hasUnmetWorkflowGates"];

export function readHabitatFilters(params: URLSearchParams, view: HabitatView): HabitatFilters {
  const values = Object.fromEntries(filterKeys.map((key) => {
    const matches = params.getAll(key);
    return [key, matches.length === 1 ? matches[0] : undefined];
  }));
  return filtersForView(normalizeFilters(values), view);
}

export function applyHabitatPreset(params: URLSearchParams, config: Record<string, unknown>) {
  const filters = normalizeFilters(config);
  const next = new URLSearchParams(params);
  // Replace the previous preset's criteria. Keep navigation and valid filters for either dataset.
  for (const key of [...filterKeys, "columnId", "hasUnmetDeps"]) {
    next.delete(key);
  }
  for (const [key, value] of Object.entries(filters)) {
    next.set(key, String(value));
  }
  return next;
}
