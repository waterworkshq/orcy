import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { sql } from "drizzle-orm";
import { initTestDb, closeDb, getDb } from "../db/index.js";
import * as boardRepo from "../repositories/habitat.js";
import * as subscriptionRepo from "../repositories/notificationSubscription.js";
import * as deliveryRepo from "../repositories/notificationDelivery.js";
import * as eventRepo from "../repositories/notificationEvent.js";

describe("characterization — current recipient resolution (intended-to-change cells)", () => {
  beforeEach(async () => {
    await initTestDb();
  });
  afterEach(() => closeDb());

  // GROUND: TASKS T1 "raw outer-transaction rollback composition" (N6
  // snapshot/atomicity, before-change baseline). Successor: T2/T4 atomicity
  // matrix — the intent command keeps this raw-transaction composition and the
  // same cell is re-pinned against the new enqueue scope.
  it("delivery creation composes inside an active raw BEGIN IMMEDIATE (tx composition precedent)", () => {
    const habitat = boardRepo.createHabitat({ name: "Tx Habitat" });
    subscriptionRepo.createSubscription({
      habitatId: habitat.id,
      scope: "habitat_default",
      eventType: "task.blocked",
      enabled: true,
      required: false,
      channels: ["in_app"],
      cadence: "immediate",
    });
    const event = eventRepo.createNotificationEvent({
      habitatId: habitat.id,
      eventType: "task.blocked",
      sourceType: "task",
      severity: "warning",
      title: "t",
      body: "b",
      createdByType: "system",
    });
    const db = getDb();
    db.run(sql`BEGIN IMMEDIATE`);
    try {
      deliveryRepo.createNotificationDelivery({
        eventId: event.id,
        habitatId: habitat.id,
        recipientType: "human",
        recipientId: "user-1",
        required: false,
        channels: ["in_app"],
      });
      // Creation must have actually persisted on this connection inside the
      // outer transaction — same-connection reads see uncommitted rows —
      // otherwise the post-rollback zero proves nothing (a silently
      // skipping implementation would pass it).
      expect(deliveryRepo.getDeliveriesByEvent(event.id)).toHaveLength(1);
    } finally {
      db.run(sql`ROLLBACK`);
    }
    expect(deliveryRepo.getDeliveriesByEvent(event.id)).toHaveLength(0);
  });
});
