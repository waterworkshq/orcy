import { request } from "../transport.js";
import type { NotificationPreferences } from "../../types/index.js";

export const notificationsApi = {
  getGlobalPrefs: (signal?: AbortSignal) =>
    request<{ preferences: NotificationPreferences; email: string | null }>(
      "/users/me/notification-preferences",
      { signal },
    ),
  updateGlobalPrefs: (data: Partial<NotificationPreferences>) =>
    request<{ preferences: NotificationPreferences }>("/users/me/notification-preferences", {
      method: "PUT",
      body: JSON.stringify(data),
    }),
  getHabitatPrefs: (habitatId: string, signal?: AbortSignal) =>
    request<{ preferences: NotificationPreferences | null }>(
      `/habitats/${habitatId}/notification-preferences`,
      { signal },
    ),
  updateHabitatPrefs: (habitatId: string, data: Partial<NotificationPreferences>) =>
    request<{ preferences: NotificationPreferences | null }>(
      `/habitats/${habitatId}/notification-preferences`,
      {
        method: "PUT",
        body: JSON.stringify(data),
      },
    ),
  restoreHabitatInheritance: (habitatId: string) =>
    request<{ preferences: null }>(`/habitats/${habitatId}/notification-preferences`, {
      method: "PUT",
      body: JSON.stringify({ inherit: true }),
    }),
  updateEmail: (email: string | null) =>
    request<{ success: boolean; email: string | null }>("/users/me/email", {
      method: "PUT",
      body: JSON.stringify({ email }),
    }),
};
