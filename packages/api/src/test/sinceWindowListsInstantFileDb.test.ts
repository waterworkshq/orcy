import { beforeAll, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initDb, closeDb, getDb } from "../db/index.js";
import { habitatSkillSignals, projectInsights, pulses } from "../db/schema/index.js";
import { registerSinceWindowListCases } from "./sinceWindowListCases.js";

/** The shared sinceWindowListCases scenarios on the production driver
 * (better-sqlite3, file-backed). */
let dir: string;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "orcy-since-lists-"));
  await initDb(path.join(dir, "orcy.db"));
}, 60_000);

beforeEach(() => {
  const db = getDb();
  db.delete(projectInsights).run();
  db.delete(habitatSkillSignals).run();
  db.delete(pulses).run();
});

afterAll(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

registerSinceWindowListCases();
