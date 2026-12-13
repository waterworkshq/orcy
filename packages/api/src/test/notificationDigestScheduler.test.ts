import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { createHabitat } from "../repositories/habitat.js";
import { createNotificationEvent, listNotificationEventsByHabitat } from "../repositories/notificationEvent.js";
import { acknowledgeDelivery, createNotificationDelivery } from "../repositories/notificationDelivery.js";
import * as subscriptionRepo from "../repositories/notificationSubscription.js";
import { getDigestItemsByDigestEvent } from "../repositories/notificationDigest.js";
import { adminClearDeliveries } from "../services/notificationClearanceService.js";
import { startAllSchedulers } from "../services/scheduler.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function clock(iso: string) {
  vi.setSystemTime(new Date(iso));
}

function mount() {
  const timer = vi.spyOn(globalThis, "setInterval");
  const log = { info: vi.fn(), error: vi.fn() };
  const schedulers = startAllSchedulers(log as unknown as FastifyBaseLogger);
  const calendar = timer.mock.calls.find(
    ([callback, delay]) => delay === MINUTE && callback.name === "runCalendarDigests",
  )?.[0] as (() => void) | undefined;
  const hourly = timer.mock.calls.find(
    ([, delay]) => delay === HOUR,
  )?.[0] as () => void;
  schedulers.stop();
  timer.mockRestore();
  return { calendar, hourly, log };
}

function fixture(
  cadence: "hourly" | "daily" | "weekly",
  options: { localSendTime?: string; timezone?: string } = {},
) {
  const habitat = createHabitat({ name: "Digest calendar" });
  const recipientId = "calendar-user";
  subscriptionRepo.createSubscription({
    habitatId: habitat.id, recipientType: "human", recipientId,
    scope: "recipient_override", eventType: "task.assigned", channels: ["in_app"],
    cadence, ...options,
  });
  function addDelivery() {
    const event = createNotificationEvent({
      habitatId: habitat.id, eventType: "task.assigned", sourceType: "task",
      severity: "info", title: "Calendar fixture", body: "Calendar fixture", createdByType: "system",
    });
    return createNotificationDelivery({
      habitatId: habitat.id, eventId: event.id, recipientType: "human", recipientId, channels: ["in_app"],
    });
  }
  const digests = () => listNotificationEventsByHabitat(habitat.id, { eventType: "digest.ready" }).events;
  return { habitat, addDelivery, digests };
}

