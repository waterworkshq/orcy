import { createColumn } from "../repositories/column.js";
import { createMission } from "../repositories/mission.js";
import { createTask } from "../repositories/task.js";
import { randomUUID } from "node:crypto";
import { getDb } from "../db/index.js";
import { createHabitat } from "../repositories/habitat.js";
import { pulses, pulseCursors } from "../db/schema/index.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

let _insertValues: Record<string, unknown> = {};
let _insertReturnAll: Array<Record<string, unknown>> = [];
let _selectAllResult: Array<Record<string, unknown>> = [];
let _selectAllQueue: Array<Array<Record<string, unknown>>> = [];
let _selectGetResult: Record<string, unknown> | undefined = undefined;
let _selectSingleResult: Record<string, unknown> | undefined = undefined;
let _selectCountResult = 0;
let _updateRun = vi.fn();
let _deleteRun = vi.fn();
let _insertRun = vi.fn();

type DbChain = Record<string, unknown>;

function createMockDb() {
  const doInsert = () => {
    const chain: DbChain = {
      values: (vals: Record<string, unknown>) => {
        _insertValues = { ...vals };
        _insertRun(vals);
        return chain;
      },
      returning: () => chain,
      onConflictDoUpdate: () => chain,
      run: () => {},
      all: () => _insertReturnAll,
    };
    return chain;
  };
  const doSelect = () => {
    const chain: DbChain = {
      from: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      groupBy: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      offset: () => chain,
      all: () => (_selectAllQueue.length ? _selectAllQueue.shift()! : _selectAllResult),
      get: () => _selectGetResult,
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
  const doDelete = () => {
    const chain = {
      where: () => chain,
      run: () => {
        _deleteRun();
      },
    };
    return chain;
  };
  return {
    insert: () => doInsert(),
    select: () => doSelect(),
    update: () => doUpdate(),
    delete: () => doDelete(),
  };
}

let realDb: typeof import("../db/index.js") | undefined;
vi.mock("../db/index.js", () => ({
  getDb: () => realDb ? realDb.getDb() : createMockDb(),
}));

vi.mock("uuid", () => ({ v4: vi.fn(() => realDb ? randomUUID() : "pulse-uuid") }));

import {
  createPulse,
  getPulseById,
  getPulsesByMission,
  getPulsesByHabitat,
  getPulseCountsByMission,
  deletePulse,
  getHighlightPulses,
  getLatestSummaryPulse,
  getNewPulseCount,
  getReplies,
  updateLinkedTask,
  getCursor,
  updateCursor,
  getPulseDigest,
  getHabitatPulseDigest,
} from "../repositories/pulse.js";

function makeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "p1",
    mission_id: "m1",
    habitat_id: "h1",
    scope: "mission",
    from_type: "agent",
    from_id: "a1",
    to_type: "agent",
    to_id: "a2",
    signal_type: "blocker",
    subject: "Test",
    body: "Body",
    task_id: "t1",
    reply_to_id: null,
    linked_task_id: null,
    metadata: "{}",
    created_at: "2025-01-01T00:00:00Z",
    pinned: 0,
    is_auto: 0,
    ...overrides,
  };
}

async function seedPulseContext() {
  realDb = await vi.importActual<typeof import("../db/index.js")>("../db/index.js");
  await realDb.initTestDb();
  const { id: habitatId } = createHabitat({ name: "Pulse tests" });
  const { id: columnId } = createColumn({ habitatId, name: "Todo" });
  const { id: missionId } = createMission({ habitatId, columnId, title: "Signals", createdBy: "tester" });
  const task = createTask({ missionId, title: "Target", createdBy: "tester" });
  const otherTask = createTask({ missionId, title: "Other", createdBy: "tester" });
  const input = {
    scope: "mission", habitatId, missionId, signalType: "blocker", subject: "Signal",
    fromType: "human", fromId: "tester",
  } as const;
  return { missionId, task, otherTask, input };
}

