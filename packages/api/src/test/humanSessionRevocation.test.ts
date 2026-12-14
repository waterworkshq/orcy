import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bcrypt from "bcryptjs";
import { eq, sql } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb, initDb } from "../db/index.js";
import { users } from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { logger } from "../lib/logger.js";
import { resetPassword } from "../lib/reset-password.js";
import { createAgent } from "../repositories/agent.js";
import { createHabitat } from "../repositories/habitat.js";
import { sseBroadcaster } from "../sse/broadcaster.js";

const ORIGINAL_PASSWORD = "initial-fixture-password";
const NEW_PASSWORD = "replacement-fixture-password";
let app: HttpRuntimeHandle;
let directory: string;
let baseUrl: string;
let streamAbort: AbortController;

function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

function signIn(username: string, password: string) {
  return app.inject({
    method: "POST", url: "/api/v1/auth/login", payload: { username, password },
  });
}

function changePassword(token: string, currentPassword: string, newPassword: string) {
  return app.inject({
    method: "POST", url: "/api/v1/auth/change-password", headers: bearer(token),
    payload: { currentPassword, newPassword },
  });
}

function profile(token: string, remoteAddress?: string) {
  return app.inject({ method: "GET", url: "/api/v1/auth/me", headers: bearer(token), remoteAddress });
}

function localActor(token: string, remoteAddress?: string) {
  return app.inject({ method: "GET", url: "/api/agents", headers: bearer(token), remoteAddress });
}

function streamToken(token: string, remoteAddress?: string) {
  return app.inject({ method: "GET", url: "/api/v1/auth/stream-token", headers: bearer(token), remoteAddress });
}

async function register() {
  const response = await app.inject({
    method: "POST", url: "/api/v1/auth/register",
    payload: { username: "first", password: ORIGINAL_PASSWORD },
  });
  expect(response.statusCode).toBe(200);
  return response.json<{ token: string }>().token;
}

type StreamReader = ReadableStreamDefaultReader<Uint8Array>;

async function readFrame(reader: StreamReader) {
  const firstChunk = await reader.read();
  if (firstChunk.done) throw new Error("Stream ended before the expected frame");
  let frame = Buffer.from(firstChunk.value).toString("utf8");
  while (!frame.endsWith("\n\n")) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("Stream ended mid-frame");
    frame += Buffer.from(chunk.value).toString("utf8");
  }
  return frame;
}

beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("JWT_SECRET", "synthetic-fixture-only-revocation-signing-secret");
  directory = mkdtempSync(join(tmpdir(), "orcy-session-revocation-"));
  streamAbort = new AbortController();
  await initDb(join(directory, "api.sqlite"));
  app = await createHttpApplication({
    logger: { level: "info", stream: { write(line: string) {
      const { msg } = JSON.parse(line) as { msg?: string };
      const prefix = "Server listening at http://127.0.0.1:";
      if (msg?.startsWith(prefix)) baseUrl = msg.slice("Server listening at ".length);
    } } },
  });
  await app.installPluginRoutes([]);
  await app.finalize();
}, 15_000);

