import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import Fastify from "fastify";
import { validatorCompiler, serializerCompiler } from "fastify-type-provider-zod";
import { habitatExportRoutes } from "../routes/board-export.js";
import { habitatRoutes } from "../routes/habitats.js";
import { humanAuth } from "../middleware/auth.js";
import { requireHabitatAccess } from "../middleware/team.js";

interface CapturedRoute {
  method: string;
  path: string;
  preHandler: any[];
  authPolicy: any;
}

function captureExportRoutes(): CapturedRoute[] {
  const routes: CapturedRoute[] = [];
  const fakeFastify: any = {
    addHook: vi.fn(),
    withTypeProvider: vi.fn(() => fakeFastify),
    register: vi.fn(),
    post: vi.fn((path: string, opts: any, _handler: any) => {
      const preHandler = opts?.preHandler;
      routes.push({
        method: "POST",
        path,
        preHandler: Array.isArray(preHandler) ? preHandler : preHandler ? [preHandler] : [],
        authPolicy: opts?.config?.authPolicy,
      });
    }),
    patch: vi.fn(),
    delete: vi.fn(),
    get: vi.fn((path: string, opts: any, _handler: any) => {
      const preHandler = opts?.preHandler;
      routes.push({
        method: "GET",
        path,
        preHandler: Array.isArray(preHandler) ? preHandler : preHandler ? [preHandler] : [],
        authPolicy: opts?.config?.authPolicy,
      });
    }),
  };
  habitatExportRoutes(fakeFastify);
  return routes;
}

describe("habitatExportRoutes", () => {
  it("exports a function named habitatExportRoutes", () => {
    expect(habitatExportRoutes).toBeInstanceOf(Function);
    expect(habitatExportRoutes.name).toBe("habitatExportRoutes");
  });

  it("registers 4 endpoints", () => {
    const routes = captureExportRoutes();
    expect(routes).toHaveLength(4);
  });

  it("export endpoint declares human policy", () => {
    const routes = captureExportRoutes();
    const route = routes.find((r) => r.method === "GET" && r.path === "/habitats/:habitatId/export");
    expect(route).toBeDefined();
    expect(route!.authPolicy).toBe("human");
  });

  it("POST /habitats/import declares human policy only (new-habitat, no target to authorize yet)", () => {
    const routes = captureExportRoutes();
    const route = routes.find((r) => r.method === "POST" && r.path === "/habitats/import");
    expect(route).toBeDefined();
    expect(route!.authPolicy).toBe("human");
    expect(route!.preHandler).toEqual([]);
  });

  it("POST /habitats/:habitatId/import declares human policy with requireHabitatAccess", () => {
    const routes = captureExportRoutes();
    const route = routes.find((r) => r.method === "POST" && r.path === "/habitats/:habitatId/import");
    expect(route).toBeDefined();
    // Reference equality — `requireHabitatAccess` is a re-export alias of
    // `authorizeHabitatAccess`, so the aliased binding's .name is
    // "authorizeHabitatAccess"; check by identity, not .name.
    expect(route!.authPolicy).toBe("human");
    expect(route!.preHandler).toHaveLength(1);
    expect(route!.preHandler[0]).toBe(requireHabitatAccess);
  });

  it("anomalies endpoint declares local_actor policy with requireHabitatAccess", () => {
    const routes = captureExportRoutes();
    const route = routes.find((r) => r.method === "GET" && r.path === "/habitats/:habitatId/anomalies");
    expect(route).toBeDefined();
    expect(route!.authPolicy).toBe("local_actor");
    expect(route!.preHandler.length).toBeGreaterThanOrEqual(1);
  });
});

describe("habitats.ts no longer contains export/import/anomalies handlers", () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(habitatRoutes).ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it("does not register GET /habitats/:habitatId/export", () => {
    expect(app.hasRoute({ method: "GET", url: "/habitats/:habitatId/export" })).toBe(false);
  });

  it("registers POST /habitats without registering POST /habitats/import", () => {
    expect(app.hasRoute({ method: "POST", url: "/habitats" })).toBe(true);
    expect(app.hasRoute({ method: "POST", url: "/habitats/import" })).toBe(false);
  });

  it("registers POST /habitats without registering POST /habitats/:habitatId/import", () => {
    expect(app.hasRoute({ method: "POST", url: "/habitats" })).toBe(true);
    expect(app.hasRoute({ method: "POST", url: "/habitats/:habitatId/import" })).toBe(false);
  });

  it("does not register GET /habitats/:habitatId/anomalies", () => {
    expect(app.hasRoute({ method: "GET", url: "/habitats/:habitatId/anomalies" })).toBe(false);
  });
});
