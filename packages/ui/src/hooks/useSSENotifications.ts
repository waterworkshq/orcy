import { useEffect, useRef } from "react";
import { useHabitatStore } from "../store/habitatStore.js";
import { notify } from "../lib/toast.js";
import { getSSENotification } from "../sse/registry.js";
import type { SSEEvent } from "../types/index.js";

// Only mentions carry a stable occurrence identity. Task lifecycle events do not,
// so deduplicating them by task would discard later, indistinguishable occurrences.
function occurrenceKey(event: SSEEvent, userId: string | null): string | null {
  if (event.type !== "task.mentioned" || !event.data.commentId) return null;
  return JSON.stringify([
    userId,
    event.type,
    event.data.habitatId,
    event.data.commentId,
    event.data.mentionedType,
    event.data.mentionedId,
  ]);
}

function getCurrentUserId(): string | null {
  const token = localStorage.getItem("orcy_token");
  if (!token) return null;

  try {
    const payload = JSON.parse(atob(token.split(".")[1])) as { sub?: string };
    return payload.sub ?? null;
  } catch {
    return null;
  }
}

/**
 * Subscribes to SSE events recorded in the store and emits toast notifications.
 * Uses a Set ref to deduplicate events within the session.
 * Replaces the previous monkey-patch pattern with a Zustand subscription.
 */
export function useSSENotifications() {
  const prevEventsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const unsub = useHabitatStore.subscribe((state, prevState) => {
      // handleSSEEvent appends exactly one event, rotating the bounded array.
      // Other store writes (including addNotification) retain the array reference.
      if (state.recentSSEEvents === prevState.recentSSEEvents) return;
      const event = state.recentSSEEvents.at(-1);
      if (!event) return;

      const userId = getCurrentUserId();
      const result = getSSENotification(event, state, userId);
      if (!result) return;
      const eventKey = occurrenceKey(event, userId);
      if (eventKey && prevEventsRef.current.has(eventKey)) return;
      if (eventKey) prevEventsRef.current.add(eventKey);
      if (result.app) {
        state.addNotification(result.app);
      }
      if (result.toast) {
        notify[result.toast.level](result.toast.message);
      }
      if (prevEventsRef.current.size > 500) {
        const arr = Array.from(prevEventsRef.current);
        prevEventsRef.current = new Set(arr.slice(-250));
      }
    });

    return unsub;
  }, []);
}