afterEach(async () => {
  streamAbort?.abort();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  try {
    await app?.close();
  } finally {
    closeDb();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

describe("human session revocation", () => {
  it("accepts a pre-upgrade token only until the first password rotation", async () => {
    const current = await register();
    const { sub, username, role } = jwt.decode(current) as jwt.JwtPayload;
    const legacy = jwt.sign({ sub, username, role }, process.env.JWT_SECRET!, {
      issuer: "orcy", expiresIn: "24h",
    });
    expect((await profile(legacy)).statusCode).toBe(200);
    expect((await changePassword(current, ORIGINAL_PASSWORD, NEW_PASSWORD)).statusCode).toBe(200);
    expect((await profile(legacy)).statusCode).toBe(401);
  });

  it("refuses human credentials without exposing session lookup failures", async () => {
    const remoteAddress = "192.0.2.75";
    const token = await register();
    for (const request of [profile, localActor, streamToken]) {
      const warm = await request(token, remoteAddress);
      expect([warm.statusCode, warm.headers["x-ratelimit-limit"]]).toEqual([200, "500"]);
    }
    const warning = vi.spyOn(logger, "warn").mockImplementation(() => {});
    getDb().run(sql`DROP TABLE human_session_versions`);
    for (const [index, request] of [profile, localActor, streamToken].entries()) {
      const response = await request(token, remoteAddress);
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ code: "SERVICE_UNAVAILABLE", error: "Session verification temporarily unavailable" });
      expect(response.body).not.toContain("human_session_versions");
      expect(response.headers["x-ratelimit-limit"]).toBe("60");
      expect(response.headers["x-ratelimit-remaining"]).toBe(String(59 - index));
    }
    expect(warning).toHaveBeenCalledWith("Human session version lookup failed");
  });

  it.each([false, true])("revokes the current session on deletion (rotated: %s)", async (rotate) => {
    let token = await register();
    if (rotate) {
      expect((await changePassword(token, ORIGINAL_PASSWORD, NEW_PASSWORD)).statusCode).toBe(200);
      token = (await signIn("first", NEW_PASSWORD)).json<{ token: string }>().token;
    }
    const id = (jwt.decode(token) as jwt.JwtPayload).sub!;
    expect((await profile(token)).statusCode).toBe(200);
    getDb().delete(users).where(eq(users.id, id)).run();
    expect((await profile(token)).statusCode).toBe(401);
    getDb().insert(users).values({
      id, username: "replacement", passwordHash: bcrypt.hashSync(NEW_PASSWORD, 4),
    }).run();
    expect((await profile(token)).statusCode).toBe(401);
    const replacement = (await signIn("replacement", NEW_PASSWORD)).json<{ token: string }>().token;
    expect((await profile(replacement)).statusCode).toBe(200);
  });

  it("revokes both earlier sign-ins, derived tokens and active deliveries in the same JWT second", async () => {
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const initiator = await register();
    const secondUser = "independent";
    getDb().insert(users).values({
      id: secondUser, username: secondUser, passwordHash: bcrypt.hashSync(ORIGINAL_PASSWORD, 4),
    }).run();
    vi.setSystemTime(now + 1000);
    const otherSignIn = (await signIn("first", ORIGINAL_PASSWORD)).json<{ token: string }>().token;
    const independent = (await signIn(secondUser, ORIGINAL_PASSWORD)).json<{ token: string }>().token;
    expect(otherSignIn).not.toBe(initiator);

    const habitatId = createHabitat({ name: "Session fixture" }).id;
    const { plainApiKey } = createAgent({ name: "SSE fixture", type: "codex", domain: "backend" });
    await app.listen({ host: "127.0.0.1", port: 0 });
    expect(baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
    const streamPath = `${baseUrl}/sse/habitats/${habitatId}/stream`;
    const signal = AbortSignal.any([streamAbort.signal, AbortSignal.timeout(6000)]);

    const derived = (await streamToken(otherSignIn)).json<{ token: string }>().token;
    const queryUrl = `${streamPath}?token=${encodeURIComponent(derived)}`;
    const readers = await Promise.all([
      fetch(streamPath, { headers: bearer(initiator), signal }),
      fetch(queryUrl, { signal }),
      fetch(streamPath, { headers: { "x-agent-api-key": plainApiKey }, signal }),
    ].map(async (pending) => {
      const response = await pending;
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      const reader = response.body!.getReader();
      expect(await readFrame(reader)).toContain('"type":"connected"');
      return reader;
    }));
    const [initiatorStream, queryStream, agentStream] = readers;

    const warm = await localActor(otherSignIn);
    expect([warm.statusCode, warm.headers["x-ratelimit-limit"]]).toEqual([200, "500"]);
    const rejected = await changePassword(initiator, "incorrect", NEW_PASSWORD);
    expect(rejected.statusCode).toBe(401);
    expect(rejected.json()).toMatchObject({ code: "INVALID_CREDENTIALS" });
    expect((await profile(initiator)).statusCode).toBe(200);
    expect((await localActor(otherSignIn)).statusCode).toBe(200);
    sseBroadcaster.publishToClients(habitatId, { type: "presence.left", data: { habitatId, sessionId: "after-rejection" } });
    for (const reader of readers) expect(await readFrame(reader)).toContain('"sessionId":"after-rejection"');

    const changed = await changePassword(initiator, ORIGINAL_PASSWORD, NEW_PASSWORD);
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toEqual({ success: true });
    const oldProfile = await profile(initiator);
    expect(oldProfile.statusCode).toBe(401);
    expect(oldProfile.json()).toMatchObject({ code: "TOKEN_EXPIRED" });
    const oldActor = await localActor(otherSignIn);
    expect([oldActor.statusCode, oldActor.headers["x-ratelimit-limit"]]).toEqual([401, "60"]);
    expect((await streamToken(otherSignIn)).statusCode).toBe(401);
    const readmission = await fetch(queryUrl, { signal });
    expect(readmission.status).toBe(401);
    await readmission.body!.cancel();

    sseBroadcaster.publishToClients(habitatId, { type: "presence.left", data: { habitatId, sessionId: "after-commit" } });
    expect(await initiatorStream.read()).toEqual({ done: true, value: undefined });
    expect(await queryStream.read()).toEqual({ done: true, value: undefined });
    expect(await readFrame(agentStream)).toContain('"sessionId":"after-commit"');
    await agentStream.cancel();

    expect((await profile(independent)).statusCode).toBe(200);
    expect((await signIn("first", ORIGINAL_PASSWORD)).statusCode).toBe(401);
    const newSignIn = await signIn("first", NEW_PASSWORD);
    expect(newSignIn.statusCode).toBe(200);
    const fresh = newSignIn.json<{ token: string }>().token;
    expect(jwt.decode(fresh)).toMatchObject({ iat: Math.floor((now + 1000) / 1000) });
    expect((await profile(fresh)).statusCode).toBe(200);
    expect((await streamToken(fresh)).statusCode).toBe(200);
  }, 15_000);

  it("rejects a concurrent change after the verified credentials have changed", async () => {
    const token = await register();
    const compared = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.spyOn(bcrypt, "compare").mockImplementationOnce(async (password, hash) => {
      const valid = bcrypt.compareSync(password, hash);
      compared.resolve();
      await resume.promise;
      return valid;
    });
    const delayed = changePassword(token, ORIGINAL_PASSWORD, "contending-fixture-password");
    try {
      await Promise.race([compared.promise, delayed.then(() => { throw new Error("Change did not reach bcrypt"); })]);
      expect((await changePassword(token, ORIGINAL_PASSWORD, NEW_PASSWORD)).statusCode).toBe(200);
    } finally {
      resume.resolve();
    }
    const loser = await delayed;
    expect(loser.statusCode).toBe(401);
    expect(loser.json()).toMatchObject({ code: "TOKEN_EXPIRED" });
    expect((await signIn("first", NEW_PASSWORD)).statusCode).toBe(200);
    expect((await signIn("first", "contending-fixture-password")).statusCode).toBe(401);
  });

  it("rejects a login paused during credential verification when an operator resets the password", async () => {
    const token = await register();
    const compared = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.spyOn(bcrypt, "compare").mockImplementationOnce(async (password, hash) => {
      const valid = bcrypt.compareSync(password, hash);
      compared.resolve();
      await resume.promise;
      return valid;
    });
    const delayed = signIn("first", ORIGINAL_PASSWORD);
    try {
      await Promise.race([compared.promise, delayed.then(() => { throw new Error("Login did not reach bcrypt"); })]);
      await resetPassword("first", NEW_PASSWORD, getDb());
    } finally {
      resume.resolve();
    }
    const refused = await delayed;
    expect(refused.statusCode).toBe(401);
    expect(refused.json()).toMatchObject({ code: "INVALID_CREDENTIALS" });
    expect((await profile(token)).statusCode).toBe(401);
    expect((await signIn("first", NEW_PASSWORD)).statusCode).toBe(200);
  });
});