describe("mounted notification digest timers", () => {
  beforeEach(async () => { await initTestDb(); });
  afterEach(() => {
    vi.useRealTimers();
    closeDb();
  });

  it("reaches UTC midnight from a :17 startup phase, independent of the hourly timer", () => {
    clock("2026-06-14T23:17:40Z");
    const daily = fixture("daily");
    const hourly = fixture("hourly");
    daily.addDelivery();
    hourly.addDelivery();
    const jobs = mount();
    expect(daily.digests()).toHaveLength(0);
    expect(hourly.digests()).toHaveLength(0);

    // Base mounts only the old hourly callback, which wakes at :17.
    if (jobs.calendar) {
      clock("2026-06-15T00:00:40Z");
      jobs.calendar();
      expect(hourly.digests()).toHaveLength(0);
    }
    clock("2026-06-15T00:17:40Z");
    jobs.hourly();
    expect(hourly.digests()).toHaveLength(1);
    expect(daily.digests()).toHaveLength(1);
    expect(daily.digests()[0]!.createdAt).toBe("2026-06-15T00:00:40.000Z");
  });

  it("runs configured weekly digests on local Monday even when UTC is still Sunday", () => {
    clock("2026-06-14T23:00:00Z");
    const weekly = fixture("weekly", { timezone: "Asia/Kolkata", localSendTime: "05:00" });
    weekly.addDelivery();
    const jobs = mount();
    const tick = jobs.calendar ?? jobs.hourly;
    clock("2026-06-14T23:30:00Z");
    tick();
    expect(weekly.digests()).toHaveLength(1);
    clock("2026-06-15T23:30:00Z");
    tick();
    expect(weekly.digests()).toHaveLength(1);
  });

  it.each([
    ["spring gap", "2026-03-08T06:58:00Z", "02:30", "2026-03-08T07:00:00Z", "2026-03-08T07:30:00Z"],
    ["fall fold", "2026-11-01T05:28:00Z", "01:30", "2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z"],
  ])("uses the first valid instant during a %s", (_name, before, localSendTime, due, later) => {
    clock(before);
    const daily = fixture("daily", { timezone: "America/New_York", localSendTime });
    daily.addDelivery();
    const jobs = mount();
    const tick = jobs.calendar ?? jobs.hourly;
    clock(new Date(Date.parse(due) - MINUTE).toISOString());
    tick();
    expect(daily.digests()).toHaveLength(0);
    clock(due);
    tick();
    expect(daily.digests()).toHaveLength(1);
    clock(later);
    tick();
    mount();
    expect(daily.digests()).toHaveLength(1);
    expect(daily.digests()[0]!.createdAt).toBe(new Date(due).toISOString());
  });

  it("catches up only the most recent due occurrence and retains its identity through clearance and restart", () => {
    clock("2026-06-01T11:45:00Z");
    const daily = fixture("daily", { localSendTime: "12:00" });
    const first = daily.addDelivery();
    clock("2026-06-15T15:40:00Z");
    const newer = daily.addDelivery();
    const { calendar } = mount();
    const [digest] = daily.digests();
    expect(daily.digests()).toHaveLength(1);
    expect(new Set(getDigestItemsByDigestEvent(digest!.id).map((item) => item.includedDeliveryId)))
      .toEqual(new Set([first.id, newer.id]));
    expect(adminClearDeliveries(daily.habitat.id, [first.id]).cleared).toBe(1);
    daily.addDelivery();

    calendar?.();
    mount();
    expect(daily.digests().map((row) => row.id)).toEqual([digest!.id]);
    expect(getDigestItemsByDigestEvent(digest!.id)).toHaveLength(2);

    clock("2026-06-16T12:01:00Z");
    mount();
    expect(daily.digests()).toHaveLength(2);
  });

  it("does not replay expired weekly occurrences or catch up for work arriving after the latest due time", () => {
    clock("2026-06-01T11:45:00Z");
    const weekly = fixture("weekly", { localSendTime: "12:00" });
    const expired = weekly.addDelivery();
    expect(adminClearDeliveries(weekly.habitat.id, [expired.id]).cleared).toBe(1);

    clock("2026-06-15T12:01:00Z");
    weekly.addDelivery();
    const { calendar } = mount();
    expect(weekly.digests()).toHaveLength(0);
    clock("2026-06-16T12:01:00Z");
    calendar?.();
    expect(weekly.digests()).toHaveLength(0);
    clock("2026-06-22T12:01:00Z");
    mount();
    expect(weekly.digests()).toHaveLength(1);
  });

  it("rolls back the event and item links and can retry the same occurrence", () => {
    clock("2026-06-14T23:17:00Z");
    const daily = fixture("daily");
    const first = daily.addDelivery();
    daily.addDelivery();
    getDb().run(sql.raw(`CREATE TRIGGER refuse_digest_link BEFORE INSERT ON notification_digest_items
      WHEN NEW.included_delivery_id = '${first.id}'
      BEGIN SELECT RAISE(ABORT, 'fixture link failure'); END`));
    clock("2026-06-15T00:02:00Z");
    const { calendar, log } = mount();
    expect(log.error).toHaveBeenCalledOnce();
    expect(daily.digests()).toHaveLength(0);
    expect(getDb().all(sql`SELECT id FROM notification_digest_items`)).toHaveLength(0);
    getDb().run(sql`DROP TRIGGER refuse_digest_link`);

    calendar?.();
    expect(daily.digests()).toHaveLength(1);
    expect(getDigestItemsByDigestEvent(daily.digests()[0]!.id)).toHaveLength(2);
  });

  it("retries only the cadence whose discovery threw on a running tick", () => {
    clock("2026-06-14T23:59:00Z");
    const daily = fixture("daily");
    const weekly = fixture("weekly");
    daily.addDelivery();
    const { calendar, log } = mount();

    const listSubscriptions = subscriptionRepo.listEnabledDigestSubscriptions;
    const discover = vi.spyOn(subscriptionRepo, "listEnabledDigestSubscriptions")
      .mockImplementationOnce(() => { throw new Error("fixture discovery failure"); })
      .mockImplementation(listSubscriptions);
    try {
      clock("2026-06-15T00:00:00Z");
      calendar!();
      expect(log.error).toHaveBeenCalledTimes(1);
      expect(daily.digests()).toHaveLength(0);
      expect(weekly.digests()).toHaveLength(0);

      clock("2026-06-15T00:00:30Z");
      weekly.addDelivery();
      clock("2026-06-15T00:01:00Z");
      calendar!();
      expect(daily.digests()).toHaveLength(1);
      expect(weekly.digests()).toHaveLength(0);
      expect(discover.mock.calls.map(([cadence]) => cadence)).toEqual([
        "daily", "weekly", "daily", "daily", "weekly",
      ]);
    } finally {
      discover.mockRestore();
    }
  });

  it("gives a newly due occurrence its own retry after consecutive discovery errors", () => {
    clock("2026-06-14T23:17:00Z");
    const daily = fixture("daily");
    daily.addDelivery();
    const listSubscriptions = subscriptionRepo.listEnabledDigestSubscriptions;
    let failures = 2;
    const discover = vi.spyOn(subscriptionRepo, "listEnabledDigestSubscriptions")
      .mockImplementation((cadence) => {
        if (cadence === "daily" && failures > 0) {
          failures--;
          throw new Error("fixture discovery failure");
        }
        return listSubscriptions(cadence);
      });
    try {
      clock("2026-06-15T23:59:00Z");
      const { calendar, log } = mount();
      clock("2026-06-16T00:00:00Z");
      calendar!();
      expect(log.error).toHaveBeenCalledTimes(2);
      expect(daily.digests()).toHaveLength(0);

      clock("2026-06-16T00:01:00Z");
      calendar!();
      expect(daily.digests()).toHaveLength(1);
      clock("2026-06-16T00:02:00Z");
      calendar!();
      expect(daily.digests()).toHaveLength(1);
    } finally {
      discover.mockRestore();
    }
  });

  it("requires a groupable row in the first 200 even when an older item is eligible", () => {
    clock("2026-06-14T23:17:00Z");
    const daily = fixture("daily");
    const old = daily.addDelivery();
    clock("2026-06-15T00:01:00Z");
    for (let index = 0; index < 200; index++) daily.addDelivery();
    getDb().run(sql`UPDATE notification_deliveries SET status = 'failed'
      WHERE habitat_id = ${daily.habitat.id} AND id <> ${old.id}`);
    mount();
    expect(daily.digests()).toHaveLength(0);
  });

  it("checks startup eligibility beyond the 200 rows used for grouping", () => {
    clock("2026-06-14T23:17:00Z");
    const daily = fixture("daily");
    const oldId = daily.addDelivery().id;
    const ineligible = fixture("daily");
    acknowledgeDelivery(ineligible.addDelivery().id);
    clock("2026-06-15T00:01:00Z");
    ineligible.addDelivery();
    for (let index = 0; index < 200; index++) daily.addDelivery();

    mount();
    expect(daily.digests()).toHaveLength(1);
    const items = getDigestItemsByDigestEvent(daily.digests()[0]!.id);
    expect(items).toHaveLength(200);
    expect(items.map((item) => item.includedDeliveryId)).not.toContain(oldId);
    expect(ineligible.digests()).toHaveLength(0);
  });

  it("retries a failed calendar scan once while still handling a newly due occurrence", () => {
    clock("2026-06-14T23:17:00Z");
    const failing = fixture("daily");
    const healthy = fixture("daily", { localSendTime: "00:02" });
    const refused = failing.addDelivery();
    getDb().run(sql.raw(`CREATE TRIGGER refuse_digest_for_recipient BEFORE INSERT ON notification_digest_items
      WHEN NEW.included_delivery_id = '${refused.id}'
      BEGIN SELECT RAISE(ABORT, 'fixture link failure'); END`));

    clock("2026-06-15T00:01:00Z");
    const { calendar, log } = mount();
    expect(log.error).toHaveBeenCalledTimes(1);

    clock("2026-06-15T00:02:00Z");
    healthy.addDelivery();
    clock("2026-06-15T00:02:40Z");
    calendar!();
    expect(log.error).toHaveBeenCalledTimes(2);
    expect(healthy.digests()).toHaveLength(1);

    clock("2026-06-15T00:03:40Z");
    calendar!();
    expect(log.error).toHaveBeenCalledTimes(2);
    expect(failing.digests()).toHaveLength(0);
    expect(healthy.digests()).toHaveLength(1);
  });

  it("keeps the first matching recipient subscription and the delivery-only UTC group", () => {
    clock("2026-06-14T23:17:00Z");
    const daily = fixture("daily", { localSendTime: "00:15", timezone: "UTC" });
    subscriptionRepo.createSubscription({
      habitatId: daily.habitat.id, scope: "recipient_override", recipientType: "human",
      recipientId: "calendar-user", eventType: "agent.joined", channels: ["in_app"],
      cadence: "daily", localSendTime: "02:00", timezone: "Europe/Paris",
    });
    const { eventId } = daily.addDelivery();
    const required = createNotificationDelivery({
      habitatId: daily.habitat.id, eventId, recipientType: "human", recipientId: "required-only",
      cadence: "daily", channels: ["in_app"], required: true,
    });
    const { calendar } = mount();
    clock("2026-06-15T00:01:00Z");
    calendar!();
    expect(daily.digests()).toHaveLength(1);
    expect(getDigestItemsByDigestEvent(daily.digests()[0]!.id).map((item) => item.includedDeliveryId))
      .toEqual([required.id]);

    clock("2026-06-15T00:15:00Z");
    calendar!();
    expect(daily.digests()).toHaveLength(2);
  });

  it("drops a failed startup occurrence when the next calendar occurrence becomes due", () => {
    clock("2026-06-14T23:17:00Z");
    const daily = fixture("daily");
    daily.addDelivery();
    getDb().run(sql`CREATE TRIGGER refuse_old_digest BEFORE INSERT ON notification_digest_items
      BEGIN SELECT RAISE(ABORT, 'fixture link failure'); END`);
    clock("2026-06-15T23:59:00Z");
    const { calendar, log } = mount();
    expect(log.error).toHaveBeenCalledTimes(1);

    getDb().run(sql`DROP TRIGGER refuse_old_digest`);
    clock("2026-06-16T00:00:00Z");
    calendar!();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(daily.digests()).toHaveLength(1);
    mount();
    expect(daily.digests()).toHaveLength(1);
  });

  it("retries only the failed groups and leaves previously empty groups for their next occurrence", () => {
    clock("2026-06-14T23:17:00Z");
    const failing = fixture("daily");
    const empty = fixture("daily");
    failing.addDelivery();
    const { calendar, log } = mount();
    getDb().run(sql`CREATE TRIGGER refuse_digest BEFORE INSERT ON notification_digest_items
      BEGIN SELECT RAISE(ABORT, 'fixture link failure'); END`);

    clock("2026-06-15T00:00:00Z");
    calendar!();
    expect(log.error).toHaveBeenCalledTimes(1);

    getDb().run(sql`DROP TRIGGER refuse_digest`);
    clock("2026-06-15T00:00:30Z");
    empty.addDelivery();
    clock("2026-06-15T00:01:00Z");
    calendar!();
    expect(failing.digests()).toHaveLength(1);
    expect(empty.digests()).toHaveLength(0);
  });

  it("skips malformed stored times and zones while using the UTC weekly default", () => {
    clock("2026-06-14T23:17:00Z");
    const invalidTime = fixture("daily", { localSendTime: "00:79" });
    const invalidZone = fixture("daily", { localSendTime: "00:00", timezone: "Planet/Mars" });
    const weekly = fixture("weekly", { timezone: "America/New_York" });
    for (const group of [invalidTime, invalidZone, weekly]) group.addDelivery();
    const jobs = mount();
    clock("2026-06-15T00:02:00Z");
    (jobs.calendar ?? jobs.hourly)();
    expect(invalidTime.digests()).toHaveLength(0);
    expect(invalidZone.digests()).toHaveLength(0);
    expect(weekly.digests()).toHaveLength(1);
  });
});
