import { beforeAll, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initDb, closeDb, getDb } from "../db/index.js";
import { habitatSkillSignals, pulses } from "../db/schema/index.js";
import { registerTimeWindowListCases } from "./timeWindowListCases.js";

/** The shared timeWindowListCases scenarios on the production driver
 * (better-sqlite3, file-backed). */
let dir: string;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "orcy-tw-lists-"));
  await initDb(path.join(dir, "orcy.db"));
}, 60_000);

beforeEach(() => {
  const db = getDb();
  db.delete(habitatSkillSignals).run();
  db.delete(pulses).run();
});

afterAll(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

registerTimeWindowListCases();
