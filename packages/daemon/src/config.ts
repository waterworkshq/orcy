import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { DaemonConfig } from "./types.js";

const DEFAULTS = {
  apiUrl: "http://localhost:3000",
  maxConcurrent: 4,
  pollIntervalSeconds: 30,
  heartbeatIntervalSeconds: 30,
  sessionTimeoutSeconds: 600,
} as const;

const MAX_TIMER_SECONDS = Math.floor(2_147_483_647 / 1000);

export type DaemonStartConfigSource =
  | "--max-concurrent"
  | "ORCY_MAX_CONCURRENT"
  | "default";

/** Flag values passed to `orcy daemon start` before environment/default fallback. */
export interface DaemonStartFlagOptions {
  maxConcurrent?: string;
  pollInterval?: string;
  timeout?: string;
}

/** Resolved concurrency, poll interval, and timeout settings for standalone `orcy daemon start`. */
export interface DaemonStartSettings {
  maxConcurrent: number;
  maxConcurrentSource: DaemonStartConfigSource;
  pollIntervalSeconds: number;
  sessionTimeoutSeconds: number;
}

function parseNonNegativeSafeInt(raw: string, source: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid ${source} value "${raw}": must be a non-negative integer.`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `Invalid ${source} value "${raw}": must be a non-negative safe integer.`,
    );
  }
  return value;
}

function parsePositiveSeconds(raw: string, source: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid ${source} value "${raw}": must be a positive integer number of seconds.`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMER_SECONDS) {
    throw new Error(
      `Invalid ${source} value "${raw}": must be an integer between 1 and ${MAX_TIMER_SECONDS} seconds.`,
    );
  }
  return value;
}

/**
 * Resolves standalone `orcy daemon start` concurrency, poll interval, and session timeout
 * with precedence `CLI flag > ORCY_* environment variable > DEFAULTS`.
 */
export function resolveDaemonStartSettings(
  options: DaemonStartFlagOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): DaemonStartSettings {
  let maxConcurrent: number = DEFAULTS.maxConcurrent;
  let maxConcurrentSource: DaemonStartConfigSource = "default";
  if (options.maxConcurrent !== undefined) {
    maxConcurrent = parseInt(options.maxConcurrent, 10);
    maxConcurrentSource = "--max-concurrent";
  } else if (env.ORCY_MAX_CONCURRENT) {
    maxConcurrent = parseNonNegativeSafeInt(env.ORCY_MAX_CONCURRENT, "ORCY_MAX_CONCURRENT");
    maxConcurrentSource = "ORCY_MAX_CONCURRENT";
  }

  let pollIntervalSeconds: number = DEFAULTS.pollIntervalSeconds;
  if (options.pollInterval !== undefined) {
    pollIntervalSeconds = parsePositiveSeconds(options.pollInterval, "--poll-interval");
  } else if (env.ORCY_POLL_INTERVAL) {
    pollIntervalSeconds = parsePositiveSeconds(env.ORCY_POLL_INTERVAL, "ORCY_POLL_INTERVAL");
  }

  let sessionTimeoutSeconds: number = DEFAULTS.sessionTimeoutSeconds;
  if (options.timeout !== undefined) {
    sessionTimeoutSeconds = parsePositiveSeconds(options.timeout, "--timeout");
  } else if (env.ORCY_SESSION_TIMEOUT) {
    sessionTimeoutSeconds = parsePositiveSeconds(env.ORCY_SESSION_TIMEOUT, "ORCY_SESSION_TIMEOUT");
  }

  return {
    maxConcurrent,
    maxConcurrentSource,
    pollIntervalSeconds,
    sessionTimeoutSeconds,
  };
}

/** Builds a {@link DaemonConfig} from explicit overrides, `ORCY_*` env vars, and built-in {@link DEFAULTS}. Throws if no habitat IDs are configured. */
export function loadConfig(overrides?: Partial<DaemonConfig>): DaemonConfig {
  const name = overrides?.name ?? process.env.ORCY_DAEMON_NAME ?? hostname();
  const apiUrl = overrides?.apiUrl ?? process.env.ORCY_API_URL ?? DEFAULTS.apiUrl;
  const registrationToken =
    overrides?.registrationToken ?? process.env.ORCY_REGISTRATION_TOKEN ?? null;
  const maxConcurrent =
    overrides?.maxConcurrent ??
    (process.env.ORCY_MAX_CONCURRENT
      ? parseInt(process.env.ORCY_MAX_CONCURRENT, 10)
      : DEFAULTS.maxConcurrent);
  const pollIntervalSeconds =
    overrides?.pollIntervalSeconds ??
    (process.env.ORCY_POLL_INTERVAL
      ? parseInt(process.env.ORCY_POLL_INTERVAL, 10)
      : DEFAULTS.pollIntervalSeconds);
  const heartbeatIntervalSeconds =
    overrides?.heartbeatIntervalSeconds ??
    (process.env.ORCY_HEARTBEAT_INTERVAL
      ? parseInt(process.env.ORCY_HEARTBEAT_INTERVAL, 10)
      : DEFAULTS.heartbeatIntervalSeconds);
  const sessionTimeoutSeconds =
    overrides?.sessionTimeoutSeconds ??
    (process.env.ORCY_SESSION_TIMEOUT
      ? parseInt(process.env.ORCY_SESSION_TIMEOUT, 10)
      : DEFAULTS.sessionTimeoutSeconds);
  const dataDir =
    overrides?.dataDir ?? process.env.ORCY_DAEMON_DIR ?? join(homedir(), ".orcy", "daemon");
  const habitatIds =
    overrides?.habitatIds ??
    (process.env.ORCY_HABITAT_IDS
      ? process.env.ORCY_HABITAT_IDS.split(",")
          .map((s: string) => s.trim())
          .filter(Boolean)
      : []);

  if (habitatIds.length === 0) {
    throw new Error(
      "At least one habitat ID is required (set ORCY_HABITAT_IDS or pass habitatIds)",
    );
  }

  return {
    apiUrl,
    registrationToken,
    name,
    maxConcurrent,
    pollIntervalSeconds,
    heartbeatIntervalSeconds,
    sessionTimeoutSeconds,
    dataDir,
    habitatIds,
  };
}

/** Built-in fallback values used by {@link loadConfig} when no override or env var is provided. */
export { DEFAULTS };
