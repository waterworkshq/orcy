import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { validatorCompiler, serializerCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { registerErrorHandler } from "../errors/plugin.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import { users } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";

// Pins the installed fastify-type-provider-zod major's two contracts through
// its real exports: the request-validation error the application serves, and
// response serialization. This states the serializer behaviour as a test; it
// is not a guard scanning served routes.

function expectValidationError(res: { statusCode: number; json: () => unknown }, keyword: string) {
  expect(res.statusCode).toBe(400);
  const body = res.json() as { error: string; code: string; details: Record<string, unknown>[] };
  expect(body.error).toBe("Validation failed");
  expect(body.code).toBe("VALIDATION_ERROR");
  expect(Array.isArray(body.details)).toBe(true);
  expect(body.details.length).toBeGreaterThan(0);
  expect(body.details[0]).toEqual(expect.objectContaining({
    keyword,
    instancePath: expect.any(String),
    schemaPath: expect.any(String),
    message: expect.any(String),
    params: expect.any(Object),
  }));
  const { params } = body.details[0] as { params: Record<string, unknown> };
  expect(Array.isArray(params)).toBe(false);
  expect(params).not.toHaveProperty("issue");
}

describe("test-local route with the real compilers and the application's error handler", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await registerErrorHandler(app);
    app.post("/local/:id", {
      schema: {
        params: z.object({ id: z.string().min(3) }),
        querystring: z.object({ n: z.coerce.number().int() }),
        body: z.object({ title: z.string().min(1) }),
      },
    }, async () => ({ ok: true }));
    app.get("/plain", {
      schema: { response: { 200: z.object({ a: z.string(), extra: z.string().optional() }) } },
    }, async () => ({ a: "x", extra: "y", dropped: 1 }));
    await app.ready();
  });

  afterAll(async () => { await app.close(); });

  it.each([
    ["invalid params", "too_small", { method: "POST", url: "/local/ab?n=1", payload: { title: "ok" } }],
    ["invalid querystring", "invalid_type", { method: "POST", url: "/local/abc?n=xyz", payload: { title: "ok" } }],
    ["invalid body", "too_small", { method: "POST", url: "/local/abc?n=1", payload: { title: "" } }],
  ] as const)("answers %s with the validation error shape", async (_name, keyword, req) => {
    expectValidationError(await app.inject(req), keyword);
  });

  it("serializes a response schema without a transform", async () => {
    const res = await app.inject({ method: "GET", url: "/plain" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ a: "x", extra: "y" });
  });
});

// Isolated on its own instance so a setup-time serializer rejection on a
// future major fails only this case, not the shared beforeAll above.
describe("response schema carrying .transform()", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await registerErrorHandler(app);
    app.get("/transform", {
      schema: { response: { 200: z.object({ a: z.string().transform((s) => `${s}!`) }) } },
    }, async () => ({ a: "x" }));
    await app.ready();
  });

  afterAll(async () => { await app.close(); });

  it("is refused with 500 on this major", async () => {
    const res = await app.inject({ method: "GET", url: "/transform" });
    expect(res.statusCode).toBe(500);
  });
});

describe("registered application served routes", () => {
  let app: HttpRuntimeHandle;
  let habitatId: string;
  let headers: Record<string, string>;

  beforeAll(async () => {
    app = await createHttpApplication({ logger: false });
    await app.installPluginRoutes([]);
    await app.finalize();
  });

  afterAll(() => app.close());

  beforeEach(async () => {
    await initTestDb();
    const db = getDb();
    if (!db.select({ id: users.id }).from(users).where(eq(users.id, "zod-provider-admin")).get()) {
      db.insert(users).values({ id: "zod-provider-admin", username: "zod-provider-admin", passwordHash: "hash", role: "admin" }).run();
    }
    headers = { authorization: `Bearer ${jwt.sign({ sub: "zod-provider-admin", username: "zod-provider-admin", role: "admin" }, getJwtSecret(), { issuer: "orcy" })}` };
    habitatId = habitatRepo.createHabitat({ name: "Zod Provider Habitat" }).id;
  });

  afterEach(() => closeDb());

  it("answers an invalid roadmap querystring with the validation error shape", async () => {
    expectValidationError(await app.inject({ method: "GET", url: `/api/habitats/${habitatId}/roadmap?summary=yes`, headers }), "invalid_value");
  });

  it("answers an invalid columns-reorder body with the validation error shape", async () => {
    expectValidationError(await app.inject({
      method: "POST", url: `/api/habitats/${habitatId}/columns/reorder`, headers,
      payload: { expectedOrder: [], desiredOrder: [] },
    }), "too_small");
  });
});
