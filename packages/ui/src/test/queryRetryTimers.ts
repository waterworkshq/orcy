import { waitFor } from '@testing-library/react';
import { expect, vi } from 'vitest';
import { timeoutManager } from '@tanstack/react-query';

/** Matches TanStack Query's default first retry delay (`Math.min(1000 * 2 ** 0, 30000)`). */
const QUERY_RETRY_DELAY_MS = 1000;

/**
 * Capture at most one armed TanStack Query 1 s retry sleep on `timeoutManager`
 * while keeping global timers, `QueryCache`, and `notifyManager` untouched.
 * Call `arm()` only when the intended failure is returned/rejected; the first
 * captured 1 s timer immediately disarms so unrelated or concurrent delays
 * always delegate straight through.
 *
 * `arm()` selects the first matching-delay `timeoutManager.setTimeout` call
 * observed while armed; it is not a provenance guarantee. An unrelated 1000 ms
 * timer scheduled while armed can be captured, so arm only at the specific
 * failing response and disarm on the first capture.
 */
export function captureQueryRetryTimers() {
  let armed = false;
  let nextId = -1;
  let pending: { callback: (_: void) => void; id: number; cancelled: boolean } | null = null;
  const originalSetTimeout = timeoutManager.setTimeout.bind(timeoutManager);
  const originalClearTimeout = timeoutManager.clearTimeout.bind(timeoutManager);
  const setSpy = vi.spyOn(timeoutManager, 'setTimeout').mockImplementation((callback, delay) => {
    if (!armed || delay !== QUERY_RETRY_DELAY_MS) return originalSetTimeout(callback, delay);
    armed = false;
    pending = { callback, id: nextId--, cancelled: false };
    return pending.id;
  });
  const clearSpy = vi.spyOn(timeoutManager, 'clearTimeout').mockImplementation((timeoutId) => {
    if (pending && pending.id === timeoutId) { pending.cancelled = true; return; }
    originalClearTimeout(timeoutId);
  });
  return {
    arm: () => { armed = true; },
    releaseNext: async (beforeRelease: () => void) => {
      await waitFor(() => expect(pending).not.toBeNull());
      const entry = pending!;
      pending = null;
      expect(armed).toBe(false);
      expect(entry.cancelled).toBe(false);
      beforeRelease();
      entry.callback(undefined);
    },
    restore: (assertDrained = false) => {
      const leftover = pending;
      const stillArmed = armed;
      pending = null;
      armed = false;
      clearSpy.mockRestore();
      setSpy.mockRestore();
      if (assertDrained) {
        expect(stillArmed).toBe(false);
        expect(leftover).toBeNull();
      } else if (leftover) {
        leftover.cancelled = true;
      }
    },
  };
}
