import type { FastifyRequest } from 'fastify';
import jwt from 'jsonwebtoken';
import { eq } from 'drizzle-orm';
import { serviceUnavailable } from '../errors.js';
import { logger } from '../lib/logger.js';
import { getDb } from '../db/index.js';
import { humanSessionVersions } from '../db/schema/user.js';

let _jwtSecret: string | undefined;
const CLOCK_TOLERANCE_SECONDS = 30;

export function setJwtSecret(secret: string): void {
  _jwtSecret = secret;
}

export function getJwtSecret(): string {
  if (_jwtSecret) return _jwtSecret;
  const env = process.env.JWT_SECRET;
  if (env) return env;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET must be set in production');
  }
  console.warn('WARNING: Using default JWT secret. Set JWT_SECRET for production.');
  return 'dev-secret-change-in-production';
}

export interface HumanSession {
  id: string;
  sessionVersion: number;
}

export interface JwtUser extends HumanSession {
  username: string;
  role: string;
  type: 'human';
}

export function isHumanSessionCurrent({ id, sessionVersion }: HumanSession): boolean {
  try {
    const row = getDb()
      .select({ version: humanSessionVersions.version })
      .from(humanSessionVersions)
      .where(eq(humanSessionVersions.userId, id))
      .get();
    return (row?.version ?? 0) === sessionVersion;
  } catch {
    // A storage outage is not evidence of revocation. Keep database details private.
    logger.warn('Human session version lookup failed');
    throw serviceUnavailable('Session verification temporarily unavailable');
  }
}

export function issueHumanToken(
  user: Pick<JwtUser, 'id' | 'username' | 'role' | 'sessionVersion'>,
  expiresIn: '24h' | '30s',
): string {
  return jwt.sign(
    { sub: user.id, username: user.username, role: user.role, sessionVersion: user.sessionVersion },
    getJwtSecret(),
    { expiresIn, issuer: 'orcy' },
  );
}

export interface ExtractJwtOptions {
  allowBearer?: boolean;
  allowQueryToken?: boolean;
  maxQueryTokenAgeSeconds?: number;
}

export function extractAndVerifyJwt(
  request: FastifyRequest,
  options?: ExtractJwtOptions,
): { user?: JwtUser; expiresAt?: number; error?: { message: string; code?: string } } {
  const {
    allowBearer = true,
    allowQueryToken = false,
    maxQueryTokenAgeSeconds,
  } = options ?? {};

  let token: string | undefined;

  if (allowBearer) {
    const auth = request.headers['authorization'];
    if (auth?.startsWith('Bearer ')) token = auth.slice(7);
  }

  if (!token && allowQueryToken) {
    token = (request.query as Record<string, string>)['token'];
  }

  if (!token) return { error: { message: 'Missing authentication token' } };

  let payload: string | jwt.JwtPayload;
  try {
    payload = jwt.verify(token, getJwtSecret(), {
      issuer: 'orcy',
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    });
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      return { error: { message: 'Token expired', code: 'TOKEN_EXPIRED' } };
    }
    return { error: { message: 'Invalid token' } };
  }

  if (typeof payload === 'string' || typeof payload.sub !== 'string') {
    return { error: { message: 'Invalid token' } };
  }
  if (maxQueryTokenAgeSeconds && typeof payload.iat === 'number') {
    if (Date.now() / 1000 - payload.iat > maxQueryTokenAgeSeconds) {
      return { error: { message: 'Query token expired', code: 'TOKEN_EXPIRED' } };
    }
  }

  // A token issued before the upgrade belongs to the first version only.
  const sessionVersion: unknown = payload.sessionVersion === undefined ? 0 : payload.sessionVersion;
  if (typeof sessionVersion !== 'number' || !Number.isSafeInteger(sessionVersion) || sessionVersion < 0) {
    return { error: { message: 'Invalid token' } };
  }
  if (!isHumanSessionCurrent({ id: payload.sub, sessionVersion })) {
    return { error: { message: 'Session expired. Sign in again.', code: 'TOKEN_EXPIRED' } };
  }
  return {
    expiresAt: payload.exp === undefined ? undefined : (payload.exp + CLOCK_TOLERANCE_SECONDS) * 1000,
    user: {
      id: payload.sub,
      username: payload.username as string,
      role: payload.role as string,
      sessionVersion,
      type: 'human',
    },
  };
}
