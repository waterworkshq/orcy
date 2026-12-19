import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { ChildProcess } from "node:child_process";
import type {
  ActiveSession,
  SessionStatus,
  ClaimResult,
  CliType,
  ISessionManager,
  ISessionUpdater,
  WorktreeCleanupStatus,
} from "../types.js";
import { spawnCli, terminateProcess } from "./spawner.js";
import { getAdapter } from "./adapters.js";
import { validateWorktreeConfig, createWorkdir, cleanupOwnedWorkdir } from "../workdir.js";
import { WorkdirError } from "../workdir.js";
import type { SessionUpdateReceipt, TerminalIntentOptions } from "../types.js";
import { API_LAST_PROGRESS_LIMIT, TerminalIntentLog, sanitizeProgress, terminalIntentUpdates } from "../terminal-intent.js";
import { redact } from "../redact.js";

const MAX_LAST_PROGRESS_CHARS = API_LAST_PROGRESS_LIMIT;
/** How long a stop waits for an exited session's outcome — the bound the standalone stop and the embedded drain already work to. */
const EXIT_HANDLING_SHUTDOWN_BOUND_MS = 5000;

interface SessionWorkspace {
  worktreePath: string;
  repoPath: string;
  branch: string;
  autoCleanup: boolean;
  habitatId: string;
  taskId: string;
}

function formatCompletionProgress(existing: string | null, cleanupMessage: string): string {
  const safeCleanup = redact(cleanupMessage).slice(0, MAX_LAST_PROGRESS_CHARS);
  if (!existing) return safeCleanup;
  const safeExisting = redact(existing);
  const separator = "\n";
  const budget = MAX_LAST_PROGRESS_CHARS - safeCleanup.length - separator.length;
  if (budget <= 0) return safeCleanup;
  const clippedExisting =
    safeExisting.length > budget
      ? budget > 3
        ? `${safeExisting.slice(0, budget - 3)}...`
        : safeExisting.slice(0, budget)
      : safeExisting;
  return clippedExisting ? `${clippedExisting}${separator}${safeCleanup}` : safeCleanup;
}

interface ManagerDeps {
  sessionUpdater: ISessionUpdater;
  apiUrl: string;
  dataDir: string;
  sessionTimeoutSeconds: number;
  onSessionComplete?: (session: ActiveSession) => void;
  /**
   * Standalone daemon only: retains a terminal outcome the API has not
   * acknowledged and retries it. Absent for the embedded engine, whose terminal
   * writes stay best-effort.
   */
  terminalIntents?: TerminalIntentOptions;
}

/** {@link ISessionManager} implementation that owns the live session map, spawns CLIs via {@link spawnCli}, and reconciles state through {@link ISessionUpdater}. */
export class SessionManager implements ISessionManager {
  // Live sessions only: every terminal path (exit, failure, release, timeout,
  // start failure) evicts its entry once reconciliation and the completion
  // callback no longer need map lookup — server-side records are the
  // durable history.
  private sessions: Map<string, ActiveSession> = new Map();
  private children: Map<string, ChildProcess> = new Map();
  private workspaces: Map<string, SessionWorkspace> = new Map();
  private sessionUpdater: ISessionUpdater;
  private apiUrl: string;
  private dataDir: string;
  private sessionTimeoutSeconds: number;
  private onSessionComplete?: (session: ActiveSession) => void;
  private timeoutTimer: ReturnType<typeof setInterval> | null = null;
  private terminalIntents: TerminalIntentLog | null;
  /** Claim epoch of each live session, kept only to keep it out of a retained outcome. */
  private executionTokens = new WeakMap<ActiveSession, string>();
  private terminalRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private terminalRetriesStopped = false;
  private terminalFlushInFlight = false;
  /** Exit handlings still running, so a stop can wait (bounded) for their outcomes. */
  private pendingExitHandlings = new Set<Promise<void>>();

  constructor(deps: ManagerDeps) {
    this.sessionUpdater = deps.sessionUpdater;
    this.apiUrl = deps.apiUrl;
    this.dataDir = deps.dataDir;
    this.sessionTimeoutSeconds = deps.sessionTimeoutSeconds;
    this.onSessionComplete = deps.onSessionComplete;
    this.terminalIntents = deps.terminalIntents ? new TerminalIntentLog(deps.dataDir, deps.terminalIntents) : null;
  }

