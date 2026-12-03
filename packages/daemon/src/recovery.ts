import type { ActiveDaemonSession, DaemonApiClient } from "./api-client.js";
import type { RegisteredAgent } from "./types.js";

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
  return reconcileSessions(apiClient, agents, sessions);
}

/** Reconciles sessions and returns the registered quota from the same startup read. */
export async function recoverStartupSessions(apiClient: DaemonApiClient, agents: RegisteredAgent[]) {
  const snapshot = await apiClient.getSessionSnapshot().catch(() => undefined);
  return {
    registeredLimit: snapshot?.registeredLimit,
    recoveryResults: await reconcileSessions(apiClient, agents, snapshot?.sessions ?? []),
  };
}

async function reconcileSessions(
  apiClient: DaemonApiClient,
  agents: RegisteredAgent[],
  activeSessions: ActiveDaemonSession[],
): Promise<RecoveredSession[]> {
  const results: RecoveredSession[] = [];

  const agentMap = new Map(agents.map((a) => [a.id, a]));

  for (const session of activeSessions) {
    const agent = agentMap.get(session.agentId);

    if (!agent) {
      results.push({
        sessionId: session.id,
        action: "released",
        reason: "Agent no longer managed by this daemon",
      });
      try {
        await apiClient.updateSession(session.id, {
          status: "released",
          lastProgress: "Recovered: agent no longer available",
        });
      } catch {}
      continue;
    }

    if (session.workdir === "pending") {
      results.push({
        sessionId: session.id,
        action: "released",
        reason: "Session was in pending workdir state at crash",
      });
      try {
        await apiClient.updateSession(session.id, {
          status: "released",
          lastProgress: "Recovered: session never fully started",
        });
      } catch {}
      continue;
    }

    results.push({
      sessionId: session.id,
      action: "failed",
      reason: "Daemon restarted while session was active",
    });
    try {
      await apiClient.updateSession(session.id, {
        status: "failed",
        lastProgress: "Recovered: daemon restarted mid-session",
      });
    } catch {}
  }

  return results;
}
