import { beforeEach, afterEach, vi } from "vitest";
import { closeDb, initTestDb } from "../db/index.js";
import { clearAuthoringWindowTables, registerAuthoringWindowListCases } from "./authoringWindowListCases.js";

beforeEach(async () => {
  await initTestDb();
  clearAuthoringWindowTables();
});

afterEach(() => {
  vi.useRealTimers();
  closeDb();
});

registerAuthoringWindowListCases();
