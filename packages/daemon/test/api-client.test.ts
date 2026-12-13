import { describe, it, expect, vi, beforeEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { DaemonApiClient } from "../src/api-client.js";
import type { DaemonConfig } from "../src/types.js";

function makeConfig(overrides?: Partial<DaemonConfig>): DaemonConfig {
  return {
    apiUrl: "http://localhost:3000",
    registrationToken: null,
    name: "test",
    maxConcurrent: 4,
    pollIntervalSeconds: 30,
    heartbeatIntervalSeconds: 30,
    sessionTimeoutSeconds: 600,
    dataDir: "/tmp/orcy-daemon",
    habitatIds: ["hab-1"],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as any;
}

describe("DaemonApiClient", () => {
  let client: DaemonApiClient;

  beforeEach(() => {
    vi.clearAllMocks();
    client = new DaemonApiClient(makeConfig());
  });

  it.each([
    "http://localhost.example.test:3000",
    "http://localhost@orcy.example.test",
    "http://127.0.0.2:3000",
    "http://[::ffff:127.0.0.1]:3000",
    "https://user:fixture-password@orcy.example.test",
    "https://orcy.example.test/proxy?token=fixture-query",
    "https://orcy.example.test/#fixture-fragment",
    "https://orcy.example.test/?",
    "https://orcy.example.test/#",
    "https:orcy.example.test",
    "https://orcy.example.test:65536",
    "ftp://orcy.example.test",
    "",
  ])("rejects an invalid daemon endpoint (%s) before fetch", (apiUrl) => {
    const connect = () => new DaemonApiClient(makeConfig({ apiUrl }));
    expect(connect).toThrow(/HTTPS/);
    expect(connect).not.toThrow(/fixture-/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each(["localhost", "127.0.0.1", "[::1]"])("allows loopback HTTP to %s with a custom port", async (host) => {
    client = new DaemonApiClient(makeConfig({ apiUrl: `http://${host}:4000/proxy///` }));
    client.setDaemonToken("fixture-daemon-token");
    mockFetch.mockResolvedValueOnce(jsonResponse({ sessions: [] }));

    await expect(client.getActiveSessions()).resolves.toEqual([]);
    expect(mockFetch).toHaveBeenCalledWith(`http://${host}:4000/proxy/api/v1/daemon/sessions`, expect.objectContaining({
      headers: expect.objectContaining({ "X-Daemon-Token": "fixture-daemon-token" }),
    }));
  });

  it.each([
    ["registration", (api: DaemonApiClient) => api.register("daemon", "host", "1", [], [])],
    ["heartbeat", (api: DaemonApiClient) => api.heartbeat()],
    ["claim", (api: DaemonApiClient) => api.claimNext("agent", "habitat")],
    ["session read", (api: DaemonApiClient) => api.getActiveSessions()],
    ["session update", (api: DaemonApiClient) => api.updateSession("session", { status: "released" })],
  ] as const)("refuses a redirect for %s without reading its body", async (_label, request) => {
    client.setDaemonToken("fixture-daemon-token");
    const response = new Response("fixture-echoed-token", { status: 307, headers: { Location: "/never-follow" } });
    mockFetch.mockResolvedValueOnce(response);

    await expect(request(client)).rejects.toMatchObject({ status: 307, message: expect.stringMatching(/redirect/) });
    expect(mockFetch).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({ redirect: "manual" }));
    expect(response.bodyUsed).toBe(true);
  });

  describe("register", () => {
    it("sends registration request and returns result", async () => {
      const response = {
        daemonId: "d1",
        daemonToken: "daemon-test-token",
        heartbeatIntervalSeconds: 30,
        agents: [
          { id: "a1", name: "daemon-test-claude-code", type: "claude-code", apiKey: "key-1" },
        ],
      };
      mockFetch.mockResolvedValueOnce(jsonResponse(response, 201));

      const result = await client.register(
        "ws",
        "host.local",
        "0.14.0",
        [{ type: "claude-code", version: "1.0", path: "/usr/bin/claude" }],
        ["hab-1"],
      );

      expect(result.daemonId).toBe("d1");
      expect(result.daemonToken).toBe("daemon-test-token");
      expect(mockFetch).toHaveBeenCalledWith(
        "http://localhost:3000/api/v1/daemon/register",
        expect.objectContaining({ method: "POST" }),
      );

      const body = JSON.parse((mockFetch.mock.calls[0][1] as any).body);
      expect(body.name).toBe("ws");
      expect(body.detectedClis).toHaveLength(1);
    });

    it("sends registration token when configured", async () => {
      client = new DaemonApiClient(makeConfig({ registrationToken: "secret-token" }));
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          {
            daemonId: "d1",
            daemonToken: "dt",
            heartbeatIntervalSeconds: 30,
            agents: [],
          },
          201,
        ),
      );

      await client.register("ws", "h", "0.14", [], ["hab-1"]);

      const headers = (mockFetch.mock.calls[0][1] as any).headers;
      expect(headers["X-Registration-Token"]).toBe("secret-token");
    });

    it("throws on non-ok response", async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ error: "bad" }, 400));

      await expect(client.register("ws", "h", "0.14", [], ["hab-1"])).rejects.toThrow(
        "Registration failed (400)",
      );
    });
  });

  describe("heartbeat", () => {
    it("sends heartbeat with daemon token", async () => {
      client.setDaemonToken("my-token");
      mockFetch.mockResolvedValueOnce(jsonResponse({ nextCheckInSeconds: 30 }));

      const result = await client.heartbeat();
      expect(result.nextCheckInSeconds).toBe(30);

      const headers = (mockFetch.mock.calls[0][1] as any).headers;
      expect(headers["X-Daemon-Token"]).toBe("my-token");
    });

    it("throws when token not set", async () => {
      await expect(client.heartbeat()).rejects.toThrow("Daemon token not set");
    });
  });

  describe("claimNext", () => {
    it("returns claim result on success", async () => {
      client.setDaemonToken("my-token");
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          task: { id: "t1", title: "Do thing" },
          worktreeSettings: { repoPath: "/repo" },
        }),
      );

      const result = await client.claimNext("agent-1", "hab-1");
      expect(result?.task.id).toBe("t1");
    });

    it("returns null on 204", async () => {
      client.setDaemonToken("my-token");
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 204,
        json: () => Promise.resolve(null),
      } as any);

      const result = await client.claimNext("agent-1", "hab-1");
      expect(result).toBeNull();
    });

    it("throws when token not set", async () => {
      await expect(client.claimNext("a", "h")).rejects.toThrow("Daemon token not set");
    });
  });

  describe("updateSession", () => {
    it("sends session update", async () => {
      client.setDaemonToken("my-token");
      mockFetch.mockResolvedValueOnce(jsonResponse({ session: { id: "s1" } }));

      await client.updateSession("s1", { status: "running" });

      const body = JSON.parse((mockFetch.mock.calls[0][1] as any).body);
      expect(body.status).toBe("running");
    });

    it("reports the row status, accepts an acknowledgement without a body, and carries the HTTP status on its error", async () => {
      client.setDaemonToken("my-token");
      mockFetch.mockResolvedValueOnce(jsonResponse({ session: { id: "s1", status: "lost" } }));
      await expect(client.updateSession("s1", { status: "completed" })).resolves.toEqual({ status: "lost" });

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 204,
        json: () => Promise.reject(new SyntaxError("Unexpected end of JSON input")),
      } as any);
      await expect(client.updateSession("s1", { status: "released" })).resolves.toBeUndefined();

      mockFetch.mockResolvedValueOnce(jsonResponse({ error: "not found" }, 404));
      const error = await client.updateSession("s1", {}).catch((reason: unknown) => reason);
      expect(error).toMatchObject({ status: 404, message: expect.stringContaining("Session update failed (404)") });
    });

    it("throws on error", async () => {
      client.setDaemonToken("my-token");
      mockFetch.mockResolvedValueOnce(jsonResponse({ error: "not found" }, 404));

      await expect(client.updateSession("s1", {})).rejects.toThrow("Session update failed (404)");
    });
  });
});
