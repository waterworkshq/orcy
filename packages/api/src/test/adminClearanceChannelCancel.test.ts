/**
 * Admin notification clearance settles a delivery AND its non-terminal channel
 * work together: `pending` (`available`, retry-pending `cooldown`) and
 * `claimed` units are cancelled and their unsettled attempts resolved with the
 * admin action's own attribution, atomically with the `cleared` transition.
 *
 * Cases: pending and claimed units (live and expired leases); a send already in
 * flight when the admin acts (not retracted, not recorded as a provider
 * failure, its late fenced completion loses); a worker holding a scan row read
 * before the clearance starts no new send; a mid-operation failure rolls the
 * whole clearance back; a repeat is a no-op; settled history stands; another
 * delivery's or Habitat's work is untouched; the scheduled retention sweep
 * keeps its shape (no cancellation).
 *
 * Synthetic in-memory database. Sends are mocked at the channel senders, so
 * nothing leaves the process; the row state is the only evidence.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as eventRepo from "../repositories/notificationEvent.js";
import * as deliveryRepo from "../repositories/notificationDelivery.js";
import * as attemptRepo from "../repositories/notificationDeliveryAttempt.js";
import * as stateRepo from "../repositories/notificationChannelState.js";
import * as retentionRepo from "../repositories/notificationRetentionPolicy.js";
import * as webhookSubRepo from "../repositories/webhookSubscription.js";
import { adminClearDeliveries, runScheduledClearance } from "../services/notificationClearanceService.js";
import { deliverWebhook } from "../services/notification-channels/webhook.js";
import { deliverSlack } from "../services/notification-channels/slack.js";
import { processNotificationQueue } from "../services/notificationDeliveryWorker.js";

vi.mock("../services/notification-channels/webhook.js", () => ({ deliverWebhook: vi.fn() }));
vi.mock("../services/notification-channels/slack.js", () => ({ deliverSlack: vi.fn() }));
vi.mock("../plugins/pluginManager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/pluginManager.js")>();
  return { ...actual, dispatchToChannelPlugin: vi.fn().mockResolvedValue(null) };
});

const mockedWebhook = vi.mocked(deliverWebhook);
const mockedSlack = vi.mocked(deliverSlack);

/** The fixed text the admin clearance records on a unit and on its attempt. */
const ADMIN_CANCELLED = "cancelled by admin clearance";
/** A unit the admin clearance settled. */
const SETTLED = {
  state: "cancelled",
  disposition: ADMIN_CANCELLED,
  leaseOwner: null,
  leaseFence: null,
  leaseExpiresAt: null,
};
const EARLIER = "2026-09-05T11:00:00.000Z";
const T0 = "2026-09-05T12:00:00.000Z";
/** Every lease taken at or before T0 (60 s) has expired by now. */
const LATER = "2026-09-05T12:05:00.000Z";
const EXPIRED = "2000-01-01T00:00:00.000Z";

let habitatId: string;

function seedDelivery(owner: string, channels: string[]) {
  const event = eventRepo.createNotificationEvent({
    habitatId: owner,
    eventType: "task.blocked",
    sourceType: "task",
    severity: "warning",
    title: "Admin clearance fixture",
    body: "Admin clearance fixture body",
    createdByType: "system",
  });
  const delivery = deliveryRepo.createNotificationDelivery({
    eventId: event.id,
    habitatId: owner,
    recipientType: "human",
    recipientId: "recipient-1",
    channels,
  });
  return { event, delivery };
}

const unit = (deliveryId: string, channelKey: string) =>
  stateRepo.getUnitsForDelivery(deliveryId).find((u) => u.channelKey === channelKey)!;
const attemptsFor = (deliveryId: string) => attemptRepo.getDeliveryAttemptsByDelivery(deliveryId);
/** The channel work a clearance may write besides the delivery row. */
const channelWork = (deliveryId: string) => ({
  units: stateRepo.getUnitsForDelivery(deliveryId),
  attempts: attemptsFor(deliveryId),
});
const adminClear = (deliveryId: string, owner = habitatId) => adminClearDeliveries(owner, [deliveryId]);

