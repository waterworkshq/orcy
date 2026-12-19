import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { getDb, closeDb, initDb, initTestDb } from "../db/index.js";
import { pulses, tasks } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskCrudRepo from "../repositories/taskCrud.js";
import * as agentRepo from "../repositories/agent.js";
import * as pulseRepo from "../repositories/pulse.js";
import {
  getExperienceSignalRows,
  getTasksWorkedCounts,
} from "../repositories/experienceMetrics.js";

const SINCE = "2026-01-01T12:00:00.000Z";

const CASES: { name: string; stored: string; included: boolean }[] = [
  {
    name: "a space-spelled row just after the cutoff",
    stored: "2026-01-01 12:00:00.001",
    included: true,
  },
  {
    name: "the same instant in canonical ISO",
    stored: "2026-01-01T12:00:00.001Z",
    included: true,
  },
  {
    name: "an explicit offset instant after the cutoff",
    stored: "2026-01-01T06:30:00.001-05:30",
    included: true,
  },
  {
    name: "a compact offset instant after the cutoff",
    stored: "2026-01-01T06:30:00.001-0530",
    included: true,
  },
  {
    name: "a lowercase z row equal to the bound instant",
    stored: "2026-01-01T12:00:00.000z",
    included: false,
  },
  {
    name: "a row equal to the bound instant",
    stored: SINCE,
    included: false,
  },
  {
    name: "a value that is not a timestamp",
    stored: "not-a-timestamp",
    included: false,
  },
  {
    name: "a row a fraction of a millisecond before the cutoff",
    stored: "2026-01-01T11:59:59.9999Z",
    included: false,
  },
  {
    name: "a row a fraction of a millisecond after the cutoff",
    stored: "2026-01-01T12:00:00.0009Z",
    included: false,
  },
];

let agentSequence = 0;

function setupHabitatAndMission() {
  const habitat = habitatRepo.createHabitat({ name: "Metrics Instant" });
  const column = columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
  const mission = missionRepo.createMission({
    habitatId: habitat.id,
    columnId: column.id,
    title: "Metrics Mission",
    createdBy: "human-1",
  });
  return { habitatId: habitat.id, missionId: mission.id };
}

function seedCase(habitatId: string, missionId: string, stored: string): string {
  const agent = agentRepo.createAgent({
    name: `instant-agent-${++agentSequence}`,
    type: "claude-code",
    domain: "general",
  }).agent;
  const pulse = pulseRepo.createPulse({
    habitatId,
    scope: "habitat",
    fromType: "agent",
    fromId: agent.id,
    signalType: "experience",
    subject: "stuck on task",
    body: "",
    metadata: { experience: "stuck", timing: "mid_task" },
  });
  getDb().update(pulses).set({ createdAt: stored }).where(eq(pulses.id, pulse.id)).run();
  const task = taskCrudRepo.createTask({
    missionId,
    title: "Task",
    createdBy: "human-1",
  });
  getDb()
    .update(tasks)
    .set({ assignedAgentId: agent.id, status: "done", submittedAt: stored })
    .where(eq(tasks.id, task.id))
    .run();
  return agent.id;
}

function checkCase(c: { stored: string; included: boolean }) {
  const { habitatId, missionId } = setupHabitatAndMission();
  const agentId = seedCase(habitatId, missionId, c.stored);
  const signals = getExperienceSignalRows(habitatId, SINCE);
  const counts = getTasksWorkedCounts(habitatId, SINCE);
  const pulseIncluded = signals.some((row) => row.fromId === agentId);
  const taskIncluded = (counts.find((row) => row.assignedAgentId === agentId)?.total ?? 0) > 0;
  expect({ pulse: pulseIncluded, task: taskIncluded }).toEqual({
    pulse: c.included,
    task: c.included,
  });
}

function checkNullSubmittedAt() {
  const { habitatId, missionId } = setupHabitatAndMission();
  const agent = agentRepo.createAgent({
    name: `null-submitted-agent-${++agentSequence}`,
    type: "claude-code",
    domain: "general",
  }).agent;
  const task = taskCrudRepo.createTask({
    missionId,
    title: "Task without submittedAt",
    createdBy: "human-1",
  });
  getDb()
    .update(tasks)
    .set({ assignedAgentId: agent.id, status: "done" })
    .where(eq(tasks.id, task.id))
    .run();
  expect(getTasksWorkedCounts(habitatId, SINCE)).toEqual([]);
  expect(getTasksWorkedCounts(habitatId)).toEqual([{ assignedAgentId: agent.id, total: 1 }]);
}

describe("experience metrics instant windows on sql.js", () => {
  beforeEach(async () => {
    await initTestDb();
  });

  afterEach(() => {
    closeDb();
  });

  it.each(CASES)("$name", (c) => {
    checkCase(c);
  });

  it("keeps NULL submittedAt excluded with a window and counted without one", () => {
    checkNullSubmittedAt();
  });
});

let dir: string;

describe("experience metrics instant windows on better-sqlite3", () => {
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "orcy-exp-metrics-"));
    await initDb(path.join(dir, "orcy.db"));
  }, 60_000);

  afterAll(() => {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(CASES)("$name", (c) => {
    checkCase(c);
  });

  it("keeps NULL submittedAt excluded with a window and counted without one", () => {
    checkNullSubmittedAt();
  });
});
