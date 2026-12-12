import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, initTestDb } from "../db/index.js";
import { taskPublicationSchema } from "../models/schemas.js";
import { createColumn } from "../repositories/column.js";
import { createHabitat } from "../repositories/habitat.js";
import { createMission } from "../repositories/mission.js";
import { getTaskById } from "../repositories/task.js";
import { publishTaskCreation } from "../services/taskCreationPublication.js";

describe("Task estimatedMinutes field", () => {
  let habitatId: string;
  let missionId: string;

  beforeEach(async () => {
    await initTestDb();
    habitatId = createHabitat({ name: "Estimate test" }).id;
    const { id: columnId } = createColumn({ habitatId, name: "Todo" });
    missionId = createMission({ habitatId, columnId, title: "Estimate test", createdBy: "tester" }).id;
  });

  afterEach(() => {
    closeDb();
  });

  function publishEstimate(attemptKey: string, estimatedMinutes?: number | null) {
    const payload = taskPublicationSchema.parse({
      title: "Estimate test",
      attemptKey,
      assignment: { kind: "auto" },
      estimatedMinutes,
    });
    const result = publishTaskCreation({
      ...payload,
      habitatId,
      targetMissionId: missionId,
      actorId: "tester",
      actorType: "human",
      auditSource: "rest_api",
    });
    expect(result.outcome).toBe("created");
    if (result.outcome !== "created") throw new Error("Task was not created");
    const task = getTaskById(result.publication.task.id);
    expect(task).not.toBeNull();
    return task?.estimatedMinutes;
  }

  it("should accept estimatedMinutes in task model", () => {
    expect(publishEstimate("positive", 120)).toBe(120);
  });

  it("should default estimatedMinutes to null", () => {
    expect(publishEstimate("unset")).toBeNull();
  });

  it("rejects zero estimatedMinutes and persists an explicit null", () => {
    const parsed = taskPublicationSchema.safeParse({
      title: "Estimate test",
      attemptKey: "zero",
      assignment: { kind: "auto" },
      estimatedMinutes: 0,
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual([expect.objectContaining({ path: ["estimatedMinutes"] })]);
    }
    expect(publishEstimate("null", null)).toBeNull();
  });

  it("should support various estimated minute values", () => {
    for (const minutes of [1, 15, 30, 60, 120, 480, 1440]) {
      expect(publishEstimate(`positive-${minutes}`, minutes)).toBe(minutes);
    }
  });
});
