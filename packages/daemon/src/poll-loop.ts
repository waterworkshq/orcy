import { once } from "node:events";
import type { DaemonConfig, RegisteredAgent } from "./types.js";
import type { ClaimResult, IClaimStrategy, IHeartbeatStrategy, ISessionManager } from "@orcy/shared/types";
import { runPollTick } from "@orcy/shared";
import { DaemonApiClient } from "./api-client.js";
import { SessionManager } from "./session/manager.js";
import { HttpClaimStrategy } from "./httpClaimStrategy.js";
import { HttpHeartbeatStrategy } from "./httpHeartbeatStrategy.js";

/** Dependencies required to construct a {@link PollLoop}. */
export interface PollLoopDeps {
  config: DaemonConfig;
  apiClient: DaemonApiClient;
  sessionManager: SessionManager;
  agents: RegisteredAgent[];
  claimStrategy?: IClaimStrategy;
  heartbeatStrategy?: IHeartbeatStrategy;
}

/** Drives the daemon's periodic claim-and-work tick loop plus agent heartbeats for a set of registered agents. */
export class PollLoop {
  private config: DaemonConfig;
  private sessionManager: ISessionManager;
  private agents: RegisteredAgent[];
  private claimStrategy: IClaimStrategy;
  private heartbeatStrategy: IHeartbeatStrategy;
  private timer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private pollGeneration = 0;
  private readonly pendingClaims = new Map<Promise<ClaimResult | null>, { responseKnown: boolean }>();
  private releaseOnStop?: (sessionId: string) => Promise<void>;

  constructor(deps: PollLoopDeps) {
    this.config = deps.config;
    this.sessionManager = deps.sessionManager;
    this.agents = deps.agents;
    this.claimStrategy = deps.claimStrategy ?? new HttpClaimStrategy(deps.apiClient);
    this.heartbeatStrategy = deps.heartbeatStrategy ?? new HttpHeartbeatStrategy(deps.apiClient);
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    this.tick();

    this.timer = setInterval(() => this.tick(), this.config.pollIntervalSeconds * 1000);

    this.heartbeatTimer = setInterval(
      () => this.sendHeartbeat(),
      this.config.heartbeatIntervalSeconds * 1000,
    );
  }

  stop(): void {
    this.running = false;
    this.pollGeneration++;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * Fence this run's claims, then give all requests already sent a chance to
   * return their session IDs. An unknown outcome must be left to server recovery.
   */
  async drainClaims(release: (sessionId: string) => Promise<void>, deadline: AbortSignal): Promise<number> {
    this.releaseOnStop = release;
    this.stop();
    const pending = [...this.pendingClaims];
    if (pending.length > 0 && !deadline.aborted) {
      await Promise.race([
        Promise.allSettled(pending.map(([claim]) => claim)),
        once(deadline, "abort"),
      ]);
    }
    return pending.filter(([, attempt]) => !attempt.responseKnown).length;
  }

  async tick(): Promise<void> {
    if (!this.running) return;
    const generation = this.pollGeneration;
    await runPollTick({
      sessionManager: this.sessionManager,
      agents: this.agents,
      habitatIds: this.config.habitatIds,
      maxConcurrent: this.config.maxConcurrent,
      claim: {
        claimNext: (agentId, habitatId, daemonId) => this.claimNext(generation, agentId, habitatId, daemonId),
      },
    });
  }

  private claimNext(generation: number, agentId: string, habitatId: string, daemonId: string): Promise<ClaimResult | null> {
    const polling = () => this.running && generation === this.pollGeneration;
    if (!polling()) return Promise.resolve(null);

    const attempt = { responseKnown: false };
    const pending = this.claimStrategy.claimNext(agentId, habitatId, daemonId).then(async (claim) => {
      // A signal callback cannot run between this check and the poll loop's
      // synchronous adapter launch. After stop, use only the returned session.
      if (polling()) return claim;
      const sessionId = claim?.daemonSessionId;
      if (claim === null || sessionId) attempt.responseKnown = true;
      if (sessionId) await this.releaseOnStop?.(sessionId);
      return null;
    }).finally(() => this.pendingClaims.delete(pending));
    this.pendingClaims.set(pending, attempt);
    return pending;
  }

  private async sendHeartbeat(): Promise<void> {
    try {
      await this.heartbeatStrategy.sendHeartbeat(
        "",
        this.agents,
        this.sessionManager.activeSessions,
      );
    } catch {}
  }
}
