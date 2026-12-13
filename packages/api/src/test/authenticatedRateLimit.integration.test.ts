import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { closeDb, getDb, initDb } from "../db/index.js";
import { users } from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import * as agentRepo from "../repositories/agent.js";
import * as columnRepo from "../repositories/column.js";
import * as daemonRepo from "../repositories/daemon.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionRepo from "../repositories/mission.js";
import * as orgRepo from "../repositories/organization.js";
import * as taskRepo from "../repositories/taskCrud.js";
import * as teamRepo from "../repositories/team.js";
import { createManualInvite } from "../services/remoteInviteService.js";
import * as agentService from "../services/agentService.js";

const PREFIXES = ["/api/v1", "/api"] as const;
const ENV_KEYS = ["SLACK_SIGNING_SECRET", "DISCORD_PUBLIC_KEY", "ORCY_REGISTRATION_TOKEN", "JWT_SECRET", "HOST"] as const;
const priorEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

let app: HttpRuntimeHandle;
let dir: string;
let fixtureNumber = 0;

function inject(request: Exclude<Parameters<HttpRuntimeHandle["inject"]>[0], string>) {
  // The actual limiter is process-local and survives app construction.
  return app.inject({ remoteAddress: `203.0.113.${fixtureNumber}`, ...request });
}

