import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { ClaimResult, TerminalIntent, TerminalIntentEvent, TerminalIntentOptions } from "../../src/types.js";

// Only the worker-spawn and worktree boundaries are stubbed. SessionManager,
// its retained-outcome record and every terminal path run for real (#411).
const { spawnMock, updateSessionMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  updateSessionMock: vi.fn(),
}));

vi.mock("../../src/session/spawner.js", () => ({
  spawnCli: spawnMock,
  terminateProcess: vi.fn(() => true),
}));

vi.mock("../../src/workdir.js", () => ({
  validateWorktreeConfig: vi.fn(() => null),
  createWorkdir: vi.fn(() => ({ path: "/tmp/workdir", branch: "task/task-1", worktreePath: "/tmp/workdir" })),
  WorkdirError: class extends Error {},
}));

const { SessionManager } = await import("../../src/session/manager.js");
const { TERMINAL_INTENT_FILE } = await import("../../src/terminal-intent.js");

interface SpawnCallbacks {
  onStdout: (data: string) => void;
  onStderr: (data: string) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
  onError: (error: Error) => void;
}

const SESSION = "daemon-session-1";

function makeMockChild() {
  const child = new EventEmitter() as unknown as ChildProcess;
  Object.assign(child, { pid: 4242, stdout: new EventEmitter(), stderr: new EventEmitter() });
  return child;
}

function makeClaim(worktreeSettings: ClaimResult["worktreeSettings"] = { repoPath: "/tmp/repo", branchPrefix: "task/", autoCleanup: false }): ClaimResult {
  return {
    task: {
      id: "task-0001",
      title: "Fix auth",
      description: null,
      missionId: "mission-1",
      habitatId: "hab-1",
      priority: "high",
      requiredDomain: null,
      requiredCapabilities: [],
      executionToken: "11111111-2222-4333-8444-555555555555",
    },
    worktreeSettings,
  };
}

let dataDir: string;
let events: TerminalIntentEvent[];
let manager: SessionManager;
let callbacks: SpawnCallbacks;

function build(options: { terminalIntents?: TerminalIntentOptions; onSessionComplete?: (session: { status: string }) => void } = {}) {
  return new SessionManager({
    sessionUpdater: { updateSession: updateSessionMock },
    apiUrl: "http://localhost:3000",
    dataDir,
    sessionTimeoutSeconds: 10,
    onSessionComplete: options.onSessionComplete,
    ...(options.terminalIntents && {
      terminalIntents: { ...options.terminalIntents, onEvent: (event) => events.push(event) },
    }),
  });
}

async function start(claim = makeClaim(), daemonSessionId = SESSION) {
  spawnMock.mockImplementationOnce((...args: unknown[]) => {
    callbacks = (args as unknown[])[9] as SpawnCallbacks;
    return { pid: 4242, child: makeMockChild() };
  });
  return manager.startSession(claim, "agent-1", "agent-key", "claude-code", "/bin/claude", daemonSessionId);
}

const record = () => JSON.parse(readFileSync(join(dataDir, TERMINAL_INTENT_FILE), "utf8")) as TerminalIntent[];

describe("SessionManager terminal outcomes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    dataDir = mkdtempSync(join(tmpdir(), "orcy-terminal-outcome-"));
    events = [];
    spawnMock.mockReset();
    updateSessionMock.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("completes a session without a worktree setting as before", async () => {
    const completed: string[] = [];
    manager = build({ terminalIntents: {}, onSessionComplete: (session) => completed.push(session.status) });
    const session = await start(makeClaim(null));
    await callbacks.onExit(0, null);

    expect(completed).toEqual(["completed"]);
    expect(updateSessionMock).toHaveBeenLastCalledWith(SESSION, expect.objectContaining({ status: "completed" }));
    expect(manager.activeCount).toBe(0);
    expect(record()).toEqual([]);
  });

  it("a record that cannot be written never stops the first attempt", async () => {
    // The data directory is a file, so nothing can be recorded.
    rmSync(dataDir, { recursive: true, force: true });
    writeFileSync(dataDir, "not a directory");
    const unrecorded = "could not be recorded. It will be sent once and cannot be retried.";

    // The API takes the outcome: sent once, as usual.
    manager = build({ terminalIntents: {} });
    await start();
    updateSessionMock.mockClear();
    await callbacks.onExit(0, null);
    expect(updateSessionMock.mock.calls).toEqual([[SESSION, expect.objectContaining({ status: "completed" })]]);
    expect(events.map((event) => event.message)).toEqual([expect.stringContaining(unrecorded)]);

    // The API does not: still sent once, and never retried, because nothing is recorded.
    events = [];
    manager = build({ terminalIntents: {} });
    updateSessionMock.mockResolvedValueOnce(undefined);
    updateSessionMock.mockRejectedValueOnce(new Error("api down"));
    await start();
    updateSessionMock.mockClear();
    await callbacks.onExit(0, null);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(updateSessionMock).toHaveBeenCalledTimes(1);
    expect(events.map((event) => event.message)).toEqual([expect.stringContaining(unrecorded)]);
  });

  it("retains the outcome of a process error and of a timeout too", async () => {
    manager = build({ terminalIntents: {} });
    await start();
    updateSessionMock.mockClear().mockRejectedValue(new Error("api down"));
    await callbacks.onError(new Error("spawn ENOENT"));
    expect(record()).toMatchObject([{ sessionId: SESSION, status: "failed", lastProgress: "spawn ENOENT" }]);

    updateSessionMock.mockResolvedValueOnce(undefined);
    await start(makeClaim(), "daemon-session-2");
    updateSessionMock.mockClear();
    manager.startTimeoutCheck();
    await vi.advanceTimersByTimeAsync(10_000);
    manager.stopTimeoutCheck();

    expect(record().map((intent) => [intent.sessionId, intent.status, intent.lastProgress])).toEqual([
      [SESSION, "failed", "spawn ENOENT"],
      ["daemon-session-2", "failed", "Session timed out after 10s of inactivity"],
    ]);
    expect(manager.activeCount).toBe(0);
  });
});
