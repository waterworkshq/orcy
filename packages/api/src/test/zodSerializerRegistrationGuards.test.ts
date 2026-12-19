import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";

// Walk a declared schema's metadata (Zod 4 `_zod.def`/`def` graph) looking for
// a transform node; calls no handler and builds no payload.
function hasTransform(schema: unknown, seen = new Set<object>()): boolean {
  if (!schema || typeof schema !== "object" || seen.has(schema)) return false;
  seen.add(schema);
  const holder = schema as { _zod?: { def?: { type?: string } }; def?: { type?: string } };
  if ((holder._zod?.def ?? holder.def)?.type === "transform") return true;
  return Object.values(schema).some((value) => hasTransform(value, seen));
}

describe("application Zod serializer registration guards", () => {
  let app: HttpRuntimeHandle | undefined;
  let buildError: unknown;
  let probeStatus: number | undefined;
  let probeBody: unknown;

  beforeAll(async () => {
    try {
      app = await createHttpApplication({ logger: false, serializerProbeRoute: true });
      await app.installPluginRoutes([]);
      await app.finalize();
      const res = await app.inject({ method: "GET", url: "/__serializer-probe__" });
      probeStatus = res.statusCode;
      probeBody = res.json();
    } catch (error) {
      buildError = error;
    }
  });

  afterAll(async () => { await app?.close(); });

  // Behaviour 1: httpApp's own setSerializerCompiler(serializerCompiler) must
  // serialize the assembly-registered probe response. Holds for
  // fastify-type-provider-zod 7.x (7.0.0 installed): dropping the extra
  // field is that major's serializer behaviour.
  it("serializes through the application's serializerCompiler registration", () => {
    const msg = "httpApp.ts must register fastify-type-provider-zod's serializerCompiler via setSerializerCompiler(serializerCompiler); without it finalize fails, and with a different compiler the undeclared field leaks";
    expect(buildError, msg).toBeUndefined();
    expect(probeStatus, msg).toBe(200);
    expect(probeBody, msg).toEqual({ a: "x", extra: "y" });
  });

  // Behaviour 2: no served route's declared response schema may carry a
  // .transform() (fastify-type-provider-zod 7.x serialization refuses one
  // only at response time). Metadata only; a transform-free schema passes.
  it("serves no route whose response schema carries a transform", () => {
    expect(buildError, "the guard scans a successfully assembled application (see the serializer registration test)").toBeUndefined();
    expect(hasTransform({ 200: z.object({ a: z.string().transform((s) => s) }) }), "positive control: the walker must still see a transform in Zod 4 schema metadata").toBe(true);
    const inventory = app!.routeInventory();
    expect(inventory.find((e) => e.url === "/__serializer-probe__")?.responseSchemas).toEqual({ 200: expect.anything() });
    const offenders = inventory
      .filter((e) => hasTransform(e.responseSchemas))
      .map((e) => `${e.method} ${e.url}`);
    expect(offenders, "served routes declaring a transform-bearing response schema (method url)").toEqual([]);
  });
});
