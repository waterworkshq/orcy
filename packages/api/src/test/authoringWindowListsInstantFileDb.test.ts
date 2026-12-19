import { beforeAll, beforeEach, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initDb, closeDb } from "../db/index.js";
import { clearAuthoringWindowTables, registerAuthoringWindowListCases } from "./authoringWindowListCases.js";

/** The shared authoringWindowListCases scenarios on the production driver
 * (better-sqlite3, file-backed). */
let dir: string;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "orcy-aw-lists-"));
  await initDb(path.join(dir, "orcy.db"));
}, 60_000);

beforeEach(() => {
  clearAuthoringWindowTables();
});

afterAll(() => {
  vi.useRealTimers();
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

registerAuthoringWindowListCases();
