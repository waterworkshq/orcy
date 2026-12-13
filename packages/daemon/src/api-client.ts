import type { DaemonConfig, RegisteredDaemon, ClaimResult, DetectedCli, SessionUpdateReceipt } from "./types.js";

export interface ActiveDaemonSession {
  id: string;
  agentId: string;
  taskId: string;
  habitatId: string;
  status: string;
  workdir: string;
  pid: number | null;
}

interface DaemonSessionSnapshot {
  sessions: ActiveDaemonSession[];
  registeredLimit?: number;
}

function isActiveDaemonSession(value: unknown): value is ActiveDaemonSession {
  if (value === null || typeof value !== "object") return false;
  const { id, agentId, taskId, habitatId, status, workdir, pid } = value as Partial<ActiveDaemonSession>;
  return typeof id === "string" && id.length > 0 &&
    typeof agentId === "string" &&
    typeof taskId === "string" &&
    typeof habitatId === "string" &&
    typeof status === "string" &&
    typeof workdir === "string" &&
    (pid === null || typeof pid === "number");
}

/** Validates a standalone daemon endpoint and preserves any reverse-proxy path prefix. */
export function normalizeDaemonApiUrl(apiUrl: unknown): string {
  const guidance = "Use a valid HTTPS daemon API URL (HTTP is allowed only for localhost, 127.0.0.1, or [::1]).";
  if (typeof apiUrl !== "string" || !/^https?:\/\/[^/]/i.test(apiUrl) || /[\s\\]/.test(apiUrl)) {
    throw new Error(guidance);
  }
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    throw new Error(guidance);
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol === "http:" && !loopback) {
    throw new Error("Remote daemon API URLs require HTTPS. Configure TLS on the API's reverse proxy and use its HTTPS URL with --api-url.");
  }
  if (url.username || url.password || url.href.includes("?") || url.href.includes("#")) {
    throw new Error(`${guidance} Omit embedded credentials, queries, and fragments.`);
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

export class DaemonRedirectError extends Error {
  constructor(readonly status: number) {
    super("The daemon API returned a redirect. Configure the final API URL and ensure the reverse proxy serves daemon routes directly.");
  }
}

/** HTTP client for the daemon's own internal control API (register, heartbeat, claim-next, session update). */
export class DaemonApiClient {
  private readonly baseUrl: string;
  private daemonToken: string | null = null;
  private registrationToken: string | null;

  constructor(config: DaemonConfig) {
    this.baseUrl = normalizeDaemonApiUrl(config.apiUrl);
    this.registrationToken = config.registrationToken;
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    // Fetch can forward Orcy's custom token headers across origins. Treat a
    // redirect as a failed request so those headers stay at the configured endpoint.
    const response = await fetch(`${this.baseUrl}/api/v1/daemon${path}`, { ...init, redirect: "manual" });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new DaemonRedirectError(response.status);
    }
    return response;
  }

  setDaemonToken(token: string): void {
    this.daemonToken = token;
  }

  async register(
    name: string,
    hostname: string,
    daemonVersion: string,
    detectedClis: DetectedCli[],
    habitatIds: string[],
  ): Promise<RegisteredDaemon> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.registrationToken) {
      headers["X-Registration-Token"] = this.registrationToken;
    }

    const res = await this.request("/register", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name,
        hostname,
        maxConcurrent: 4,
        daemonVersion,
        detectedClis: detectedClis.map((c) => ({
          type: c.type,
          version: c.version ?? undefined,
          path: c.path,
        })),
        habitatIds,
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Registration failed (${res.status}): ${body}`);
    }

    const data = (await res.json()) as RegisteredDaemon;
    this.daemonToken = data.daemonToken;
    return data;
  }

  async heartbeat(
    agentStatuses?: Array<{ agentId: string; status: string }>,
    sessionProgresses?: Array<{ sessionId: string; lastProgress?: string }>,
  ): Promise<{ nextCheckInSeconds: number }> {
    this.requireToken();
    const res = await this.request("/heartbeat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Daemon-Token": this.daemonToken!,
      },
      body: JSON.stringify({ agentStatuses, sessionProgresses }),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Heartbeat failed (${res.status}): ${body}`);
    }

    return (await res.json()) as { nextCheckInSeconds: number };
  }

  async claimNext(agentId: string, habitatId: string): Promise<ClaimResult | null> {
    this.requireToken();
    const res = await this.request("/tasks/claim-next", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Daemon-Token": this.daemonToken!,
      },
      body: JSON.stringify({ daemonId: "", agentId, habitatId }),
    });

    if (res.status === 204) return null;
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Claim-next failed (${res.status}): ${body}`);
    }

    return (await res.json()) as ClaimResult;
  }

  /**
   * Sends a session update. Resolves with the status the API's session row holds
   * afterwards, so a repeated terminal write can tell that an earlier terminal
   * result was kept. A non-2xx answer rejects with an error carrying its `status`.
   */
  async updateSession(
    sessionId: string,
    updates: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<SessionUpdateReceipt | undefined> {
    this.requireToken();
    const res = await this.request(`/sessions/${sessionId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Daemon-Token": this.daemonToken!,
      },
      body: JSON.stringify(updates),
      signal,
    });

    if (!res.ok) {
      const body = await res.text();
      throw Object.assign(new Error(`Session update failed (${res.status}): ${body}`), { status: res.status });
    }

    // An acknowledgement without a JSON body (a 204, an empty answer) is still an acknowledgement.
    const body = (await res.json().catch(() => null)) as { session?: { status?: unknown } } | null;
    return typeof body?.session?.status === "string" ? { status: body.session.status } : undefined;
  }

  async getActiveSessions(): Promise<ActiveDaemonSession[]> {
    return (await this.getSessionSnapshot()).sessions;
  }

  async getSessionSnapshot(signal?: AbortSignal): Promise<DaemonSessionSnapshot> {
    this.requireToken();
    const res = await this.request("/sessions", {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        "X-Daemon-Token": this.daemonToken!,
      },
      signal,
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Get sessions failed (${res.status}): ${body}`);
    }

    const raw = (await res.json()) as {
      sessions?: unknown;
      maxConcurrent?: unknown;
    } | null;
    const sessions = Array.isArray(raw?.sessions) ? raw.sessions.filter(isActiveDaemonSession) : [];
    const maxConcurrent = raw?.maxConcurrent;
    const registeredLimit = typeof maxConcurrent === "number" && Number.isFinite(maxConcurrent)
      ? maxConcurrent
      : undefined;
    return { sessions, registeredLimit };
  }

  private requireToken(): void {
    if (!this.daemonToken) {
      throw new Error("Daemon token not set — call register() first");
    }
  }
}
