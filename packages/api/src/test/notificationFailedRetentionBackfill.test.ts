/**
 * Migration 0096 — retention anchors for failed deliveries that predate them.
 *
 * Production path throughout: a file database whose migration ledger stops
 * before 0096 and that already holds legacy rows is opened with `initDb()`,
 * which applies 0096 through the staged runner exactly as an upgrade does.
 * Legacy rows carry what the pre-fix terminal-failure writer stamped: `failed`,
 * an `updated_at`, and no `clear_after`.
 */
import { afterEach, afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { closeDb, getDb, initDb } from "../db/index.js";
import { notificationDeliveries } from "../db/schema/index.js";
import * as eventRepo from "../repositories/notificationEvent.js";
import { startAllSchedulers } from "../services/scheduler.js";
import { createOutsideWorkspaceApiLayout } from "./compiledApiLayout.js";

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
  // Build and seed the previous release's database with the real `initDb()` and
  // repositories from an outside-workspace copy whose journal stops strictly
  // before 0096; the repo's own drizzle/ folder is never modified.
  const legacyApi = createOutsideWorkspaceApiLayout({ root: join(TEMP, "legacy-api") });
  const journalPath = join(legacyApi.drizzleDir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf-8")) as {
    entries: Array<{ tag: string; when: number }>;
    [key: string]: unknown;
  };
  const cutover = journal.entries.findIndex((entry) => entry.tag === TAG);
  expect(cutover).toBeGreaterThan(0);
  writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, cutover) }));
  previous = join(TEMP, "previous.db");
  const seedOut = join(TEMP, "seed.json");
  const distUrl = (rel: string) => pathToFileURL(join(legacyApi.distDir, rel)).href;
  const script = `
    import { writeFileSync } from "node:fs";
    import { sql } from "drizzle-orm";
    import { initDb, getDb, closeDb } from ${JSON.stringify(distUrl("db/index.js"))};
    import { notificationDeliveries } from ${JSON.stringify(distUrl("db/schema/index.js"))};
    import * as habitatRepo from ${JSON.stringify(distUrl("repositories/habitat.js"))};
    import * as retentionRepo from ${JSON.stringify(distUrl("repositories/notificationRetentionPolicy.js"))};
    import * as deliveryRepo from ${JSON.stringify(distUrl("repositories/notificationDelivery.js"))};
    import * as eventRepo from ${JSON.stringify(distUrl("repositories/notificationEvent.js"))};
    const fixed = Date.parse("2026-05-05T00:00:00.000Z");
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [fixed])); }
      static now() { return fixed; }
    };
    const { legacy, t, a0 } = JSON.parse(process.argv[1]);
    await initDb(${JSON.stringify(previous)});
    const expected = {}, eventOf = {};
    const rowsById = () => Object.fromEntries(getDb().select().from(notificationDeliveries).all().map((row) => [row.id, row]));
    function seed(habitatId, status, clearAfter, updatedAt, anchored = false) {
      const event = eventRepo.createNotificationEvent({ habitatId, eventType: "task.assigned", sourceType: "task", severity: "info", title: "Legacy failure", body: "b", createdByType: "system" });
      const { id } = deliveryRepo.createNotificationDelivery({ habitatId, eventId: event.id, recipientType: "human", recipientId: "legacy-user", channels: ["in_app"] });
      getDb().run(sql\`UPDATE notification_deliveries SET status = \${status}, clear_after = \${clearAfter}, updated_at = \${updatedAt} WHERE id = \${id}\`);
      expected[id] = { ...rowsById()[id], clearAfter: anchored ? updatedAt : clearAfter };
      eventOf[id] = event.id;
      return id;
    }
    const noPolicy = habitatRepo.createHabitat({ name: "no retention policy" }).id;
    for (const [updatedAt, anchored] of legacy) seed(noPolicy, "failed", null, updatedAt, anchored);
    seed(noPolicy, "failed", a0, t);
    seed(noPolicy, "delivered", null, t);
    seed(noPolicy, "acknowledged", a0, t);
    const daily = habitatRepo.createHabitat({ name: "one-day failed retention" }).id;
    retentionRepo.createRetentionPolicy({ habitatId: daily, acknowledgedClearAfterDays: 0, failedClearAfterDays: 1 });
    const backfilled = seed(daily, "failed", null, t, true); seed(daily, "failed", null, "2026-05-06 07:08:09");
    closeDb();
    writeFileSync(${JSON.stringify(seedOut)}, JSON.stringify({ expected, eventOf, backfilled }));
  `;
  execFileSync(
    process.execPath,
    ["--input-type=module", "-e", script, JSON.stringify({ legacy: LEGACY, t: T, a0: A0 })],
    {
      cwd: legacyApi.packageDir,
      timeout: 60_000,
      stdio: "pipe",
      env: { ...process.env, JWT_SECRET: randomBytes(32).toString("hex") },
    },
  );
  const seeded = JSON.parse(readFileSync(seedOut, "utf-8")) as {
    expected: Record<string, Row>;
    eventOf: Record<string, string>;
    backfilled: string;
  };
  Object.assign(expected, seeded.expected);
  Object.assign(eventOf, seeded.eventOf);
  backfilled = seeded.backfilled;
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
