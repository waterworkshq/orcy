import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { WorkdirError } from "@orcy/shared";
import type { ClaimResult, TerminalIntent, TerminalIntentEvent, TerminalIntentOptions } from "../../src/types.js";
import { terminateProcess } from "../../src/session/spawner.js";

// Only the worker-spawn and worktree boundaries are stubbed. SessionManager,
// its retained-outcome record and every terminal path run for real (#411).
const { spawnMock, updateSessionMock, validateWorktreeConfigMock, createWorkdirMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  updateSessionMock: vi.fn(),
  validateWorktreeConfigMock: vi.fn<() => string | null>(() => null),
  createWorkdirMock: vi.fn(() => ({ path: "/tmp/workdir", branch: "task/task-1", worktreePath: "/tmp/workdir" })),
}));

vi.mock("../../src/session/spawner.js", () => ({
  spawnCli: spawnMock,
  terminateProcess: vi.fn(() => true),
}));

vi.mock("../../src/workdir.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/workdir.js")>();
  return {
    ...actual,
    validateWorktreeConfig: validateWorktreeConfigMock,
    createWorkdir: createWorkdirMock,
  };
});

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
    validateWorktreeConfigMock.mockReset().mockReturnValue(null);
    createWorkdirMock.mockReset().mockReturnValue({ path: "/tmp/workdir", branch: "task/task-1", worktreePath: "/tmp/workdir" });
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

  it.each([
    {
      name: "worktree validation",
      arrange: () => validateWorktreeConfigMock.mockReturnValueOnce("missing settings"),
      expectedError: WorkdirError,
      expectedMessage: "Cannot start session: missing settings",
      expectedProgress: "Cannot start session: missing settings",
    },
    {
      name: "workdir creation",
      arrange: () => createWorkdirMock.mockImplementationOnce(() => {
        throw new Error("git worktree failed token=11111111-2222-4333-8444-555555555555");
      }),
      expectedError: WorkdirError,
      expectedMessage: "Workdir creation failed: git worktree failed token=11111111-2222-4333-8444-555555555555",
      expectedProgress: "Workdir creation failed: git worktree failed token=[REDACTED]",
    },
    {
      name: "CLI spawn",
      arrange: () => spawnMock.mockImplementationOnce(() => {
        throw new Error("spawn ENOENT");
      }),
      expectedError: Error,
      expectedMessage: "spawn ENOENT",
      expectedProgress: "spawn ENOENT",
    },
  ])("retains and replays a failed outcome for $name when the API rejects", async (startCase) => {
    updateSessionMock.mockRejectedValueOnce(new Error("api down"));
    manager = build({ terminalIntents: {} });
    startCase.arrange();

    const error = await manager
      .startSession(makeClaim(), "agent-1", "agent-key", "claude-code", "/bin/claude", SESSION)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(startCase.expectedError);
    expect((error as Error).message).toBe(startCase.expectedMessage);
    expect(manager.activeCount).toBe(0);
    expect(manager.getSession(SESSION)).toBeUndefined();
    expect(existsSync(join(dataDir, TERMINAL_INTENT_FILE))).toBe(true);
    expect(record()).toMatchObject([
      {
        sessionId: SESSION,
        taskId: "task-0001",
        status: "failed",
        lastProgress: startCase.expectedProgress,
      },
    ]);
    expect(events.map((event) => event.message)).toEqual([
      expect.stringContaining(`Session outcome not acknowledged yet: failed for session ${SESSION}`),
    ]);

    // Next daemon start replays the retained outcome once and clears the log.
    await manager.shutdownAll();
    updateSessionMock.mockReset().mockResolvedValue(undefined);
    const nextStart = build({ terminalIntents: {} });
    expect(await nextStart.replayTerminalIntents()).toEqual([]);
    expect(updateSessionMock).toHaveBeenCalledTimes(1);
    expect(updateSessionMock).toHaveBeenCalledWith(
      SESSION,
      { status: "failed", lastProgress: startCase.expectedProgress },
      expect.any(AbortSignal),
    );
    expect(record()).toEqual([]);
    expect(await nextStart.replayTerminalIntents()).toEqual([]);
    expect(updateSessionMock).toHaveBeenCalledTimes(1);
  });

  it("labels a failed running-status write after launch, redacts it, and replays it once", async () => {
    const child = makeMockChild();
    const cause = new Error("fetch failed token=11111111-2222-4333-8444-555555555555");
    const progress = "Session start failed after launch: fetch failed token=[REDACTED]";
    spawnMock.mockImplementationOnce(() => ({ pid: 4242, child }));
    updateSessionMock.mockRejectedValueOnce(cause).mockRejectedValueOnce(new Error("api down"));
    manager = build({ terminalIntents: {} });

    vi.mocked(terminateProcess).mockClear();
    await expect(start()).rejects.toBe(cause);

    expect(terminateProcess).toHaveBeenCalledWith(child);
    expect(manager.activeCount).toBe(0);
    expect(manager.getSession(SESSION)).toBeUndefined();
    expect(record()).toMatchObject([{ sessionId: SESSION, status: "failed", lastProgress: progress }]);
    expect(updateSessionMock.mock.calls[1]).toEqual([SESSION, { status: "failed", lastProgress: progress }]);

    // In-process retry delivers the same labeled, redacted text once.
    updateSessionMock.mockResolvedValueOnce(undefined);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(updateSessionMock).toHaveBeenLastCalledWith(
      SESSION,
      { status: "failed", lastProgress: progress },
      expect.any(AbortSignal),
    );
    expect(record()).toEqual([]);

    // A replay after delivery sends nothing again.
    await manager.shutdownAll();
    updateSessionMock.mockClear();
    const nextStart = build({ terminalIntents: {} });
    expect(await nextStart.replayTerminalIntents()).toEqual([]);
    expect(updateSessionMock).not.toHaveBeenCalled();
  });

  it("retries a rejected start-failure outcome in process and preserves WorkdirError", async () => {
    manager = build({ terminalIntents: {} });
    validateWorktreeConfigMock.mockReturnValueOnce("bad branch");
    updateSessionMock.mockRejectedValueOnce(new Error("api down")).mockResolvedValueOnce(undefined);

    const error = await manager
      .startSession(makeClaim(), "agent-1", "agent-key", "claude-code", "/bin/claude", SESSION)
      .catch((err: unknown) => err);

    expect(updateSessionMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(updateSessionMock).toHaveBeenCalledTimes(2);
    expect(updateSessionMock).toHaveBeenLastCalledWith(
      SESSION,
      { status: "failed", lastProgress: "Cannot start session: bad branch" },
      expect.any(AbortSignal),
    );
    expect(error).toBeInstanceOf(WorkdirError);
    expect(record()).toEqual([]);
  });

  it("delivers failed on each start-failure branch with an accepting API and retains completed on rejected exit", async () => {
    const pendingOnDisk = () => (existsSync(join(dataDir, TERMINAL_INTENT_FILE)) ? record() : []);
    manager = build({ terminalIntents: {} });

    validateWorktreeConfigMock.mockReturnValueOnce("missing settings");
    await expect(
      manager.startSession(makeClaim(), "agent-1", "agent-key", "claude-code", "/bin/claude", "ds-val"),
    ).rejects.toBeInstanceOf(WorkdirError);
    expect(updateSessionMock).toHaveBeenLastCalledWith("ds-val", {
      status: "failed",
      lastProgress: "Cannot start session: missing settings",
    });
    expect(pendingOnDisk()).toEqual([]);

    createWorkdirMock.mockImplementationOnce(() => {
      throw new Error("git worktree failed");
    });
    await expect(
      manager.startSession(makeClaim(), "agent-1", "agent-key", "claude-code", "/bin/claude", "ds-wd"),
    ).rejects.toBeInstanceOf(WorkdirError);
    expect(updateSessionMock).toHaveBeenLastCalledWith("ds-wd", {
      status: "failed",
      lastProgress: "Workdir creation failed: git worktree failed",
    });
    expect(pendingOnDisk()).toEqual([]);

    spawnMock.mockImplementationOnce(() => {
      throw new Error("spawn ENOENT");
    });
    await expect(
      manager.startSession(makeClaim(), "agent-1", "agent-key", "claude-code", "/bin/claude", "ds-spawn"),
    ).rejects.toThrow("spawn ENOENT");
    expect(updateSessionMock).toHaveBeenLastCalledWith("ds-spawn", {
      status: "failed",
      lastProgress: "spawn ENOENT",
    });
    expect(pendingOnDisk()).toEqual([]);

    // Control: normal exit against a rejecting API still records completed and replays once.
    await start(makeClaim(), "ds-exit");
    updateSessionMock.mockClear().mockRejectedValueOnce(new Error("api down"));
    await callbacks.onExit(0, null);
    expect(manager.activeCount).toBe(0);
    expect(record()).toMatchObject([{ sessionId: "ds-exit", status: "completed" }]);
    await manager.shutdownAll();
    updateSessionMock.mockReset().mockResolvedValue(undefined);
    const nextStart = build({ terminalIntents: {} });
    expect(await nextStart.replayTerminalIntents()).toEqual([]);
    expect(record()).toEqual([]);
  });
});
