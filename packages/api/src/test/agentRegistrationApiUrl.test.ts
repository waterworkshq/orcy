import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { validatorCompiler, serializerCompiler } from "fastify-type-provider-zod";
import { initTestDb, closeDb } from "../db/index.js";
import { agentRoutes } from "../routes/agents.js";

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(agentRoutes, { prefix: "/api" });
  await app.ready();
  return app;
}

describe("POST /api/agents explicit apiUrl semantics", () => {
  let app: FastifyInstance | null = null;

  beforeEach(async () => {
    vi.unstubAllEnvs();
    delete process.env.ORCY_PUBLIC_URL;
    delete process.env.ORCY_BASE_URL;
    delete process.env.ORCY_API_URL;
    await initTestDb();
    app = await buildApp();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (app) await app.close();
    closeDb();
  });

  it("omits apiUrl when neither ORCY_PUBLIC_URL nor ORCY_BASE_URL is configured", async () => {
    vi.stubEnv("ORCY_API_URL", "http://127.0.0.1:4000");

    const res = await app!.inject({
      method: "POST",
      url: "/api/agents",
      payload: { name: "local-agent", type: "opencode", domain: "backend" },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.agent.id).toBeTypeOf("string");
    expect(body.apiKey).toBeTypeOf("string");
    expect("apiUrl" in body).toBe(false);
  });

  it("returns normalized apiUrl from ORCY_PUBLIC_URL when configured", async () => {
    vi.stubEnv("ORCY_PUBLIC_URL", "https://orcy.example.com/");

    const res = await app!.inject({
      method: "POST",
      url: "/api/agents",
      payload: { name: "public-agent", type: "claude-code", domain: "fullstack" },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.apiUrl).toBe("https://orcy.example.com");
  });

  it("falls back to ORCY_BASE_URL when ORCY_PUBLIC_URL is unset or empty and strips /app suffix", async () => {
    vi.stubEnv("ORCY_PUBLIC_URL", "");
    vi.stubEnv("ORCY_BASE_URL", "https://legacy.example.com:8443/app/");

    const res = await app!.inject({
      method: "POST",
      url: "/api/agents",
      payload: { name: "legacy-agent", type: "codex", domain: "devops" },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.apiUrl).toBe("https://legacy.example.com:8443");
  });

  it("omits invalid or credential-bearing ORCY_PUBLIC_URL overrides", async () => {
    vi.stubEnv("ORCY_PUBLIC_URL", "https://user:secret@orcy.example.com");

    const res = await app!.inject({
      method: "POST",
      url: "/api/agents",
      payload: { name: "safe-agent", type: "opencode", domain: "testing" },
    });

    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect("apiUrl" in body).toBe(false);
  });
});
