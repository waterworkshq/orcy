import { createHash } from "node:crypto";
import { getDb } from "../db/index.js";
import { latestDigestOccurrence, type DigestCalendarScan } from "./notificationDigestCalendar.js";
import * as subscriptionRepo from "../repositories/notificationSubscription.js";
import * as deliveryRepo from "../repositories/notificationDelivery.js";
import * as eventRepo from "../repositories/notificationEvent.js";
import * as digestRepo from "../repositories/notificationDigest.js";
import type { NotificationSubscription, NotificationCadence, NotificationRecipientType } from "@orcy/shared";

/** Outcome of grouping a recipient's pending deliveries into a single digest event for a given cadence. */
export interface DigestGroupResult {
  cadence: NotificationCadence;
  habitatId: string;
  recipientType: string;
  recipientId: string;
  deliveriesGrouped: number;
  digestEventId: string | null;
  errors: string[];
  failedOccurrenceKey?: string;
}

/** Generates digest events for all subscriptions on the hourly cadence and returns per-recipient results. */
export function generateHourlyDigests(): DigestGroupResult[] {
  return generateDigestsForCadence("hourly");
}

/** Generates digest events for all subscriptions on the daily cadence and returns per-recipient results. */
export function generateDailyDigests(
  scan = currentDigestWindow(),
  retryKeys?: ReadonlySet<string>,
): DigestGroupResult[] {
  return generateDigestsForCadence("daily", scan, retryKeys);
}

/** Generates digest events for all subscriptions on the weekly cadence and returns per-recipient results. */
export function generateWeeklyDigests(
  scan = currentDigestWindow(),
  retryKeys?: ReadonlySet<string>,
): DigestGroupResult[] {
  return generateDigestsForCadence("weekly", scan, retryKeys);
}

/** Runs hourly, daily, and weekly digest generation and returns the combined per-recipient results. */
export function generateAllDigests(): DigestGroupResult[] {
  return [...generateHourlyDigests(), ...generateDailyDigests(), ...generateWeeklyDigests()];
}

function currentDigestWindow(): DigestCalendarScan {
  const now = Date.now();
  return { now, after: now - 5 * 60_000 };
}

function generateDigestsForCadence(
  cadence: "hourly" | "daily" | "weekly",
  scan?: DigestCalendarScan,
  retryKeys?: ReadonlySet<string>,
): DigestGroupResult[] {
  const results: DigestGroupResult[] = [];
  const groups = digestGroupsForCadence(cadence);
  if (groups.length === 0) return results;
  const occurrences = new Map<string, ReturnType<typeof latestDigestOccurrence>>();
  for (const group of groups) {
    if (cadence === "hourly" || !scan) {
      results.push(processDigestGroup(cadence, group, null, null));
      continue;
    }
    const key = JSON.stringify([group.timezone, group.localSendTime]);
    if (!occurrences.has(key)) {
      occurrences.set(key, latestDigestOccurrence(cadence, group.timezone, group.localSendTime, scan));
    }
    const occurrence = occurrences.get(key);
    const sourceId = occurrence
      ? createHash("sha256")
          .update(JSON.stringify([group.habitatId, group.recipientType, group.recipientId, cadence, occurrence.date]))
          .digest("hex")
      : null;
    if (retryKeys && (!sourceId || !retryKeys.has(sourceId))) continue;
    results.push(processDigestGroup(cadence, group, sourceId, scan.after === null ? occurrence?.instant ?? null : null));
  }
  return results;
}

/** Recipient groups for a cadence: recipient-specific subscriptions (legacy
 *  authority, unchanged) UNION deliveries whose PERSISTED cadence is this
 *  cadence (migration 0087 — the required-default path: a recipient with no
 *  personal subscription row still digests on the mandatory cadence). Delivery
 *  groups carry no timezone/localSendTime (those live on subscription rows),
 *  so their daily/weekly firing uses the UTC calendar defaults. */
