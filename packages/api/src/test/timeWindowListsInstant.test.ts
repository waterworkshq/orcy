import { beforeEach, afterEach, vi } from "vitest";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { habitats, habitatSkillSignals, pulses } from "../db/schema/index.js";
import { registerTimeWindowListCases } from "./timeWindowListCases.js";

beforeEach(async () => {
  await initTestDb();
  const db = getDb();
  db.delete(habitatSkillSignals).run();
  db.delete(pulses).run();
  db.delete(habitats).run();
});

afterEach(() => {
  vi.useRealTimers();
  closeDb();
});

registerTimeWindowListCases();
