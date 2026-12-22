import { randomUUID } from "node:crypto";
import { SIGNAL_TYPES } from "@orcy/shared";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { habitats, projectInsights, users } from "../db/schema/index.js";
import { getDb } from "../db/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { createColumn } from "../repositories/column.js";
import { createMission } from "../repositories/mission.js";
import { createPulse } from "../repositories/pulse.js";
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
    habitatId: "habitat-1",
    sourcePulseId: null,
    sourceMission: null,
    signalType: "blocker",
    subject: "Test",
    body: "Body",
    relevanceTags: ["tag1"],
    promotedBy: "user-1",
    promotedAt: "2025-01-01",
    isActive: true,
    createdAt: "2025-01-01",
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
          sourcePulseId: "pulse-1",
          sourceMission: "m1",
          body: "Custom body",
          relevanceTags: ["a", "b"],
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
    getDb().insert(habitats).values({ id: "h-928", name: "H928" }).run();
    const filterRow = (id: string, signalType: string, isActive: boolean, minute: number) => ({
      id, habitatId: "h-928", signalType, subject: id, body: "", relevanceTags: [], promotedBy: "u-paging",
      promotedAt: new Date(Date.UTC(2025, 5, 1, 0, minute)).toISOString(), isActive,
    });
    getDb().insert(projectInsights).values([
      filterRow("a-finding", "finding", true, 1), filterRow("a-question", "question", true, 2),
      filterRow("i-finding", "finding", false, 3), filterRow("i-question", "question", false, 4),
    ]).run();
    getDb().insert(habitats).values([{ id: "h-877", name: "H877" }, { id: "h-tie", name: "HTie" }]).run();
    const orderedRow = (id: string, habitatId: string, tag: string, minute: number) => ({
      id, habitatId, signalType: "finding", subject: id, body: "", relevanceTags: [tag], promotedBy: "u-paging",
      promotedAt: new Date(Date.UTC(2026, 1, 1, 0, minute)).toISOString(), isActive: true,
    });
    getDb().insert(projectInsights).values([
      orderedRow("r2", "h-877", "t877", 1), orderedRow("r6", "h-877", "t877", 4), orderedRow("r3", "h-877", "t877", 1),
      orderedRow("r1", "h-877", "t877", 0), orderedRow("r5", "h-877", "t877", 3), orderedRow("r4", "h-877", "t877", 2),
      orderedRow("e3", "h-tie", "tie", 10), orderedRow("e1", "h-tie", "tie", 10), orderedRow("e5", "h-tie", "tie", 10),
      orderedRow("e2", "h-tie", "tie", 10), orderedRow("e4", "h-tie", "tie", 10),
    ]).run();
    getDb().insert(habitats).values({ id: "h-instant", name: "HInstant" }).run();
    const instantRow = (id: string, promotedAt: string) => ({
      id, habitatId: "h-instant", signalType: "finding", subject: id, body: "", relevanceTags: ["instant"],
      promotedBy: "u-paging", promotedAt, isActive: true,
    });
    getDb().insert(projectInsights).values([
      instantRow("tie-z", "2026-06-09T13:00:00.000Z"),
      instantRow("new-offset", "2026-06-09T10:00:00.000-04:00"),
      instantRow("old-date", "2026-06-08"),
      instantRow("tie-a", "2026-06-09T18:30:00.000+05:30"),
      instantRow("sub-ms", "2026-06-09T13:00:00.0009Z"),
    ]).run();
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
    await expectPage("h-60/insights?tags=t60", plainIds.slice(0, 5), 60);
  });

  it("applies valid limit and offset in total order with full total on both branches", async () => {
    await expectPage("h-60/insights?tags=t60&limit=5&offset=55", plainIds.slice(55, 60), 60);
    await expectPage("h-60/insights?limit=7&offset=10", plainIds.slice(10, 17), 60);
  });

  it("returns the same newest-first order on plain and tag-filtered lists", async () => {
    const plain = await get("h-877/insights?limit=6");
    const tags = await get("h-877/insights?tags=t877&limit=6");
    expect(plain.json().items.map((r: { id: string }) => r.id)).toEqual(["r6", "r5", "r4", "r3", "r2", "r1"]);
    expect(tags.json().items).toEqual(plain.json().items);
    expect([plain.json().total, tags.json().total]).toEqual([6, 6]);
  });

  it("pages equal-promotedAt rows by id DESC on both branches", async () => {
    const expected = ["e5", "e4", "e3", "e2", "e1"];
    for (const prefix of ["", "tags=tie&"]) {
      const pages = await Promise.all(
        [0, 2, 4].map((offset) => get(`h-tie/insights?${prefix}limit=2&offset=${offset}`)),
      );
      for (const page of pages) expect([page.statusCode, page.json().total]).toEqual([200, 5]);
      const ids = pages.flatMap((page) => page.json().items.map((r: { id: string }) => r.id));
      expect(ids, prefix).toEqual(expected);
      expect(new Set(ids).size, prefix).toBe(5);
    }
  });

  it("orders canonical, offset, date-only and submillisecond spellings by instant on both branches", async () => {
    const expected = ["new-offset", "sub-ms", "tie-z", "tie-a", "old-date"];
    const plain = await get("h-instant/insights?limit=5");
    const tags = await get("h-instant/insights?tags=instant&limit=5");
    expect(plain.json().items.map((r: { id: string }) => r.id)).toEqual(expected);
    expect(tags.json().items).toEqual(plain.json().items);
    expect([plain.json().total, tags.json().total]).toEqual([5, 5]);
  });

  it.each(["tags=a&tags=b", "tags=t60&tags=t60"])("rejects repeated %s on both prefixes", async (q) => {
    for (const prefix of ["/api", "/api/v1"]) {
      const res = await app.inject({ method: "GET", url: `${prefix}/habitats/h-60/insights?${q}`, headers });
      const label = `${prefix} ${q}`;
      expect(res.statusCode, `${label} ${res.body}`).toBe(400);
      expect(res.json().code, label).toBe("VALIDATION_ERROR");
    }
  });

  it.each([
    "signalType=finding&signalType=question", "signalType=finding&signalType=finding", "signalType=", "signalType=nope",
    "isActive=true&isActive=false", "isActive=true&isActive=true", "isActive=yes", "isActive=1", "isActive=TRUE", "isActive=",
  ])("rejects malformed %s with 400 VALIDATION_ERROR on both prefixes", async (q) => {
    for (const prefix of ["/api", "/api/v1"]) {
      const res = await app.inject({ method: "GET", url: `${prefix}/habitats/h-928/insights?${q}`, headers });
      const label = `${prefix} ${q}`;
      expect(res.statusCode, `${label} ${res.body}`).toBe(400);
      expect(res.json().code, label).toBe("VALIDATION_ERROR");
    }
  });

  it("validates canonical types, valid filters and an absent filter", async () => {
    for (const signalType of SIGNAL_TYPES) {
      const res = await get(`h-928/insights?signalType=${signalType}`);
      expect(res.statusCode, signalType).toBe(200);
    }
    await expectPage("h-928/insights", ["i-question", "i-finding", "a-question", "a-finding"], 4);
    await expectPage("h-928/insights?signalType=finding", ["i-finding", "a-finding"], 2);
    await expectPage("h-928/insights?signalType=question", ["i-question", "a-question"], 2);
    await expectPage("h-928/insights?isActive=true", ["a-question", "a-finding"], 2);
    await expectPage("h-928/insights?isActive=false", ["i-question", "i-finding"], 2);
  });

  it("validates supplied filters on the tags branch without applying them", async () => {
    const withTags = await get("h-60/insights?tags=t60");
    for (const q of ["signalType=finding", "isActive=true"]) {
      const ok = await get(`h-60/insights?tags=t60&${q}`);
      expect([ok.statusCode, ok.json()], q).toEqual([200, withTags.json()]);
    }
    for (const q of ["tags=t60&signalType=nope", "tags=t60&isActive=yes"]) {
      const bad = await get(`h-60/insights?${q}`);
      expect([bad.statusCode, bad.json().code], q).toEqual([400, "VALIDATION_ERROR"]);
    }
  });

  it("splits comma-separated tags and rejects more than 100", async () => {
    await expectPage("h-60/insights?tags=none,t60", plainIds.slice(0, 5), 60);
    const tags = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`).join(",");
    expect((await get(`h-60/insights?tags=${tags(100)}`)).statusCode).toBe(200);
    const res = await get(`h-60/insights?tags=${tags(101)}`);
    expect([res.statusCode, res.json().code]).toEqual([400, "VALIDATION_ERROR"]);
  });

  it.each([
    "tags", "tags=", "tags=,", "tags=,%20", "tags=%20,%20", "tags=,,", "tags=%20", "tags=+",
  ])("rejects tagless %s with 400 VALIDATION_ERROR on both prefixes", async (q) => {
    for (const prefix of ["/api", "/api/v1"]) {
      const res = await app.inject({ method: "GET", url: `${prefix}/habitats/h-60/insights?${q}`, headers });
      const label = `${prefix} ?${q}`;
      expect(res.statusCode, `${label} ${res.body}`).toBe(400);
      expect(res.json().code, label).toBe("VALIDATION_ERROR");
    }
  });

  it.each([
    "tags=,t60", "tags=t60,", "tags=%20,t60%20", "tags=,,t60,,", "tags=%20%20t60%20",
  ])("treats blank-tolerant %s like canonical tags=t60 on both prefixes", async (q) => {
    for (const prefix of ["/api", "/api/v1"]) {
      const canonical = await app.inject({ method: "GET", url: `${prefix}/habitats/h-60/insights?tags=t60`, headers });
      const res = await app.inject({ method: "GET", url: `${prefix}/habitats/h-60/insights?${q}`, headers });
      const label = `${prefix} ?${q}`;
      expect(res.statusCode, `${label} ${res.body}`).toBe(200);
      expect(res.json().items.map((r: { id: string }) => r.id), label).toEqual(canonical.json().items.map((r: { id: string }) => r.id));
      expect(res.json().total, label).toBe(canonical.json().total);
    }
  });

  it("keeps omitted tags unfiltered and the repeated/>100-tag 400 contract on both prefixes", async () => {
    const tags100 = Array.from({ length: 100 }, (_, i) => `t${i}`).join(",");
    const tags101 = Array.from({ length: 101 }, (_, i) => `t${i}`).join(",");
    for (const prefix of ["/api", "/api/v1"]) {
      const omitted = await app.inject({ method: "GET", url: `${prefix}/habitats/h-60/insights`, headers });
      expect(omitted.statusCode, `${prefix} omitted`).toBe(200);
      expect(omitted.json().items.map((r: { id: string }) => r.id), `${prefix} omitted`).toEqual(plainIds.slice(0, 50));
      expect(omitted.json().total, `${prefix} omitted`).toBe(60);
      for (const q of [`tags=${tags101}`, "tags=t60&tags=t60"]) {
        const bad = await app.inject({ method: "GET", url: `${prefix}/habitats/h-60/insights?${q}`, headers });
        expect([bad.statusCode, bad.json().code], `${prefix} ${q.slice(0, 24)}`).toEqual([400, "VALIDATION_ERROR"]);
      }
      const atBound = await app.inject({ method: "GET", url: `${prefix}/habitats/h-60/insights?tags=${tags100}`, headers });
      expect(atBound.statusCode, `${prefix} 100 tags`).toBe(200);
    }
  });

  it("serves the stored twelve fields on the create response, plain list and tag list", async () => {
    const column = createColumn({ habitatId: "h-60", name: "Wire" });
    const mission = createMission({ habitatId: "h-60", columnId: column.id, title: "Wire mission", createdBy: "u-paging" });
    const pulse = createPulse({
      habitatId: "h-60", missionId: mission.id, scope: "mission", fromType: "human",
      fromId: "u-paging", signalType: "finding", subject: "Wire signal", body: "Wire body",
    });
    const createRes = await app.inject({
      method: "POST", url: "/api/habitats/h-60/insights", headers,
      payload: { sourcePulseId: pulse.id, subject: "Wire insight", body: "Insight body", relevanceTags: ["wire-931"] },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const served = createRes.json().insight;
    const stored = getDb().select().from(projectInsights)
      .where(eq(projectInsights.id, served.id)).all()[0];
    expect(served).toEqual(stored);
    const plainRes = await get("h-60/insights");
    expect(plainRes.json().items.find((r: { id: string }) => r.id === served.id)).toEqual(stored);
    const tagRes = await get("h-60/insights?tags=wire-931");
    expect(tagRes.json().items).toEqual([stored]);
  });

  it("deactivates for the promoter and rejects other promoters, habitats and unknown insights", async () => {
    getDb().insert(users).values({ id: "u-other-promoter", username: "u-other-promoter", passwordHash: "h", role: "editor" }).run();
    const otherHeaders = { authorization: `Bearer ${jwt.sign(
      { sub: "u-other-promoter", username: "u-other-promoter", role: "editor" }, getJwtSecret(), { issuer: "orcy" },
    )}` };
    const insight = createInsight({
      habitatId: "h-60", signalType: "finding", subject: "Deactivate me", promotedBy: "u-paging",
    });
    const del = (path: string, hdrs = headers) =>
      app.inject({ method: "DELETE", url: `/api/habitats/${path}`, headers: hdrs });
    const ok = await del(`h-60/insights/${insight.id}`);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({ success: true });
    expect((await del(`h-60/insights/${insight.id}`, otherHeaders)).statusCode).toBe(403);
    expect((await del(`h-205/insights/${insight.id}`)).statusCode).toBe(404);
    expect((await del("h-60/insights/unknown-insight")).statusCode).toBe(404);
    const list = await get("h-60/insights");
    const row = list.json().items.find((r: { id: string }) => r.id === insight.id);
    expect(row).toMatchObject({ id: insight.id, isActive: false });
  });
});