describe("pulse repository", () => {
  afterEach(() => {
    realDb?.closeDb();
    realDb = undefined;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    _insertValues = {};
    _insertReturnAll = [];
    _selectAllResult = [];
    _selectAllQueue = [];
    _selectGetResult = undefined;
    _selectSingleResult = undefined;
    _selectCountResult = 0;
    _updateRun = vi.fn();
    _deleteRun = vi.fn();
    _insertRun = vi.fn();
  });

  describe("createPulse", () => {
    const validMissionInput = {
      scope: "mission" as const,
      missionId: "m1",
      habitatId: "h1",
      signalType: "blocker" as const,
      subject: "S",
      fromType: "agent" as const,
      fromId: "a1",
    };

    it("creates mission-scoped pulse", () => {
      _insertReturnAll = [makeRow()];
      const r = createPulse(validMissionInput);
      expect(r.id).toBe("p1");
      expect(r.signalType).toBe("blocker");
      expect(r.missionId).toBe("m1");
      expect(_insertRun).toHaveBeenCalled();
    });

    it("creates mission-scoped pulse with v0.20 experience signalType", () => {
      _insertReturnAll = [
        makeRow({ signal_type: "experience", metadata: '{"implicit":true,"experience":"stuck"}' }),
      ];
      const r = createPulse({
        ...validMissionInput,
        signalType: "experience",
        metadata: { implicit: true, experience: "stuck" },
      });
      expect(r.signalType).toBe("experience");
      expect(_insertValues).toEqual(expect.objectContaining({ signalType: "experience" }));
    });

    it("throws when mission scope missing missionId", () => {
      expect(() =>
        createPulse({
          scope: "mission",
          signalType: "blocker",
          subject: "X",
          fromType: "agent",
          fromId: "a1",
        } as any),
      ).toThrow("missionId is required");
    });

    it("throws when habitat scope has missionId", () => {
      expect(() =>
        createPulse({
          scope: "habitat",
          habitatId: "h1",
          missionId: "m1",
          signalType: "blocker",
          subject: "X",
          fromType: "agent",
          fromId: "a1",
        } as any),
      ).toThrow("missionId must not be provided for habitat-scoped signals");
    });

    it("throws when habitat scope missing habitatId", () => {
      expect(() =>
        createPulse({
          scope: "habitat",
          signalType: "blocker",
          subject: "X",
          fromType: "agent",
          fromId: "a1",
        } as any),
      ).toThrow("habitatId is required");
    });

    it("falls back to SELECT on the same client when returning() is empty", () => {
      // SQLite's RETURNING clause is reliable — this branch is unreachable in
      // production. The `createPulseWithClient` fallback uses the SAME client
      // (not `getDb()`) so the SELECT runs inside the caller's transaction
      // when one is open. This preserves the original `createPulse` contract
      // while remaining correct under `db.transaction((tx) => …)`.
      _insertReturnAll = [];
      _selectAllResult = [makeRow({ id: "pulse-uuid" })];
      const r = createPulse(validMissionInput);
      expect(r.id).toBe("pulse-uuid");
    });

    it("validates defaults are applied", async () => {
      const { input } = await seedPulseContext();
      const pulse = createPulse(input);
      expect(getPulseById(pulse.id)).toMatchObject({
        body: "", createdAt: expect.any(String), isAuto: false, pinned: 0,
      });
    });
  });

  describe("getPulseById", () => {
    it("returns pulse when found", async () => {
      const { input } = await seedPulseContext();
      const other = createPulse({ ...input, subject: "Other" });
      const target = createPulse(input);
      expect(getPulseById(target.id)).toMatchObject({ id: target.id, subject: "Signal" });
      expect(getPulseById(other.id)).toMatchObject({ id: other.id, subject: "Other" });
    });
    it("returns null when not found", () => {
      _selectAllResult = [];
      expect(getPulseById("x")).toBeNull();
    });
  });

  describe("getPulsesByMission", () => {
    it("filters by signalType", async () => {
      const { input, missionId } = await seedPulseContext();
      createPulse(input);
      const target = createPulse({ ...input, signalType: "question" });
      const result = getPulsesByMission(missionId, { signalType: "question" });
      expect(result.total).toBe(1);
      expect(result.pulses.map(pulse => pulse.id)).toEqual([target.id]);
    });
    it("returns experience-signal pulses (v0.20 widening)", () => {
      _selectAllResult = [makeRow({ signal_type: "experience" })];
      _selectGetResult = { total: 1 };
      const r = getPulsesByMission("m1", { signalType: "experience" });
      expect(r.pulses[0].signalType).toBe("experience");
    });
    it("filters by taskId for task-scoped timeline summaries", async () => {
      const { input, missionId, task, otherTask } = await seedPulseContext();
      const target = createPulse({ ...input, signalType: "experience", taskId: task.id });
      createPulse({ ...input, signalType: "experience", taskId: otherTask.id });
      createPulse({ ...input, taskId: task.id });
      const result = getPulsesByMission(missionId, { signalType: "experience", taskId: task.id });
      expect(result.total).toBe(1);
      expect(result.pulses.map(pulse => pulse.id)).toEqual([target.id]);
    });
    it("returns empty when no pulses", () => {
      _selectAllResult = [];
      _selectGetResult = { total: 0 };
      const r = getPulsesByMission("m1");
      expect(r.pulses).toEqual([]);
      expect(r.total).toBe(0);
    });
  });

  describe("getPulsesByHabitat", () => {
    it("returns habitat pulses", () => {
      _selectAllQueue = [[{ total: 1 }], [makeRow({ scope: "habitat" })]];
      const r = getPulsesByHabitat("h1");
      expect(r.pulses).toHaveLength(1);
      expect(r.total).toBe(1);
    });
  });

  describe("getPulseCountsByMission", () => {
    it("returns zeroed counts when empty", () => {
      _selectAllResult = [];
      const r = getPulseCountsByMission("m1");
      expect(r.finding).toBe(0);
      expect(r.blocker).toBe(0);
      expect(r.question).toBe(0);
      expect(r.experience).toBe(0);
    });
    it("returns correct counts", () => {
      _selectAllResult = [
        { signalType: "blocker", total: 3 },
        { signalType: "question", total: 1 },
        { signalType: "experience", total: 2 },
      ];
      const r = getPulseCountsByMission("m1");
      expect(r.blocker).toBe(3);
      expect(r.question).toBe(1);
      expect(r.experience).toBe(2);
      expect(r.finding).toBe(0);
    });
  });

  describe("deletePulse", () => {
    it("deletes existing pulse and returns true", () => {
      // deletePulseWithClient's existence check selects via the passed client.
      _selectGetResult = makeRow();
      expect(deletePulse("p1")).toBe(true);
      expect(_deleteRun).toHaveBeenCalled();
    });
    it("returns false when pulse not found", () => {
      _selectGetResult = undefined;
      expect(deletePulse("x")).toBe(false);
    });
  });

  describe("getHighlightPulses", () => {
    it("returns top directive/blocker pulses", async () => {
      const { input, missionId } = await seedPulseContext();
      getDb().insert(pulses).values([
        { ...input, id: "older", createdAt: "2025-01-01" },
        { ...input, id: "newer", signalType: "directive", createdAt: "2025-01-02" },
        { ...input, id: "excluded", signalType: "question", createdAt: "2025-01-03" },
      ]).run();
      expect(getHighlightPulses(missionId).map(pulse => pulse.id)).toEqual(["newer", "older"]);
    });
    it("keeps Mission highlights when reader info is supplied", async () => {
      const { input, missionId } = await seedPulseContext();
      const directive = createPulse({ ...input, signalType: "directive", toType: "human", toId: "u1" });
      createPulse({ ...input, signalType: "question", toType: "human", toId: "u1" });
      const other = createPulse({ ...input, toType: "human", toId: "u2" });
      expect(getHighlightPulses(missionId, "human", "u1").map(pulse => pulse.id).sort())
        .toEqual([directive.id, other.id].sort());
    });
    it("returns empty when no highlights", () => {
      _selectAllResult = [];
      expect(getHighlightPulses("m1")).toEqual([]);
    });
  });

  describe("getLatestSummaryPulse", () => {
    it("returns latest non-auto pulse", async () => {
      const { input, missionId } = await seedPulseContext();
      getDb().insert(pulses).values([
        { ...input, id: "older", createdAt: "2025-01-01" },
        { ...input, id: "latest", createdAt: "2025-01-02" },
        { ...input, id: "auto", isAuto: true, createdAt: "2025-01-03" },
      ]).run();
      expect(getLatestSummaryPulse(missionId)?.id).toBe("latest");
    });
    it("returns null when no non-auto pulses", () => {
      _selectAllResult = [];
      expect(getLatestSummaryPulse("m1")).toBeNull();
    });
  });

  describe("getNewPulseCount", () => {
    it("returns count since timestamp", async () => {
      const { input, missionId } = await seedPulseContext();
      getDb().insert(pulses).values([
        { ...input, id: "older", createdAt: "2025-01-01" },
        { ...input, id: "equal", createdAt: "2025-01-02" },
        { ...input, id: "after", createdAt: "2025-01-03" },
      ]).run();
      expect(getNewPulseCount(missionId, "2025-01-02")).toBe(1);
    });
  });

  describe("getReplies", () => {
    it("returns replies ordered by newest", async () => {
      const { input } = await seedPulseContext();
      const parent = createPulse(input);
      const other = createPulse(input);
      getDb().insert(pulses).values([
        { ...input, id: "first", replyToId: parent.id, createdAt: "2025-01-01" },
        { ...input, id: "second", replyToId: parent.id, createdAt: "2025-01-02" },
        { ...input, id: "unrelated", replyToId: other.id, createdAt: "2025-01-03" },
      ]).run();
      expect(getReplies(parent.id).map(pulse => pulse.id)).toEqual(["second", "first"]);
    });
  });

  describe("updateLinkedTask", () => {
    it("updates linked task on pulse", async () => {
      const { input, task } = await seedPulseContext();
      const target = createPulse(input);
      const other = createPulse(input);
      expect(getPulseById(target.id)?.linkedTaskId).toBeNull();
      updateLinkedTask(target.id, task.id);
      expect(getPulseById(target.id)?.linkedTaskId).toBe(task.id);
      expect(getPulseById(other.id)?.linkedTaskId).toBeNull();
    });
  });

  describe("getCursor", () => {
    it("returns lastCheckedAt when cursor exists", () => {
      _selectAllResult = [{ lastCheckedAt: "2025-01-01T00:00:00Z" }];
      expect(getCursor("m1", "human", "u1")).toBe("2025-01-01T00:00:00Z");
    });
    it("returns null when no cursor", () => {
      _selectGetResult = undefined;
      expect(getCursor("m1", "human", "u1")).toBeNull();
    });
  });

  describe("updateCursor", () => {
    it("upserts cursor", async () => {
      const { missionId } = await seedPulseContext();
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2025-01-01T00:00:00.000Z"));
        updateCursor(missionId, "human", "u1", "mission");
        expect(getCursor(missionId, "human", "u1")).toBe("2025-01-01T00:00:00.000Z");
        vi.setSystemTime(new Date("2025-01-02T00:00:00.000Z"));
        updateCursor(missionId, "human", "u1", "mission");
        expect(getCursor(missionId, "human", "u1")).toBe("2025-01-02T00:00:00.000Z");
        expect(getDb().select().from(pulseCursors).all()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("getPulseDigest", () => {
    it("builds digest with zero new signals", () => {
      _selectAllQueue = [[], [{ total: 0 }], [], [], []];
      const digest = getPulseDigest("m1", "human", "u1");
      expect(digest.newSinceLastCheck).toBe(0);
      expect(digest.highlights).toEqual([]);
      expect(digest.summary).toBe("No signals yet.");
      expect(_insertRun).toHaveBeenCalled(); // updateCursor
    });

    it("builds digest with signals present", () => {
      _selectAllQueue = [
        [],
        [{ total: 4 }],
        [
          { signalType: "blocker", total: 3 },
          { signalType: "experience", total: 1 },
        ],
        [
          makeRow({ signal_type: "blocker", id: "highlight-pulse" }),
          makeRow({
            signal_type: "experience",
            id: "stuck-pulse",
            subject: "Agent got stuck",
            metadata: JSON.stringify({ experience: "stuck" }),
          }),
        ],
      ];
      const digest = getPulseDigest("m1", "human", "u1");
      expect(digest.newSinceLastCheck).toBe(4);
      expect(digest.counts.blocker).toBe(3);
      expect(digest.counts.experience).toBe(1);
      expect(digest.highlights[0].id).toBe("highlight-pulse");
      expect(digest.highlights[1].id).toBe("stuck-pulse");
      expect(digest.summary).toBe("4 signals: 3 blockers, 1 experiences.");
    });

    it("builds habitat digest with experience counts", () => {
      _selectAllQueue = [
        [],
        [{ total: 2 }],
        [
          { signalType: "experience", total: 1 },
          { signalType: "question", total: 1 },
        ],
        [
          makeRow({
            scope: "habitat",
            signal_type: "experience",
            id: "stuck-habitat-pulse",
            metadata: JSON.stringify({ experience: "stuck" }),
          }),
        ],
      ];

      const digest = getHabitatPulseDigest("h1", "human", "u1");

      expect(digest.newSinceLastCheck).toBe(2);
      expect(digest.counts.experience).toBe(1);
      expect(digest.counts.question).toBe(1);
      expect(digest.highlights[0].id).toBe("stuck-habitat-pulse");
      expect(digest.summary).toBe("2 signals: 1 questions, 1 experiences.");
    });
  });
});