function digestGroupsForCadence(cadence: NotificationCadence): RecipientGroup[] {
  const groups = groupSubscriptionsByRecipient(subscriptionRepo.listEnabledDigestSubscriptions(cadence));
  const seen = new Set(groups.map((g) => `${g.habitatId}:${g.recipientType}:${g.recipientId}`));
  for (const d of deliveryRepo.listDigestCandidateRecipientsByCadence(cadence)) {
    const key = `${d.habitatId}:${d.recipientType}:${d.recipientId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push({ habitatId: d.habitatId, recipientType: d.recipientType, recipientId: d.recipientId, timezone: null, localSendTime: null });
  }
  return groups;
}

interface RecipientGroup {
  habitatId: string;
  recipientType: string;
  recipientId: string;
  timezone: string | null;
  localSendTime: string | null;
}

function groupSubscriptionsByRecipient(subs: NotificationSubscription[]): RecipientGroup[] {
  const map = new Map<string, RecipientGroup>();
  for (const sub of subs) {
    if (!sub.recipientType || !sub.recipientId) continue;
    const key = `${sub.habitatId}:${sub.recipientType}:${sub.recipientId}`;
    if (!map.has(key)) {
      map.set(key, {
        habitatId: sub.habitatId,
        recipientType: sub.recipientType,
        recipientId: sub.recipientId,
        timezone: sub.timezone,
        localSendTime: sub.localSendTime,
      });
    }
  }
  return Array.from(map.values());
}

function processDigestGroup(
  cadence: NotificationCadence,
  group: RecipientGroup,
  sourceId: string | null,
  catchUpInstant: number | null,
): DigestGroupResult {
  const result: DigestGroupResult = {
    cadence,
    habitatId: group.habitatId,
    recipientType: group.recipientType,
    recipientId: group.recipientId,
    deliveriesGrouped: 0,
    digestEventId: null,
    errors: [],
  };
  if (cadence !== "hourly" && sourceId === null) return result;

  function groupInbox(): DigestGroupResult {
    if (sourceId && eventRepo.getNotificationEventsBySource("digest", sourceId).length > 0) {
      return result;
    }
    const { deliveries } = deliveryRepo.getActiveInbox(
      group.habitatId,
      group.recipientType as NotificationRecipientType,
      group.recipientId,
      { limit: 200 },
    );
    const pending = deliveries.filter((d) => d.status === "pending" || d.status === "delivered");
    if (pending.length === 0) return result;

    // A missed occurrence is eligible if it had an item to digest when due.
    // Once eligible, keep the existing whole-inbox grouping policy.
    if (
      catchUpInstant !== null &&
      !pending.some((d) => Date.parse(d.createdAt) <= catchUpInstant) &&
      !deliveryRepo.hasDigestibleDeliveryAt(
        group.habitatId,
        group.recipientType as NotificationRecipientType,
        group.recipientId,
        new Date(catchUpInstant).toISOString(),
      )
    ) {
      return result;
    }

    const titles = pending.map(
      (d) => eventRepo.getNotificationEventById(d.eventId)?.title ?? "Unknown",
    );
    const digestEvent = eventRepo.createNotificationEvent({
      habitatId: group.habitatId,
      eventType: "digest.ready",
      sourceType: "digest",
      ...(sourceId ? { sourceId } : {}),
      severity: "info",
      title: `Digest (${cadence}): ${titles.length} notification(s)`,
      body: `You have ${titles.length} notifications:\n${titles.map((t) => `- ${t}`).join("\n")}`,
      payload: { cadence, itemCount: titles.length, titles, digestSummary: `${cadence} digest` },
      createdByType: "system",
    });

    for (const d of pending) {
      digestRepo.createDigestItem({
        digestEventId: digestEvent.id,
        includedEventId: d.eventId,
        includedDeliveryId: d.id,
      });
    }
    return { ...result, deliveriesGrouped: pending.length, digestEventId: digestEvent.id };
  }

  try {
    // The existing repositories share this synchronous SQLite connection.
    // Reserve the writer before checking the key, and commit it with its items.
    return sourceId ? getDb().transaction(groupInbox, { behavior: "immediate" }) : groupInbox();
  } catch (err) {
    result.errors.push(err instanceof Error ? err.message : String(err));
    if (sourceId) result.failedOccurrenceKey = sourceId;
    return result;
  }
}
