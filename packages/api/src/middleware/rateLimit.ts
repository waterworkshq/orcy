import { createHash } from 'node:crypto';
import ipaddr from 'ipaddr.js';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { getDb } from '../db/index.js';
import { agents } from '../db/schema/index.js';
import { eq } from 'drizzle-orm';
import { logger } from '../lib/logger.js';
import { MAX_AGENT_RATE_LIMIT } from '../models/schemas.js';
import { AppError, rateLimited } from '../errors.js';
import { lookupManualInviteByToken, previewInvite } from '../services/remoteInviteService.js';
import * as agentService from '../services/agentService.js';
import { getDaemonByTokenHash } from '../repositories/daemon.js';
import { hashDaemonToken } from '../lib/daemonToken.js';
import { extractAndVerifyJwt, isHumanSessionCurrent, type HumanSession } from './jwt-verification.js';
import { resolveEffectiveAuthPolicy } from '../authPolicy.js';

interface RateLimitEntry {
  timestamps: number[];
}

interface RateClassification {
  key: string;
  limit: number;
}

interface VerifiedBearer {
  session: HumanSession;
  classifiedAt: number;
  expiresAt?: number;
}

const DEFAULT_AGENT_LIMIT = 60;
const DEFAULT_HUMAN_LIMIT = 500;
const WINDOW_MS = 60_000;
const MAX_CACHED_BEARERS = 1024;

const store = new Map<string, RateLimitEntry>();
const verifiedBearers = new Map<string, VerifiedBearer>();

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

function getBearerKey(request: FastifyRequest, now: number): string | undefined {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith('Bearer ') || authorization.length === 7) return undefined;

  const key = `human:${createHash('sha256').update(authorization.slice(7)).digest('hex')}`;
  const cached = verifiedBearers.get(key);
  if (cached && now >= cached.classifiedAt && now - cached.classifiedAt < WINDOW_MS &&
      (cached.expiresAt === undefined || now < cached.expiresAt)) {
    // A cached signature result still requires the live account version. An
    // unavailable version lookup is handled by the guard after accounting.
    if (isHumanSessionCurrent(cached.session)) return key;
    verifiedBearers.delete(key);
    return undefined;
  }

  const { user, expiresAt } = extractAndVerifyJwt(request, { allowBearer: true });
  if (!user) return undefined;
  // Evict only signature results. Quota history must survive re-verification.
  verifiedBearers.delete(key);
  if (verifiedBearers.size >= MAX_CACHED_BEARERS) {
    const oldest = verifiedBearers.keys().next().value;
    if (oldest !== undefined) verifiedBearers.delete(oldest);
  }
  verifiedBearers.set(key, {
    session: { id: user.id, sessionVersion: user.sessionVersion },
    classifiedAt: now,
    expiresAt,
  });
  return key;
}

function addressKey(ip: string): string {
  if (!ipaddr.IPv6.isValid(ip)) return ip;
  const address = ipaddr.IPv6.parse(ip);
  if (address.isIPv4MappedAddress()) return address.toIPv4Address().toString();
  return address.parts.slice(0, 4).map(part => part.toString(16)).join(':') + '::/64';
}

function hasPresentedCredential(request: FastifyRequest): boolean {
  const headers = request.headers;
  return headers.authorization !== undefined ||
    headers['x-agent-api-key'] !== undefined ||
    headers['x-daemon-token'] !== undefined ||
    headers['x-registration-token'] !== undefined ||
    headers['x-orcy-remote-key'] !== undefined ||
    headers['x-orcy-invite-token'] !== undefined ||
    (resolveEffectiveAuthPolicy(request.routeOptions?.config) === 'realtime' &&
      (request.query as { token?: unknown } | undefined)?.token !== undefined);
}

