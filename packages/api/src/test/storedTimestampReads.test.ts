import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { missions } from "../db/schema/index.js";
import { createAgent } from "../repositories/agent.js";
import { createColumn } from "../repositories/column.js";
import { createHabitat } from "../repositories/habitat.js";
import { createMission, updateMission } from "../repositories/mission.js";
import { create as createSprint } from "../repositories/sprint.js";
import { createTask } from "../repositories/task.js";
import { generateHabitatSummary } from "../services/boardSummaryService.js";
import { evaluateRules } from "../services/prioritizationService.js";
import { getSprintBurndown, getSprintMetrics } from "../services/sprintAnalyticsService.js";
import { addMissionToSprint } from "../services/sprintService.js";
import { getSuggestionsForAgent } from "../services/taskSuggestion.js";
import { scoreTask } from "../services/taskScoring.js";
import { updateTaskFixtureForTests } from "./helpers/taskFixtures.js";

const END_ISO = "2026-06-16T12:00:00.000Z";
const ends = [
  ["SQLite datetime", "2026-06-16 12:00:00"],
  ["offsetless ISO datetime", "2026-06-16T12:00:00"],
  ["explicit offset", "2026-06-16T17:30:00+05:30"],
] as const;

let habitatId: string;
let columnId: string;

beforeEach(async () => {
  await initTestDb();
  habitatId = createHabitat({ name: "Stored timestamp habitat" }).id;
  columnId = createColumn({ habitatId, name: "Backlog", order: 0, requiresClaim: false }).id;
  // Force offsetless timestamp regressions to discriminate on UTC runners.
  vi.stubEnv("TZ", "Asia/Kolkata");
  expect(new Date(END_ISO).getTimezoneOffset()).toBe(-330);
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  closeDb();
});

function missionWithTask(title: string) {
  const mission = createMission({ habitatId, columnId, title, createdBy: "test" });
  const task = createTask({ missionId: mission.id, title, createdBy: "test", priority: "medium" });
  return { mission, task };
}

describe("stored Mission deadlines", () => {
  it.each([...ends, ["unreadable", "unreadable"], ["missing", null]] as const)(
    "uses the stored instant in prioritization, scoring, and summaries (%s)",
    (label, deadline) => {
      vi.setSystemTime(Date.parse("2026-06-16T11:00:00Z"));
      const { mission, task } = missionWithTask("Deadline");
      const readable = label !== "unreadable" && label !== "missing";
      const setDeadlines = (dueAt: string | null, slaDeadlineAt: string | null) => {
        getDb().update(missions).set({ dueAt, slaDeadlineAt }).where(eq(missions.id, mission.id)).run();
      };

      setDeadlines(deadline, null);
      expect(evaluateRules(habitatId).map(({ ruleId }) => ruleId)).toEqual(
        readable ? ["default-due-soon"] : [],
      );
      setDeadlines(deadline, deadline);
      expect(evaluateRules(habitatId).map(({ ruleId }) => ruleId)).toEqual(
        readable ? ["default-sla-approaching"] : [],
      );
      expect(scoreTask(task)).toBe(readable ? 73 : 20);
      const overdue = () =>
        generateHabitatSummary(habitatId, { includeDigest: false })?.snapshot.overdueMissions;
      expect(overdue()).toEqual([]);

      vi.setSystemTime(Date.parse(END_ISO));
      expect(evaluateRules(habitatId)).toEqual([]);
      expect(overdue()).toEqual([]);

      vi.setSystemTime(Date.parse(END_ISO) + 1);
      expect(evaluateRules(habitatId).map(({ ruleId }) => ruleId)).toEqual(
        readable ? ["default-overdue"] : [],
      );
      expect(overdue()).toEqual(readable ? [{ title: mission.title, dueAt: deadline }] : []);
      updateMission(mission.id, { status: "done" });
      expect(overdue()).toEqual([]);
    },
  );

  it.each([...ends, ["unreadable", "unreadable"]] as const)(
    "keeps the SLA suggestion reason aligned with the scoring weight (%s)",
    (label, deadline) => {
      vi.setSystemTime(Date.parse("2026-06-16T11:00:00Z"));
      const { mission, task } = missionWithTask("SLA suggestion");
      getDb().update(missions).set({ slaDeadlineAt: deadline })
        .where(eq(missions.id, mission.id)).run();
      const { agent } = createAgent({ name: "Suggestion agent", type: "claude-code", domain: "backend" });
      const { suggestions } = getSuggestionsForAgent(habitatId, agent.id);

      expect(suggestions).toHaveLength(1);
      const [suggestion] = suggestions;
      expect(suggestion.taskId).toBe(task.id);
      const readable = label !== "unreadable";
      expect(suggestion.factors.slaUrgencyWeight).toBe(readable ? 28 : 0);
      expect(suggestion.reasons.filter((reason) => reason.startsWith("SLA"))).toEqual(
        readable ? ["SLA deadline within 24h"] : [],
      );
    },
  );

});

describe("stored Sprint analytics bounds", () => {
  it.each([
    ...ends,
    ["interior named offset", "07:00 GMT-5 06-16-2026"],
    ["interior numeric offset", "07:00-0500 06-16-2026"],
    ["unreadable end", "unreadable"],
    ["unreadable start", END_ISO],
  ] as const)(
    "preserves forecast and burndown semantics (%s)",
    (label, endDate) => {
      const now = "2026-06-15T12:00:00.000Z";
      vi.setSystemTime(Date.parse(now));
      const startDate = label.startsWith("interior")
        ? "2026-06-15T02:00:00.000Z"
        : "2026-06-15 02:00:00";
      const sprint = createSprint(habitatId, {
        name: "Sprint",
        startDate: label === "unreadable start" ? "unreadable" : startDate,
        endDate,
        createdBy: "test",
      });
      const { mission, task } = missionWithTask("Forecast");
      addMissionToSprint(sprint.id, mission.id);
      updateTaskFixtureForTests(task.id, { status: "in_progress" });

      // Fourteen recent completions give the medium-priority open task one day
      // at the habitat's unadjusted daily velocity.
      for (let i = 0; i < 14; i++) {
        const completed = createTask({ missionId: mission.id, title: "History", createdBy: "test" });
        updateTaskFixtureForTests(completed.id, { status: "done", completedAt: now });
      }

      const unreadableEnd = label === "unreadable end";
      const unreadableRange = unreadableEnd || label === "unreadable start";
      expect(getSprintMetrics(sprint.id)).toMatchObject({
        remainingDays: unreadableEnd ? 0 : 1,
        isOnTrack: !unreadableEnd,
        forecast: { estimatedCompletionAt: END_ISO },
      });

      const burndown = getSprintBurndown(sprint.id);
      expect(burndown).toMatchObject({
        startDate: unreadableRange ? "2026-06-14T12:00:00.000Z" : "2026-06-15T02:00:00.000Z",
        endDate: unreadableRange ? now : END_ISO,
        totalTasks: 15,
        completedTasks: 14,
      });
      expect(burndown?.data.map(({ date, completed }) => [date, completed])).toEqual(
        unreadableRange
          ? [["2026-06-14", 0], ["2026-06-15", 14]]
          : [["2026-06-15", 14], ["2026-06-16", 14], ["2026-06-17", 14]],
      );
    },
  );
});
