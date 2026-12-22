import { describe, it, expect } from "vitest";
import { getDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as pulseRepo from "../repositories/pulse.js";
import * as skillRepo from "../repositories/habitatSkill.js";
import * as insightRepo from "../repositories/insight.js";
import { habitatSkillSignals, projectInsights, pulses } from "../db/schema/index.js";

/** Shared `Since` instant cases for the Pulse, Habitat Skill signal and Insight
 * lists, registered once per driver by sinceWindowListsInstant.test.ts (sql.js)
 * and sinceWindowListsInstantFileDb.test.ts (better-sqlite3). Every filtered
 * comparison is strict-after the bound instant regardless of spelling. */
const SINCE = "2026-06-09T12:00:00.000Z";
const SPELLINGS: ReadonlyArray<readonly [string, string]> = [
  ["space-after", "2026-06-09 12:00:01"],
  ["iso-after", "2026-06-09T12:00:01.000Z"],
  ["offset-after", "2026-06-09T17:30:01+05:30"],
  ["compact-after", "2026-06-09T17:30:01+0530"],
  ["lowerz-after", "2026-06-09T12:00:01z"],
  ["dateonly-after", "2026-06-10"],
  ["equal-iso", "2026-06-09T12:00:00.000Z"],
  ["equal-space", "2026-06-09 12:00:00"],
  ["equal-offset", "2026-06-09T17:30:00+05:30"],
  ["equal-subms-zero", "2026-06-09T12:00:00.0000Z"],
  ["subms-after", "2026-06-09T12:00:00.0009Z"],
  ["before-space", "2026-06-09 11:59:59"],
  ["invalid", "not-a-timestamp"],
];
const AFTER = ["compact-after", "dateonly-after", "iso-after", "lowerz-after", "offset-after", "space-after", "subms-after"];
const ORDER_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["tie-a", "2026-06-09 12:00:07"],
  ["tie-b", "2026-06-09T12:00:07.000Z"],
  ["subms-07a", "2026-06-09T12:00:07.0001Z"],
  ["subms-07b", "2026-06-09T12:00:07.0004Z"],
  ["latest-space", "2026-06-09 12:00:09"],
  ["east-08", "2026-06-09T17:30:08+05:30"],
];
const ORDERED = ["latest-space", "east-08", "subms-07b", "subms-07a", "tie-b", "tie-a"];

const june9 = (h: string) => `2026-06-09T${h}Z`;

function seedPulse(habitatId: string, [id, createdAt]: readonly [string, string], extra: Record<string, unknown> = {}) {
  getDb().insert(pulses).values({ id, habitatId, scope: "habitat", fromType: "human", fromId: "h", signalType: "experience", subject: id, body: "", metadata: {}, createdAt, ...extra }).run();
}
function makeMission(habitatId: string) {
  const { id: columnId } = columnRepo.createColumn({ habitatId, name: "Todo" });
  return missionRepo.createMission({ habitatId, columnId, title: "Since mission", createdBy: "tester" }).id;
}
function seedSignal(habitatId: string, [id, updatedAt]: readonly [string, string], strength = 1) {
  getDb().insert(habitatSkillSignals).values({ id, habitatId, clusterKey: id, skillCategory: "pitfall", sourceSignalType: "experience", subject: id, strength, lastSeenAt: updatedAt, firstSeenAt: updatedAt, updatedAt }).run();
}
function seedInsight(habitatId: string, id: string, promotedAt: string, createdAt: string) {
  getDb().insert(projectInsights).values({ id, habitatId, signalType: "question", subject: id, body: "", relevanceTags: [], promotedBy: "tester", promotedAt, createdAt }).run();
}

