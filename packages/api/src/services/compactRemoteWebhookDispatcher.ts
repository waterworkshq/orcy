import { readBoundedResponseText } from "../utils/readBoundedResponseText.js";
import * as endpointRepo from "../repositories/remoteWebhookEndpoint.js";
import * as deliveryRepo from "../repositories/remoteWebhookDelivery.js";
import * as podRepo from "../repositories/remotePod.js";
import * as participantRepo from "../repositories/remoteParticipant.js";
import { decryptSecret } from "./secretCrypto.js";
import {
  buildCompactRemoteWebhookPayload,
  signCompactRemoteWebhookPayload,
  type CompactRemoteWebhookEventInput,
} from "./compactRemoteWebhookPayload.js";
import { fetchValidated, UrlRejectedError } from "../config/integrationSecurity.js";
import { enqueueNotificationWithIntents } from "./notificationIntentCommand.js";
import { sseBroadcaster } from "../sse/broadcaster.js";
import { logger } from "../lib/logger.js";

/**
 * v0.19 Phase E — Compact remote webhook dispatcher.
 *
 * For every habitat event that the host wants to relay to remote pods,
 * this dispatcher:
 * 1. Looks up every enabled remote endpoint in the habitat
 * 2. Filters to those that subscribe to the event type
 * 3. For each, builds a compact payload (per the Phase E spec)
 * 4. Computes the HMAC-SHA256 signature using the endpoint's stored secret
 * 5. Sends the POST
 * 6. Records the delivery in `remote_webhook_deliveries`
 *
 * The plaintext signing secret is not stored — only its hash. The
 * dispatcher uses the secret to sign and the remote pod uses the same
 * secret to verify. Since we never store the plaintext, the signature
 * can be computed only at create/rotate time. For Phase E we re-fetch
 * the plaintext on each dispatch via the credentials secrets cache.
 *
 * For simplicity in v0.19, endpoints store the plaintext secret in
 * memory after creation. Phase E.1 (next iteration) can swap to
 * AES-encrypted at rest.
 */

/**
 * Request shape for {@link dispatchCompactRemoteEvent}, carrying the habitat, event type, and {@link CompactRemoteWebhookEventInput} payload.
 */
export interface RemoteEventDispatchInput {
  habitatId: string;
  eventType: string;
  apiBase: string;
  payload: CompactRemoteWebhookEventInput;
}

/**
 * Counts of successful, failed, and skipped deliveries produced by {@link dispatchCompactRemoteEvent}.
 */
export interface RemoteEventDispatchResult {
  dispatched: number;
  failed: number;
  skipped: number;
}

const ENDPOINT_PLAINTEXT_CACHE = new Map<string, string>();

/**
 * Caches the plaintext signing secret for a remote webhook endpoint after creation or rotation.
 */
export function registerEndpointPlaintextSecret(endpointId: string, secret: string): void {
  ENDPOINT_PLAINTEXT_CACHE.set(endpointId, secret);
}

/**
 * Removes the cached plaintext signing secret for a remote webhook endpoint.
 */
export function forgetEndpointPlaintextSecret(endpointId: string): void {
  ENDPOINT_PLAINTEXT_CACHE.delete(endpointId);
}

/**
 * Dispatches a compact remote webhook event to enabled endpoints that subscribe to it, signing each payload and recording delivery outcomes.
 */