function classify(request: FastifyRequest, now: number): RateClassification | undefined {
  try {
    if (request.agent) {
      return { key: `agent:${request.agent.id}`, limit: getAgentRateLimit(request.agent.id) };
    }

    // Read-only classification follows the guard's credential precedence and
    // leaves admission, request decoration, and authorization to that guard.
    const policy = resolveEffectiveAuthPolicy(request.routeOptions?.config);
    const url = request.routeOptions?.url ?? '';
    const local = url === '/api' || url.startsWith('/api/');
    const sse = url.startsWith('/sse/');
    const realtime = sse && policy === 'realtime' &&
      !request.headers['x-orcy-remote-key'];
    if (!local && !realtime && !(sse && policy === 'human')) return undefined;

    const apiKey = request.headers['x-agent-api-key'];
    if ((policy === 'agent' || policy === 'local_actor' || realtime) && apiKey) {
      if (typeof apiKey !== 'string') return undefined;
      const agent = agentService.getAgentByApiKey(apiKey);
      if (!agent) return undefined;
      return { key: `agent:${agent.id}`, limit: agent.rateLimitPerMinute ?? DEFAULT_AGENT_LIMIT };
    }

    if (policy === 'human' || policy === 'local_actor' || realtime) {
      const key = getBearerKey(request, now);
      if (key) return { key, limit: DEFAULT_HUMAN_LIMIT };
    }

    if (policy === 'manual_invite') {
      const token = request.headers['x-orcy-invite-token'];
      if (typeof token !== 'string' || !token) return undefined;
      try {
        const invite = lookupManualInviteByToken(token);
        previewInvite(invite); // Read-only status and expiry check, without consuming the invite.
        return { key: `invite:${invite.id}`, limit: DEFAULT_AGENT_LIMIT };
      } catch (err) {
        if (err instanceof AppError && err.statusCode === 400) return undefined;
        throw err;
      }
    }

    if (policy === 'daemon') {
      const token = request.headers['x-daemon-token'];
      if (typeof token !== 'string' || !token) return undefined;
      const daemon = getDaemonByTokenHash(hashDaemonToken(token));
      if (daemon) return { key: `daemon:${daemon.id}`, limit: DEFAULT_AGENT_LIMIT };
    }
  } catch (err) {
    // Classification errors leave the existing refusal to the route guard.
    logger.warn({ err }, 'Failed to classify request rate limit, using default');
  }
  return undefined;
}

function cleanup(): void {
  const now = Date.now();
  const cutoff = now - WINDOW_MS;
  for (const [key, entry] of store) {
    entry.timestamps = entry.timestamps.filter(ts => ts > cutoff);
    if (entry.timestamps.length === 0) store.delete(key);
  }
  for (const [key, cached] of verifiedBearers) {
    if (cached.classifiedAt <= cutoff || (cached.expiresAt !== undefined && cached.expiresAt <= now)) {
      verifiedBearers.delete(key);
    }
  }
}

// Housekeeping must not keep short-lived consumers of the service graph alive.
const cleanupInterval = setInterval(cleanup, 60_000);
cleanupInterval.unref();

export async function perAgentRateLimit(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const now = Date.now();
  const classification = classify(request, now);
  // Only verified identities have an independent realtime budget. Invalid
  // credentials still share the address window across all route families.
  const realtime = classification && request.routeOptions?.url?.startsWith('/sse/');
  const key = classification
    ? (realtime ? `sse:${classification.key}` : classification.key)
    : `${hasPresentedCredential(request) ? 'unusable' : 'ip'}:${addressKey(request.ip)}`;
  const limit = realtime ? DEFAULT_AGENT_LIMIT : (classification?.limit ?? DEFAULT_AGENT_LIMIT);
  const windowStart = now - WINDOW_MS;

  let entry = store.get(key);
  if (!entry) {
    entry = { timestamps: [] };
    store.set(key, entry);
  }

  entry.timestamps = entry.timestamps.filter(ts => ts > windowStart);
  entry.timestamps.push(now);
  const exceeded = entry.timestamps.length > limit;
  // Agent overrides can rise mid-window. Trimming to a lower current
  // limit would refund those attempts. Other counters have fixed ceilings.
  const capacity = key.startsWith('agent:') ? Math.max(MAX_AGENT_RATE_LIMIT, limit) : limit;
  if (entry.timestamps.length > capacity) entry.timestamps.shift();

  const remaining = Math.max(0, limit - entry.timestamps.length);
  reply.header('X-RateLimit-Limit', limit);
  reply.header('X-RateLimit-Remaining', remaining);

  if (exceeded) {
    const oldestInWindow = entry.timestamps[entry.timestamps.length - limit];
    const retryAfterSeconds = Math.ceil((oldestInWindow + WINDOW_MS - now) / 1000);
    reply.header('Retry-After', retryAfterSeconds);
    throw rateLimited();
  }
}
