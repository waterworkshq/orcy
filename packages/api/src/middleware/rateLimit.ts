import type { FastifyRequest, FastifyReply } from 'fastify';
import { getDb } from '../db/index.js';
import { agents } from '../db/schema/index.js';
import { eq } from 'drizzle-orm';
import { logger } from '../lib/logger.js';
import { rateLimited } from '../errors.js';
import * as agentService from '../services/agentService.js';
import { extractAndVerifyJwt, isHumanSessionCurrent, type HumanSession } from './jwt-verification.js';
import { formatEffectivePolicy, resolveEffectiveAuthPolicy } from '../authPolicy.js';

interface RateLimitEntry {
  timestamps: number[];
  classifications: Map<string, RateClassification & { classifiedAt: number; evictable: boolean }>;
}

interface RateClassification {
  limit: number;
  humanSession?: HumanSession;
}

const DEFAULT_AGENT_LIMIT = 60;
const DEFAULT_HUMAN_LIMIT = 500;
const WINDOW_MS = 60_000;
const MAX_CLASSIFICATION_CONTEXTS_PER_BUCKET = 8;

const store = new Map<string, RateLimitEntry>();

function getAgentRateLimit(agentId: string): number {
  try {
    const db = getDb();
    const rows = db.select({ rateLimitPerMinute: agents.rateLimitPerMinute })
      .from(agents)
      .where(eq(agents.id, agentId))
      .limit(1)
      .all();
    if (rows.length > 0 && rows[0].rateLimitPerMinute != null) {
      return rows[0].rateLimitPerMinute;
    }
  } catch (err) {
    logger.warn({ err, agentId }, 'Failed to query agent rate limit, using default');
  }
  return DEFAULT_AGENT_LIMIT;
}

function getKey(request: FastifyRequest): string {
  const apiKey = request.headers['x-agent-api-key'] as string | undefined;
  if (apiKey) return `agent:${apiKey}`;
  const authHeader = request.headers.authorization;
  if (authHeader) return `human:${authHeader}`;
  return `ip:${request.ip}`;
}

function classificationContext(
  request: FastifyRequest,
): { key: string; evictable: boolean } | undefined {
  const url = request.routeOptions?.url ?? '';
  if (url !== '/api' && !url.startsWith('/api/') && url !== '/api/v1' && !url.startsWith('/api/v1/')) {
    return undefined;
  }
  const policy = resolveEffectiveAuthPolicy(request.routeOptions?.config);
  if (policy === undefined) return undefined;

  // A human-only route's bucket can still be keyed by a stray agent header.
  // Include the credential that actually determines the tier so another
  // Bearer value cannot inherit a cached classification in that bucket.
  const apiKey = request.headers['x-agent-api-key'];
  const authorization = request.headers.authorization;
  const credential =
    policy === 'human'
      ? authorization
      : policy === 'local_actor'
        ? apiKey ?? authorization
        : apiKey;
  return {
    key: JSON.stringify([`local:${formatEffectivePolicy(policy)}`, credential ?? null]),
    // Only additional Bearer contexts on an agent-keyed bucket are evictable.
    // Agent/local-actor key contexts perform DB reads and are always retained.
    evictable: policy === 'human' && apiKey !== undefined && authorization !== undefined,
  };
}

function classify(request: FastifyRequest, remembered?: RateClassification): RateClassification {
  try {
    // Cache the credential classification, but check the account version
    // every time a cached human tier is used.
    if (remembered) {
      if (remembered.humanSession && !isHumanSessionCurrent(remembered.humanSession)) {
        return { limit: DEFAULT_AGENT_LIMIT };
      }
      return remembered;
    }
    if (request.agent) return { limit: getAgentRateLimit(request.agent.id) };
    if (request.user) return { limit: DEFAULT_HUMAN_LIMIT, humanSession: request.user };

    // The local API scope limiter runs before the route's admission guard.
    // Classify only a credential accepted by the route's policy, read-only and
    // without authenticating early or changing the guard's refusal behavior.
    if (classificationContext(request) === undefined) return { limit: DEFAULT_AGENT_LIMIT };
    const policy = resolveEffectiveAuthPolicy(request.routeOptions.config);
    const apiKey = request.headers['x-agent-api-key'] as string | undefined;

    if ((policy === 'agent' || policy === 'local_actor') && apiKey) {
      const agent = agentService.getAgentByApiKey(apiKey);
      return { limit: agent?.rateLimitPerMinute ?? DEFAULT_AGENT_LIMIT };
    }

    if (policy === 'human' || policy === 'local_actor') {
      const { user } = extractAndVerifyJwt(request, { allowBearer: true });
      if (user) return { limit: DEFAULT_HUMAN_LIMIT, humanSession: user };
    }
    return { limit: DEFAULT_AGENT_LIMIT };
  } catch (err) {
    // Classification is never admission and must never create a new refusal.
    logger.warn({ err }, 'Failed to classify request rate limit, using default');
    return { limit: DEFAULT_AGENT_LIMIT };
  }
}

function cleanup(): void {
  const cutoff = Date.now() - WINDOW_MS;
  for (const [key, entry] of store) {
    entry.timestamps = entry.timestamps.filter(ts => ts > cutoff);
    if (entry.timestamps.length === 0) store.delete(key);
  }
}

// Housekeeping must not keep short-lived consumers of the service graph alive.
const cleanupInterval = setInterval(cleanup, 60_000);
cleanupInterval.unref();

export async function perAgentRateLimit(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const key = getKey(request);
  const now = Date.now();
  const windowStart = now - WINDOW_MS;

  let entry = store.get(key);
  if (!entry) {
    entry = { timestamps: [], classifications: new Map() };
    store.set(key, entry);
  }

  entry.timestamps = entry.timestamps.filter(ts => ts > windowStart);

  // Reuse only the same local policy context's fresh classification. SSE and
  // other scopes neither consume nor overwrite it. An exhausted fresh agent
  // bucket refuses without another credential lookup.
  const context = classificationContext(request);
  for (const [cachedContext, cached] of entry.classifications) {
    if (now - cached.classifiedAt > WINDOW_MS) entry.classifications.delete(cachedContext);
  }
  const remembered = context === undefined ? undefined : entry.classifications.get(context.key);
  const classification = classify(request, remembered);
  const { limit } = classification;
  if (remembered === undefined && context !== undefined) {
    if (context.evictable) {
      const boundedContexts = [...entry.classifications.entries()]
        .filter(([, cached]) => cached.evictable);
      if (boundedContexts.length >= MAX_CLASSIFICATION_CONTEXTS_PER_BUCKET) {
        const oldestContext = boundedContexts[0]?.[0];
        if (oldestContext !== undefined) entry.classifications.delete(oldestContext);
      }
    }
    entry.classifications.set(context.key, {
      ...classification,
      classifiedAt: now,
      evictable: context.evictable,
    });
  }

  entry.timestamps.push(now);

  const remaining = Math.max(0, limit - entry.timestamps.length);
  reply.header('X-RateLimit-Limit', limit);
  reply.header('X-RateLimit-Remaining', remaining);

  if (entry.timestamps.length > limit) {
    const oldestInWindow = entry.timestamps[0];
    const retryAfterSeconds = Math.ceil((oldestInWindow + WINDOW_MS - now) / 1000);
    reply.header('Retry-After', retryAfterSeconds);
    throw rateLimited();
  }
}
