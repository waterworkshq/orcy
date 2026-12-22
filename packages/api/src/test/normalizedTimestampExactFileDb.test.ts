import { beforeAll, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initDb, closeDb, getDb } from "../db/index.js";
import { pulses } from "../db/schema/index.js";
import { registerNormalizedTimestampExactCases } from "./normalizedTimestampExactCases.js";
import { registerConvertedInstantWitnessCases } from "./convertedInstantWitnessCases.js";

let dir: string;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "orcy-ts-exact-"));
  await initDb(path.join(dir, "orcy.db"));
}, 60_000);

beforeEach(() => {
  getDb().delete(pulses).run();
});

afterAll(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

registerNormalizedTimestampExactCases();
registerConvertedInstantWitnessCases();
