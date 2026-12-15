import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { habitats, projectInsights, users } from "../db/schema/index.js";
import { getDb } from "../db/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";

let _insertRun = vi.fn();
let _updateRun = vi.fn();
let _selectAllResult: Array<Record<string, unknown>> = [];
let _getSelectResult: Record<string, unknown> | undefined = undefined;
let _selectGetResult: Record<string, unknown> | undefined = undefined;

function createMockDb() {
  const doInsert = () => {
    const chain = {
      values: (vals: Record<string, unknown>) => {
        _insertRun(vals);
        return chain;
      },
      run: () => {},
    };
    return chain;
  };
  const doSelect = (columnsArg?: Record<string, unknown>) => {
    const isCount = columnsArg && "total" in columnsArg;
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      offset: () => chain,
      all: () => (isCount ? [{ total: _selectAllResult.length }] : _selectAllResult),
      get: () => _getSelectResult,
    };
    return chain;
  };
  const doUpdate = () => {
    const chain = {
      set: () => chain,
      where: () => chain,
      run: () => {
        _updateRun();
      },
    };
    return chain;
  };
  return {
    insert: () => doInsert(),
    select: (arg?: Record<string, unknown>) => doSelect(arg),
    update: () => doUpdate(),
  };
}

// Keep the existing mock fixtures for their original cases.
let realDb: typeof import("../db/index.js") | undefined;
vi.mock("../db/index.js", async (importActual) => {
  const actual = await importActual<typeof import("../db/index.js")>();
  return {
    ...actual,
    getDb: () => (realDb ? realDb.getDb() : createMockDb()),
  };
});


vi.mock("uuid", () => ({ v4: vi.fn(() => realDb ? randomUUID() : "insight-uuid") }));

import {
  createInsight,
  getInsightById,
  getInsightsByHabitat,
  deactivateInsight,
  getRelevantInsights,
} from "../repositories/insight.js";

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "insight-1",
    habitat_id: "habitat-1",
    source_pulse_id: null,
    source_mission: null,
    signal_type: "blocker",
    subject: "Test",
    body: "Body",
    relevance_tags: JSON.stringify(["tag1"]),
    promoted_by: "user-1",
    promoted_at: "2025-01-01",
    is_active: 1,
    created_at: "2025-01-01",
    ...overrides,
  };
}

async function seedInsights() {
  realDb = await vi.importActual<typeof import("../db/index.js")>("../db/index.js");
  await realDb.initTestDb();
  getDb().insert(habitats).values([
    { id: "h1", name: "Target" },
    { id: "h2", name: "Other" },
  ]).run();
  getDb().insert(projectInsights).values([
    { id: "match", habitatId: "h1", signalType: "blocker", subject: "Match",
      relevanceTags: ["tag1"], promotedBy: "tester", promotedAt: "2025-01-01" },
    { id: "active-other-tag", habitatId: "h1", signalType: "question", subject: "Other tag",
      relevanceTags: ["tag2"], promotedBy: "tester", promotedAt: "2025-01-01" },
    { id: "inactive", habitatId: "h1", signalType: "blocker", subject: "Inactive",
      relevanceTags: ["tag1"], isActive: false, promotedBy: "tester", promotedAt: "2025-01-01" },
    { id: "other-habitat", habitatId: "h2", signalType: "question", subject: "Other habitat",
      relevanceTags: ["tag1"], promotedBy: "tester", promotedAt: "2025-01-01" },
  ]).run();
}

