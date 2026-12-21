import { describe, it, expect } from "vitest";
import { getDb } from "../db/index.js";
import { missionEvents, pulses, taskEvents } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as agentRepo from "../repositories/agent.js";
import { getEventsByHabitatId, getTaskEventCountsByPeriods } from "../repositories/events/event-habitat.js";
import { getMissionEventsByHabitatId, getMissionEventCountsByPeriods } from "../repositories/events/event-feature.js";
import { queryReviewRates } from "../repositories/events/event-review-rates.js";
import { getExperienceSignalRows } from "../repositories/experienceMetrics.js";

/** Finer-than-millisecond witnesses for the converted consumer families not covered by the
 * Since/authoring case tables, registered once per driver. Bounds are written at four or
 * five fraction digits throughout. */
const B = "2026-06-09T12:00:00";

function setup(label: string) {
  const habitat = habitatRepo.createHabitat({ name: `W ${label}` });
  const column = columnRepo.createColumn({ habitatId: habitat.id, name: "Todo" });
  const mission = missionRepo.createMission({ habitatId: habitat.id, columnId: column.id, title: label, createdBy: "tester" });
  const task = taskRepo.createTask({ missionId: mission.id, title: label, createdBy: "tester" });
  return { habitatId: habitat.id, missionId: mission.id, taskId: task.id };
}

function taskEvent(id: string, taskId: string, timestamp: string, extra: Record<string, unknown> = {}) {
  getDb().insert(taskEvents).values({
    id, taskId, actorType: "agent", actorId: "agent-1", action: "created",
    metadata: {}, timestamp, ...extra,
  }).run();
}

function missionEvent(id: string, missionId: string, timestamp: string) {
  getDb().insert(missionEvents).values({
    id, missionId, actorType: "agent", actorId: "agent-1", action: "created",
    metadata: {}, timestamp,
  }).run();
}

const BOUND_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["before", `${B}.1233Z`],
  ["equal", `${B}.1234Z`],
  ["equal-tz", `${B}.12340Z`],
  ["after", `${B}.12341Z`],
  ["invalid", "not-a-timestamp"],
  ["clock", "now"],
];

