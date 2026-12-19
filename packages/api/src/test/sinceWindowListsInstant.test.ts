import { beforeEach, afterEach, vi } from "vitest";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { columns, habitats, habitatSkillSignals, missions, projectInsights, pulseCursors, pulses } from "../db/schema/index.js";
import { registerSinceWindowListCases } from "./sinceWindowListCases.js";

beforeEach(async () => {
  await initTestDb();
  const db = getDb();
  db.delete(projectInsights).run();
  db.delete(habitatSkillSignals).run();
  db.delete(pulses).run();
  db.delete(pulseCursors).run();
  db.delete(missions).run();
  db.delete(columns).run();
  db.delete(habitats).run();
});

afterEach(() => {
  vi.useRealTimers();
  closeDb();
});

registerSinceWindowListCases();