describe("insight repository", () => {
  afterEach(() => {
    realDb?.closeDb();
    realDb = undefined;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    _insertRun = vi.fn();
    _updateRun = vi.fn();
    _selectAllResult = [];
    _getSelectResult = undefined;
    _selectGetResult = undefined;
  });

  describe("createInsight", () => {
    it("creates insight with defaults", () => {
      _selectAllResult = [makeRow({ id: "insight-uuid" })];
      const result = createInsight({
        habitatId: "habitat-1",
        signalType: "blocker",
        subject: "Test",
        promotedBy: "user-1",
      });
      expect(result.id).toBe("insight-uuid");
      expect(result.signalType).toBe("blocker");
      expect(result.isActive).toBeTruthy();
      expect(_insertRun).toHaveBeenCalled();
    });

    it("creates insight with optional fields", () => {
      _selectAllResult = [
        makeRow({
          id: "insight-uuid",
          source_pulse_id: "pulse-1",
          source_mission: "m1",
          body: "Custom body",
          relevance_tags: ["a", "b"],
        }),
      ];
      const result = createInsight({
        habitatId: "h1",
        signalType: "question",
        subject: "Q",
        body: "Custom body",
        sourcePulseId: "pulse-1",
        sourceMission: "m1",
        relevanceTags: ["a", "b"],
        promotedBy: "u1",
      });
      expect(result.body).toBe("Custom body");
      expect(result.relevanceTags).toEqual(["a", "b"]);
      expect(result.sourcePulseId).toBe("pulse-1");
    });
  });

  describe("getInsightById", () => {
    it("returns insight when found", () => {
      _selectAllResult = [makeRow()];
      const result = getInsightById("insight-1");
      expect(result).not.toBeNull();
      expect(result!.id).toBe("insight-1");
    });
    it("returns null when not found", () => {
      _selectAllResult = [];
      expect(getInsightById("missing")).toBeNull();
    });
  });

  describe("getInsightsByHabitat", () => {
    it("returns insights with total", () => {
      _selectAllResult = [makeRow()];
      const result = getInsightsByHabitat("habitat-1");
      expect(result.insights).toHaveLength(1);
      expect(result.total).toBe(1);
    });

    it("filters by signalType", async () => {
      await seedInsights();
      const result = getInsightsByHabitat("h1", { signalType: "question" });
      expect(result.total).toBe(1);
      expect(result.insights.map(insight => insight.id)).toEqual(["active-other-tag"]);
    });

    it("filters by isActive", async () => {
      await seedInsights();
      const result = getInsightsByHabitat("h1", { isActive: false });
      expect(result.total).toBe(1);
      expect(result.insights.map(insight => insight.id)).toEqual(["inactive"]);
    });
  });

  describe("deactivateInsight", () => {
    it("deactivates and returns true", () => {
      _selectAllResult = [makeRow()];
      expect(deactivateInsight("insight-1")).toBe(true);
      expect(_updateRun).toHaveBeenCalled();
    });
    it("returns false when insight not found", () => {
      _selectAllResult = [];
      expect(deactivateInsight("missing")).toBe(false);
      expect(_updateRun).not.toHaveBeenCalled();
    });
  });

  describe("getRelevantInsights", () => {
    it("returns empty when no tags", () => {
      expect(getRelevantInsights("h1", [])).toEqual({ insights: [], total: 0 });
    });
    it("returns matching insights", async () => {
      await seedInsights();
      const res = getRelevantInsights("h1", ["tag1"]);
      expect(res.total).toBe(1);
      expect(res.insights.map(insight => insight.id)).toEqual(["match"]);
    });
    it("returns empty when no matches", async () => {
      await seedInsights();
      expect(getRelevantInsights("h1", ["unknown"])).toEqual({ insights: [], total: 0 });
    });
  });
});

