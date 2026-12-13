import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { closeDb, getDb, initDb } from "../db/index.js";
import { users } from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import * as agentRepo from "../repositories/agent.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as orgRepo from "../repositories/organization.js";
import * as teamRepo from "../repositories/team.js";
import * as agentService from "../services/agentService.js";

const PREFIXES = ["/api/v1", "/api"] as const;
const ENV_KEYS = ["SLACK_SIGNING_SECRET", "DISCORD_PUBLIC_KEY", "ORCY_REGISTRATION_TOKEN", "HOST"] as const;
const priorEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

let app: HttpRuntimeHandle;
let dir: string;

function humanToken(role: "admin" | "editor" | "viewer" = "editor"): string {
  const id = randomUUID();
  getDb().insert(users).values({ id, username: id, passwordHash: "synthetic", role }).run();
  return jwt.sign({ sub: id, username: id, role }, getJwtSecret(), {
    issuer: "orcy",
    expiresIn: "1h",
  });
}

function agentFixture(rateLimitPerMinute?: number) {
  const created = agentRepo.createAgent({
    name: `rate-limit-${randomUUID()}`,
    type: "claude-code",
    domain: "fullstack",
  });
  if (rateLimitPerMinute !== undefined) {
    agentRepo.updateAgent(created.agent.id, { rateLimitPerMinute });
  }
  return { id: created.agent.id, apiKey: created.plainApiKey };
}

function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

function agentKey(apiKey: string) {
  return { "x-agent-api-key": apiKey };
}

function listAgents(prefix: (typeof PREFIXES)[number], headers: Record<string, string>, remoteAddress?: string) {
  return app.inject({ method: "GET", url: `${prefix}/agents`, headers, ...(remoteAddress ? { remoteAddress } : {}) });
}

function expectHeaders(response: Awaited<ReturnType<typeof listAgents>>, limit: number, remaining?: number) {
  expect(response.headers["x-ratelimit-limit"]).toBe(String(limit));
  if (remaining !== undefined) expect(response.headers["x-ratelimit-remaining"]).toBe(String(remaining));
}

