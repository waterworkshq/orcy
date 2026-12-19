/**
 * Instant-comparison regression suite for the detector catch-up scan across both
 * SQLite drivers: production `better-sqlite3` (file-backed) and default `sql.js`.
 *
 * Covers Pulse creation times and Task event timestamps with space-separated,
 * canonical ISO, explicit/compact offset, lowercase `z`, sub-millisecond
 * fractional, exact-boundary, invalid stored, and invalid watermark inputs.
 * Dispatch, dedup, and watermark rules on ISO rows remain pinned by `detectorScan.test.ts`.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initDb, initTestDb, closeDb, getDb } from "../db/index.js";
import { pulses, taskEvents } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as enrollmentRepo from "../repositories/pluginEnrollment.js";
import * as pluginManager from "../plugins/pluginManager.js";
import { runScan, stopDetectorScan } from "../services/detectorScanService.js";
import type { EventSourceRef } from "../plugins/types.js";

const BASE_WM = "2026-06-15T12:00:00.000Z";
const FRAC_WM = "2026-06-15T12:00:00.12355Z";
const FRAC_45_WM = "2026-06-15T12:00:00.12345Z";

interface TimestampCase {
  label: string;
  watermark: string;
  stored: string;
  expected: boolean;
}

const TIMESTAMP_CASES: readonly TimestampCase[] = [
  { label: "space at watermark", watermark: BASE_WM, stored: "2026-06-15 12:00:00.000", expected: true },
  { label: "space just after watermark", watermark: BASE_WM, stored: "2026-06-15 12:00:00.001", expected: true },
  { label: "space just before watermark", watermark: BASE_WM, stored: "2026-06-15 11:59:59.999", expected: false },
  { label: "canonical ISO at watermark", watermark: BASE_WM, stored: "2026-06-15T12:00:00.000Z", expected: true },
  { label: "canonical ISO just after watermark", watermark: BASE_WM, stored: "2026-06-15T12:00:00.001Z", expected: true },
  { label: "canonical ISO just before watermark", watermark: BASE_WM, stored: "2026-06-15T11:59:59.999Z", expected: false },
  { label: "explicit negative offset at watermark", watermark: BASE_WM, stored: "2026-06-15T07:00:00.000-05:00", expected: true },
  { label: "explicit positive offset just before watermark", watermark: BASE_WM, stored: "2026-06-15T13:59:59.999+02:00", expected: false },
  { label: "compact negative offset at watermark", watermark: BASE_WM, stored: "2026-06-15T07:00:00.000-0500", expected: true },
  { label: "compact positive offset just before watermark", watermark: BASE_WM, stored: "2026-06-15T13:59:59.999+0200", expected: false },
  { label: "lowercase z at watermark", watermark: BASE_WM, stored: "2026-06-15T12:00:00.000z", expected: true },
  { label: "lowercase z just before watermark", watermark: BASE_WM, stored: "2026-06-15T11:59:59.999z", expected: false },
  { label: "sub-ms 5th decimal equal (rounds up)", watermark: FRAC_WM, stored: "2026-06-15T12:00:00.12355Z", expected: true },
  { label: "space sub-ms 5th decimal equal (rounds up)", watermark: FRAC_WM, stored: "2026-06-15 12:00:00.12355", expected: true },
  { label: "sub-ms 4th decimal before watermark", watermark: FRAC_WM, stored: "2026-06-15T12:00:00.1234Z", expected: false },
  { label: "space sub-ms 5th decimal equal (.12345)", watermark: FRAC_45_WM, stored: "2026-06-15 12:00:00.12345", expected: true },
  { label: "invalid stored timestamp text", watermark: BASE_WM, stored: "not-a-timestamp", expected: false },
  { label: "literal SQLite default expression", watermark: BASE_WM, stored: "(datetime('now'))", expected: false },
];

async function loadTestDetectors(pluginDir: string): Promise<void> {
  await fs.promises.writeFile(
    path.join(pluginDir, "ts-scan.mjs"),
    `export default {
      manifest: {
        id: 'ts-scan',
        version: '1.0.0',
        description: 'timestamp scan test plugin',
        contributions: [
          {
            kind: 'signalDetector',
            scope: 'habitat',
            detectorId: 'pulse-det',
            label: 'Pulse Detector',
            detects: 'pulseCreated',
            rateLimitDefaults: { maxDetectionsPerMinute: 100, maxSignalsPerHour: 100 },
            requires: [],
          },
          {
            kind: 'signalDetector',
            scope: 'habitat',
            detectorId: 'task-det',
            label: 'Task Detector',
            detects: 'taskEvent',
            rateLimitDefaults: { maxDetectionsPerMinute: 100, maxSignalsPerHour: 100 },
            requires: [],
          },
        ],
      },
      detectors: {
        'pulse-det': async () => [],
        'task-det': async () => [],
      },
    };`,
  );
  pluginManager.setPluginDirectory(pluginDir);
  await pluginManager.loadPlugins();
}

function seedScope(): { habitatId: string; missionId: string; taskId: string } {
  const habitat = habitatRepo.createHabitat({ name: `TS ${crypto.randomUUID().slice(0, 8)}` });
  const column = columnRepo.createColumn({
    habitatId: habitat.id,
    name: "Todo",
    order: 0,
    requiresClaim: false,
  });
  const mission = missionRepo.createMission({
    habitatId: habitat.id,
    columnId: column.id,
    title: "M",
    createdBy: "test",
  });
  const task = taskRepo.createTask({
    missionId: mission.id,
    title: "T",
    priority: "medium",
    createdBy: "test",
  });
  return { habitatId: habitat.id, missionId: mission.id, taskId: task.id };
}

function enroll(habitatId: string, contributionId: "pulse-det" | "task-det", watermark: string): string {
  const row = enrollmentRepo.create({
    habitatId,
    pluginId: "ts-scan",
    contributionId,
    contributionKind: "signalDetector",
    enrolledBy: "test",
    enabled: 1,
  });
  enrollmentRepo.updateLastScannedAt(row.id, watermark);
  pluginManager.invalidateEnrollmentCache(habitatId);
  return row.id;
}

function insertRawPulse(habitatId: string, missionId: string, createdAt: string): string {
  const id = crypto.randomUUID();
  getDb()
    .insert(pulses)
    .values({
      id,
      habitatId,
      missionId,
      scope: "mission",
      fromType: "agent",
      fromId: "test-agent",
      signalType: "finding",
      subject: "ts-probe",
      body: "",
      createdAt,
    })
    .run();
  return id;
}

function insertRawTaskEvent(taskId: string, timestamp: string): string {
  getDb()
    .insert(taskEvents)
    .values({
      id: crypto.randomUUID(),
      taskId,
      actorType: "agent",
      actorId: "test-agent",
      action: "created",
      metadata: {},
      timestamp,
    })
    .run();
  return `${taskId}:created`;
}

async function scanAndCollect(): Promise<Set<string>> {
  const dispatched = new Set<string>();
  const spy = vi
    .spyOn(pluginManager, "dispatchDetectorTarget")
    .mockImplementation(async (_target, ref: EventSourceRef) => {
      dispatched.add(ref.sourceId);
      return { state: "already_accounted" };
    });
  try {
    await runScan();
  } finally {
    spy.mockRestore();
  }
  return dispatched;
}

async function runCase(kind: "pulse" | "taskEvent", c: TimestampCase): Promise<boolean> {
  const { habitatId, missionId, taskId } = seedScope();
  const enrollmentId = enroll(
    habitatId,
    kind === "pulse" ? "pulse-det" : "task-det",
    c.watermark,
  );
  const sourceId =
    kind === "pulse"
      ? insertRawPulse(habitatId, missionId, c.stored)
      : insertRawTaskEvent(taskId, c.stored);
  try {
    const dispatched = await scanAndCollect();
    return dispatched.has(sourceId);
  } finally {
    enrollmentRepo.update(enrollmentId, { enabled: 0 });
  }
}

function registerSuite(driverName: string, setup: {
  beforeAll?: () => Promise<void>;
  afterAll?: () => Promise<void>;
  beforeEach?: () => Promise<void>;
  afterEach?: () => Promise<void>;
}): void {
  describe(`detector catch-up scan instant watermarks (${driverName})`, () => {
    if (setup.beforeAll) beforeAll(setup.beforeAll, 60_000);
    if (setup.afterAll) afterAll(setup.afterAll);
    if (setup.beforeEach) beforeEach(setup.beforeEach);
    if (setup.afterEach) afterEach(setup.afterEach);

    describe("pulses", () => {
      it.each(TIMESTAMP_CASES)("$label", async (c) => {
        expect(await runCase("pulse", c)).toBe(c.expected);
      });

      it("does not throw and dispatches nothing for an invalid watermark", async () => {
        const { habitatId, missionId } = seedScope();
        const enrollmentId = enroll(habitatId, "pulse-det", "not-a-timestamp");
        insertRawPulse(habitatId, missionId, BASE_WM);
        try {
          const dispatched = await scanAndCollect();
          expect(dispatched.size).toBe(0);
        } finally {
          enrollmentRepo.update(enrollmentId, { enabled: 0 });
        }
      });
    });

    describe("taskEvents", () => {
      it.each(TIMESTAMP_CASES)("$label", async (c) => {
        expect(await runCase("taskEvent", c)).toBe(c.expected);
      });

      it("does not throw and dispatches nothing for an invalid watermark", async () => {
        const { habitatId, taskId } = seedScope();
        const enrollmentId = enroll(habitatId, "task-det", "not-a-timestamp");
        insertRawTaskEvent(taskId, BASE_WM);
        try {
          const dispatched = await scanAndCollect();
          expect(dispatched.size).toBe(0);
        } finally {
          enrollmentRepo.update(enrollmentId, { enabled: 0 });
        }
      });
    });
  });
}

let fileDir = "";
let filePluginDir = "";
registerSuite("better-sqlite3", {
  async beforeAll() {
    fileDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "orcy-scan-ts-file-"));
    filePluginDir = path.join(fileDir, "plugins");
    fs.mkdirSync(filePluginDir);
    await initDb(path.join(fileDir, "orcy.db"));
    pluginManager.resetPlugins();
    await loadTestDetectors(filePluginDir);
  },
  async afterAll() {
    stopDetectorScan();
    pluginManager.resetPlugins();
    closeDb();
    if (fileDir) fs.rmSync(fileDir, { recursive: true, force: true });
  },
});

let sqljsDir = "";
registerSuite("sql.js", {
  async beforeEach() {
    sqljsDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "orcy-scan-ts-sqljs-"));
    await initTestDb();
    pluginManager.resetPlugins();
    await loadTestDetectors(sqljsDir);
  },
  async afterEach() {
    stopDetectorScan();
    pluginManager.resetPlugins();
    closeDb();
    if (sqljsDir) fs.rmSync(sqljsDir, { recursive: true, force: true });
  },
});