/** One authorized webhook destination of the Habitat (the unit key is `webhook:destination`). */
function addDestination(owner: string) {
  webhookSubRepo.createWebhookSubscriptionRecord({
    id: "destination",
    habitatId: owner,
    name: "destination",
    url: "https://destination.example.test/hook",
    secret: "s3cret",
    events: ["notification:task.blocked"],
    headers: {},
    format: "standard",
  });
}

function claim(unitId: string, owner: string, now = T0) {
  const claim = stateRepo.claimUnitForDispatch({
    unitId,
    owner,
    now,
    ttlMs: stateRepo.NOTIFICATION_LEASE_TTL_MS,
  });
  expect(claim.acquired).toBe(true);
  return claim.fence!;
}

/** The worker's in-flight shape: a claimed unit and the attempt it pre-created. */
function inFlight(deliveryId: string, channelKey: string, owner: string, now = T0) {
  const target = unit(deliveryId, channelKey);
  const fence = claim(target.id, owner, now);
  const { id: attemptId } = attemptRepo.createDeliveryAttempt({
    deliveryId,
    channel: target.baseChannel!,
    destinationId: target.destinationId,
    attempt: target.reservationsUsed,
    status: "pending",
  });
  return { unitId: target.id, fence, attemptId };
}

beforeEach(async () => {
  await initTestDb();
  vi.clearAllMocks();
  mockedSlack.mockReset();
  mockedWebhook.mockReset();
  habitatId = habitatRepo.createHabitat({ name: "Admin clearance habitat" }).id;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  closeDb();
});

