import { request } from "../transport.js";
import type { TaskBlockedStatus } from "../../types/index.js";

export interface TaskDependencyEdge {
  taskId: string;
  title: string;
  status: string;
}

export const dependenciesApi = {
  addTaskDependency: (taskId: string, dependsOnTaskId: string) =>
    request<{ success: boolean }>(`/tasks/${taskId}/dependencies`, {
      method: "POST",
      body: JSON.stringify({ dependsOnTaskId }),
    }),
  removeTaskDependency: (taskId: string, depId: string) =>
    request<{ success: boolean }>(`/tasks/${taskId}/dependencies/${depId}`, { method: "DELETE" }),
  getTaskDependencies: (taskId: string, signal?: AbortSignal) =>
    request<{
      dependsOn: (TaskDependencyEdge & { completedAt: string | null })[];
      blocking: TaskDependencyEdge[];
    }>(`/tasks/${taskId}/dependencies`, { signal }),
  getBlockedStatus: (taskId: string) =>
    request<TaskBlockedStatus>(`/tasks/${taskId}/blocked-status`),
  addMissionDependency: (missionId: string, dependsOnMissionId: string) =>
    request<{ success: boolean }>(`/missions/${missionId}/dependencies`, {
      method: "POST",
      body: JSON.stringify({ dependsOnMissionId }),
    }),
  removeMissionDependency: (missionId: string, depId: string) =>
    request<{ success: boolean }>(`/missions/${missionId}/dependencies/${depId}`, {
      method: "DELETE",
    }),
};
