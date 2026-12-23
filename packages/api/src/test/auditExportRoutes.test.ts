import { describe, it, expect, vi, beforeEach } from "vitest";
import { auditExportRoutes } from "../routes/auditExport.js";
import { isAppError } from "../errors.js";

interface CapturedRoute {
  method: string;
  path: string;
  preHandler: any[];
  handler: any;
  authPolicy: any;
}

const {
  mockStreamAuditExport,
  mockGetCanonicalAuditEvents,
  mockGetAuditSummary,
  mockCreateSchedule,
  mockListSchedules,
  mockDeleteSchedule,
  mockGetScheduleById,
} = vi.hoisted(() => ({
  mockStreamAuditExport: vi.fn(),
  mockGetCanonicalAuditEvents: vi.fn(() => ({
    events: [],
    warnings: [],
    completenessSummary: {
      totalEvents: 0,
      byStatus: { complete: 0, legacy_partial: 0, source_unavailable: 0 },
      caveats: [],
    },
  })),
  mockGetAuditSummary: vi.fn(() => ({
    totalEvents: 0,
    byAction: {},
    byActorType: {},
    byDay: [],
    topMissions: [],
    warnings: [],
    completenessSummary: {
      totalEvents: 0,
      byStatus: { complete: 0, legacy_partial: 0, source_unavailable: 0 },
      caveats: [],
    },
  })),
  mockCreateSchedule: vi.fn(() => ({ id: "schedule-1", habitatId: "habitat-1" })),
  mockListSchedules: vi.fn(() => []),
  mockDeleteSchedule: vi.fn(() => true),
  mockGetScheduleById: vi.fn(() => ({ id: "schedule-1", habitatId: "habitat-1" })),
}));

const { mockHumanAuth, mockRequireHabitatAccess } = vi.hoisted(() => ({
  mockHumanAuth: vi.fn(),
  mockRequireHabitatAccess: vi.fn(),
}));

const { mockGetHabitatById, mockIsTeamMemberByHabitatId } = vi.hoisted(() => ({
  mockGetHabitatById: vi.fn<() => any>(() => ({ id: "habitat-1", teamId: null })),
  mockIsTeamMemberByHabitatId: vi.fn(() => false),
}));

vi.mock("../services/auditExportService.js", () => ({
  streamAuditExport: mockStreamAuditExport,
  getCanonicalAuditEvents: mockGetCanonicalAuditEvents,
  getAuditSummary: mockGetAuditSummary,
  createSchedule: mockCreateSchedule,
  listSchedules: mockListSchedules,
  deleteSchedule: mockDeleteSchedule,
  getScheduleById: mockGetScheduleById,
}));

vi.mock("../middleware/auth.js", () => ({
  humanAuth: mockHumanAuth,
  agentAuth: async () => {},
  agentOrHumanAuth: async () => {},
  registrationAuth: async () => {},
}));

vi.mock("../middleware/team.js", () => ({
  requireHabitatAccess: mockRequireHabitatAccess,
}));

vi.mock("../repositories/habitat.js", () => ({
  getHabitatById: mockGetHabitatById,
}));

vi.mock("../repositories/teamMember.js", () => ({
  isTeamMemberByHabitatId: mockIsTeamMemberByHabitatId,
}));

async function captureAuditExportRoutes(): Promise<CapturedRoute[]> {
  const routes: CapturedRoute[] = [];
  const fakeFastify: any = {
    addHook: vi.fn(),
    get: vi.fn((path: string, opts: any, handler: any) => {
      const preHandler = opts?.preHandler;
      routes.push({
        method: "GET",
        path,
        preHandler: Array.isArray(preHandler) ? preHandler : preHandler ? [preHandler] : [],
        handler,
        authPolicy: opts?.config?.authPolicy,
      });
    }),
    post: vi.fn((path: string, opts: any, handler: any) => {
      const preHandler = opts?.preHandler;
      routes.push({
        method: "POST",
        path,
        preHandler: Array.isArray(preHandler) ? preHandler : preHandler ? [preHandler] : [],
        handler,
        authPolicy: opts?.config?.authPolicy,
      });
    }),
    delete: vi.fn((path: string, opts: any, handler: any) => {
      const preHandler = opts?.preHandler;
      routes.push({
        method: "DELETE",
        path,
        preHandler: Array.isArray(preHandler) ? preHandler : preHandler ? [preHandler] : [],
        handler,
        authPolicy: opts?.config?.authPolicy,
      });
    }),
  };
  await auditExportRoutes(fakeFastify);
  return routes;
}