  get activeCount(): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.status === "starting" || s.status === "running") count++;
    }
    return count;
  }

  get activeSessions(): ActiveSession[] {
    return [...this.sessions.values()].filter(
      (s) => s.status === "starting" || s.status === "running",
    );
  }

  getSession(id: string): ActiveSession | undefined {
    return this.sessions.get(id);
  }

  startTimeoutCheck(): void {
    if (this.timeoutTimer) return;
    this.timeoutTimer = setInterval(() => this.checkTimeouts(), this.sessionTimeoutSeconds * 1000);
  }

  stopTimeoutCheck(): void {
    if (this.timeoutTimer) {
      clearInterval(this.timeoutTimer);
      this.timeoutTimer = null;
    }
  }

  async startSession(
    claim: ClaimResult,
    agentId: string,
    agentApiKey: string,
    agentType: CliType,
    agentBinPath: string,
    daemonSessionId?: string,
  ): Promise<ActiveSession> {
    const validationError = validateWorktreeConfig(claim);
    if (validationError) {
      const message = `Cannot start session: ${validationError}`;
      if (daemonSessionId) {
        await this.settleStartFailure(daemonSessionId, claim, message);
      }
      throw new WorkdirError(message);
    }

    let workdirResult;
    try {
      workdirResult = createWorkdir(claim, this.dataDir);
    } catch (err) {
      const message = `Workdir creation failed: ${err instanceof Error ? err.message : String(err)}`;
      if (daemonSessionId) {
        await this.settleStartFailure(daemonSessionId, claim, message);
      }
      throw new WorkdirError(message);
    }

    const sessionId = daemonSessionId ?? randomUUID();
    const now = Date.now();

    const session: ActiveSession = {
      id: sessionId,
      daemonSessionId,
      taskId: claim.task.id,
      taskTitle: claim.task.title,
      agentId,
      agentApiKey,
      agentType,
      agentBinPath,
      habitatId: claim.task.habitatId,
      workdir: workdirResult.path,
      status: "starting",
      pid: null,
      startedAt: now,
      lastProgressAt: now,
      lastProgress: null,
    };

    this.executionTokens.set(session, claim.task.executionToken ?? "");
    this.sessions.set(sessionId, session);
    if (claim.worktreeSettings) {
      this.workspaces.set(sessionId, {
        worktreePath: workdirResult.worktreePath,
        repoPath: resolve(claim.worktreeSettings.repoPath),
        branch: workdirResult.branch,
        autoCleanup: claim.worktreeSettings.autoCleanup === true,
        habitatId: claim.task.habitatId,
        taskId: claim.task.id,
      });
    }

    let launched = false;
    try {
      const spawned = spawnCli(
        agentType,
        claim.task.id,
        claim.task.title,
        workdirResult.path,
        agentId,
        agentApiKey,
        this.apiUrl,
        agentBinPath,
        claim.task.executionToken ?? "",
        {
          onStdout: (data) => this.handleOutput(sessionId, data),
          onStderr: (data) => this.handleOutput(sessionId, data),
          onExit: (code, signal) => {
            const handling = this.handleExit(sessionId, code, signal);
            this.pendingExitHandlings.add(handling);
            void handling.then(
              () => this.pendingExitHandlings.delete(handling),
              () => this.pendingExitHandlings.delete(handling),
            );
            return handling;
          },
          onError: (error) => this.handleProcessError(sessionId, error),
        },
      );

      session.pid = spawned.pid;
      session.status = "running";
      this.children.set(sessionId, spawned.child);

      if (daemonSessionId) {
        launched = true;
        await this.sessionUpdater.updateSession(daemonSessionId, {
          status: "running",
          pid: spawned.pid,
          workdir: workdirResult.path,
        });
      }
    } catch (err) {
      session.status = "failed";
      const child = this.children.get(sessionId);
      if (child) {
        terminateProcess(child);
        this.children.delete(sessionId);
      }
      if (daemonSessionId) {
        const message = err instanceof Error ? err.message : String(err);
        await this.settleStartFailure(
          daemonSessionId,
          claim,
          launched ? `Session start failed after launch: ${message}` : message,
        );
      }
      this.sessions.delete(sessionId);
      this.workspaces.delete(sessionId);
      throw err;
    }

    return session;
  }

  async terminateSession(sessionId: string): Promise<boolean> {
    const child = this.children.get(sessionId);
    if (!child) return false;

    return terminateProcess(child);
  }

  /**
   * Stops a session and releases it. A `release` the API does not acknowledge
   * must reject: the outcome then stays recorded and replays at the next start.
   */
  async releaseSession(
    sessionId: string,
    release = (id: string): Promise<SessionUpdateReceipt | void> =>
      this.sessionUpdater.updateSession(id, { status: "released" }),
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    this.terminateSession(sessionId);
    session.status = "released";
    this.children.delete(sessionId);

    try {
      await this.settleTerminal(session, "released", undefined, release);
    } catch {}
    this.sessions.delete(sessionId);
    this.workspaces.delete(sessionId);
  }

  async shutdownAll(release?: (sessionId: string) => Promise<void>): Promise<void> {
    // The exit-handling bound counts from here, so the whole stop fits the
    // five seconds its callers already race against.
    const shutdownDeadline = performance.now() + EXIT_HANDLING_SHUTDOWN_BOUND_MS;
    this.stopTimeoutCheck();
    // Retries end with this process; anything still owed is replayed at the next start.
    this.terminalRetriesStopped = true;
    if (this.terminalRetryTimer) clearTimeout(this.terminalRetryTimer);
    this.terminalRetryTimer = null;

    const activeIds = [...this.sessions.keys()].filter((id) => {
      const s = this.sessions.get(id)!;
      return s.status === "starting" || s.status === "running";
    });

    // P2 (daemon-worker contract): release for ALL adapters — the
    // supportsResume split was dead code (all five adapters return false).
    // The release carries the EXISTING recovery effects durably through the
    // terminal `released` write's convergence seam (server-side drive:
    // on_fail gates, FailureContext, spawn) with NO retry-budget burn, and
    // restart recovery is unaffected (it reads active rows only).
    if (release) {
      // Standalone stop shares one HTTP deadline. Signal all owned children
      // before waiting for any of their release requests.
      await Promise.all(activeIds.map((id) => this.releaseSession(id, release)));
    } else {
      for (const id of activeIds) {
        await this.releaseSession(id);
      }
    }
    await this.waitForPendingExitHandlings(shutdownDeadline);
  }

  private async waitForPendingExitHandlings(deadline: number): Promise<void> {
    if (this.pendingExitHandlings.size === 0) return;
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolveBound) => {
      timer = setTimeout(resolveBound, remainingMs);
      timer.unref();
    });
    try {
      await Promise.race([
        Promise.allSettled(this.pendingExitHandlings).then(() => undefined),
        bound,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async failSession(sessionId: string, reason: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    this.terminateSession(sessionId);
    session.status = "failed";
    this.children.delete(sessionId);

    try {
      await this.settleTerminal(session, "failed", reason);
    } catch {}
    this.sessions.delete(sessionId);
    this.workspaces.delete(sessionId);
  }

  private checkTimeouts(): void {
    const now = Date.now();
    const timeoutMs = this.sessionTimeoutSeconds * 1000;

    for (const [sessionId, session] of this.sessions) {
      if (session.status !== "running" && session.status !== "starting") continue;
      if (now - session.lastProgressAt < timeoutMs) continue;

      const child = this.children.get(sessionId);
      if (child) {
        terminateProcess(child);
      }
      session.status = "failed";
      this.children.delete(sessionId);

      this.settleTerminal(
        session,
        "failed",
        `Session timed out after ${this.sessionTimeoutSeconds}s of inactivity`,
      ).then(
        () => {},
        () => {},
      );

      try {
        this.onSessionComplete?.(session);
      } finally {
        this.sessions.delete(sessionId);
        this.workspaces.delete(sessionId);
      }
    }
  }

  private handleOutput(sessionId: string, data: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    const adapter = getAdapter(session.agentType);
    const parsed = adapter.parseOutput(data);
    if (parsed) {
      session.lastProgress = sanitizeProgress(parsed, this.executionTokens.get(session));
      session.lastProgressAt = Date.now();
    }
  }

  private async handleExit(
    sessionId: string,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    this.children.delete(sessionId);
    if (session.status !== "starting" && session.status !== "running") return;

    let newStatus: SessionStatus;
    if (code === 0) {
      newStatus = "completed";
    } else if (signal) {
      newStatus = "lost";
    } else {
      newStatus = "failed";
    }

    session.status = newStatus;

    const workspace = this.workspaces.get(sessionId);
    this.workspaces.delete(sessionId);

    if (newStatus === "completed") {
      const cleanup = await this.cleanupCompletedSessionWorkspace(session, workspace);
      session.worktreeCleanup = cleanup;
      session.lastProgress = formatCompletionProgress(session.lastProgress, cleanup.message);
    }

    try {
      await this.settleTerminal(session, newStatus, session.lastProgress);
    } catch {}

    try {
      this.onSessionComplete?.(session);
    } finally {
      this.sessions.delete(sessionId);
    }
  }

  private async cleanupCompletedSessionWorkspace(
    session: ActiveSession,
    workspace: SessionWorkspace | undefined,
  ): Promise<WorktreeCleanupStatus> {
    if (!workspace || session.workdir !== workspace.worktreePath) {
      return {
        outcome: "preserved",
        reason: "unverified_ownership",
        message: `Worktree preserved (ownership could not be verified): ${session.workdir}`,
      };
    }
    if (!workspace.autoCleanup) {
      return {
        outcome: "preserved",
        reason: "auto_cleanup_disabled",
        message: `Worktree preserved (auto-cleanup disabled): ${workspace.worktreePath}`,
      };
    }
    try {
      return await cleanupOwnedWorkdir({
        worktreePath: workspace.worktreePath,
        repoPath: workspace.repoPath,
        branch: workspace.branch,
        habitatId: workspace.habitatId,
        taskId: workspace.taskId,
        dataDir: this.dataDir,
      });
    } catch (err) {
      const detail = redact(err instanceof Error ? err.message : String(err));
      return {
        outcome: "failed",
        reason: "remove_failed",
        message: `Worktree cleanup failed for ${workspace.worktreePath}: ${detail}`,
      };
    }
  }

  private async handleProcessError(sessionId: string, error: Error): Promise<void> {
    await this.failSession(sessionId, error.message);
  }

  // A rejected start-failure write stays recorded for retry and must not mask
  // the WorkdirError or spawn failure nor skip session cleanup.
  private async settleStartFailure(
    daemonSessionId: string,
    claim: ClaimResult,
    message: string,
  ): Promise<void> {
    try {
      await this.settleOutcome(
        daemonSessionId,
        claim.task.id,
        claim.task.executionToken ?? "",
        "failed",
        redact(message),
      );
    } catch {}
  }

  /**
   * Writes a terminal status the daemon already knows: every exit, process
   * error, timeout, release, and start failure. With outcome retention the
   * status is recorded before this attempt, so one the API does not
   * acknowledge is retried and replayed at the next start instead of being
   * forgotten. The progress is sanitized once and the same value is recorded
   * and sent first, so the first attempt and every retry carry the same text.
   * Without retention the write is exactly what it was, as for the embedded
   * engine.
   */
  private async settleTerminal(
    session: ActiveSession,
    status: SessionStatus,
    lastProgress?: string | null,
    release?: (sessionId: string) => Promise<SessionUpdateReceipt | void>,
  ): Promise<void> {
    return this.settleOutcome(
      session.daemonSessionId ?? session.id,
      session.taskId,
      this.executionTokens.get(session),
      status,
      lastProgress,
      release,
    );
  }

  private async settleOutcome(
    sessionId: string,
    taskId: string,
    executionToken: string | undefined,
    status: SessionStatus,
    lastProgress?: string | null,
    release?: (sessionId: string) => Promise<SessionUpdateReceipt | void>,
  ): Promise<void> {
    const progress = this.terminalIntents
      ? this.terminalIntents.retain(sessionId, taskId, status, lastProgress, executionToken)
      : lastProgress;
    let receipt: SessionUpdateReceipt | void;
    try {
      receipt = await (release
        ? release(sessionId)
        : this.sessionUpdater.updateSession(
            sessionId,
            progress === undefined ? { status } : { status, lastProgress: progress },
          ));
    } catch (error) {
      if (this.terminalIntents?.unacknowledged(sessionId)) this.scheduleTerminalRetry();
      throw error;
    }
    this.terminalIntents?.delivered(sessionId, receipt);
  }

  private scheduleTerminalRetry(): void {
    if (this.terminalRetryTimer || this.terminalRetriesStopped) return;
    this.terminalRetryTimer = setTimeout(() => {
      this.terminalRetryTimer = null;
      void this.retryTerminalIntents();
    }, this.terminalIntents?.retryIntervalMs);
    // A pending retry must never keep the daemon process alive.
    this.terminalRetryTimer.unref();
  }

  private async retryTerminalIntents(): Promise<void> {
    if (this.terminalFlushInFlight) return;
    this.terminalFlushInFlight = true;
    try {
      await this.replayTerminalIntents();
    } finally {
      this.terminalFlushInFlight = false;
    }
    if (this.terminalIntents?.pending.length) this.scheduleTerminalRetry();
  }

  /**
   * Delivers the terminal outcomes this daemon still owes the API: each retry
   * while it runs, and the replay that precedes startup recovery. Returns the
   * sessions the API has not acknowledged; they stay recorded for the next pass
   * or the next start.
   */
  async replayTerminalIntents(): Promise<string[]> {
    if (!this.terminalIntents) return [];
    return this.terminalIntents.flush((intent, signal) =>
      this.sessionUpdater.updateSession(intent.sessionId, terminalIntentUpdates(intent), signal),
    );
  }
}