beforeEach(async () => {
  process.env.SLACK_SIGNING_SECRET = "rate-limit-synthetic-slack";
  process.env.DISCORD_PUBLIC_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.ORCY_REGISTRATION_TOKEN = "rate-limit-synthetic-registration";
  delete process.env.HOST;
  dir = mkdtempSync(join(tmpdir(), "orcy-authenticated-rate-limit-"));
  await initDb(join(dir, "http.sqlite"));
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([{
    pluginId: "rate-limit-fixture",
    routeId: "status",
    method: "GET",
    path: "/status",
    handler: () => ({ status: 200, body: { ok: true } }),
  }]);
  await app.finalize();
}, 120_000);

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  try {
    await app?.close();
  } finally {
    closeDb();
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      const value = priorEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

describe("authenticated local API rate limits", () => {
  it.each(PREFIXES)("gives a valid human session the human tier on %s", async (prefix) => {
    const response = await listAgents(prefix, bearer(humanToken()));
    expect(response.statusCode).toBe(200);
    expectHeaders(response, 500, 499);
  });

  it.each(PREFIXES)("gives an agent its configured tier on %s", async (prefix) => {
    const agent = agentFixture(7);
    const response = await listAgents(prefix, agentKey(agent.apiKey));
    expect(response.statusCode).toBe(200);
    expectHeaders(response, 7, 6);
  });

  it.each(PREFIXES)("gives an agent without an override the default agent tier on %s", async (prefix) => {
    const agent = agentFixture();
    const response = await listAgents(prefix, agentKey(agent.apiKey));
    expect(response.statusCode).toBe(200);
    expectHeaders(response, 60, 59);
  });

  it("still refuses and limits requests without credentials on both prefixes", async () => {
    for (const [index, prefix] of PREFIXES.entries()) {
      const remoteAddress = `10.23.1.${index + 1}`;
      const first = await listAgents(prefix, {}, remoteAddress);
      expect(first.statusCode).toBe(401);
      expectHeaders(first, 60, 59);

      let flooded = first;
      for (let request = 2; request <= 61; request += 1) {
        flooded = await listAgents(prefix, {}, remoteAddress);
      }
      expect(flooded.statusCode).toBe(429);
      expectHeaders(flooded, 60, 0);
      expect(Number(flooded.headers["retry-after"])).toBeGreaterThan(0);
    }
  });

  it("still refuses and limits invalid credentials on both prefixes", async () => {
    for (const prefix of PREFIXES) {
      const headers = agentKey(`invalid-${randomUUID()}`);
      const first = await listAgents(prefix, headers);
      expect(first.statusCode).toBe(401);
      expect(first.json()).toMatchObject({ code: "INVALID_API_KEY" });
      expectHeaders(first, 60, 59);

      let flooded = first;
      for (let request = 2; request <= 61; request += 1) {
        flooded = await listAgents(prefix, headers);
      }
      expect(flooded.statusCode).toBe(429);
      expectHeaders(flooded, 60, 0);
      expect(Number(flooded.headers["retry-after"])).toBeGreaterThan(0);
    }
  });

  it.each(PREFIXES)("preserves Habitat authorization for a human outsider on %s", async (prefix) => {
    const organization = orgRepo.createOrganization({ name: "Rate limit org", slug: randomUUID() });
    const team = teamRepo.createTeam({ organizationId: organization.id, name: "Rate limit team", slug: randomUUID() });
    const habitat = habitatRepo.createHabitat({ name: `private-${randomUUID()}`, teamId: team.id });
    const response = await app.inject({
      method: "GET",
      url: `${prefix}/habitats/${habitat.id}`,
      headers: bearer(humanToken("viewer")),
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: "BOARD_ACCESS_DENIED" });
    expect(response.headers["x-ratelimit-limit"]).toBe("500");
    expect(response.headers["x-ratelimit-remaining"]).toBe("499");
  });

  it.each(PREFIXES)("returns tier headers and Retry-After on a 429 on %s", async (prefix) => {
    const agent = agentFixture(2);
    expect((await listAgents(prefix, agentKey(agent.apiKey))).statusCode).toBe(200);
    const second = await listAgents(prefix, agentKey(agent.apiKey));
    expect(second.statusCode).toBe(200);
    expectHeaders(second, 2, 0);

    const third = await listAgents(prefix, agentKey(agent.apiKey));
    expect(third.statusCode).toBe(429);
    expectHeaders(third, 2, 0);
    expect(Number(third.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("counts credentials independently on the same connection", async () => {
    const limited = agentFixture(1);
    const other = agentFixture();
    const prefix = "/api/v1";

    expect((await listAgents(prefix, agentKey(limited.apiKey))).statusCode).toBe(200);
    const otherResponse = await listAgents(prefix, agentKey(other.apiKey));
    expect(otherResponse.statusCode).toBe(200);
    expectHeaders(otherResponse, 60, 59);
    expect((await listAgents(prefix, agentKey(limited.apiKey))).statusCode).toBe(429);
  });

  it.each(PREFIXES)("refuses a flooded caller before the handler on %s", async (prefix) => {
    const agent = agentFixture(1);
    const url = `${prefix}/agents/${agent.id}/heartbeat`;
    const injectHeartbeat = () => app.inject({
      method: "POST",
      url,
      headers: { ...agentKey(agent.apiKey), "content-type": "application/json" },
      payload: "{}",
    });

    expect((await injectHeartbeat()).statusCode).toBe(200);
    const heartbeat = vi.spyOn(agentService, "heartbeat");
    const lookup = vi.spyOn(agentService, "getAgentByApiKey");
    const flooded = await injectHeartbeat();
    expect(flooded.statusCode).toBe(429);
    expect(lookup).not.toHaveBeenCalled();
    expect(heartbeat).not.toHaveBeenCalled();
  });

  it.each(PREFIXES)("gives malformed Authorization the fallback tier and the guard's refusal on %s", async (prefix) => {
    const response = await listAgents(prefix, { authorization: `NotBearer ${randomUUID()}` });
    expect(response.statusCode).toBe(401);
    expectHeaders(response, 60, 59);
  });

  it.each(PREFIXES)("keeps a credential outside the route policy on the fallback tier on %s", async (prefix) => {
    const agent = agentFixture();
    const response = await app.inject({
      method: "POST",
      url: `${prefix}/agents/${agent.id}/heartbeat`,
      headers: { ...bearer(humanToken()), "content-type": "application/json" },
      payload: "{}",
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: "UNAUTHORIZED" });
    expect(response.headers["x-ratelimit-limit"]).toBe("60");
    expect(response.headers["x-ratelimit-remaining"]).toBe("59");
  });

  it("falls back without throwing when credential classification fails", async () => {
    const agent = agentFixture(7);
    vi.spyOn(agentService, "getAgentByApiKey").mockImplementation(() => {
      throw new Error("synthetic classification database failure");
    });
    const response = await listAgents("/api/v1", agentKey(agent.apiKey));
    // The same lookup failure reaches the real guard, preserving its 500;
    // classification itself contributes only the default-tier headers.
    expect(response.statusCode).toBe(500);
    expectHeaders(response, 60, 59);
  });

  it("bounds classification to one extra indexed read for each kind of credential", async () => {
    const agent = agentFixture(7);
    const human = humanToken();
    const sqlite = (getDb() as unknown as { $client: import("better-sqlite3").Database }).$client;
    const prepare = vi.spyOn(sqlite, "prepare");

    const read = async (headers: Record<string, string>) => {
      prepare.mockClear();
      const response = await listAgents("/api/v1", headers);
      expect(response.statusCode).toBe(200);
      return prepare.mock.calls.map(([sql]) => sql);
    };
    const agentReads = (reads: string[]) => reads.filter((sql) => sql.includes('from "agents"'));
    const versionReads = (reads: string[]) => reads.filter((sql) => sql.includes('from "human_session_versions"'));

    // First agent request: one key lookup in classification, the same guard
    // lookup, then the route's list read.
    const firstAgentReads = agentReads(await read(agentKey(agent.apiKey)));
    expect(firstAgentReads).toHaveLength(3);
    expect(firstAgentReads.slice(0, 2).every((sql) => sql.includes('"api_key"'))).toBe(true);

    // Following request: the fresh bucket classification is reused, leaving
    // only the unchanged guard lookup and route read.
    const followingAgentReads = agentReads(await read(agentKey(agent.apiKey)));
    expect(followingAgentReads).toHaveLength(2);
    expect(followingAgentReads[0]).toContain('"api_key"');
    expect(followingAgentReads[1]).not.toContain('"api_key"');

    // Each human request checks the indexed version once in classification
    // and once in the guard, even when the bucket classification is warm.
    for (const reads of [await read(bearer(human)), await read(bearer(human))]) {
      expect(versionReads(reads)).toHaveLength(2);
      expect(versionReads(reads).every((sql) => sql.includes('"user_id" = ?'))).toBe(true);
      expect(agentReads(reads)).toHaveLength(1);
      expect(agentReads(reads)[0]).not.toContain('"api_key"');
    }
  });

  it.each(PREFIXES)("uses the route policy for dual-credential requests on %s", async (prefix) => {
    const agent = agentFixture(7);
    const human = humanToken("admin");

    const humanOnly = await app.inject({
      method: "PATCH",
      url: `${prefix}/agents/${agent.id}`,
      headers: {
        ...bearer(human),
        ...agentKey(agent.apiKey),
        "content-type": "application/json",
      },
      payload: "{}",
    });
    expect(humanOnly.statusCode).toBe(200);
    expect(humanOnly.headers["x-ratelimit-limit"]).toBe("500");

    // The local-actor/agent guard gives the key precedence; do not globally
    // prefer Bearer and strand an admitted agent on the human tier.
    const agentOnly = await app.inject({
      method: "POST",
      url: `${prefix}/agents/${agent.id}/heartbeat`,
      headers: {
        ...bearer(human),
        ...agentKey(agent.apiKey),
        "content-type": "application/json",
      },
      payload: "{}",
    });
    expect(agentOnly.statusCode).toBe(200);
    expect(agentOnly.headers["x-ratelimit-limit"]).toBe("7");

    // The raw bucket key is still the stray agent key on the human-only
    // route. A different invalid Bearer must not inherit its cached human tier.
    const invalidHuman = await app.inject({
      method: "PATCH",
      url: `${prefix}/agents/${agent.id}`,
      headers: {
        ...bearer(`invalid-${randomUUID()}`),
        ...agentKey(agent.apiKey),
        "content-type": "application/json",
      },
      payload: "{}",
    });
    expect(invalidHuman.statusCode).toBe(401);
    expect(invalidHuman.headers["x-ratelimit-limit"]).toBe("60");

    // Alternating contexts must not evict one another. On returning to the
    // agent route, only the guard performs its key lookup; no reclassification.
    const lookup = vi.spyOn(agentService, "getAgentByApiKey");
    const repeatedAgent = await app.inject({
      method: "POST",
      url: `${prefix}/agents/${agent.id}/heartbeat`,
      headers: {
        ...bearer(human),
        ...agentKey(agent.apiKey),
        "content-type": "application/json",
      },
      payload: "{}",
    });
    expect(repeatedAgent.statusCode).toBe(200);
    expect(repeatedAgent.headers["x-ratelimit-limit"]).toBe("7");
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("does not classify credentials on a non-admission registration route", async () => {
    const agent = agentFixture(7);
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: {
        ...agentKey(agent.apiKey),
        "x-registration-token": process.env.ORCY_REGISTRATION_TOKEN!,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ name: `registered-${randomUUID()}`, type: "claude-code", domain: "fullstack" }),
    });
    expect(response.statusCode).toBe(201);
    expectHeaders(response, 60, 59);
  });

  it("keeps SSE at the fallback tier while plugin routes use role tiers", async () => {
    const human = humanToken();
    const realtime = await app.inject({
      method: "GET",
      url: `/sse/habitats/${randomUUID()}/stream`,
      headers: bearer(human),
    });
    expect(realtime.statusCode).toBe(404);
    expect(realtime.headers["x-ratelimit-limit"]).toBe("60");

    const pluginHuman = await app.inject({
      method: "GET",
      url: "/api/v1/plugins/rate-limit-fixture/status",
      headers: bearer(human),
    });
    expect(pluginHuman.statusCode).toBe(200);
    expect(pluginHuman.headers["x-ratelimit-limit"]).toBe("500");

    const agent = agentFixture(7);
    const pluginAgent = await app.inject({
      method: "GET",
      url: "/api/plugins/rate-limit-fixture/status",
      headers: agentKey(agent.apiKey),
    });
    expect(pluginAgent.statusCode).toBe(200);
    expect(pluginAgent.headers["x-ratelimit-limit"]).toBe("7");
    expect(pluginAgent.headers.deprecation).toBe("true");
  });

  it("classifies alternating agent policies once per context per minute", async () => {
    const agent = agentFixture(7);
    const heartbeat = () => app.inject({
      method: "POST",
      url: `/api/v1/agents/${agent.id}/heartbeat`,
      headers: { ...agentKey(agent.apiKey), "content-type": "application/json" },
      payload: "{}",
    });
    const list = () => listAgents("/api/v1", agentKey(agent.apiKey));
    const lookup = vi.spyOn(agentService, "getAgentByApiKey");

    expect((await heartbeat()).statusCode).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect((await list()).statusCode).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(4);
    expect((await heartbeat()).statusCode).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(5);
    expect((await list()).statusCode).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(6);

    const classifiedAt = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(classifiedAt + 60_001);
    expect((await heartbeat()).statusCode).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(8);
    expect((await list()).statusCode).toBe(200);
    expect(lookup).toHaveBeenCalledTimes(10);
  });

  it("refuses an exhausted bucket alternating policies without classification lookups", async () => {
    const agent = agentFixture(2);
    const heartbeat = () => app.inject({
      method: "POST",
      url: `/api/v1/agents/${agent.id}/heartbeat`,
      headers: { ...agentKey(agent.apiKey), "content-type": "application/json" },
      payload: "{}",
    });
    expect((await heartbeat()).statusCode).toBe(200);
    expect((await listAgents("/api/v1", agentKey(agent.apiKey))).statusCode).toBe(200);

    const lookup = vi.spyOn(agentService, "getAgentByApiKey");
    expect((await heartbeat()).statusCode).toBe(429);
    expect((await listAgents("/api/v1", agentKey(agent.apiKey))).statusCode).toBe(429);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("bounds remembered contexts when a fixed agent key carries rotating Bearer values", async () => {
    const agent = agentFixture(1);
    const contextSizes: number[] = [];
    const originalSet = Map.prototype.set;
    vi.spyOn(Map.prototype, "set").mockImplementation(function (
      this: Map<unknown, unknown>,
      key: unknown,
      value: unknown,
    ) {
      const result = originalSet.call(this, key, value);
      if (value !== null && typeof value === "object" && "classifiedAt" in value) {
        contextSizes.push(this.size);
      }
      return result;
    });

    let latestBearer = "";
    for (let request = 0; request < 12; request += 1) {
      latestBearer = humanToken("admin");
      const response = await app.inject({
        method: "PATCH",
        url: `/api/v1/agents/${agent.id}`,
        headers: {
          ...bearer(latestBearer),
          ...agentKey(agent.apiKey),
          "content-type": "application/json",
        },
        payload: "{}",
      });
      expect(response.statusCode).toBe(200);
    }
    expect(contextSizes.length).toBeGreaterThan(0);
    expect(Math.max(...contextSizes)).toBeLessThanOrEqual(8);

    // The newest context survives capacity eviction: its repeat performs only
    // the real guard's JWT verification, not a second classifier verification.
    const verify = vi.spyOn(jwt, "verify");
    const repeated = await app.inject({
      method: "PATCH",
      url: `/api/v1/agents/${agent.id}`,
      headers: {
        ...bearer(latestBearer),
        ...agentKey(agent.apiKey),
        "content-type": "application/json",
      },
      payload: "{}",
    });
    expect(repeated.statusCode).toBe(200);
    expect(verify).toHaveBeenCalledTimes(1);

    const agentRequest = () => app.inject({
      method: "POST",
      url: `/api/v1/agents/${agent.id}/heartbeat`,
      headers: { ...agentKey(agent.apiKey), "content-type": "application/json" },
      payload: "{}",
    });
    const lookup = vi.spyOn(agentService, "getAgentByApiKey");
    expect((await agentRequest()).statusCode).toBe(429);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect((await agentRequest()).statusCode).toBe(429);
    expect(lookup).toHaveBeenCalledTimes(1);

    // Churn every additional Bearer slot. The key's own agent context is not
    // evictable, so the next refusal still performs no classification lookup.
    for (let request = 0; request < 8; request += 1) {
      const churned = await app.inject({
        method: "PATCH",
        url: `/api/v1/agents/${agent.id}`,
        headers: {
          ...bearer(humanToken("admin")),
          ...agentKey(agent.apiKey),
          "content-type": "application/json",
        },
        payload: "{}",
      });
      expect(churned.statusCode).toBe(200);
    }
    expect((await agentRequest()).statusCode).toBe(429);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("refreshes an exhausted cached agent tier after at most one minute", async () => {
    const agent = agentFixture(1);
    expectHeaders(await listAgents("/api/v1", agentKey(agent.apiKey)), 1, 0);
    const classifiedAt = Date.now();

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(classifiedAt + 30_000);
    // Keep a recent refused timestamp so the bucket is still exhausted when
    // the classification expires; stale reuse would incorrectly stay at 429.
    expect((await listAgents("/api/v1", agentKey(agent.apiKey))).statusCode).toBe(429);
    agentRepo.updateAgent(agent.id, { rateLimitPerMinute: 9 });

    vi.setSystemTime(classifiedAt + 60_001);
    expect(Date.now() - classifiedAt).toBe(60_001);
    expect(agentRepo.getAgentById(agent.id)?.rateLimitPerMinute).toBe(9);
    expectHeaders(await listAgents("/api/v1", agentKey(agent.apiKey)), 9, 7);
    vi.useRealTimers();
  });

  it("applies a lowered agent limit to an exhausted bucket past the classification boundary", async () => {
    const agent = agentFixture(9);
    expectHeaders(await listAgents("/api/v1", agentKey(agent.apiKey)), 9, 8);
    const classifiedAt = Date.now();

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(classifiedAt + 30_000);
    agentRepo.updateAgent(agent.id, { rateLimitPerMinute: 2 });
    for (let request = 0; request < 10; request += 1) {
      await listAgents("/api/v1", agentKey(agent.apiKey));
    }

    vi.setSystemTime(classifiedAt + 60_001);
    const response = await listAgents("/api/v1", agentKey(agent.apiKey));
    expect(response.statusCode).toBe(429);
    expectHeaders(response, 2, 0);
    expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
    vi.useRealTimers();
  });
});