export function registerSinceWindowListCases() {
  describe("Since windows by instant", () => {
    it("pulse habitat list and listByHabitatSince: every spelling after the bound listed; equal, before and invalid not", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "Since pulse" });
      for (const row of SPELLINGS) seedPulse(habitatId, row);
      const paged = pulseRepo.getPulsesByHabitat(habitatId, { since: SINCE });
      expect(paged.pulses.map((p) => p.id).toSorted()).toEqual(AFTER);
      expect(paged.total).toBe(AFTER.length);
      expect(pulseRepo.listByHabitatSince(habitatId, SINCE).map((p) => p.id).toSorted()).toEqual(AFTER);
      expect(pulseRepo.getHabitatPulseDigest(habitatId, "human", "reader").newSinceLastCheck).toBe(SPELLINGS.length - 1);
    });

    it("getNewPulseCount counts only instants strictly after the bound", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "Since count" });
      const missionId = makeMission(habitatId);
      for (const row of SPELLINGS) seedPulse(habitatId, row, { scope: "mission", missionId });
      expect(pulseRepo.getNewPulseCount(missionId, SINCE)).toBe(AFTER.length);
    });

    it("mission and target lists with since: only instants strictly after the bound, total follows", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "Since mission target" });
      const missionId = makeMission(habitatId);
      for (const row of SPELLINGS) seedPulse(habitatId, [`ms-${row[0]}`, row[1]], { scope: "mission", missionId });
      for (const row of SPELLINGS) seedPulse(habitatId, [`tg-${row[0]}`, row[1]], { toType: "agent", toId: "a1" });
      const byMission = pulseRepo.getPulsesByMission(missionId, { since: SINCE });
      expect(byMission.pulses.map((p) => p.id).toSorted()).toEqual(AFTER.map((id) => `ms-${id}`));
      expect(byMission.total).toBe(AFTER.length);
      const byTarget = pulseRepo.getPulsesByTarget("agent", "a1", { since: SINCE });
      expect(byTarget.pulses.map((p) => p.id).toSorted()).toEqual(AFTER.map((id) => `tg-${id}`));
      expect(byTarget.total).toBe(AFTER.length);
    });

    it("skill list: every spelling after the bound listed; equal, before and invalid not", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "Since skill" });
      for (const row of SPELLINGS) seedSignal(habitatId, row);
      expect(skillRepo.listByHabitatSince(habitatId, SINCE).map((s) => s.id).toSorted()).toEqual(AFTER);
    });

    it("insight list: every spelling after the bound listed; equal, before and invalid not", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "Since insight" });
      for (const [id, createdAt] of SPELLINGS) seedInsight(habitatId, id, "2026-06-09T13:00:00.000Z", createdAt);
      expect(insightRepo.listActiveByHabitatSince(habitatId, SINCE).map((i) => i.id).toSorted()).toEqual(AFTER);
    });

    it("pulse capped pages: instant-latest rows under a limit, id desc breaks an instant tie", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "Since pulse page" });
      for (const row of ORDER_ROWS) seedPulse(habitatId, row);
      expect(pulseRepo.listByHabitatSince(habitatId, SINCE, 2).map((p) => p.id)).toEqual(ORDERED.slice(0, 2));
      expect(pulseRepo.listByHabitatSince(habitatId, SINCE).map((p) => p.id)).toEqual(ORDERED);
      const paged = pulseRepo.getPulsesByHabitat(habitatId, { since: SINCE, limit: 2 });
      expect(paged.pulses.map((p) => p.id)).toEqual(ORDERED.slice(0, 2));
      expect(paged.total).toBe(ORDER_ROWS.length);
    });

    it("three paged functions order by instant without since", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "Since paged habitat" });
      const { id: missionHabitatId } = habitatRepo.createHabitat({ name: "Since paged mission" });
      const { id: targetHabitatId } = habitatRepo.createHabitat({ name: "Since paged target" });
      const missionId = makeMission(missionHabitatId);
      for (const row of ORDER_ROWS) seedPulse(habitatId, row);
      for (const row of ORDER_ROWS) seedPulse(missionHabitatId, [`m-${row[0]}`, row[1]], { scope: "mission", missionId });
      for (const row of ORDER_ROWS) seedPulse(targetHabitatId, [`t-${row[0]}`, row[1]], { toType: "agent", toId: "a1" });
      expect(pulseRepo.getPulsesByHabitat(habitatId).pulses.map((p) => p.id)).toEqual(ORDERED);
      expect(pulseRepo.getPulsesByMission(missionId).pulses.map((p) => p.id)).toEqual(ORDERED.map((id) => `m-${id}`));
      expect(pulseRepo.getPulsesByTarget("agent", "a1").pulses.map((p) => p.id)).toEqual(ORDERED.map((id) => `t-${id}`));
    });

    it("skill capped page: instant first, then strength, then id desc on an instant tie", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "Since skill page" });
      for (const row of ORDER_ROWS) seedSignal(habitatId, row, row[0] === "tie-a" ? 5 : 1);
      seedSignal(habitatId, ["tie-c", "2026-06-09T12:00:07.000Z"]);
      seedSignal(habitatId, ["strong-old", "2026-06-09 12:00:01"], 9);
      expect(skillRepo.listByHabitatSince(habitatId, SINCE, 2).map((s) => s.id)).toEqual(["latest-space", "east-08"]);
      expect(skillRepo.listByHabitatSince(habitatId, SINCE).map((s) => s.id)).toEqual(["latest-space", "east-08", "subms-07b", "subms-07a", "tie-a", "tie-c", "tie-b", "strong-old"]);
    });

    it("insight capped page: promotedAt instant first, then createdAt instant, then id", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "Since insight page" });
      for (const [id, promotedAt] of ORDER_ROWS) seedInsight(habitatId, id, promotedAt, id === "tie-a" ? "2026-06-09T14:00:00.000Z" : "2026-06-09T13:00:00.000Z");
      seedInsight(habitatId, "pair-a", "2026-06-09T12:00:05.000Z", "2026-06-09T13:30:00.000Z");
      seedInsight(habitatId, "pair-z", "2026-06-09 12:00:05", "2026-06-09 13:30:00");
      expect(insightRepo.listActiveByHabitatSince(habitatId, SINCE, 2).map((i) => i.id)).toEqual(["latest-space", "east-08"]);
      expect(insightRepo.listActiveByHabitatSince(habitatId, SINCE).map((i) => i.id)).toEqual(["latest-space", "east-08", "subms-07b", "subms-07a", "tie-a", "tie-b", "pair-z", "pair-a"]);
    });

    it("pulse Between: inclusive window by instant across spellings, and at finer bounds", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "Since pulse between" });
      const rows: ReadonlyArray<readonly [string, string]> = [
        ["b-before", "2026-06-08 23:59:59"],
        ["b-from-space", "2026-06-09 00:00:00"],
        ["b-mid-offset", "2026-06-09T17:30:00+05:30"],
        ["b-subms-in", "2026-06-09T11:59:59.9999Z"],
        ["b-subms-out", "2026-06-09T12:00:00.0009Z"],
        ["b-after", "2026-06-09T12:00:01z"],
        ["b-invalid", "not-a-timestamp"],
        ["b-ord-iso", "2026-06-09T07:00:00.000Z"],
        ["b-ord-space", "2026-06-09 07:00:00"],
        ["b-fine-eq", "2026-06-09T12:00:00.1234Z"],
        ["b-fine-mid", "2026-06-09T12:00:00.123405Z"],
        ["b-fine-to", "2026-06-09T12:00:00.12341Z"],
        ["b-fine-after", "2026-06-09T12:00:00.12342Z"],
      ];
      for (const row of rows) seedPulse(habitatId, row);
      const windowOrder = ["b-mid-offset", "b-subms-in", "b-ord-space", "b-ord-iso", "b-from-space"];
      expect(pulseRepo.listByHabitatBetween(habitatId, "2026-06-09T00:00:00.000Z", "2026-06-09T12:00:00.000Z").map((p) => p.id))
        .toEqual(windowOrder);
      // The same window spelled with offsets: a raw lower bound drops the space row at
      // the start and a raw upper bound admits the sub-millisecond row after the end.
      expect(pulseRepo.listByHabitatBetween(habitatId, "2026-06-09T05:30:00+05:30", "2026-06-09T17:30:00+05:30").map((p) => p.id))
        .toEqual(windowOrder);
      expect(pulseRepo.listByHabitatBetween(habitatId, "2026-06-09T12:00:00.1234Z", "2026-06-09T12:00:00.12341Z").map((p) => p.id).toSorted())
        .toEqual(["b-fine-eq", "b-fine-mid", "b-fine-to"]);
    });

    it("skill Between: inclusive window by instant across spellings, equal-instant ordering by strength then id", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "Since skill between" });
      const rows: ReadonlyArray<readonly [string, string]> = [
        ["sk-before", "2026-06-08 23:59:59"],
        ["sk-space-from", "2026-06-09 00:00:00"],
        ["sk-offset-to", "2026-06-09T17:30:00+05:30"],
        ["sk-subms-in", "2026-06-09T11:59:59.9999Z"],
        ["sk-subms-out", "2026-06-09T12:00:00.0009Z"],
        ["sk-after", "2026-06-09T12:00:01z"],
        ["sk-invalid", "not-a-timestamp"],
        ["sk-ord-iso", "2026-06-09T07:00:00.000Z"],
        ["sk-ord-space", "2026-06-09 07:00:00"],
      ];
      for (const row of rows) seedSignal(habitatId, row);
      const windowOrder = ["sk-offset-to", "sk-subms-in", "sk-ord-space", "sk-ord-iso", "sk-space-from"];
      expect(skillRepo.listByHabitatBetween(habitatId, "2026-06-09T00:00:00.000Z", "2026-06-09T12:00:00.000Z").map((s) => s.id))
        .toEqual(windowOrder);
      expect(skillRepo.listByHabitatBetween(habitatId, "2026-06-09T05:30:00+05:30", "2026-06-09T17:30:00+05:30").map((s) => s.id))
        .toEqual(windowOrder);
    });

    it("insight Between: inclusive window by instant across spellings, promoted tie broken by created instant", () => {
      const { id: habitatId } = habitatRepo.createHabitat({ name: "Since insight between" });
      seedInsight(habitatId, "in-before", june9("16:00:00.000"), "2026-06-08 23:59:59");
      seedInsight(habitatId, "in-space-from", june9("13:30:00.000"), "2026-06-09 00:00:00");
      seedInsight(habitatId, "in-offset-to", june9("14:00:00.000"), "2026-06-09T17:30:00+05:30");
      seedInsight(habitatId, "ord-a-space", "2026-06-09 13:00:00", "2026-06-09T06:00:00.000Z");
      seedInsight(habitatId, "ord-b-iso", june9("13:00:00.000"), "2026-06-09T05:00:00.000Z");
      seedInsight(habitatId, "out-subms", june9("15:00:00.000"), "2026-06-09T12:00:00.0009Z");
      seedInsight(habitatId, "out-after", june9("17:00:00.000"), "2026-06-09T12:00:01z");
      seedInsight(habitatId, "in-invalid", june9("18:00:00.000"), "not-a-timestamp");
      const windowOrder = ["in-offset-to", "in-space-from", "ord-a-space", "ord-b-iso"];
      expect(insightRepo.listActiveByHabitatBetween(habitatId, "2026-06-09T00:00:00.000Z", "2026-06-09T12:00:00.000Z").map((i) => i.id))
        .toEqual(windowOrder);
      expect(insightRepo.listActiveByHabitatBetween(habitatId, "2026-06-09T05:30:00+05:30", "2026-06-09T17:30:00+05:30").map((i) => i.id))
        .toEqual(windowOrder);
    });

    it("finer-than-millisecond since bound: equal and trailing-zero spellings out, 0.01ms later in", () => {
      const fine = "2026-06-09T12:00:00.1234Z";
      const rows: ReadonlyArray<readonly [string, string]> = [
        ["fine-before", "2026-06-09T12:00:00.1233Z"],
        ["fine-eq", "2026-06-09T12:00:00.1234Z"],
        ["fine-eq-space", "2026-06-09 12:00:00.12340"],
        ["fine-after", "2026-06-09T12:00:00.12341Z"],
      ];
      const pulseHabitat = habitatRepo.createHabitat({ name: "Since fine pulse" });
      const skillHabitat = habitatRepo.createHabitat({ name: "Since fine skill" });
      const insightHabitat = habitatRepo.createHabitat({ name: "Since fine insight" });
      for (const row of rows) {
        seedPulse(pulseHabitat.id, row);
        seedSignal(skillHabitat.id, row);
        seedInsight(insightHabitat.id, row[0], "2026-06-09T13:00:00.000Z", row[1]);
      }
      expect(pulseRepo.listByHabitatSince(pulseHabitat.id, fine).map((p) => p.id)).toEqual(["fine-after"]);
      expect(skillRepo.listByHabitatSince(skillHabitat.id, fine).map((s) => s.id)).toEqual(["fine-after"]);
      expect(insightRepo.listActiveByHabitatSince(insightHabitat.id, fine).map((i) => i.id)).toEqual(["fine-after"]);
    });
  });
}
