import { describe, it, expect, vi, beforeEach } from "vitest";

describe("config", () => {
  beforeEach(() => {
    vi.resetModules();
    delete process.env.ORCY_API_URL;
    delete process.env.ORCY_DAEMON_NAME;
    delete process.env.ORCY_REGISTRATION_TOKEN;
    delete process.env.ORCY_MAX_CONCURRENT;
    delete process.env.ORCY_POLL_INTERVAL;
    delete process.env.ORCY_HEARTBEAT_INTERVAL;
    delete process.env.ORCY_SESSION_TIMEOUT;
    delete process.env.ORCY_DAEMON_DIR;
    delete process.env.ORCY_HABITAT_IDS;
  });

  it("applies defaults when no env or overrides", async () => {
    const { loadConfig } = await import("../src/config.js");
    const config = loadConfig({ habitatIds: ["hab-1"] });
    expect(config.apiUrl).toBe("http://localhost:3000");
    expect(config.maxConcurrent).toBe(4);
    expect(config.pollIntervalSeconds).toBe(30);
    expect(config.heartbeatIntervalSeconds).toBe(30);
    expect(config.sessionTimeoutSeconds).toBe(600);
    expect(config.habitatIds).toEqual(["hab-1"]);
    expect(config.registrationToken).toBeNull();
  });

  it("reads from env vars", async () => {
    process.env.ORCY_API_URL = "http://orcy.example.com";
    process.env.ORCY_DAEMON_NAME = "my-daemon";
    process.env.ORCY_MAX_CONCURRENT = "8";
    process.env.ORCY_HABITAT_IDS = "hab-1,hab-2";
    process.env.ORCY_DAEMON_DIR = "/tmp/orcy-daemon-test";
    const { loadConfig } = await import("../src/config.js");
    const config = loadConfig();
    expect(config.apiUrl).toBe("http://orcy.example.com");
    expect(config.name).toBe("my-daemon");
    expect(config.maxConcurrent).toBe(8);
    expect(config.habitatIds).toEqual(["hab-1", "hab-2"]);
    expect(config.dataDir).toBe("/tmp/orcy-daemon-test");
  });

  it("overrides take precedence over env", async () => {
    process.env.ORCY_API_URL = "http://env-url";
    process.env.ORCY_HABITAT_IDS = "hab-1";
    const { loadConfig } = await import("../src/config.js");
    const config = loadConfig({ apiUrl: "http://override-url", habitatIds: ["hab-2"] });
    expect(config.apiUrl).toBe("http://override-url");
    expect(config.habitatIds).toEqual(["hab-2"]);
  });

  it("throws when no habitat IDs provided", async () => {
    const { loadConfig } = await import("../src/config.js");
    expect(() => loadConfig()).toThrow("At least one habitat ID");
  });

  describe("resolveDaemonStartSettings", () => {
    it("uses built-in defaults when flags and env vars are absent", async () => {
      const { resolveDaemonStartSettings } = await import("../src/config.js");
      expect(resolveDaemonStartSettings({}, {})).toEqual({
        maxConcurrent: 4,
        maxConcurrentSource: "default",
        pollIntervalSeconds: 30,
        sessionTimeoutSeconds: 600,
      });
    });

    it("reads concurrency, poll interval, and timeout from ORCY_* env vars", async () => {
      const { resolveDaemonStartSettings } = await import("../src/config.js");
      expect(
        resolveDaemonStartSettings(
          {},
          {
            ORCY_MAX_CONCURRENT: "9",
            ORCY_POLL_INTERVAL: "7",
            ORCY_SESSION_TIMEOUT: "123",
          },
        ),
      ).toEqual({
        maxConcurrent: 9,
        maxConcurrentSource: "ORCY_MAX_CONCURRENT",
        pollIntervalSeconds: 7,
        sessionTimeoutSeconds: 123,
      });
    });

    it("gives explicit CLI flags precedence over env vars and mixes independently", async () => {
      const { resolveDaemonStartSettings } = await import("../src/config.js");
      expect(
        resolveDaemonStartSettings(
          { pollInterval: "12" },
          {
            ORCY_MAX_CONCURRENT: "6",
            ORCY_POLL_INTERVAL: "invalid",
          },
        ),
      ).toEqual({
        maxConcurrent: 6,
        maxConcurrentSource: "ORCY_MAX_CONCURRENT",
        pollIntervalSeconds: 12,
        sessionTimeoutSeconds: 600,
      });
    });

    it("allows valid CLI flags to override invalid lower-precedence env vars", async () => {
      const { resolveDaemonStartSettings } = await import("../src/config.js");
      expect(
        resolveDaemonStartSettings(
          { maxConcurrent: "2", pollInterval: "5", timeout: "45" },
          {
            ORCY_MAX_CONCURRENT: "9cores",
            ORCY_POLL_INTERVAL: "0",
            ORCY_SESSION_TIMEOUT: "-10",
          },
        ),
      ).toEqual({
        maxConcurrent: 2,
        maxConcurrentSource: "--max-concurrent",
        pollIntervalSeconds: 5,
        sessionTimeoutSeconds: 45,
      });
    });

    it("accepts 0 for ORCY_MAX_CONCURRENT and rejects non-integer or negative values", async () => {
      const { resolveDaemonStartSettings } = await import("../src/config.js");
      expect(resolveDaemonStartSettings({}, { ORCY_MAX_CONCURRENT: "0" })).toEqual({
        maxConcurrent: 0,
        maxConcurrentSource: "ORCY_MAX_CONCURRENT",
        pollIntervalSeconds: 30,
        sessionTimeoutSeconds: 600,
      });
      for (const bad of ["9cores", "1.5", "-1", "invalid", "   ", "9007199254740992"]) {
        expect(() =>
          resolveDaemonStartSettings({}, { ORCY_MAX_CONCURRENT: bad }),
        ).toThrow(/ORCY_MAX_CONCURRENT/);
      }
    });

    it("rejects invalid effective poll interval and timeout values with source diagnostics", async () => {
      const { resolveDaemonStartSettings } = await import("../src/config.js");
      expect(() =>
        resolveDaemonStartSettings({}, { ORCY_POLL_INTERVAL: "0" }),
      ).toThrow(/ORCY_POLL_INTERVAL/);
      expect(() =>
        resolveDaemonStartSettings({ pollInterval: "1.5" }, { ORCY_POLL_INTERVAL: "10" }),
      ).toThrow(/--poll-interval/);
      expect(() =>
        resolveDaemonStartSettings({ pollInterval: "" }, {}),
      ).toThrow(/--poll-interval/);
      expect(() =>
        resolveDaemonStartSettings({}, { ORCY_SESSION_TIMEOUT: "abc" }),
      ).toThrow(/ORCY_SESSION_TIMEOUT/);
      expect(() =>
        resolveDaemonStartSettings({ timeout: "-5" }, { ORCY_SESSION_TIMEOUT: "100" }),
      ).toThrow(/--timeout/);
      expect(() =>
        resolveDaemonStartSettings({}, { ORCY_POLL_INTERVAL: "2147484" }),
      ).toThrow(/ORCY_POLL_INTERVAL/);
    });
  });
});