export async function dispatchCompactRemoteEvent(
  input: RemoteEventDispatchInput,
): Promise<RemoteEventDispatchResult> {
  const result: RemoteEventDispatchResult = {
    dispatched: 0,
    failed: 0,
    skipped: 0,
  };

  const endpoints = endpointRepo.getEnabledWebhookEndpoints(input.habitatId);

  for (const endpoint of endpoints) {
    // Filter: empty events array means "all events"
    if (endpoint.events.length > 0 && !endpoint.events.includes(input.eventType)) {
      result.skipped += 1;
      continue;
    }

    let secret: string | null | undefined = ENDPOINT_PLAINTEXT_CACHE.get(endpoint.id);
    if (!secret && endpoint.encryptedSecret) {
      secret = decryptSecret(endpoint.encryptedSecret);
      if (secret) {
        ENDPOINT_PLAINTEXT_CACHE.set(endpoint.id, secret);
      }
    }
    if (!secret) {
      // No secret registered (e.g., endpoint was re-enabled after disable
      // without re-registering, or the stored secret cannot be decrypted
      // after an empty-cache restart). Skip with a delivery record so the
      // host can see the gap, and report it like other delivery failures:
      // the fixed reason carries no secret material, and reporting faults
      // are contained by reportDeliveryFailure so settlement stands.
      const failureReason = "no secret registered";
      const delivery = deliveryRepo.createRemoteWebhookDelivery({
        endpointId: endpoint.id,
        habitatId: input.habitatId,
        eventType: input.eventType,
        payload: JSON.stringify({ error: "no secret registered for endpoint" }),
        signature: "",
      });
      const settled = settleDelivery(input.habitatId, endpoint.id, delivery.id, "failed", null, failureReason);
      result.failed += 1;
      reportDeliveryFailure(
        input.habitatId,
        endpoint.id,
        settled ? failureReason : `${failureReason} (delivery record could not be updated)`,
      );
      continue;
    }

    const payload = buildCompactRemoteWebhookPayload(input.payload);
    const signature = signCompactRemoteWebhookPayload(payload, secret);

    const delivery = deliveryRepo.createRemoteWebhookDelivery({
      endpointId: endpoint.id,
      habitatId: input.habitatId,
      eventType: input.eventType,
      payload: JSON.stringify(payload),
      signature,
    });

    let failureReason: string | undefined;
    // The reason published to Habitat subscribers. Unlike `failureReason`
    // (the at-rest ledger record, kept verbatim for forensics), it is drawn
    // only from a closed vocabulary: never a URL, a host, or raw error text.
    let reportReason: string | undefined;
    let transportFailed = false;
    let responseOk = false;
    let responseStatus: number | null = null;
    let responseBody = "";
    try {
      const res = await fetchValidated(endpoint.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Orcy-Remote-Webhook-Signature": signature,
          "X-Orcy-Remote-Webhook-Delivery": delivery.id,
          "X-Orcy-Remote-Webhook-Event": input.eventType,
        },
        body: JSON.stringify(payload),
      });
      responseBody = await readBoundedResponseText(res).catch(() => "");
      responseOk = res.ok;
      responseStatus = res.status;
    } catch (err) {
      transportFailed = true;
      reportReason = classifyWebhookFailureToken(err);
      if (err instanceof Error) {
        failureReason = err.message;
      } else if (typeof err === "object" && err !== null && "message" in err && typeof err.message === "string") {
        failureReason = err.message;
      } else {
        failureReason = String(err);
      }
    }

    // Settlement follows what happened on the wire and never throws: a
    // failed write leaves the row as created and is logged by the helper,
    // so the failure report below and later endpoints still run.
    let settled = true;
    if (transportFailed) {
      settled = settleDelivery(input.habitatId, endpoint.id, delivery.id, "failed", null, failureReason ?? "Unknown error");
      result.failed += 1;
    } else if (responseOk) {
      settleDelivery(input.habitatId, endpoint.id, delivery.id, "success", responseStatus, responseBody.slice(0, 2000));
      result.dispatched += 1;
    } else {
      failureReason = `HTTP ${responseStatus}`;
      reportReason = failureReason;
      settled = settleDelivery(input.habitatId, endpoint.id, delivery.id, "failed", responseStatus, responseBody.slice(0, 2000));
      result.failed += 1;
    }

    if (reportReason !== undefined) {
      reportDeliveryFailure(
        input.habitatId,
        endpoint.id,
        settled ? reportReason : `${reportReason} (delivery record could not be updated)`,
      );
    }
  }

  return result;
}

/**
 * Writes one delivery status once. On failure it logs the habitat, endpoint,
 * delivery, intended status and error (never secret material) and returns
 * false; nothing retries the write or substitutes another status.
 */
function settleDelivery(
  habitatId: string,
  endpointId: string,
  deliveryId: string,
  status: "success" | "failed",
  statusCode: number | null,
  responseBody: string | null,
): boolean {
  try {
    deliveryRepo.updateRemoteWebhookDeliveryStatus(deliveryId, status, statusCode, responseBody, 1);
    return true;
  } catch (err) {
    logger.warn(
      { err, habitatId, endpointId, deliveryId, status },
      "Remote webhook delivery settlement failed",
    );
    return false;
  }
}

const TIMEOUT_CODES = new Set(["ETIMEDOUT", "ESOCKETTIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME"]);
const TLS_CODES = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "CERT_UNTRUSTED", "CERT_SIGNATURE_FAILURE",
  "ERR_CERT_AUTHORITY_INVALID",
]);

/**
 * Maps a delivery failure to the closed vocabulary published to Habitat
 * subscribers: `url_rejected`, `timeout`, `dns_error`, `connection_refused`,
 * `connection_reset`, `tls_error`, or `transport_error` for anything else.
 *
 * Reads only the error's cause CODE and name — never its message, which can
 * repeat the endpoint's full URL, credentials included. Anything unrecognized
 * collapses to `transport_error`, so no unclassified text can be published.
 *
 * Both the wrapped cause and the error itself are tested: a generic value at
 * one level must not mask a recognized one at the other.
 */
