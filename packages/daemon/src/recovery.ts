import { DaemonRedirectError, type ActiveDaemonSession, type DaemonApiClient } from "./api-client.js";
import type { RegisteredAgent } from "./types.js";

// Serial writes get individual request deadlines, with a ceiling on the full
// recovery pass. The detached launcher can report pending after 15 seconds.
const STARTUP_REQUEST_TIMEOUT_MS = 20_000;
const STARTUP_RECOVERY_TIMEOUT_MS = 60_000;

/** One session that {@link recoverSessions} acted on at startup, with the action taken and the reason. */
export interface RecoveredSession {
  sessionId: string;
  action: "released" | "failed";
  reason: string;
}

/** Reconciles active sessions with the daemon API on startup — releases orphaned or pending ones and fails sessions left running across a restart. */
export async function recoverSessions(
  apiClient: DaemonApiClient,
  agents: RegisteredAgent[],
): Promise<RecoveredSession[]> {
  let sessions: ActiveDaemonSession[];
  try {
    sessions = await apiClient.getActiveSessions();
  } catch {
    return [];
  }
  const { recoveryResults } = await reconcileSessions(apiClient, agents, sessions);
  return recoveryResults;
}

/**
 * Reconciles sessions and reads the registered quota from one startup snapshot.
 * Throws if the snapshot cannot be listed. Returns acknowledged session IDs
 * and any unacknowledged IDs, including updates the deadline prevented.
 * The timeout classification identifies which deadline expired.
 */
export async function recoverStartupSessions(apiClient: DaemonApiClient, agents: RegisteredAgent[]) {
  const recoveryDeadline = AbortSignal.timeout(STARTUP_RECOVERY_TIMEOUT_MS);
  const listDeadline = AbortSignal.timeout(STARTUP_REQUEST_TIMEOUT_MS);
  const snapshot = await apiClient.getSessionSnapshot(listDeadline).catch((error: unknown) => {
    if (error instanceof DaemonRedirectError) throw error;
    const detail = listDeadline.aborted ? "timed out listing prior sessions" : "could not list prior sessions";
    throw new Error(`Daemon startup recovery failed: ${detail}. Check the Orcy API and daemon credentials, then restart the daemon.`);
  });
  const { recoveryResults, unacknowledgedSessionIds, timeout } =
    await reconcileSessions(apiClient, agents, snapshot.sessions, recoveryDeadline);
  return {
    registeredLimit: snapshot.registeredLimit,
    acknowledgedSessionIds: recoveryResults.map(({ sessionId }) => sessionId),
    unacknowledgedSessionIds,
    timeout,
  };
}

async function reconcileSessions(
  apiClient: DaemonApiClient,
  agents: RegisteredAgent[],
  activeSessions: ActiveDaemonSession[],
  recoveryDeadline?: AbortSignal,
) {
  const recoveryResults: RecoveredSession[] = [];
  const unacknowledgedSessionIds: string[] = [];
  const agentIds = new Set(agents.map((agent) => agent.id));
  let timeout: "request" | "pass" | undefined;

  for (const session of activeSessions) {
    let action: RecoveredSession["action"];
    let reason: string;
    let lastProgress: string;
    if (!agentIds.has(session.agentId)) {
      action = "released";
      reason = "Agent no longer managed by this daemon";
      lastProgress = "Recovered: agent no longer available";
    } else if (session.workdir === "pending") {
      action = "released";
      reason = "Session was in pending workdir state at crash";
      lastProgress = "Recovered: session never fully started";
    } else {
      action = "failed";
      reason = "Daemon restarted while session was active";
      lastProgress = "Recovered: daemon restarted mid-session";
    }

    const requestSignal = recoveryDeadline && AbortSignal.any([
      recoveryDeadline,
      AbortSignal.timeout(STARTUP_REQUEST_TIMEOUT_MS),
    ]);
    try {
      const update = { status: action, lastProgress };
      if (requestSignal) await apiClient.updateSession(session.id, update, requestSignal);
      else await apiClient.updateSession(session.id, update);
    } catch {
      // The older recoverSessions export reports attempted actions.
      if (requestSignal) {
        unacknowledgedSessionIds.push(session.id);
        if (requestSignal.aborted) timeout = recoveryDeadline?.aborted ? "pass" : "request";
        continue;
      }
    }
    recoveryResults.push({ sessionId: session.id, action, reason });
  }

  return { recoveryResults, unacknowledgedSessionIds, timeout };
}
