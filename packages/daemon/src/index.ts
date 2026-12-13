#!/usr/bin/env node
export { DaemonApiClient, normalizeDaemonApiUrl } from "./api-client.js";
export { loadConfig, resolveDaemonStartSettings, DEFAULTS } from "./config.js";
export type {
  DaemonStartConfigSource,
  DaemonStartFlagOptions,
  DaemonStartSettings,
} from "./config.js";
export { detectClis, SUPPORTED_CLIS } from "./detector.js";
export { Store } from "./store.js";
export { redact, redactObject } from "./redact.js";
export {
  createSessionManager,
  createCliDetector,
  createHttpClaimStrategy,
  createHttpHeartbeatStrategy,
} from "./factory.js";
export {
  createWorkdir,
  validateWorktreeConfig,
  cleanupOwnedWorkdir,
  removeWorkdir,
  gcWorkdirs,
  WorkdirError,
} from "./workdir.js";
export type { OwnedWorktree } from "./workdir.js";
export { generateMcpConfig, generateEnv, writeMcpConfig, MCP_SERVER_NAME } from "./mcp-config.js";
export { getAdapter, getAllAdapters } from "./session/adapters.js";
export { spawnCli, terminateProcess } from "./session/spawner.js";
export { SessionManager } from "./session/manager.js";
export { PollLoop } from "./poll-loop.js";
export { recoverSessions, recoverStartupSessions } from "./recovery.js";
export { TerminalIntentLog, TERMINAL_INTENT_FILE } from "./terminal-intent.js";
export type { RecoveredSession } from "./recovery.js";
export type {
  DaemonConfig,
  DetectedCli,
  RegisteredDaemon,
  RegisteredAgent,
  ClaimResult,
  StoredCredentials,
  WorkdirResult,
  McpConfig,
  WorkdirGcOptions,
  CliType,
  AdapterConfig,
  SpawnOptions,
  SessionStatus,
  ActiveSession,
  WorktreeCleanupOutcome,
  WorktreeCleanupReason,
  WorktreeCleanupStatus,
  ISessionUpdater,
  TerminalIntent,
  TerminalIntentEvent,
  TerminalIntentOptions,
  TerminalSessionStatus,
  SessionUpdateReceipt,
} from "./types.js";
export type { SpawnedProcess, SpawnCallbacks } from "./session/spawner.js";
export type { PollLoopDeps } from "./poll-loop.js";
