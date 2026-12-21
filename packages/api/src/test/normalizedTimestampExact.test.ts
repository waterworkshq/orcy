import { beforeEach, afterEach } from "vitest";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { habitats, pulses } from "../db/schema/index.js";
import { registerNormalizedTimestampExactCases } from "./normalizedTimestampExactCases.js";
import { registerConvertedInstantWitnessCases } from "./convertedInstantWitnessCases.js";

beforeEach(async () => {
  await initTestDb();
  const db = getDb();
  db.delete(pulses).run();
  db.delete(habitats).run();
});

afterEach(() => {
  closeDb();
});

registerNormalizedTimestampExactCases();
registerConvertedInstantWitnessCases();
