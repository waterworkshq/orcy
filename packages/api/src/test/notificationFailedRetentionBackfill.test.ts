/**
 * Migration 0096 — retention anchors for failed deliveries that predate them.
 *
 * Production path throughout: a file database built by `initDb()` from a
 * private copy of `drizzle/` whose journal stops strictly before 0096 (leaving
 * the repository's folder untouched) and seeded with legacy rows through the
 * repositories is copied and opened with `initDb()`, which applies 0096 and
 * later migrations through the staged runner exactly as an upgrade does.
 * Legacy rows carry what the pre-fix terminal-failure writer stamped: `failed`,
 * an `updated_at`, and no `clear_after`.
 */
import { afterEach, afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { closeDb, getDb, initDb } from "../db/index.js";
import { notificationDeliveries } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as retentionRepo from "../repositories/notificationRetentionPolicy.js";
import * as deliveryRepo from "../repositories/notificationDelivery.js";
import * as eventRepo from "../repositories/notificationEvent.js";
import { startAllSchedulers } from "../services/scheduler.js";

const DRIZZLE_DIR = join(import.meta.dirname, "..", "..", "drizzle");
const TAG = "0096_notification_failed_retention_backfill", WHEN = 1789021200017;
const T = "2026-05-06T07:08:09.123Z", ISO = "2026-05-06T07:08:09", DAY = 86400000, A0 = "2025-01-01T00:00:00.000Z";
/** `updated_at` of a failed row without an anchor, and whether 0096 anchors it. */
const LEGACY: [string, boolean][] = [
  [T, true], ["2024-02-29T23:59:59.999Z", true], ["2000-02-29T00:00:00.000Z", true],
  // Not the `toISOString()` spelling.
  ["2026-05-06 07:08:09", false], ["(datetime('now'))", false], [`${ISO}Z`, false], [`${ISO}.123z`, false], [`${ISO}.123+00:00`, false],
  // The right shape, but not a real instant.
  ["2023-02-29T00:00:00.000Z", false], ["1900-02-29T00:00:00.000Z", false], ["2026-04-31T00:00:00.000Z", false], ["2026-13-01T00:00:00.000Z", false], ["2026-05-06T24:00:00.000Z", false],
];
type Row = typeof notificationDeliveries.$inferSelect;
const expected: Record<string, Row> = {}, eventOf: Record<string, string> = {};
const rowsById = () => Object.fromEntries(getDb().select().from(notificationDeliveries).all().map((row) => [row.id, row] as const));
const ledger = () => getDb().all(sql<{ hash: string; created_at: number }>`SELECT hash, created_at FROM __drizzle_migrations WHERE created_at = ${WHEN}`);

const TEMP = mkdtempSync(join(tmpdir(), "orcy-0096-"));
let previous: string, backfilled: string;
const PREVIOUS_DIR = join(TEMP, "drizzle");
let previousFolder: string | undefined;
// Point only the initial `initDb()` at the pre-0096 folder copy; upgrades use the repository's folder.
vi.mock("../db/stagedMigrations.js", async (load) => {
  const actual = await load<typeof import("../db/stagedMigrations.js")>();
  return {
    ...actual,
    runStagedProductionMigrations: (
      sqlite: Parameters<typeof actual.runStagedProductionMigrations>[0],
      folder: string,
    ) => actual.runStagedProductionMigrations(sqlite, previousFolder ?? folder),
  };
});

/** Store one row as its writer left it, and what 0096 must leave. */
function seed(habitatId: string, status: string, clearAfter: string | null, updatedAt: string, anchored = false): string {
  const event = eventRepo.createNotificationEvent({ habitatId, eventType: "task.assigned", sourceType: "task", severity: "info", title: "Legacy failure", body: "b", createdByType: "system" });
  const { id } = deliveryRepo.createNotificationDelivery({ habitatId, eventId: event.id, recipientType: "human", recipientId: "legacy-user", channels: ["in_app"] });
  getDb().run(sql`UPDATE notification_deliveries SET status = ${status}, clear_after = ${clearAfter}, updated_at = ${updatedAt} WHERE id = ${id}`);
  expected[id] = { ...rowsById()[id]!, clearAfter: anchored ? updatedAt : clearAfter };
  eventOf[id] = event.id;
  return id;
}

/** Every row is exactly as its writer left it, except where `overrides` says otherwise. */
function expectRows(overrides: Record<string, Partial<Row>> = {}) {
  const rows = rowsById();
  for (const [id, want] of Object.entries(expected)) expect.soft(rows[id], `${want.status} ${want.updatedAt}`).toEqual({ ...want, ...overrides[id] });
}

/** The registered daily clearance callback, captured the way notificationFailedRetention does. */
function captureSweep() {
  const callbacks: Array<() => void> = [];
  vi.spyOn(globalThis, "setInterval").mockImplementation(((cb: () => void, delay: number) => {
    if (delay === DAY && cb.toString().includes("runScheduledClearance")) callbacks.push(cb);
    return 1 as unknown as NodeJS.Timeout;
  }) as typeof setInterval);
  const log = { info: vi.fn(), error: vi.fn() };
  const scheduler = startAllSchedulers(log as never); expect(callbacks).toHaveLength(1);
  return { sweep: callbacks[0]!, log, stop: () => scheduler.stop() };
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime("2026-05-05T00:00:00.000Z"); // every delivery is created before it fails
  cpSync(DRIZZLE_DIR, PREVIOUS_DIR, { recursive: true });
  const journalPath = join(PREVIOUS_DIR, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf-8")) as { entries: Array<{ tag: string }> };
  const cutover = journal.entries.findIndex((entry) => entry.tag === TAG);
  expect(cutover).toBeGreaterThan(0);
  journal.entries = journal.entries.slice(0, cutover);
  writeFileSync(journalPath, JSON.stringify(journal));
  previous = join(TEMP, "previous.db");
  previousFolder = PREVIOUS_DIR;
  try {
    await initDb(previous);
  } finally {
    previousFolder = undefined;
  }
  const noPolicy = habitatRepo.createHabitat({ name: "no retention policy" }).id;
  for (const [updatedAt, anchored] of LEGACY) seed(noPolicy, "failed", null, updatedAt, anchored);
  seed(noPolicy, "failed", A0, T); // an existing anchor
  seed(noPolicy, "delivered", null, T); // other statuses, with and without an anchor
  seed(noPolicy, "acknowledged", A0, T);
  const daily = habitatRepo.createHabitat({ name: "one-day failed retention" }).id;
  retentionRepo.createRetentionPolicy({ habitatId: daily, acknowledgedClearAfterDays: 0, failedClearAfterDays: 1 });
  backfilled = seed(daily, "failed", null, T, true); seed(daily, "failed", null, "2026-05-06 07:08:09");
  closeDb();
}, 120_000);
afterAll(() => { vi.useRealTimers(); rmSync(TEMP, { recursive: true, force: true }); });
afterEach(() => { vi.restoreAllMocks(); closeDb(); });

/** Upgrade a copy of the previous release's database through `initDb()`. */
async function upgrade(name: string): Promise<string> {
  const path = join(TEMP, `${name}.db`);
  copyFileSync(previous, path);
  await initDb(path);
  return path;
}

describe("failed delivery retention backfill (0096)", () => {
  it("anchors canonical legacy failures on first application, touches nothing else, and repeats as a no-op", async () => {
    const path = await upgrade("twice");
    expectRows();
    const applied = [{ hash: createHash("sha256").update(readFileSync(join(DRIZZLE_DIR, `${TAG}.sql`))).digest("hex"), created_at: WHEN }];
    expect(ledger()).toEqual(applied);
    closeDb(); await initDb(path);
    expectRows(); expect(ledger()).toEqual(applied);
  }, 60_000);

  it("clears a backfilled row through the registered daily sweep at its cutoff; later sweeps change nothing", async () => {
    await upgrade("swept");
    const { sweep, log, stop } = captureSweep();
    const at = (offset: number) => { vi.setSystemTime(Date.parse(T) + offset); sweep(); };
    at(DAY - 1); expectRows();
    const cutoff = new Date(Date.parse(T) + DAY).toISOString();
    const cleared: Record<string, Partial<Row>> = { [backfilled]: { status: "cleared", clearedAt: cutoff, updatedAt: cutoff } };
    at(DAY); expectRows(cleared);
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ cleared: 1 }), "Notification clearance completed");
    expect(log.error).not.toHaveBeenCalled();
    expect(eventRepo.getNotificationEventById(eventOf[backfilled]!)?.historySummary).toMatchObject({ eventType: "task.assigned", title: "Legacy failure" });
    const calls = log.info.mock.calls.length;
    at(400 * DAY); expectRows(cleared); expect(log.info.mock.calls.length).toBe(calls);
    stop();
  }, 60_000);
});