describe("GET /habitats/:habitatId/insights", () => {
  let app: HttpRuntimeHandle;
  let headers: Record<string, string>;
  let tagIds: string[];
  let plainIds: string[];
  const get = (path: string) => app.inject({ method: "GET", url: `/api/habitats/${path}`, headers });
  const expectPage = async (path: string, expected: string[], total: number) => {
    const res = await get(path);
    expect(res.statusCode, path).toBe(200);
    expect(res.json().items.map((r: { id: string }) => r.id)).toEqual(expected);
    expect(res.json().total).toBe(total);
  };

  beforeAll(async () => {
    realDb = await vi.importActual<typeof import("../db/index.js")>("../db/index.js");
    await realDb.initTestDb();
    getDb().insert(users).values({ id: "u-paging", username: "u-paging", passwordHash: "h", role: "editor" }).run();
    headers = { authorization: `Bearer ${jwt.sign({ sub: "u-paging", username: "u-paging", role: "editor" }, getJwtSecret(), { issuer: "orcy" })}` };
    getDb().insert(habitats).values([{ id: "h-60", name: "H60" }, { id: "h-205", name: "H205" }]).run();
    const seed = (hid: string, count: number, tag: string) =>
      Array.from({ length: count }, (_, i) => {
        const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
        return { id: `${hid}-${String(i).padStart(3, "0")}`, habitatId: hid, signalType: "finding", subject: `S${i}`, body: "", relevanceTags: [tag], promotedBy: "u-paging", promotedAt: ts, isActive: true, createdAt: ts };
      });
    const rows60 = seed("h-60", 60, "t60");
    getDb().insert(projectInsights).values([...rows60, ...seed("h-205", 205, "t205")]).run();
    tagIds = rows60.map((r) => r.id);
    plainIds = tagIds.toReversed();
    app = await createHttpApplication({ logger: false });
    await app.installPluginRoutes([]);
    await app.finalize();
  });

  afterAll(async () => {
    await app?.close();
    realDb?.closeDb();
    realDb = undefined;
  });

  it.each([
    "limit=-1", "limit=0", "limit=abc", "limit=1.5", "limit=201",
    "limit=0x10", "limit=1e2", "offset=-1", "offset=abc", "offset=1.5",
  ])("rejects %s with 400 VALIDATION_ERROR on both branches", async (param) => {
    for (const prefix of ["", "tags=t60&"]) {
      const res = await get(`h-60/insights?${prefix}${param}`);
      expect(res.statusCode, `${prefix}${param}`).toBe(400);
      expect(res.json().code, `${prefix}${param}`).toBe("VALIDATION_ERROR");
    }
  });

  it("caps limit=200 on >200 matching insights and keeps full total on both branches", async () => {
    for (const query of ["limit=200", "tags=t205&limit=200"]) {
      const res = await get(`h-205/insights?${query}`);
      expect(res.statusCode, query).toBe(200);
      expect(res.json().items).toHaveLength(200);
      expect(res.json().total).toBe(205);
    }
  });

  it("preserves default limits (50 plain, 5 with tags) and full total on 60 insights", async () => {
    await expectPage("h-60/insights", plainIds.slice(0, 50), 60);
    await expectPage("h-60/insights?tags=t60", tagIds.slice(0, 5), 60);
  });

  it("applies valid limit and offset in existing order with full total on both branches", async () => {
    await expectPage("h-60/insights?tags=t60&limit=5&offset=55", tagIds.slice(55, 60), 60);
    await expectPage("h-60/insights?limit=7&offset=10", plainIds.slice(10, 17), 60);
  });

  it.each(["tags=a&tags=b", "tags=t60&tags=t60"])("rejects repeated %s on both prefixes", async (q) => {
    for (const prefix of ["/api", "/api/v1"]) {
      const res = await app.inject({ method: "GET", url: `${prefix}/habitats/h-60/insights?${q}`, headers });
      const label = `${prefix} ${q}`;
      expect(res.statusCode, `${label} ${res.body}`).toBe(400);
      expect(res.json().code, label).toBe("VALIDATION_ERROR");
    }
  });

  it("splits comma-separated tags and rejects more than 100", async () => {
    await expectPage("h-60/insights?tags=none,t60", tagIds.slice(0, 5), 60);
    const tags = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`).join(",");
    expect((await get(`h-60/insights?tags=${tags(100)}`)).statusCode).toBe(200);
    const res = await get(`h-60/insights?tags=${tags(101)}`);
    expect([res.statusCode, res.json().code]).toEqual([400, "VALIDATION_ERROR"]);
  });
});