describe("auditExportRoutes auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetScheduleById.mockReturnValue({ id: "schedule-1", habitatId: "habitat-1" });
    mockGetHabitatById.mockReturnValue({ id: "habitat-1", teamId: null });
    mockIsTeamMemberByHabitatId.mockReturnValue(false);
  });

  it("requires human auth and habitat access on habitat-scoped audit routes", async () => {
    const { humanAuth } = await import("../middleware/auth.js");
    const { requireHabitatAccess } = await import("../middleware/team.js");
    const routes = await captureAuditExportRoutes();

    const habitatRoutes = routes.filter((route) =>
      route.path.startsWith("/habitats/:habitatId/audit/"),
    );
    expect(habitatRoutes).toHaveLength(5);
    for (const route of habitatRoutes) {
      // Authentication installs from the declared human policy; the captured
      // route-level chain holds the habitat authorization.
      expect(route.authPolicy).toBe("human");
      expect(route.preHandler).toContain(requireHabitatAccess);
    }
  });

  it("authorizes schedule deletion against the schedule habitat", async () => {
    const { humanAuth } = await import("../middleware/auth.js");
    const routes = await captureAuditExportRoutes();
    const route = routes.find((r) => r.method === "DELETE" && r.path === "/audit/schedules/:id");
    expect(route).toBeDefined();
    expect(route!.authPolicy).toBe("human");
    expect(route!.preHandler).toHaveLength(1);

    await route!.preHandler[0](
      {
        params: { id: "schedule-1" },
        user: { id: "user-1", role: "viewer", type: "human" },
      } as any,
      {} as any,
    );

    expect(mockGetScheduleById).toHaveBeenCalledWith("schedule-1");
    expect(mockGetHabitatById).toHaveBeenCalledWith("habitat-1");
  });

  it("denies schedule deletion for non-members of a team habitat", async () => {
    mockGetHabitatById.mockReturnValue({ id: "habitat-1", teamId: "team-1" });
    mockIsTeamMemberByHabitatId.mockReturnValue(false);
    const routes = await captureAuditExportRoutes();
    const route = routes.find((r) => r.method === "DELETE" && r.path === "/audit/schedules/:id");

    try {
      await route!.preHandler[0](
        {
          params: { id: "schedule-1" },
          user: { id: "stranger", role: "viewer", type: "human" },
        } as any,
        {} as any,
      );
      throw new Error("Expected preHandler to reject");
    } catch (err) {
      expect(isAppError(err)).toBe(true);
      if (isAppError(err)) expect(err.statusCode).toBe(403);
    }
  });

  it("accepts canonical export filters and forwards them to the service", async () => {
    const routes = await captureAuditExportRoutes();
    const route = routes.find(
      (r) => r.method === "GET" && r.path === "/habitats/:habitatId/audit/export",
    );

    await route!.handler(
      {
        params: { habitatId: "habitat-1" },
        query: {
          format: "json",
          entityType: "pipeline_event",
          source: "webhook",
          provider: "github",
          preset: "failed_pipelines",
          includeProvenance: "true",
          includeIntegrity: "true",
        },
      },
      {} as any,
    );

    expect(mockStreamAuditExport).toHaveBeenCalledWith(
      "habitat-1",
      expect.objectContaining({
        format: "json",
        entityType: "pipeline_event",
        source: "webhook",
        provider: "github",
        preset: "failed_pipelines",
        includeProvenance: "true",
        includeIntegrity: "true",
      }),
      expect.anything(),
    );
  });

  it("returns canonical audit events with completeness summaries", async () => {
    const routes = await captureAuditExportRoutes();
    const route = routes.find(
      (r) => r.method === "GET" && r.path === "/habitats/:habitatId/audit/events",
    );

    const response = await route!.handler(
      {
        params: { habitatId: "habitat-1" },
        query: { entityType: "task", includeHealthSnapshots: "true" },
      },
      {} as any,
    );

    // The served route reads time bounds as instants.
    expect(mockGetCanonicalAuditEvents).toHaveBeenCalledWith(
      "habitat-1",
      expect.objectContaining({ entityType: "task", includeHealthSnapshots: "true" }),
      true,
    );
    expect(response).toMatchObject({
      events: [],
      warnings: [],
      completenessSummary: { totalEvents: 0 },
    });
  });

  it("rejects schema-invalid summary bounds before calling getAuditSummary", async () => {
    const routes = await captureAuditExportRoutes();
    const route = routes.find(
      (r) => r.method === "GET" && r.path === "/habitats/:habitatId/audit/summary",
    );
    expect(route).toBeDefined();

    const cases: Array<[string, Record<string, unknown>]> = [
      ["repeated since", { since: ["2020-01-01T00:05:00.000Z", "2020-01-01T00:07:00.000Z"] }],
      ["repeated until", { until: ["2020-01-01T00:05:00.000Z", "2020-01-01T00:07:00.000Z"] }],
      ["mixed valid since + repeated until", { since: "2020-01-01T00:05:00.000Z", until: ["a", "b"] }],
      ["mixed repeated since + valid until", { since: ["a", "b"], until: "2020-01-01T00:05:00.000Z" }],
      ["object since", { since: { nested: "value" } }],
      ["number until", { until: 42 }],
      ["null since", { since: null }],
    ];
    for (const [label, query] of cases) {
      try {
        await route!.handler({ params: { habitatId: "habitat-1" }, query }, {} as any);
        throw new Error(`Expected handler to reject ${label}`);
      } catch (err) {
        expect(isAppError(err), label).toBe(true);
        if (isAppError(err)) {
          expect(err.statusCode, label).toBe(400);
          expect(err.code, label).toBe("VALIDATION_ERROR");
        }
      }
    }
    expect(mockGetAuditSummary).not.toHaveBeenCalled();
  });

  it("forwards valid summary bounds to getAuditSummary", async () => {
    const routes = await captureAuditExportRoutes();
    const route = routes.find(
      (r) => r.method === "GET" && r.path === "/habitats/:habitatId/audit/summary",
    );
    await route!.handler(
      {
        params: { habitatId: "habitat-1" },
        query: { since: "2020-01-01T00:05:00.000Z", until: "" },
      },
      {} as any,
    );
    expect(mockGetAuditSummary).toHaveBeenCalledWith(
      "habitat-1",
      "2020-01-01T00:05:00.000Z",
      "",
    );
  });

  it("rejects invalid cron expressions on POST /habitats/:habitatId/audit/schedule before calling createSchedule", async () => {
    const routes = await captureAuditExportRoutes();
    const route = routes.find(
      (r) => r.method === "POST" && r.path === "/habitats/:habitatId/audit/schedule",
    );
    expect(route).toBeDefined();

    for (const invalidCron of ["not a cron", "   ", "0 0 31 2 *"]) {
      try {
        await route!.handler(
          {
            params: { habitatId: "habitat-1" },
            body: { name: "Bad", format: "json", schedule: invalidCron },
          },
          { code: vi.fn().mockReturnThis(), send: vi.fn() } as any,
        );
        throw new Error("Expected handler to reject invalid cron");
      } catch (err) {
        expect(isAppError(err)).toBe(true);
        if (isAppError(err)) expect(err.statusCode).toBe(400);
      }
    }
    expect(mockCreateSchedule).not.toHaveBeenCalled();

    const reply = { code: vi.fn().mockReturnThis(), send: vi.fn() };
    await route!.handler(
      {
        params: { habitatId: "habitat-1" },
        body: { name: "Good", format: "json", schedule: "0 9 * * *" },
      },
      reply as any,
    );
    expect(mockCreateSchedule).toHaveBeenCalledTimes(1);
    expect(reply.code).toHaveBeenCalledWith(201);
  });
});
