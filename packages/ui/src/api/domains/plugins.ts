import { request } from "../transport.js";

/** Persisted enrollment row served by the plugin enrollment endpoints. */
export interface PluginEnrollmentWire {
  id: string;
  habitatId: string;
  pluginId: string;
  contributionId: string;
  contributionKind: string;
  enabled: number;
  config: Record<string, unknown> | null;
  enrolledBy: string;
  enrolledAt: string;
  updatedAt: string;
  disabledAt: string | null;
  lastScannedAt: string | null;
}

/** Persisted plugin run row served by GET /habitats/:habitatId/plugins/runs. */
export interface PluginRunWire {
  id: string;
  habitatId: string;
  pluginId: string;
  contributionId: string;
  contributionKind: string;
  triggerEventId: string | null;
  triggerType: string;
  status: string;
  fingerprint: string;
  signalsEmitted: number | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  dispatchKey?: string | null;
  leaseToken?: string | null;
  leaseExpiresAt?: string | null;
  signalsCommittedAt?: string | null;
}

/** Loaded plugin catalog entry served inside GET /plugins. */
export interface LoadedPluginWire {
  id: string;
  version: string;
  description: string;
  error?: string;
}

export const pluginsApi = {
  listEnrollments: (habitatId: string, signal?: AbortSignal) =>
    request<PluginEnrollmentWire[]>(`/habitats/${habitatId}/plugins/enrollments`, { signal }),
  createEnrollment: (
    habitatId: string,
    data: {
      pluginId: string;
      contributionId: string;
      config?: Record<string, unknown>;
    },
  ) =>
    request<PluginEnrollmentWire>(`/habitats/${habitatId}/plugins/enrollments`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  updateEnrollment: (
    habitatId: string,
    enrollmentId: string,
    data: { enabled?: boolean; config?: Record<string, unknown> },
  ) =>
    request<PluginEnrollmentWire>(`/habitats/${habitatId}/plugins/enrollments/${enrollmentId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  deleteEnrollment: (habitatId: string, enrollmentId: string) =>
    request<{ deleted: boolean }>(`/habitats/${habitatId}/plugins/enrollments/${enrollmentId}`, {
      method: "DELETE",
    }),
  listRuns: (
    habitatId: string,
    filter?: { pluginId?: string; status?: string; since?: string; limit?: number },
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams();
    if (filter?.pluginId) params.set("pluginId", filter.pluginId);
    if (filter?.status) params.set("status", filter.status);
    if (filter?.since) params.set("since", filter.since);
    if (filter?.limit) params.set("limit", String(filter.limit));
    const qs = params.toString() ? `?${params}` : "";
    return request<PluginRunWire[]>(`/habitats/${habitatId}/plugins/runs${qs}`, { signal });
  },
  listLoaded: (signal?: AbortSignal) =>
    request<{ plugins: LoadedPluginWire[] }>(`/plugins`, { signal }),
};
