import { getDb } from "../db/index.js";
import * as deliveryRepo from "../repositories/notificationDelivery.js";
import * as eventRepo from "../repositories/notificationEvent.js";
import { cancelNonTerminalUnitsForDelivery } from "../repositories/notificationChannelState.js";
import * as retentionRepo from "../repositories/notificationRetentionPolicy.js";
import * as habitatRepo from "../repositories/habitat.js";
import type {
  NotificationDelivery,
  NotificationDeliveryStatus,
  NotificationEvent,
} from "@orcy/shared";

const STATUS_CLEARABLE_BY_ACKNOWLEDGED = ["acknowledged"] as NotificationDeliveryStatus[];

const STATUS_CLEARABLE_BY_FAILED = ["failed"] as NotificationDeliveryStatus[];

/** Outcome of clearing deliveries for a habitat or admin scope, including the count cleared and any errors. */
export interface ClearanceResult {
  habitatId: string;
  cleared: number;
  errors: string[];
}

/** Outcome of one clearance attempt.
 *
 * `transitioned` is the truth about the delivery row — it is true only when
 * this call performed the transition.
 *
 * `error` carries a failure raised around the attempt. It is `undefined` when
 * there was no failure; an empty message is still a failure and is still
 * reported, like every other error on these paths. A failure before the
 * transition leaves the row untouched, so it is reported uncounted; a failure
 * after it leaves the transition standing, so it is reported counted. */
interface ClearanceOutcome {
  transitioned: boolean;
  error?: string;
}

/** Clears deliveries across all habitats that have aged past their retention policy thresholds, persisting `cleared` status to the DB. */
export function runScheduledClearance(): ClearanceResult[] {
  const results: ClearanceResult[] = [];
  const habitats = habitatRepo.listHabitats();

  for (const h of habitats) {
    const result = clearHabitat(h.id);
    results.push(result);
  }

  return results;
}

