import type { AgentType } from "./agent.js";

export type { AgentType, AgentStatus } from "./agent.js";
export { AGENT_TYPES } from "./agent.js";

/** Alias of {@link AgentType} used in the daemon seam for the CLI binary backing an agent. */
export type CliType = AgentType;

/** Result of probing the host for an installed CLI. Produced by {@link ICliDetector}. */
export interface DetectedCli {
  type: CliType;
  version: string | null;
  path: string;
}

/** Exhaustive readonly list of session lifecycle states. */
export const SESSION_STATUSES = [
  "starting",
  "running",
  "completed",
  "failed",
  "released",
  "lost",
] as const;

/** Canonical state of an {@link ActiveSession} in the daemon seam. */
export type SessionStatus = (typeof SESSION_STATUSES)[number];

/** Payload returned by {@link IClaimStrategy.claimNext} on a successful claim. Drives {@link ISessionManager.startSession}. */
export interface ClaimResult {
  daemonSessionId?: string;
  task: {
    id: string;
    title: string;
    description: string | null;
    missionId: string;
    habitatId: string;
    priority: string;
    requiredDomain: string | null;
    requiredCapabilities: string[] | null;
    /**
     * Claim-pinned execution epoch token (epoch-mutation guard): captured at
     * THIS claim's commit (the stored claim/session — never a task re-GET)
     * and threaded into the adapter prompt so the spawned CLI presents it on
     * start/submit/fail/release. Always minted post-T1; null only for
     * pre-migration legacy claims.
     */
    executionToken: string | null;
  };
  worktreeSettings: {
    repoPath: string;
    branchPrefix: string;
    autoCleanup: boolean;
  } | null;
}

/** Identity record for an agent registered with a daemon. The `type` field is intentionally `string` to support heterogeneous agent lists. */
export interface RegisteredAgent {
  id: string;
  name: string;
  type: string;
  apiKey: string;
  binPath?: string;
}

/** High-level disposition of a completed session's worktree cleanup step. */
export type WorktreeCleanupOutcome = "removed" | "preserved" | "failed";

/** Detailed reason explaining {@link WorktreeCleanupStatus.outcome}. */
export type WorktreeCleanupReason =
  | "cleaned"
  | "auto_cleanup_disabled"
  | "uncommitted_changes"
  | "unverified_ownership"
  | "remove_failed";

/** Operator-visible outcome of automatic worktree cleanup after session completion. */
export interface WorktreeCleanupStatus {
  outcome: WorktreeCleanupOutcome;
  reason: WorktreeCleanupReason;
  message: string;
}

/** Live snapshot of a session owned by {@link ISessionManager}. Iterated by the poll loop and reported via heartbeats. */
export interface ActiveSession {
  id: string;
  daemonSessionId?: string;
  taskId: string;
  taskTitle: string;
  agentId: string;
  agentApiKey: string;
  agentType: CliType;
  agentBinPath: string;
  habitatId: string;
  workdir: string;
  status: SessionStatus;
  pid: number | null;
  startedAt: number;
  lastProgressAt: number;
  lastProgress: string | null;
  worktreeCleanup?: WorktreeCleanupStatus;
}

/**
 * Resolves once a session update is stored. A standalone client also accepts an
 * abort `signal` and reports the status the API's session row holds afterwards,
 * so a repeated terminal write can tell that an earlier terminal result was kept.
 */
export interface SessionUpdateReceipt {
  status: string;
}

/** Strategy interface for writing session updates back to storage. Implemented by `InProcessSessionUpdater`; injected into {@link ISessionManager}. */
export interface ISessionUpdater {
  updateSession(
    sessionId: string,
    updates: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<SessionUpdateReceipt | void>;
}

/** Core seam interface for owning and supervising sessions. Implemented by `SessionManager` in the daemon package; constructed via `createSessionManager`. */
export interface ISessionManager {
  readonly activeCount: number;
  readonly activeSessions: ReadonlyArray<ActiveSession>;
  getSession(id: string): ActiveSession | undefined;
  startSession(
    claim: ClaimResult,
    agentId: string,
    agentApiKey: string,
    agentType: CliType,
    agentBinPath: string,
    daemonSessionId?: string,
  ): Promise<ActiveSession>;
  terminateSession(sessionId: string): Promise<boolean>;
  releaseSession(sessionId: string): Promise<void>;
  shutdownAll(): Promise<void>;
  startTimeoutCheck(): void;
  stopTimeoutCheck(): void;
}

/** Strategy interface for probing the host for installed CLIs. Constructed via `createCliDetector` in the daemon factory. */
export interface ICliDetector {
  detectClis(): DetectedCli[];
}

/** Strategy interface for claiming the next task for an agent. Implemented by `InProcessClaimStrategy` (API) and `HttpClaimStrategy` (standalone daemon). */
export interface IClaimStrategy {
  claimNext(agentId: string, habitatId: string, daemonId: string): Promise<ClaimResult | null>;
}

/** Strategy interface for reporting agent statuses and session progress. Implemented by `HttpHeartbeatStrategy` over the daemon HTTP API. */
export interface IHeartbeatStrategy {
  sendHeartbeat(
    daemonId: string,
    agents: ReadonlyArray<RegisteredAgent>,
    activeSessions: ReadonlyArray<ActiveSession>,
  ): Promise<void>;
}

/** Control surface for the daemon polling loop. Drives {@link runPollTick} on each tick. */
export interface IPollLoop {
  start(): void;
  stop(): void;
  readonly isRunning: boolean;
}

/** Session states that end a session. Once the API accepts one, the session row keeps it. */
export type TerminalSessionStatus = Exclude<SessionStatus, "starting" | "running">;

/**
 * A terminal outcome the standalone daemon recorded before delivering it and the API has not acknowledged yet.
 * Carries no credential and no execution token: a replay is fenced by the session row's own epoch.
 */
export interface TerminalIntent {
  /** Session row the outcome is written to. */
  sessionId: string;
  taskId: string;
  status: TerminalSessionStatus;
  /** Last progress the session reported, redacted and capped to the API's limit. Absent when the session reported none: the API refuses `null`, and leaving it out keeps what the session row already has. */
  lastProgress?: string;
  /** ISO time the session reached its terminal state. Retries stop a day after it. */
  recordedAt: string;
}
