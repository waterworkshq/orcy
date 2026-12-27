import { act, waitFor } from "@testing-library/react";
import { expect, vi } from "vitest";

/** Matches `retryDelayRef`'s initial backoff in `hooks/useSSE.ts`. */
export const SSE_RECONNECT_DELAY_MS = 1000;

export interface ControlledEventSourceInstance {
  readonly url: string;
  readonly close: ReturnType<typeof vi.fn<() => void>>;
  addEventListener(type: string, handler: (event: unknown) => void): void;
  emit(type: string): void;
  message(event: object): void;
}

export interface ControlledEventSourceStub {
  readonly EventSource: new (url: string) => ControlledEventSourceInstance;
  readonly instances: ControlledEventSourceInstance[];
  closeAll(): void;
}

/**
 * Create a per-test `EventSource` stub with no shared static state across cases.
 * Pass `stub.EventSource` to `vi.stubGlobal("EventSource", stub.EventSource)`.
 */
export function createControlledEventSource(): ControlledEventSourceStub {
  const instances: ControlledEventSourceInstance[] = [];

  class ControlledEventSource implements ControlledEventSourceInstance {
    private readonly handlers: Record<string, (event: unknown) => void> = {};
    readonly close = vi.fn<() => void>();
    constructor(readonly url: string) {
      instances.push(this);
    }
    addEventListener(type: string, handler: (event: unknown) => void) {
      this.handlers[type] = handler;
    }
    emit(type: string) {
      this.handlers[type]?.({});
    }
    message(event: object) {
      this.handlers.message?.({ data: JSON.stringify(event) });
    }
  }

  return {
    EventSource: ControlledEventSource,
    instances,
    closeAll() {
      for (const instance of instances) instance.close();
      instances.length = 0;
    },
  };
}

/**
 * Run `fn` with only `setTimeout` and `clearTimeout` faked, always restoring
 * real timers in `finally` so assertions that fail cannot leak timer state.
 */
export async function withFakeTimeouts<T>(
  fn: (advance: (ms: number) => Promise<void>) => Promise<T>,
  options: { shouldAdvanceTime?: boolean } = {},
): Promise<T> {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout"],
    ...options,
  });
  try {
    return await fn(async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    });
  } finally {
    vi.useRealTimers();
  }
}

/**
 * Emit `error` on `instances[fromIndex]`, run optional state setup during the
 * disconnect window, advance the reconnect timer deterministically, wait for
 * the replacement stream, and emit `open` on it.
 */
export async function reconnectControlledStream(
  instances: readonly ControlledEventSourceInstance[],
  options: {
    fromIndex?: number;
    expectedCount?: number;
    delayMs?: number;
    beforeError?: (stream: ControlledEventSourceInstance) => void;
    duringGap?: (stream: ControlledEventSourceInstance) => void;
  } = {},
): Promise<ControlledEventSourceInstance> {
  const fromIndex = options.fromIndex ?? 0;
  const expectedCount = options.expectedCount ?? fromIndex + 2;
  const delayMs = options.delayMs ?? SSE_RECONNECT_DELAY_MS;
  const previous = instances[fromIndex];
  if (!previous) throw new Error(`Expected EventSource at index ${fromIndex}`);

  await withFakeTimeouts(async (advance) => {
    options.beforeError?.(previous);
    act(() => previous.emit("error"));
    options.duringGap?.(previous);
    await advance(delayMs);
  });

  await waitFor(() => expect(instances).toHaveLength(expectedCount));
  const replacement = instances[expectedCount - 1]!;
  act(() => replacement.emit("open"));
  return replacement;
}