function clearHabitat(habitatId: string): ClearanceResult {
  const errors: string[] = [];
  let cleared = 0;

  try {
    const policy = retentionRepo.getRetentionPolicyByHabitat(habitatId);
    if (!policy) {
      return { habitatId, cleared: 0, errors: [] };
    }

    const now = new Date();
    if (policy.historySummaryRetentionDays && policy.historySummaryRetentionDays > 0) {
      try {
        eventRepo.expireHabitatHistorySummaries(
          habitatId,
          now.getTime() - policy.historySummaryRetentionDays * 86400000,
        );
      } catch (err) {
        errors.push(`summary-expiry: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    

    if (policy.acknowledgedClearAfterDays > 0) {
      const threshold = new Date(
        now.getTime() - policy.acknowledgedClearAfterDays * 86400000,
      ).toISOString();
      const candidates = deliveryRepo.getClearanceCandidates(
        habitatId,
        STATUS_CLEARABLE_BY_ACKNOWLEDGED,
        threshold,
      );
      for (const d of candidates) {
        try {
          const outcome = processClearance(d, habitatId, "acknowledged");
          if (outcome.transitioned) cleared++;
          if (outcome.error !== undefined) {
            errors.push(`ack-clear ${d.id}: ${outcome.error}`);
          }
        } catch (err) {
          errors.push(`ack-clear ${d.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    if (policy.failedClearAfterDays > 0) {
      const threshold = new Date(
        now.getTime() - policy.failedClearAfterDays * 86400000,
      ).toISOString();
      const candidates = deliveryRepo.getClearanceCandidates(
        habitatId,
        STATUS_CLEARABLE_BY_FAILED,
        threshold,
      );
      for (const d of candidates) {
        try {
          const outcome = processClearance(d, habitatId, "failed");
          if (outcome.transitioned) cleared++;
          if (outcome.error !== undefined) {
            errors.push(`fail-clear ${d.id}: ${outcome.error}`);
          }
        } catch (err) {
          errors.push(`fail-clear ${d.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  return { habitatId, cleared, errors };
}

/**
 * Force-clears deliveries in the admitted Habitat regardless of retention
 * policy. An admin clear is a terminal cancellation: each transition settles
 * the delivery's non-terminal channel work in the same transaction.
 */
export function adminClearDeliveries(habitatId: string, deliveryIds: string[]): ClearanceResult {
  const errors: string[] = [];
  let cleared = 0;

  for (const id of deliveryIds) {
    try {
      const d = deliveryRepo.getNotificationDeliveryById(id);
      if (!d || d.habitatId !== habitatId) {
        errors.push(`Delivery not found: ${id}`);
        continue;
      }
      const outcome = processClearance(d, habitatId, "admin");
      if (outcome.transitioned) cleared++;
      if (outcome.error !== undefined) errors.push(outcome.error);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  return { habitatId: "admin", cleared, errors };
}

/**
 * Clears one delivery and reports what actually happened.
 *
 * The count is derived from the guarded write, never from the pre-read row: a
 * repeat or a concurrent clear of the same delivery transitions nothing and
 * reports no transition.
 *
 * Ordering keeps the two failure kinds apart.
 *
 *  - The event lookup stays AHEAD of the transition, as it was before. It is
 *    a read, and a failed lookup leaves the delivery live with nothing
 *    written, so a later retry can still clear it and record its history.
 *  - The history summary is written AFTER the transition. The transition is
 *    already committed by then, so a failed summary write cannot un-commit
 *    it: the transition still counts and the failure is still reported.
 *
 * Only the admin clear settles channel work (see {@link clearWithChannelWork});
 * the retention sweep keeps transitioning the delivery alone.
 */
function processClearance(
  delivery: NotificationDelivery,
  habitatId: string,
  kind: "admin" | "acknowledged" | "failed",
): ClearanceOutcome {
  // A delivery already in the terminal cleared state transitions nothing.
  // Skip it entirely, as before, so a repeat stays a silent no-op.
  if (delivery.status === "cleared") {
    return { transitioned: false };
  }

  let event: NotificationEvent | null = null;
  try {
    event = eventRepo.getNotificationEventById(delivery.eventId);
  } catch (err) {
    // Nothing is written yet: the delivery stays live and a retry can still
    // clear it and record its history.
    return { transitioned: false, error: err instanceof Error ? err.message : String(err) };
  }

  if (kind === "admin") {
    if (!clearWithChannelWork(delivery.id, habitatId)) return { transitioned: false };
  } else {
    if (!delivery.clearAfter) return { transitioned: false };
    if (!deliveryRepo.transitionDeliveryToCleared(delivery.id, habitatId, { clearAfter: delivery.clearAfter, status: kind })) {
      return { transitioned: false };
    }
  }

  const adminHabitatId = kind === "admin" ? habitatId : undefined;
  if (event && (adminHabitatId === undefined || event.habitatId === adminHabitatId)) {
    const summary: Record<string, unknown> = {
      clearedAt: new Date().toISOString(),
      eventType: event.eventType,
      title: event.title,
    };
    try {
      eventRepo.updateEventHistorySummary(delivery.eventId, summary, adminHabitatId);
    } catch (err) {
      // The delivery row is already cleared; the history summary failed. The
      // transition still counts — the receipt must not contradict the row.
      return { transitioned: true, error: err instanceof Error ? err.message : String(err) };
    }
  }

  return { transitioned: true };
}

/**
 * The admin clear as one transaction: the terminal `cleared` transition and
 * the cancellation of the delivery's non-terminal channel units and their
 * unsettled attempts commit together. A failure in either rolls both back, so
 * the delivery stays live for a retry and no clearance is ever left beside
 * unfinished channel work.
 *
 * Returns true only when THIS call performed the transition — a repeat
 * (already cleared) transitions nothing and so cancels nothing.
 */
function clearWithChannelWork(deliveryId: string, habitatId: string): boolean {
  return getDb().transaction((tx) => {
    const transitioned = deliveryRepo.transitionDeliveryToCleared(deliveryId, habitatId, undefined, tx);
    if (transitioned) {
      cancelNonTerminalUnitsForDelivery(deliveryId, new Date().toISOString(), tx, { habitatId });
    }
    return transitioned;
  });
}
