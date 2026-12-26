/**
 * Mints human JWTs and auth headers for API route tests.
 *
 * Rate-limit contract (`middleware/rateLimit.ts`): a verified Bearer JWT on a
 * non-`/sse/` route is bucketed as `human:<sha256(raw token)>` at 500 requests
 * per 60 s; `/sse/` routes use the `sse:` bucket at 60 per 60 s; missing or
 * unverifiable credentials fall back to `ip:` / `unusable:<ip>` at 60 per 60 s.
 *
 * The default `jti` is a fresh UUID on every call, so each minted token gets
 * its own `human:` bucket. Identical hardcoded token strings shared across
 * tests in one process share a single bucket, and a burst can answer 429.
 * Bucket tests that need one shared bucket pass an explicit `jti`.
 */
import { randomUUID } from "node:crypto";
import jwt, { type SignOptions } from "jsonwebtoken";
import { getJwtSecret } from "../../middleware/jwt-verification.js";

interface HumanJwtOptions {
  /** Subject (user id). Default `"test-user"`. */
  sub?: string;
  /** Default: `sub`. */
  username?: string;
  /** Default `"editor"`. */
  role?: string;
  /** Only emitted when passed as a named option (a claims-bag `sessionVersion` is ignored); the server reads a missing claim as version 0. */
  sessionVersion?: number;
  /** Default `"1h"`; `null` mints a token with no `exp` claim. */
  expiresIn?: SignOptions["expiresIn"] | null;
  /** Extra claims. `sub`, `username`, `role`, `sessionVersion` and `jti` from here never win: pass those as named options. */
  claims?: Record<string, unknown>;
  /** Default: a fresh UUID per call. */
  jti?: string;
}

/** Signs a human JWT the API's bearer guard accepts: issuer `orcy`, named options beating the `claims` bag. */
export function humanJwt(options: HumanJwtOptions = {}): string {
  const signOptions: SignOptions = { issuer: "orcy" };
  if (options.expiresIn !== null) signOptions.expiresIn = options.expiresIn ?? "1h";
  return jwt.sign(
    {
      ...Object.fromEntries(Object.entries(options.claims ?? {}).filter(([key]) => key !== "sessionVersion")),
      sub: options.sub ?? "test-user",
      username: options.username ?? options.sub ?? "test-user",
      role: options.role ?? "editor",
      ...(options.sessionVersion === undefined ? {} : { sessionVersion: options.sessionVersion }),
      jti: options.jti ?? randomUUID(),
    },
    getJwtSecret(),
    signOptions,
  );
}

/** `authorization` header for a raw token: `{ authorization: "Bearer <token>" }`. */
export function bearer(token: string): { authorization: string } {
  return { authorization: "Bearer " + token };
}

/** `authorization` header carrying a freshly minted `humanJwt(options)`. */
export function humanHeaders(options?: HumanJwtOptions): { authorization: string } {
  return bearer(humanJwt(options));
}

/** Agent credential header: `{ "x-agent-api-key": <key> }`. */
export function agentHeaders(apiKey: string): { "x-agent-api-key": string } {
  return { "x-agent-api-key": apiKey };
}