describe("admin clearance settles non-terminal channel work", () => {
  it("cancels pending units with the admin attribution and leaves the in-app receipt alone", () => {
    const { delivery } = seedDelivery(habitatId, ["in_app", "slack", "discord"]);
    // discord's first try failed: its retry is pending (cooldown, due).
    const discord = unit(delivery.id, "discord");
    stateRepo.recordFencedUnitOutcome({
      unitId: discord.id,
      fence: claim(discord.id, "earlier-worker", EARLIER),
      outcome: "cooldown",
      nextEligibleAt: EARLIER,
      now: EARLIER,
    });
    expect(stateRepo.listDueUnits(50, T0).map((row) => row.channelKey).sort()).toEqual(["discord", "slack"]);

    expect(adminClear(delivery.id)).toEqual({ habitatId: "admin", cleared: 1, errors: [] });

    expect(deliveryRepo.getNotificationDeliveryById(delivery.id)?.status).toBe("cleared");
    expect(unit(delivery.id, "slack")).toMatchObject(SETTLED);
    expect(unit(delivery.id, "discord")).toMatchObject(SETTLED);
    expect(unit(delivery.id, "in_app")).toMatchObject({ state: "satisfied_at_enqueue", disposition: null });
  });

  it("cancels a claimed unit and resolves its unsettled attempt with the admin attribution, under a live or an expired lease", async () => {
    addDestination(habitatId);
    const { delivery } = seedDelivery(habitatId, ["webhook", "slack"]);
    const live = inFlight(delivery.id, "slack", "live-worker");
    const abandoned = inFlight(delivery.id, "webhook:destination", "crashed-worker", EARLIER);

    expect(adminClear(delivery.id)).toEqual({ habitatId: "admin", cleared: 1, errors: [] });

    expect(stateRepo.getUnitById(live.unitId)).toMatchObject(SETTLED);
    expect(stateRepo.getUnitById(abandoned.unitId)).toMatchObject(SETTLED);
    expect(attemptsFor(delivery.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: live.attemptId, status: "failed", error: ADMIN_CANCELLED, finishedAt: expect.any(String) }),
        expect.objectContaining({ id: abandoned.attemptId, status: "failed", error: ADMIN_CANCELLED, finishedAt: expect.any(String) }),
      ]),
    );
    expect(attemptsFor(delivery.id)).toHaveLength(2);

    // Nothing is left for a worker: a stale fenced write and an expired-lease resume both lose.
    expect(
      stateRepo.recordFencedUnitOutcome({ unitId: live.unitId, fence: live.fence, outcome: "sent", now: LATER }),
    ).toBe(false);
    const afterClear = channelWork(delivery.id);
    await processNotificationQueue({ now: LATER });
    expect(channelWork(delivery.id)).toEqual(afterClear);
    expect(mockedSlack).not.toHaveBeenCalled();
    expect(mockedWebhook).not.toHaveBeenCalled();
  });

  it.each([
    ["succeeds", { success: true, statusCode: 200 }],
    ["fails at the provider", { success: false, statusCode: 500, error: "HTTP 500" }],
  ] as const)("keeps the cancellation truth when a send already in flight %s after the admin clear", async (_outcome, result) => {
    addDestination(habitatId);
    const { delivery } = seedDelivery(habitatId, ["webhook"]);
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    let settle = () => {};
    let afterClear: ReturnType<typeof channelWork> | undefined;
    try {
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      mockedWebhook.mockImplementation(() => {
        markStarted();
        return new Promise((resolve) => { settle = () => resolve(result); });
      });
      const pass = processNotificationQueue({ now: T0 });
      await started;

      expect(adminClear(delivery.id)).toEqual({ habitatId: "admin", cleared: 1, errors: [] });
      afterClear = channelWork(delivery.id);
      expect(afterClear.units[0]).toMatchObject(SETTLED);
      expect(afterClear.attempts[0]).toMatchObject({ status: "failed", error: ADMIN_CANCELLED });

      settle();
      await pass;
    } finally {
      settle();
      process.off("unhandledRejection", record);
    }

    expect(unhandled).toEqual([]);
    // The late completion wrote nothing: not sent, not a provider failure, no status code.
    expect(channelWork(delivery.id)).toEqual(afterClear);
    expect(deliveryRepo.getNotificationDeliveryById(delivery.id)).toMatchObject({
      status: "cleared",
      deliveredAt: null,
    });
  });

  it.each([
    ["cancelled by the admin clear", true],
    ["still claimable under an already-cleared delivery", false],
  ] as const)("starts no new send from a scan row read before the clearance when the unit is %s", async (_shape, clearedByAdmin) => {
    const { delivery } = seedDelivery(habitatId, ["slack"]);
    const scanned = stateRepo.listDueUnits(50, T0);
    expect(scanned.map((row) => row.unitId)).toEqual([unit(delivery.id, "slack").id]);
    if (clearedByAdmin) {
      expect(adminClear(delivery.id)).toMatchObject({ cleared: 1 });
    } else {
      // The stranded shape older admin clears left behind: a cleared delivery with a live unit.
      deliveryRepo.batchUpdateDeliveryStatus([delivery.id], "cleared");
    }
    expect(stateRepo.listDueUnits(50, T0)).toEqual([]);
    const afterClear = channelWork(delivery.id);
    vi.spyOn(stateRepo, "listDueUnits").mockReturnValue(scanned);

    await processNotificationQueue({ now: T0, leaseOwner: "late-worker" });

    expect(mockedSlack).not.toHaveBeenCalled();
    expect(attemptsFor(delivery.id)).toEqual([]);
    if (clearedByAdmin) {
      // The claim itself refused the cancelled unit: no reservation spent, the admin attribution intact.
      expect(channelWork(delivery.id)).toEqual(afterClear);
    } else {
      expect(unit(delivery.id, "slack")).toMatchObject({ state: "cancelled" });
    }
  });

  it.each([
    ["unit cancellation", "BEFORE UPDATE OF state ON notification_delivery_channel_states WHEN NEW.state = 'cancelled'"],
    ["attempt resolution", "BEFORE UPDATE OF status ON notification_delivery_attempts WHEN NEW.status = 'failed'"],
  ] as const)("rolls the whole clearance back when the %s fails, and a retry then succeeds", (_step, on) => {
    const { event, delivery } = seedDelivery(habitatId, ["slack", "discord"]);
    inFlight(delivery.id, "slack", "worker");
    const before = [deliveryRepo.getNotificationDeliveryById(delivery.id), channelWork(delivery.id)];
    // A statement refusal inside the transaction (sql.js reports it without the RAISE text).
    getDb().run(sql.raw(`CREATE TRIGGER refuse_clear ${on} BEGIN SELECT RAISE(ABORT, 'refused by the clearance test'); END`));

    const refused = adminClear(delivery.id);

    expect(refused.cleared).toBe(0);
    expect(refused.errors).toEqual([expect.stringMatching(/\S/)]);
    // Nothing is half-cleared: the delivery is still live with its claimed unit and pending attempt.
    expect([deliveryRepo.getNotificationDeliveryById(delivery.id), channelWork(delivery.id)]).toEqual(before);
    expect(eventRepo.getNotificationEventById(event.id)?.historySummary).toBeNull();

    // The refusal alone caused it: with the trigger gone the same request clears and settles everything.
    getDb().run(sql.raw("DROP TRIGGER refuse_clear"));
    expect(adminClear(delivery.id)).toEqual({ habitatId: "admin", cleared: 1, errors: [] });
    expect(unit(delivery.id, "slack")).toMatchObject(SETTLED);
    expect(attemptsFor(delivery.id)).toEqual([expect.objectContaining({ status: "failed", error: ADMIN_CANCELLED })]);
  });

  it("changes nothing on a repeated clear: the count is zero and no row is rewritten", () => {
    const { event, delivery } = seedDelivery(habitatId, ["slack"]);
    inFlight(delivery.id, "slack", "worker");
    const state = () => [
      deliveryRepo.getNotificationDeliveryById(delivery.id),
      channelWork(delivery.id),
      eventRepo.getNotificationEventById(event.id)!.historySummary,
    ];
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(T0));
    expect(adminClearDeliveries(habitatId, [delivery.id, delivery.id])).toEqual({ habitatId: "admin", cleared: 1, errors: [] });
    const before = state();

    vi.setSystemTime(new Date(LATER)); // any rewrite would move a timestamp
    expect(adminClear(delivery.id)).toEqual({ habitatId: "admin", cleared: 0, errors: [] });

    expect(state()).toEqual(before);
  });

  it("preserves settled history: terminal units and their settled attempts are byte-identical", () => {
    const { delivery } = seedDelivery(habitatId, ["in_app", "slack", "discord", "email"]);
    const slack = unit(delivery.id, "slack");
    stateRepo.recordFencedUnitOutcome({
      unitId: slack.id,
      fence: claim(slack.id, "earlier-worker", EARLIER),
      outcome: "cooldown",
      nextEligibleAt: EARLIER,
      now: EARLIER,
    });
    attemptRepo.createDeliveryAttempt({
      deliveryId: delivery.id,
      channel: "slack",
      attempt: 1,
      status: "retry_scheduled",
      error: "delivery_failed",
      nextRetryAt: EARLIER,
    });
    for (const [channel, outcome, disposition, status, error] of [
      ["slack", "sent", null, "sent", null],
      ["discord", "skipped", "no enabled discord integration", "skipped", "no enabled discord integration"],
      ["email", "exhausted", "delivery budget exhausted", "failed", "delivery_failed"],
    ] as const) {
      const target = unit(delivery.id, channel);
      stateRepo.recordFencedUnitOutcome({
        unitId: target.id,
        fence: claim(target.id, "earlier-worker", EARLIER),
        outcome,
        disposition,
        now: EARLIER,
      });
      attemptRepo.createDeliveryAttempt({
        deliveryId: delivery.id,
        channel,
        attempt: 2,
        status,
        error: error ?? undefined,
      });
    }
    const before = channelWork(delivery.id);

    expect(adminClear(delivery.id)).toEqual({ habitatId: "admin", cleared: 1, errors: [] });

    expect(channelWork(delivery.id)).toEqual(before);
  });

  it("leaves another delivery's channel work untouched, in the same Habitat or another one, even for the same event", () => {
    // Fixture precondition: Habitats list newest first, and two creations tie
    // under a frozen clock — so the two are created a second apart.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(EARLIER));
    const home = habitatRepo.createHabitat({ name: "Cleared Habitat" }).id;
    vi.setSystemTime(new Date(T0));
    const other = habitatRepo.createHabitat({ name: "Other Habitat" }).id;
    const listed = habitatRepo.listHabitats().map((h) => h.id);
    expect(listed.indexOf(other)).toBeLessThan(listed.indexOf(home));
    const { event, delivery } = seedDelivery(home, ["slack"]);
    const sibling = deliveryRepo.createNotificationDelivery({ eventId: event.id, habitatId: home, recipientType: "human", recipientId: "recipient-2", channels: ["slack", "discord"] });
    const foreign = deliveryRepo.createNotificationDelivery({ eventId: event.id, habitatId: other, recipientType: "human", recipientId: "recipient-3", channels: ["slack"] });
    for (const row of [sibling, foreign]) inFlight(row.id, "slack", "worker");
    const bystanders = () => [sibling, foreign].map((row) => channelWork(row.id));
    const before = bystanders();

    expect(adminClear(delivery.id, home)).toEqual({ habitatId: "admin", cleared: 1, errors: [] });

    expect(bystanders()).toEqual(before);
    // The settle's own statements are pinned to the delivery↔Habitat link: under the wrong Habitat they write and count nothing.
    const settled = stateRepo.cancelNonTerminalUnitsForDelivery(foreign.id, new Date().toISOString(), undefined, { habitatId: home });
    expect([settled, bystanders()]).toEqual([0, before]);
    // Service scope: a delivery of another Habitat is not found, and nothing is cleared.
    expect(adminClear(foreign.id, home)).toEqual({ habitatId: "admin", cleared: 0, errors: [`Delivery not found: ${foreign.id}`] });
    expect(bystanders()).toEqual(before);

    // The return is the number of units the statement matched: exact, and 0 once nothing is left.
    const settle = () => stateRepo.cancelNonTerminalUnitsForDelivery(sibling.id, new Date().toISOString(), undefined, { habitatId: home });
    expect([settle(), settle()]).toEqual([2, 0]);
    expect(channelWork(foreign.id)).toEqual(before[1]);
  });

  it.each(["acknowledged", "failed"] as const)("leaves non-terminal channel work untouched when the scheduled retention sweep clears a %s delivery", (status) => {
    retentionRepo.createRetentionPolicy({ habitatId, acknowledgedClearAfterDays: 1, failedClearAfterDays: 1 });
    const { event, delivery } = seedDelivery(habitatId, ["slack"]);
    // The shape a sweep can meet: a non-pending delivery whose unit is still live.
    inFlight(delivery.id, "slack", "worker");
    deliveryRepo.batchUpdateDeliveryStatus([delivery.id], status, { clearAfter: EXPIRED });
    const before = channelWork(delivery.id);

    expect(runScheduledClearance().find((r) => r.habitatId === habitatId)).toMatchObject({ cleared: 1, errors: [] });

    expect(deliveryRepo.getNotificationDeliveryById(delivery.id)?.status).toBe("cleared");
    expect(eventRepo.getNotificationEventById(event.id)?.historySummary).toMatchObject({ clearedAt: expect.any(String) });
    expect(channelWork(delivery.id)).toEqual(before);
  });
});