function classifyWebhookFailureToken(err: unknown): string {
  if (err instanceof UrlRejectedError) return "url_rejected";
  const record = err !== null && typeof err === "object" ? (err as Record<string, unknown>) : null;
  const cause = record && record.cause !== null && typeof record.cause === "object"
    ? (record.cause as Record<string, unknown>)
    : null;
  const strings = (...values: unknown[]): string[] => values.filter((value): value is string => typeof value === "string");
  const codes = strings(cause?.code, record?.code);
  const names = strings(cause?.name, record?.name);
  if (codes.some((code) => TIMEOUT_CODES.has(code)) || names.includes("TimeoutError")) return "timeout";
  if (codes.some((code) => DNS_CODES.has(code))) return "dns_error";
  if (codes.includes("ECONNREFUSED")) return "connection_refused";
  if (codes.includes("ECONNRESET")) return "connection_reset";
  if (codes.some((code) => code.startsWith("ERR_TLS_") || code.startsWith("ERR_SSL_") || TLS_CODES.has(code))) return "tls_error";
  return "transport_error";
}

function reportDeliveryFailure(
  habitatId: string,
  endpointId: string,
  error: string,
): void {
  // Delivery settlement is authoritative; visibility channels are independent
  // best-effort effects and must never trigger a second delivery outcome.
  // Neither carrier carries the endpoint URL or raw error text: `endpointId`
  // identifies the endpoint, and an authorized admin resolves it to its URL
  // through the endpoint administration route.
  try {
    sseBroadcaster.publish(habitatId, {
      type: "webhook.delivery_failed",
      data: {
        habitatId,
        endpointId,
        error,
      },
    });
  } catch (err) {
    logger.warn(
      { err, habitatId, endpointId },
      "Remote webhook failure SSE reporting failed",
    );
  }

  try {
    enqueueNotificationWithIntents({
      habitatId,
      eventType: "webhook.delivery_failed",
      sourceType: "system",
      severity: "warning",
      sourceId: endpointId,
      targetType: "habitat",
      targetId: habitatId,
      payload: { endpointId, error },
      createdByType: "system",   // explicit now: the legacy wrapper defaulted this
      intents: [
        { kind: "habitat_operators" },                              // was ALL global admins (adopted delta)
        { kind: "remote_visible", targetType: "habitat", targetId: habitatId },  // current pool preserved exactly
      ],
    });
  } catch (err) {
    logger.warn(
      { err, habitatId, endpointId },
      "Remote webhook failure notification reporting failed",
    );
  }
}

/**
 * Builds a {@link RemoteEventDispatchInput} from a remote participant action, including the follow-up API path.
 */
export function buildDispatchInputFromRemoteAction(opts: {
  habitatId: string;
  eventType: string;
  apiBase: string;
  participantId: string;
  podId: string;
  standing: "remote_observer" | "remote_contributor" | "remote_reviewer" | "trusted_remote_pod";
  actionKind: "advisory" | "execution" | "administrative";
  grantId?: string;
  title: string;
  body?: string;
  missionId?: string;
  taskId?: string;
  pulseId?: string;
  occurredAt?: string;
  metadata?: Record<string, unknown>;
}): {
  input: RemoteEventDispatchInput;
  followUpPath: string;
} {
  const participant = participantRepo.getRemoteParticipantById(opts.participantId);
  const pod = podRepo.getRemotePodById(opts.podId);

  const followUpPath = opts.taskId
    ? `/api/shared/tasks/${opts.taskId}`
    : opts.missionId
      ? `/api/shared/missions/${opts.missionId}`
      : "/api/shared/me";

  const payload: CompactRemoteWebhookEventInput = {
    eventType: opts.eventType,
    occurredAt: opts.occurredAt ?? new Date().toISOString(),
    habitatId: opts.habitatId,
    missionId: opts.missionId,
    taskId: opts.taskId,
    pulseId: opts.pulseId,
    actor: {
      type: (participant?.participantType === "remote_human" ? "remote_human" : "remote_orcy") as
        | "remote_human"
        | "remote_orcy",
      id: opts.participantId,
      displayName: participant?.displayName ?? "Remote participant",
      podId: opts.podId,
      podName: pod?.name ?? "Remote Pod",
    },
    standing: opts.standing,
    actionKind: opts.actionKind,
    grantId: opts.grantId,
    title: opts.title,
    body: opts.body,
    apiBase: opts.apiBase,
    followUpPath,
    followUpDescription: opts.taskId
      ? "Fetch the task for full details"
      : opts.missionId
        ? "Fetch the mission for full details"
        : "Fetch the participant for full details",
    metadata: opts.metadata,
  };

  return {
    input: {
      habitatId: opts.habitatId,
      eventType: opts.eventType,
      apiBase: opts.apiBase,
      payload,
    },
    followUpPath,
  };
}
