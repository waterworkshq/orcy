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
  await app.installPluginRoutes([]);
  await app.finalize();
}, 120_000);

afterEach(async () => {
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
    const flooded = await injectHeartbeat();
    expect(flooded.statusCode).toBe(429);
    expect(heartbeat).not.toHaveBeenCalled();
  });

  it.each(PREFIXES)("gives malformed Authorization the fallback tier and the guard's refusal on %s", async (prefix) => {
    const response = await listAgents(prefix, { authorization: `NotBearer ${randomUUID()}` });
    expect(response.statusCode).toBe(401);
    expectHeaders(response, 60, 59);
  });

  it.each(PREFIXES)("counts a verified human in the human tier when an agent-only guard refuses it on %s", async (prefix) => {
    const agent = agentFixture();
    const response = await app.inject({
      method: "POST",
      url: `${prefix}/agents/${agent.id}/heartbeat`,
      headers: { ...bearer(humanToken()), "content-type": "application/json" },
      payload: "{}",
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: "UNAUTHORIZED" });
    expect(response.headers["x-ratelimit-limit"]).toBe("500");
    expect(response.headers["x-ratelimit-remaining"]).toBe("499");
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

  it("bounds classification to one extra indexed agent read and no human read", async () => {
    const agent = agentFixture(7);
    const human = humanToken();
    const sqlite = (getDb() as unknown as { $client: import("better-sqlite3").Database }).$client;
    const prepare = vi.spyOn(sqlite, "prepare");

    const read = async (headers: Record<string, string>) => {
      prepare.mockClear();
      const response = await listAgents("/api/v1", headers);
      expect(response.statusCode).toBe(200);
      return prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('from "agents"'));
    };

    // Agent: one key lookup in classification, the same guard lookup, then
    // the route's list read. Classification adds exactly the first one.
    const agentReads = await read(agentKey(agent.apiKey));
    expect(agentReads).toHaveLength(3);
    expect(agentReads.slice(0, 2).every((sql) => sql.includes('"api_key"'))).toBe(true);

    // Human: JWT verification is non-DB; only the route's list read remains.
    const humanReads = await read(bearer(human));
    expect(humanReads).toHaveLength(1);
    expect(humanReads[0]).not.toContain('"api_key"');
  });
});