export function registerConvertedInstantWitnessCases() {
  describe("converted families at finer-than-millisecond bounds", () => {
    it("task events: inclusive since and exclusive until at a .1234Z bound, invalid and clock words out", () => {
      const s = setup("task-events");
      for (const [id, ts] of BOUND_ROWS) taskEvent(id, s.taskId, ts);
      const since = getEventsByHabitatId(s.habitatId, 50, 0, { since: `${B}.1234Z` });
      expect(since.events.map((e) => e.id)).toEqual(["after", "equal-tz", "equal"]);
      expect(since.total).toBe(3);
      const until = getEventsByHabitatId(s.habitatId, 50, 0, { since: `${B}.000Z`, until: `${B}.1234Z` });
      expect(until.events.map((e) => e.id)).toEqual(["before"]);
    });

    it("mission events: inclusive since at a .1234Z bound; ordering by instant, invalid last", () => {
      const s = setup("mission-events");
      for (const [id, ts] of BOUND_ROWS) missionEvent(`ms-${id}`, s.missionId, ts);
      missionEvent("ms-ord-a", s.missionId, `${B}.1231Z`);
      missionEvent("ms-ord-c", s.missionId, "2026-06-09 12:00:00.12340");
      const since = getMissionEventsByHabitatId(s.habitatId, 50, 0, { since: `${B}.1234Z` });
      expect(since.events.map((e) => e.id)).toEqual(["ms-after", "ms-ord-c", "ms-equal-tz", "ms-equal"]);
      const all = getMissionEventsByHabitatId(s.habitatId, 50, 0);
      expect(all.events.map((e) => e.id)).toEqual([
        "ms-after", "ms-ord-c", "ms-equal-tz", "ms-equal", "ms-before", "ms-ord-a", "ms-invalid", "ms-clock",
      ]);
    });

    it("period counts bucket by exact instant at .1234Z/.12355Z period edges", () => {
      const s = setup("periods");
      const rows: ReadonlyArray<readonly [string, string]> = [
        ["p-before", `${B}.12339Z`],
        ["p1-a", `${B}.1234Z`],
        ["p1-b", `${B}.1235499Z`],
        ["p2-a", `${B}.12355Z`],
        ["p-after", "2026-06-09T12:00:01.000Z"],
        ["p-invalid", "not-a-timestamp"],
      ];
      for (const [id, ts] of rows) {
        taskEvent(`t-${id}`, s.taskId, ts);
        missionEvent(`m-${id}`, s.missionId, ts);
      }
      const periods = [
        { period: "p1", from: `${B}.1234Z`, to: `${B}.12355Z` },
        { period: "p2", from: `${B}.12355Z`, to: "2026-06-09T12:00:01.000Z" },
      ];
      const taskCounts = getTaskEventCountsByPeriods(s.habitatId, periods);
      expect(taskCounts.get("p1")).toMatchObject({ tasksCreated: 2 });
      expect(taskCounts.get("p2")).toMatchObject({ tasksCreated: 1 });
      const missionCounts = getMissionEventCountsByPeriods(s.habitatId, periods);
      expect(missionCounts.get("p1")).toMatchObject({ missionsCreated: 2 });
      expect(missionCounts.get("p2")).toMatchObject({ missionsCreated: 1 });
    });

    it("review rates: a decision 0.1ms before startDate is out of scope; the same decision inside endDate is in", () => {
      const seed = (label: string) => {
        const s = setup(label);
        for (const [suffix, decisionTs] of [["a", `${B}.1234Z`], ["b", `${B}.1236Z`]] as const) {
          const task = taskRepo.createTask({ missionId: s.missionId, title: `${label}-${suffix}`, createdBy: "tester" });
          taskEvent(`${label}-sub-${suffix}`, task.id, `${B}.100Z`, {
            action: "submitted", fromStatus: "in_progress", toStatus: "submitted",
          });
          taskEvent(`${label}-dec-${suffix}`, task.id, decisionTs, {
            action: "approved", fromStatus: "submitted", toStatus: "approved",
          });
        }
        return s;
      };
      const atStart = seed("review-start");
      expect(queryReviewRates(getDb(), { habitatId: atStart.habitatId, startDate: `${B}.1235Z` }).unresolvedReviewDecisions).toBe(1);
      const atEnd = seed("review-end");
      expect(queryReviewRates(getDb(), { habitatId: atEnd.habitatId, endDate: `${B}.1235Z` }).unresolvedReviewDecisions).toBe(1);
      // Submission bounds read the same way: a canonical submittedAt a fraction of a
      // millisecond before a finer startDate is out of scope, not lexically inside it.
      const sub = setup("review-submitted");
      for (const [suffix, submittedAt, submittedEventTs, decisionTs] of [
        ["in", `${B}.124Z`, `${B}.124Z`, `${B}.124Z`],
        ["out", `${B}.123Z`, `${B}.124Z`, `${B}.123Z`],
      ] as const) {
        const task = taskRepo.createTask({ missionId: sub.missionId, title: `review-submitted-${suffix}`, createdBy: "tester" });
        taskEvent(`review-submitted-sub-${suffix}`, task.id, submittedEventTs, {
          action: "submitted", fromStatus: "in_progress", toStatus: "submitted",
          metadata: { reviewAttempt: { habitatId: sub.habitatId, generation: 1, round: 1, submittedAt } },
        });
        taskEvent(`review-submitted-dec-${suffix}`, task.id, decisionTs, {
          action: "approved", fromStatus: "submitted", toStatus: "approved",
          metadata: { reviewAttempt: { habitatId: sub.habitatId, generation: 1, round: 1, submittedAt } },
        });
      }
      const rates = queryReviewRates(getDb(), { habitatId: sub.habitatId, startDate: `${B}.1235Z` });
      expect(rates.byAgent.get("agent-1")).toMatchObject({ submissions: 1, approvals: 1 });
      expect(rates.unresolvedReviewDecisions).toBe(0);
    });

    it("experience signals: strict after a .1234Z bound, trailing-zero equal excluded (tasks-worked stays pinned by experienceMetricsInstantWindow.test.ts)", () => {
      const s = setup("experience");
      const { agent } = agentRepo.createAgent({ name: "witness-agent", type: "claude-code", domain: "general" });
      const pulseRows: ReadonlyArray<readonly [string, string]> = [
        ["px-equal", `${B}.1234Z`],
        ["px-equal-space", "2026-06-09 12:00:00.12340"],
        ["px-after", `${B}.12341Z`],
        ["px-invalid", "not-a-timestamp"],
      ];
      for (const [id, createdAt] of pulseRows) {
        getDb().insert(pulses).values({
          id, habitatId: s.habitatId, scope: "habitat", fromType: "agent", fromId: agent.id,
          signalType: "experience", subject: id, body: "", metadata: {}, createdAt,
        }).run();
      }
      expect(getExperienceSignalRows(s.habitatId, `${B}.1234Z`)).toHaveLength(1);
    });
  });
}
