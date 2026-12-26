/**
 * Self-tests for the canonical route-test helpers: `helpers/httpAuth.ts`
 * (token and header builders) and `helpers/routeTestHarness.ts` (route-app
 * lifecycle). Every app is opened through `startRouteTestApp` and closed in
 * `finally`, and this file puts back any env it set itself.
 */
import { describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { sql } from "drizzle-orm";
import { getDb, isDatabaseInitialized } from "../db/index.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import * as teamMemberRepo from "../repositories/teamMember.js";
import { agentHeaders, bearer, humanHeaders, humanJwt } from "./helpers/httpAuth.js";
import { startRouteTestApp } from "./helpers/routeTestHarness.js";

/** Claims of a token, signature unchecked (the helper only signs object payloads). */
function claims(token: string): jwt.JwtPayload {
  const decoded = jwt.decode(token, { json: true });
  if (!decoded) throw new Error("token did not decode to a claims object");
  return decoded;
}

/** Claims of a token after a real signature and issuer check. */
function verifiedClaims(token: string): jwt.JwtPayload {
  const verified = jwt.verify(token, getJwtSecret(), { issuer: "orcy" });
  if (typeof verified === "string") throw new Error("verified token did not carry a claims object");
  return verified;
}

/** Live `PRAGMA foreign_keys` on the test connection, read by position: the row's key name is not a contract. */
function foreignKeys(): number {
  const [row] = getDb().all<{ [column: string]: unknown }>(sql.raw("PRAGMA foreign_keys"));
  return Number(Object.values(row)[0]);
}

/** The legacy-suite license: an FK child row whose parents do not exist. */
function danglingMember(): void {
  teamMemberRepo.addMember({ teamId: "no-such-team", userId: "no-such-user" });
}

describe("httpAuth helpers", () => {
  it("mints a fresh jti per call and keeps an explicit jti", () => {
    const first = humanJwt({ sub: "u1" });
    const second = humanJwt({ sub: "u1" });
    expect(claims(first).jti).not.toBe(claims(second).jti);
    expect(first).not.toBe(second);
    expect(claims(first)).toMatchObject({ iss: "orcy", sub: "u1", username: "u1", role: "editor" });
    expect(typeof claims(first).exp).toBe("number");
    expect(claims(first)).not.toHaveProperty("sessionVersion");
    expect(claims(humanJwt({ sub: "u1", jti: "fixed-1" })).jti).toBe("fixed-1");
  });

  it("builds headers whose token verifies with the named claims", () => {
    const { authorization } = humanHeaders({
      sub: "u1", username: "custom-name", role: "admin", sessionVersion: 3, expiresIn: null,
    });
    expect(authorization).toMatch(/^Bearer \S+$/);
    const verified = verifiedClaims(authorization.slice("Bearer ".length));
    expect(verified).toMatchObject({ sub: "u1", username: "custom-name", role: "admin", sessionVersion: 3 });
    expect("exp" in verified).toBe(false);
    // Named options beat the `claims` bag; unnamed bag claims pass through.
    expect(claims(humanJwt({ sub: "u1", claims: { sub: "bag", feature: "x" } }))).toMatchObject({
      sub: "u1", feature: "x",
    });
    expect(claims(humanJwt({ claims: { sub: "bag", role: "admin" } }))).toMatchObject({
      sub: "test-user", role: "editor",
    });
    // `sessionVersion` comes from the named option only: a bag value is dropped, never passed through.
    expect("sessionVersion" in claims(humanJwt({ claims: { sessionVersion: 3 } }))).toBe(false);
    expect(claims(humanJwt({ sessionVersion: 3, claims: { sessionVersion: 9 } })).sessionVersion).toBe(3);
    expect(bearer("raw")).toEqual({ authorization: "Bearer raw" });
    expect(agentHeaders("key")).toEqual({ "x-agent-api-key": "key" });
  });
});

// Budget: 5 returned handles (3 in the first case, 2 in the second) plus 2 open attempts
// that return no handle (a rejected concurrent open and a failed boot).
describe("routeTestHarness lifecycle", () => {
  it("pins foreign_keys on every open and restores env and DB on an idempotent close", async () => {
    // Both prior states of the same restore: set before the open, and absent.
    const setKey = "SLACK_SIGNING_SECRET";
    const absentKey = "ORCY_ROUTE_TEST_ABSENT";
    const prior = { [setKey]: process.env[setKey], [absentKey]: process.env[absentKey] };
    process.env[setKey] = "was-set";
    delete process.env[absentKey];
    try {
      // `initTestDb` leaves the pragma OFF after a cold first build and ON after a
      // `_snapshot` restore; the pin makes every open agree with its option.
      const first = await startRouteTestApp({
        env: { [setKey]: "h1-secret", [absentKey]: "now-set" }, foreignKeys: true,
      });
      try {
        expect(process.env[setKey]).toBe("h1-secret");
        expect(process.env[absentKey]).toBe("now-set");
        const health = await first.app.inject({ method: "GET", url: "/health" });
        expect(health.statusCode).toBe(200);
        expect(health.json()).toMatchObject({ status: "ok" });
        expect(foreignKeys()).toBe(1);
        expect(danglingMember).toThrow(/FOREIGN KEY constraint failed/);
      } finally {
        await first.close();
      }
      await first.close();
      expect(first.app.state).toBe("closed");
      expect(process.env[setKey]).toBe("was-set");
      expect(process.env[absentKey]).toBeUndefined();
      expect(isDatabaseInitialized()).toBe(false);

      const off = await startRouteTestApp({ foreignKeys: false });
      try {
        expect(foreignKeys()).toBe(0);
        expect(danglingMember).not.toThrow();
      } finally {
        await off.close();
      }
      const on = await startRouteTestApp();
      try {
        expect(foreignKeys()).toBe(1);
        expect(danglingMember).toThrow(/FOREIGN KEY constraint failed/);
      } finally {
        await on.close();
      }
    } finally {
      for (const [key, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("rejects a second open without disturbing the live handle, and accepts the next one after a release", async () => {
    const key = "SLACK_SIGNING_SECRET";
    const prior = process.env[key];
    // A boot that fails partway releases the DB and env, then reports its own error.
    await expect(startRouteTestApp({
      env: { [key]: "doomed" },
      appOptions: { onHookInstalled: () => { throw new Error("boot-boom"); } },
    })).rejects.toThrow("boot-boom");
    expect(process.env[key]).toBe(prior);
    expect(isDatabaseInitialized()).toBe(false);

    const first = await startRouteTestApp({ env: { [key]: "live-secret" } });
    let released: Promise<void> | undefined;
    try {
      await expect(startRouteTestApp({ env: { [key]: "intruder" } })).rejects.toThrow(/still open/);
      expect(process.env[key]).toBe("live-secret");
      expect(isDatabaseInitialized()).toBe(true);
      // The minted header clears the real human-auth guard; without it the same route refuses.
      const me = await first.request("GET", "/api/v1/auth/me", humanHeaders({ sub: "u1", username: "name-1" }));
      expect(me.statusCode).toBe(200);
      expect(me.json()).toMatchObject({ user: { id: "u1", username: "name-1" } });
      expect((await first.request("GET", "/api/v1/auth/me")).statusCode).toBe(401);
      const health = await first.app.inject({ method: "GET", url: "/health" });
      expect(health.statusCode).toBe(200);
      // A second close while the first is still in flight awaits that release: right
      // after it env and DB are given back, and the next open is accepted.
      released = first.close();
      await first.close();
      expect(process.env[key]).toBe(prior);
      expect(isDatabaseInitialized()).toBe(false);
      const next = await startRouteTestApp({ catalog: [], foreignKeys: true });
      try {
        expect((await next.request("GET", "/health")).statusCode).toBe(200);
      } finally {
        await next.close();
      }
      await released;
    } finally {
      await (released ?? first.close());
    }
  });
});
