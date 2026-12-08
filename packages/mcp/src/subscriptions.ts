import { logger } from './logger.js';
import type { KanbanApiClient } from './api.js';
import { getOrcyConfig } from '@orcy/shared';

type ConnectionStatus = 'connecting' | 'connected' | 'disconnected';

interface Subscription {
  habitatId: string;
  agentId: string;
  status: ConnectionStatus;
  abortController: AbortController;
  retryTimer: ReturnType<typeof setInterval>;
}

interface MCPNotification {
  method: 'notifications/event';
  params: {
    type: string;
    data: unknown;
  };
}

type NotificationSender = (notification: MCPNotification) => Promise<void>;

const RECONNECT_INTERVAL_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const subscriptions = new Map<string, Subscription>();

let notificationSender: NotificationSender | null = null;

export function setNotificationSender(sender: NotificationSender): void {
  notificationSender = sender;
}

export function subscribe(
  client: KanbanApiClient,
  habitatId: string,
  agentId: string
): { success: boolean; message: string; status?: ConnectionStatus } {
  const sendNotification = notificationSender;
  if (!sendNotification) {
    return { success: false, message: 'MCP connection is closed' };
  }

  const key = `${agentId}:${habitatId}`;
  const existing = subscriptions.get(key);
  if (existing) {
    return {
      success: true,
      message: `Already registered for events from Habitat ${habitatId}`,
      status: existing.status,
    };
  }

  const connect = () => {
    if (subscription.status === 'disconnected' && !subscription.abortController.signal.aborted) {
      void streamEvents(client, subscription, sendNotification);
    }
  };
  const subscription: Subscription = {
    habitatId,
    agentId,
    status: 'disconnected',
    abortController: new AbortController(),
    retryTimer: setInterval(connect, RECONNECT_INTERVAL_MS),
  };

  subscriptions.set(key, subscription);
  connect();

  logger.info('subscription_created', { habitatId, agentId });
  return {
    success: true,
    message: `Registered for events from Habitat ${habitatId}`,
    status: subscription.status,
  };
}

export function unsubscribe(habitatId: string, agentId: string): { success: boolean; message: string } {
  const key = `${agentId}:${habitatId}`;
  const subscription = subscriptions.get(key);

  if (!subscription) {
    return { success: false, message: `Not subscribed to Habitat ${habitatId}` };
  }

  stop(subscription);
  subscriptions.delete(key);
  logger.info('subscription_removed', { habitatId, agentId });
  return { success: true, message: `Unsubscribed from Habitat ${habitatId}` };
}

export function getSubscription(habitatId: string, agentId: string): Subscription | undefined {
  return subscriptions.get(`${agentId}:${habitatId}`);
}

export function getActiveSubscriptions(agentId: string): Subscription[] {
  return [...subscriptions.values()].filter((sub) => sub.agentId === agentId);
}

export function cleanupAll(): void {
  notificationSender = null;
  for (const subscription of subscriptions.values()) {
    stop(subscription);
  }
  subscriptions.clear();
}

function stop(subscription: Subscription): void {
  clearInterval(subscription.retryTimer);
  subscription.abortController.abort();
}

async function streamEvents(
  client: KanbanApiClient,
  subscription: Subscription,
  sendNotification: NotificationSender,
): Promise<void> {
  const { habitatId, agentId, abortController: { signal } } = subscription;
  const context = { habitatId, agentId };
  subscription.status = 'connecting';

  try {
    const url = `${client.getBaseUrl()}/sse/habitats/${encodeURIComponent(habitatId)}/stream`;
    const { apiKey } = getOrcyConfig();
    const handshake = new AbortController();
    const handshakeTimer = setTimeout(() => {
      handshake.abort(new Error('Timed out waiting for SSE response headers'));
    }, HANDSHAKE_TIMEOUT_MS);
    const response = await fetch(url, {
      headers: {
        Accept: 'text/event-stream',
        ...(apiKey ? { 'X-Agent-API-Key': apiKey } : {}),
      },
      signal: AbortSignal.any([signal, handshake.signal]),
    }).finally(() => clearTimeout(handshakeTimer));
    if (signal.aborted) return;

    const mediaType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (!response.ok || mediaType !== 'text/event-stream' || !response.body) {
      logger.warn('sse_connect_failed', { ...context, status: response.status, mediaType });
      await response.body?.cancel();
      return;
    }

    subscription.status = 'connected';
    logger.info('sse_connected', context);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          // A read can complete, or a notification send can settle, after cancellation.
          if (signal.aborted) return;
          if (!line.startsWith('data: ')) continue;
          const payload = line.slice(6).trim();
          if (!payload) continue;

          let event: MCPNotification['params'];
          try {
            event = JSON.parse(payload);
            if (typeof event?.type !== 'string') throw new Error('Missing event type');
          } catch {
            logger.warn('sse_parse_error', { ...context, payloadLength: payload.length });
            continue;
          }
          if (event.type === 'connected') continue;

          try {
            await sendNotification({
              method: 'notifications/event',
              params: { type: event.type, data: event.data },
            });
          } catch (err) {
            if (!signal.aborted) {
              logger.warn('sse_notification_failed', { ...context, error: (err as Error).message });
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
    if (!signal.aborted) logger.warn('sse_disconnected', context);
  } catch (err) {
    if (!signal.aborted) {
      const message = subscription.status === 'connected' ? 'sse_disconnected' : 'sse_connect_failed';
      logger.warn(message, { ...context, error: (err as Error).message });
    }
  } finally {
    subscription.status = 'disconnected';
  }
}