function humanToken(role: "admin" | "editor" | "viewer" = "editor", expiresIn: "1h" | "1s" = "1h"): string {
  const id = randomUUID();
  getDb().insert(users).values({ id, username: id, passwordHash: "synthetic", role }).run();
  return jwt.sign({ sub: id, username: id, role }, getJwtSecret(), {
    issuer: "orcy",
    expiresIn,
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

function daemonFixture() {
  const token = `daemon-fixture-${randomUUID()}`;
  const daemon = daemonRepo.createDaemon({
    name: token, hostname: "fixture", plainToken: token, maxConcurrent: 1, daemonVersion: "fixture",
  });
  const habitat = habitatRepo.createHabitat({ name: token });
  const column = columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
  const mission = missionRepo.createMission({ habitatId: habitat.id, columnId: column.id, title: "Mission", createdBy: "fixture" });
  const task = taskRepo.createTask({ missionId: mission.id, title: "Quota fixture", createdBy: "fixture" });
  const session = daemonRepo.createDaemonSession({
    daemonId: daemon.id, agentId: agentFixture().id, taskId: task.id, habitatId: habitat.id, workdir: dir,
  });
  return { headers: { "x-daemon-token": token }, sessionId: session.id };
}

function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

function agentKey(apiKey: string) {
  return { "x-agent-api-key": apiKey };
}

function listAgents(prefix: (typeof PREFIXES)[number], headers: Record<string, string>, remoteAddress?: string) {
  return inject({ method: "GET", url: `${prefix}/agents`, headers, ...(remoteAddress ? { remoteAddress } : {}) });
}

function expectHeaders(response: Awaited<ReturnType<typeof listAgents>>, limit: number, remaining?: number) {
  expect(response.headers["x-ratelimit-limit"]).toBe(String(limit));
  if (remaining !== undefined) expect(response.headers["x-ratelimit-remaining"]).toBe(String(remaining));
}

beforeEach(async () => {
  fixtureNumber += 1;
  process.env.SLACK_SIGNING_SECRET = "rate-limit-synthetic-slack";
  process.env.DISCORD_PUBLIC_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.ORCY_REGISTRATION_TOKEN = "rate-limit-synthetic-registration";
  process.env.JWT_SECRET = randomUUID();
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
    for (const [index, prefix] of PREFIXES.entries()) {
      const address = `192.0.2.${index + 10}`;
      const headers = agentKey(`invalid-${randomUUID()}`);
      const first = await listAgents(prefix, headers, address);
      expect(first.statusCode).toBe(401);
      expect(first.json()).toMatchObject({ code: "INVALID_API_KEY" });
      expectHeaders(first, 60, 59);

      let flooded = first;
      for (let request = 2; request <= 61; request += 1) {
        flooded = await listAgents(prefix, headers, address);
      }
      expect(flooded.statusCode).toBe(429);
      expectHeaders(flooded, 60, 0);
      expect(Number(flooded.headers["retry-after"])).toBeGreaterThan(0);
    }
  });

  it.each([
    { header: "authorization", path: "/agents", prefixValue: "Bearer " },
    { header: "x-agent-api-key", path: "/agents", prefixValue: "" },
    { header: "x-daemon-token", path: "/daemon/sessions", prefixValue: "" },
  ])("limits distinct unusable $header values at the fallback ceiling", async ({ header, path, prefixValue }) => {
    for (let attempt = 0; attempt <= 60; attempt += 1) {
      const prefix = PREFIXES[attempt % 2]!;
      const response = await inject({
        method: "GET", url: `${prefix}${path}`,
        headers: { [header]: `${prefixValue}unusable-fixture-${attempt}` },
      });
      expect(response.statusCode).toBe(attempt < 60 ? 401 : 429);
      if (attempt === 0) expectHeaders(response, 60, 59);
      if (attempt === 60) expectHeaders(response, 60, 0);
    }
  });

  it("shares one unusable-credential budget across headers and prefixes while login stays available", async () => {
    const remoteAddress = "192.0.2.25";
    const userId = randomUUID();
    const password = "synthetic-password";
    getDb().insert(users).values({ id: userId, username: userId, passwordHash: bcrypt.hashSync(password, 4) }).run();

    for (const prefix of PREFIXES) {
      const noCredentials = await listAgents(prefix, {}, remoteAddress);
      expect(noCredentials.statusCode).toBe(401);
      expectHeaders(noCredentials, 60, prefix === "/api/v1" ? 59 : 58);
    }
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const prefix = PREFIXES[attempt % 2]!;
      const token = `unusable-fixture-${attempt}`;
      const response = await listAgents(prefix, attempt % 2 ? agentKey(token) : bearer(token), remoteAddress);
      expect(response.statusCode).toBe(401);
      expectHeaders(response, 60, 59 - attempt);
    }
    for (const prefix of PREFIXES) {
      const limited = await inject({
        method: "GET", url: `${prefix}/daemon/sessions`, remoteAddress,
        headers: { "x-daemon-token": "unusable-daemon-fixture" },
      });
      expect(limited.statusCode).toBe(429);
      expectHeaders(limited, 60, 0);
      expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);

      const verified = await listAgents(prefix, agentKey(agentFixture(2).apiKey), remoteAddress);
      expect(verified.statusCode).toBe(200);
      expectHeaders(verified, 2, 1);
      const login = await inject({
        method: "POST", url: `${prefix}/auth/login`, remoteAddress,
        payload: { username: userId, password },
      });
      expect(login.statusCode).toBe(200);
      expectHeaders(login, 60, prefix === "/api/v1" ? 57 : 56);
    }
  });

  it.each(PREFIXES)("gives standalones independent quotas and preserves session ownership on %s", async (prefix) => {
    const otherPrefix = prefix === "/api/v1" ? "/api" : "/api/v1";
    const first = daemonFixture();
    const second = daemonFixture();
    const remoteAddress = prefix === "/api/v1" ? "192.0.2.31" : "192.0.2.32";
    const list = (base: string, daemon: typeof first) => inject({
      method: "GET", url: `${base}/daemon/sessions`, remoteAddress, headers: daemon.headers,
    });
    const complete = (daemon: typeof first, sessionId: string) => inject({
      method: "PATCH", url: `${prefix}/daemon/sessions/${sessionId}`, remoteAddress,
      headers: daemon.headers, payload: { status: "completed" },
    });

    const foreign = await complete(first, second.sessionId);
    expect(foreign.statusCode).toBe(403);
    expectHeaders(foreign, 60, 59);
    expect(daemonRepo.getSessionById(second.sessionId)?.status).toBe("starting");
    for (let attempt = 0; attempt < 58; attempt += 1) {
      const response = await list(attempt % 2 ? prefix : otherPrefix, first);
      expect(response.statusCode).toBe(200);
      expectHeaders(response, 60, 58 - attempt);
      expect(response.json().sessions.map(({ id }: { id: string }) => id)).toEqual([first.sessionId]);
    }
    const firstTerminal = await complete(first, first.sessionId);
    expect(firstTerminal.statusCode).toBe(200);
    expect(firstTerminal.json().session.status).toBe("completed");
    expectHeaders(firstTerminal, 60, 0);
    const exhausted = await list(otherPrefix, first);
    expect(exhausted.statusCode).toBe(429);
    expectHeaders(exhausted, 60, 0);
    expect(Number(exhausted.headers["retry-after"])).toBeGreaterThan(0);

    const secondList = await list(prefix, second);
    expect(secondList.statusCode).toBe(200);
    expectHeaders(secondList, 60, 59);
    expect(secondList.json().sessions.map(({ id }: { id: string }) => id)).toEqual([second.sessionId]);
    const secondTerminal = await complete(second, second.sessionId);
    expect(secondTerminal.statusCode).toBe(200);
    expect(secondTerminal.json().session.status).toBe("completed");
    expectHeaders(secondTerminal, 60, 58);
  });

  it.each(PREFIXES)("preserves Habitat authorization for a human outsider on %s", async (prefix) => {
    const organization = orgRepo.createOrganization({ name: "Rate limit org", slug: randomUUID() });
    const team = teamRepo.createTeam({ organizationId: organization.id, name: "Rate limit team", slug: randomUUID() });
    const habitat = habitatRepo.createHabitat({ name: `private-${randomUUID()}`, teamId: team.id });
    const response = await inject({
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
    const injectHeartbeat = () => inject({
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
    expect(lookup).toHaveBeenCalledTimes(1); // Classification only, ahead of the guard.
    expect(heartbeat).not.toHaveBeenCalled();
  });

  it.each(PREFIXES)("gives malformed Authorization the fallback tier and the guard's refusal on %s", async (prefix) => {
    const response = await listAgents(prefix, { authorization: `NotBearer ${randomUUID()}` });
    expect(response.statusCode).toBe(401);
    expectHeaders(response, 60, 59);
  });

  it.each(PREFIXES)("keeps a credential outside the route policy on the fallback tier on %s", async (prefix) => {
    const agent = agentFixture();
    const response = await inject({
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

    // A warm bucket cannot substitute for current verification of the key.
    const followingAgentReads = agentReads(await read(agentKey(agent.apiKey)));
    expect(followingAgentReads).toEqual(firstAgentReads);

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

    const humanOnly = await inject({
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
    const agentOnly = await inject({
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

    // An invalid Bearer on a human-only route cannot debit a valid agent key
    // the route ignores, or inherit a previously verified Bearer session.
    const invalidHuman = await inject({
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

    const repeatedAgent = await inject({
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
    expectHeaders(repeatedAgent, 7, 5);

    const repeatedHuman = await listAgents(prefix, bearer(human));
    expect(repeatedHuman.statusCode).toBe(200);
    expectHeaders(repeatedHuman, 500, 498);

    const rejectedAgent = await listAgents(prefix, { ...bearer(human), ...agentKey("unusable-fixture") });
    expect(rejectedAgent.statusCode).toBe(401);
    expect(rejectedAgent.json()).toMatchObject({ code: "INVALID_API_KEY" });
    expectHeaders(rejectedAgent, 60, 58);
  });

  it("does not classify credentials on a non-admission registration route", async () => {
    const agent = agentFixture(7);
    const response = await inject({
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

  it("accounts for presence by verified session even when the address pool is exhausted", async () => {
    const human = humanToken();
    const habitat = habitatRepo.createHabitat({ name: "Presence quota" });
    const remoteAddress = "192.0.2.105";
    for (let i = 0; i < 60; i++) {
      expect((await listAgents("/api", bearer("invalid"), remoteAddress)).statusCode).toBe(401);
    }
    const response = await inject({
      method: "POST", url: "/sse/presence/heartbeat", remoteAddress,
      headers: { ...bearer(human), "x-agent-api-key": "ignored" },
      payload: { sessionId: "test", habitatId: habitat.id },
    });
    expect(response.statusCode).toBe(200);
    expectHeaders(response, 60, 59);
    expectHeaders(await listAgents("/api/v1", bearer(human), remoteAddress), 500, 499);
  });

  it("keeps pending, invalid and expired invite requests separate from login", async () => {
    const habitat = habitatRepo.createHabitat({ name: "Invite quota" });
    const issue = (expiresAt?: string) => createManualInvite({
      habitatId: habitat.id, baselineStanding: "remote_observer", invitedBy: "fixture", expiresAt,
    }).oneTimeToken;
    const token = issue();
    const expired = issue(new Date(Date.now() - 60_000).toISOString());
    const remoteAddress = "192.0.2.106";
    const preview = (prefix: string, value: string) => inject({
      method: "POST", url: `${prefix}/shared/invites/preview`, remoteAddress,
      headers: { "x-orcy-invite-token": value },
    });
    const invalid = await preview("/api", "invalid");
    expect(invalid.statusCode).toBe(400);
    expectHeaders(invalid, 60, 59);
    const stale = await preview("/api/v1", expired);
    expect(stale.statusCode).toBe(400);
    expectHeaders(stale, 60, 58);
    for (const prefix of PREFIXES) {
      const valid = await preview(prefix, token);
      expect(valid.statusCode).toBe(200);
      expectHeaders(valid, 60, prefix === "/api/v1" ? 59 : 58);
    }
    expectHeaders(await listAgents("/api", {}, remoteAddress), 60, 59);
  });

  it("keeps API and realtime budgets independent while presence and streams share a session", async () => {
    const headers = bearer(humanToken());
    const habitat = habitatRepo.createHabitat({ name: "Realtime window" });
    for (let i = 0; i < 60; i++) {
      const api = await listAgents(PREFIXES[i % 2]!, headers);
      expect(api.statusCode).toBe(200);
      expectHeaders(api, 500, 499 - i);
    }
    const heartbeat = () => inject({
      method: "POST", url: "/sse/presence/heartbeat", headers,
      payload: { sessionId: "fixture", habitatId: habitat.id },
    });
    for (let i = 0; i < 60; i++) {
      const response = await heartbeat();
      expect(response.statusCode).toBe(200);
      expectHeaders(response, 60, 59 - i);
    }
    const limited = await inject({
      method: "GET", url: `/sse/habitats/${randomUUID()}/stream`, headers,
    });
    expect(limited.statusCode).toBe(429);
    expectHeaders(limited, 60, 0);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    const api = await listAgents("/api", headers);
    expect(api.statusCode).toBe(200);
    expectHeaders(api, 500, 439);
  });

  it("keeps SSE at the fallback tier while plugin routes use role tiers", async () => {
    const human = humanToken();
    const realtime = await inject({
      method: "GET",
      url: `/sse/habitats/${randomUUID()}/stream`,
      headers: bearer(human),
    });
    expect(realtime.statusCode).toBe(404);
    expectHeaders(realtime, 60, 59);

    const pluginHuman = await inject({
      method: "GET",
      url: "/api/v1/plugins/rate-limit-fixture/status",
      headers: bearer(human),
    });
    expect(pluginHuman.statusCode).toBe(200);
    expectHeaders(pluginHuman, 500, 499);

    const agent = agentFixture(7);
    const pluginAgent = await inject({
      method: "GET",
      url: "/api/plugins/rate-limit-fixture/status",
      headers: agentKey(agent.apiKey),
    });
    expect(pluginAgent.statusCode).toBe(200);
    expectHeaders(pluginAgent, 7, 6);
    expect(pluginAgent.headers.deprecation).toBe("true");

    const realtimeAgent = await inject({
      method: "GET", url: `/sse/habitats/${randomUUID()}/stream`, headers: agentKey(agent.apiKey),
    });
    expect(realtimeAgent.statusCode).toBe(404);
    expectHeaders(realtimeAgent, 60, 59);
  });

  it("refuses exhausted agent requests ahead of each route guard", async () => {
    const agent = agentFixture(2);
    const heartbeat = () => inject({
      method: "POST",
      url: `/api/v1/agents/${agent.id}/heartbeat`,
      headers: agentKey(agent.apiKey),
      payload: {},
    });
    expect((await heartbeat()).statusCode).toBe(200);
    expect((await listAgents("/api/v1", agentKey(agent.apiKey))).statusCode).toBe(200);

    const lookup = vi.spyOn(agentService, "getAgentByApiKey");
    expect((await heartbeat()).statusCode).toBe(429);
    expect((await listAgents("/api", agentKey(agent.apiKey))).statusCode).toBe(429);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("sends an earlier agent key to the address pool after deletion", async () => {
    const agent = agentFixture(3);
    const address = "192.0.2.45";
    expectHeaders(await listAgents("/api/v1", agentKey(agent.apiKey), address), 3, 2);

    agentRepo.deleteAgent(agent.id);
    const unusable = await listAgents("/api", agentKey(agent.apiKey), address);
    expect(unusable.statusCode).toBe(401);
    expect(unusable.json()).toMatchObject({ code: "INVALID_API_KEY" });
    expectHeaders(unusable, 60, 59);

    const invalid = await listAgents("/api/v1", bearer("unusable-fixture"), address);
    expect(invalid.statusCode).toBe(401);
    expectHeaders(invalid, 60, 58);
  });

  it("shares a verified Bearer session across eligible policies and keeps sessions independent", async () => {
    const address = "192.0.2.50";
    const first = humanToken();
    const { sub, username, role } = jwt.decode(first) as jwt.JwtPayload;
    const second = jwt.sign({ sub, username, role }, getJwtSecret(), {
      issuer: "orcy", expiresIn: "1h", jwtid: "second-session",
    });
    const initial = await listAgents("/api/v1", bearer(first), address);
    expect(initial.statusCode).toBe(200);
    expectHeaders(initial, 500, 499);

    const verify = vi.spyOn(jwt, "verify");
    const repeated = await inject({
      method: "GET", url: "/api/auth/me", headers: bearer(first), remoteAddress: address,
    });
    expect(repeated.statusCode).toBe(200);
    expectHeaders(repeated, 500, 498);
    expect(verify).toHaveBeenCalledTimes(1); // Only the authoritative guard re-verifies the signature.

    const independent = await listAgents("/api", bearer(second), address);
    expect(independent.statusCode).toBe(200);
    expectHeaders(independent, 500, 499);
  });

  it("evicts cached signatures without resetting verified session counters", async () => {
    const first = humanToken();
    const { sub, username, role } = jwt.decode(first) as jwt.JwtPayload;
    expectHeaders(await listAgents("/api", bearer(first)), 500, 499);
    for (let i = 0; i < 1024; i++) {
      const other = jwt.sign({ sub, username, role }, getJwtSecret(), {
        issuer: "orcy", expiresIn: "1h", jwtid: String(i),
      });
      expectHeaders(await listAgents("/api", bearer(other)), 500, 499);
    }
    const verify = vi.spyOn(jwt, "verify");
    expectHeaders(await listAgents("/api/v1", bearer(first)), 500, 498);
    expect(verify).toHaveBeenCalledTimes(2); // Classification and admission after eviction.
  }, 30_000);

  it("moves a cached Bearer to the address pool when its JWT expires inside the window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    const human = humanToken("editor", "1s");
    const address = "192.0.2.51";
    expectHeaders(await listAgents("/api/v1", bearer(human), address), 500, 499);
    vi.setSystemTime(now + 32_000); // Includes the guard's 30-second clock tolerance.

    const expired = await listAgents("/api", bearer(human), address);
    expect(expired.statusCode).toBe(401);
    expect(expired.json()).toMatchObject({ code: "TOKEN_EXPIRED" });
    expectHeaders(expired, 60, 59);
    const invalid = await listAgents("/api/v1", agentKey("unusable-fixture"), address);
    expect(invalid.statusCode).toBe(401);
    expectHeaders(invalid, 60, 58);
  });

  it("applies a raised agent limit to the same window immediately", async () => {
    const agent = agentFixture(1);
    expectHeaders(await listAgents("/api/v1", agentKey(agent.apiKey)), 1, 0);
    expect((await listAgents("/api/v1", agentKey(agent.apiKey))).statusCode).toBe(429);
    agentRepo.updateAgent(agent.id, { rateLimitPerMinute: 9 });

    const admitted = await listAgents("/api", agentKey(agent.apiKey));
    expect(admitted.statusCode).toBe(200);
    expectHeaders(admitted, 9, 6);
  });

  it("applies a lowered agent limit to the same window immediately", async () => {
    const agent = agentFixture(9);
    expectHeaders(await listAgents("/api/v1", agentKey(agent.apiKey)), 9, 8);
    expectHeaders(await listAgents("/api/v1", agentKey(agent.apiKey)), 9, 7);
    agentRepo.updateAgent(agent.id, { rateLimitPerMinute: 2 });

    const response = await listAgents("/api", agentKey(agent.apiKey));
    expect(response.statusCode).toBe(429);
    expectHeaders(response, 2, 0);
    expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
  });
});
