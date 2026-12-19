/**
 * Instant-comparison regression suite for the detector catch-up scan across both
 * SQLite drivers: production `better-sqlite3` (file-backed) and default `sql.js`.
 *
 * Dispatch, dedup, and watermark rules on ISO rows remain pinned by `detectorScan.test.ts`.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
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
  { label: "canonical ISO just before watermark", watermark: BASE_WM, stored: "2026-06-15T11:59:59.999Z", expected: false },
  { label: "explicit negative offset at watermark", watermark: BASE_WM, stored: "2026-06-15T07:00:00.000-05:00", expected: true },
  { label: "compact positive offset just before watermark", watermark: BASE_WM, stored: "2026-06-15T13:59:59.999+0200", expected: false },
  { label: "lowercase z at watermark", watermark: BASE_WM, stored: "2026-06-15T12:00:00.000z", expected: true },
  { label: "lowercase z just before watermark", watermark: BASE_WM, stored: "2026-06-15T11:59:59.999z", expected: false },
  { label: "sub-ms 5th decimal equal (rounds up)", watermark: FRAC_WM, stored: "2026-06-15T12:00:00.12355Z", expected: true },
  { label: "space sub-ms 5th decimal equal (rounds up)", watermark: FRAC_WM, stored: "2026-06-15 12:00:00.12355", expected: true },
  { label: "sub-ms 4th decimal before watermark", watermark: FRAC_WM, stored: "2026-06-15T12:00:00.1234Z", expected: false },
  { label: "compact offset watermark with trailing space", watermark: "2026-06-15T12:00:00.123+0200 ", stored: "2026-06-15T10:00:00.123Z", expected: true },
  { label: "invalid stored timestamp text", watermark: BASE_WM, stored: "not-a-timestamp", expected: false },
  { label: "invalid watermark", watermark: "not-a-timestamp", stored: BASE_WM, expected: false },
];

async function loadTestDetectors(pluginDir: string): Promise<void> {
  await fs.promises.writeFile(
    path.join(pluginDir, "ts-scan.mjs"),
    `const base = {
      kind: 'signalDetector',
      scope: 'habitat',
      rateLimitDefaults: { maxDetectionsPerMinute: 100, maxSignalsPerHour: 100 },
      requires: [],
    };
    export default {
      manifest: {
        id: 'ts-scan',
        version: '1.0.0',
        description: 'timestamp scan test plugin',
        contributions: [
          { ...base, detectorId: 'pulse-det', label: 'Pulse Detector', detects: 'pulseCreated' },
          { ...base, detectorId: 'task-det', label: 'Task Detector', detects: 'taskEvent' },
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
  const enrollmentId = enroll(habitatId, kind === "pulse" ? "pulse-det" : "task-det", c.watermark);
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

function registerSuite(driverName: string, openDb: (dir: string) => Promise<unknown>): void {
  let dir = "";
  describe(`detector catch-up scan instant watermarks (${driverName})`, () => {
    beforeAll(async () => {
      dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), `orcy-scan-ts-${driverName}-`));
      const pluginDir = path.join(dir, "plugins");
      fs.mkdirSync(pluginDir);
      await openDb(dir);
      pluginManager.resetPlugins();
      await loadTestDetectors(pluginDir);
    }, 60_000);

    afterAll(() => {
      stopDetectorScan();
      pluginManager.resetPlugins();
      closeDb();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });

    describe.each(["pulse", "taskEvent"] as const)("%s", (kind) => {
      it.each(TIMESTAMP_CASES)("$label", async (c) => {
        expect(await runCase(kind, c)).toBe(c.expected);
      });
    });
  });
}

registerSuite("better-sqlite3", (dir) => initDb(path.join(dir, "orcy.db")));
registerSuite("sql.js", () => initTestDb());
