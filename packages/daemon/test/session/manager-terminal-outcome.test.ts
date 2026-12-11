import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const EXECUTION_TOKEN = "11111111-2222-4333-8444-555555555555";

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
      executionToken: EXECUTION_TOKEN,
    },
    worktreeSettings,
  };
}

let dataDir: string;
let events: TerminalIntentEvent[];
let manager: SessionManager;
let callbacks: SpawnCallbacks;

function build(
  options: { terminalIntents?: TerminalIntentOptions; onSessionComplete?: (session: { status: string }) => void } = {},
) {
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

  it("sends the first attempt exactly as before and leaves no record behind", async () => {
    manager = build({ terminalIntents: {} });
    const session = await start();
    callbacks.onStdout("halfway\n");
    await callbacks.onExit(0, null);

    // The first attempt is the session's own status and progress, nothing added or removed.
    expect(session.lastProgress).toContain("halfway");
    expect(updateSessionMock.mock.calls).toEqual([
      [SESSION, { status: "running", pid: 4242, workdir: "/tmp/workdir" }],
      [SESSION, { status: "completed", lastProgress: session.lastProgress }],
    ]);
    expect(session.status).toBe("completed");
    expect(manager.activeCount).toBe(0);
    expect(record()).toEqual([]);
    expect(events).toEqual([]);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(updateSessionMock).toHaveBeenCalledTimes(2);
  });

  it("completes a session without a worktree setting as before", async () => {
    const completed: string[] = [];
    manager = build({ terminalIntents: {}, onSessionComplete: (session) => completed.push(session.status) });
    const session = await start(makeClaim(null));
    await callbacks.onExit(0, null);

    expect(completed).toEqual(["completed"]);
    expect(session.status).toBe("completed");
    expect(updateSessionMock).toHaveBeenLastCalledWith(SESSION, { status: "completed", lastProgress: session.lastProgress });
    expect(manager.activeCount).toBe(0);
    expect(record()).toEqual([]);
  });

  it("retries an unacknowledged outcome until the API acknowledges it", async () => {
    manager = build({ terminalIntents: {} });
    updateSessionMock.mockResolvedValueOnce(undefined);
    updateSessionMock.mockRejectedValueOnce(new Error("api down"));
    const session = await start();
    await callbacks.onExit(0, null);

    expect(manager.activeCount).toBe(0);
    expect(record()).toMatchObject([{ sessionId: SESSION, taskId: "task-0001", status: "completed" }]);
    expect(events.map((event) => event.level)).toEqual(["warn"]);

    updateSessionMock.mockClear();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(updateSessionMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    // The retry is the same payload as the first attempt.
    expect(updateSessionMock.mock.calls).toEqual([
      [SESSION, { status: "completed", lastProgress: session.lastProgress }, expect.any(AbortSignal)],
    ]);
    expect(record()).toEqual([]);
    expect(events.at(-1)!.level).toBe("info");

    await vi.advanceTimersByTimeAsync(300_000);
    expect(updateSessionMock).toHaveBeenCalledTimes(1);
  });

  it("sends first the same progress it records, with the execution token removed and the length capped", async () => {
    manager = build({ terminalIntents: {} });
    updateSessionMock.mockResolvedValueOnce(undefined);
    updateSessionMock.mockRejectedValueOnce(new Error("api down"));
    await start();
    // A leaky worker: it echoes the execution token from its prompt and prints far more than the API accepts.
    const printed = `token=${EXECUTION_TOKEN} ${"y".repeat(10_100)}`;
    callbacks.onStdout(`${printed}\n`);
    await callbacks.onExit(0, null);

    const sent = (updateSessionMock.mock.calls[1]![1] as { lastProgress: string }).lastProgress;
    expect(printed.length).toBeGreaterThan(10_000);
    expect(sent.length).toBeLessThanOrEqual(10_000);
    expect(sent).not.toContain(EXECUTION_TOKEN);
    expect(sent).toContain("token=[REDACTED]");
    expect(record()[0]!.lastProgress).toBe(sent);

    updateSessionMock.mockClear();
    await manager.replayTerminalIntents();
    expect(updateSessionMock.mock.calls[0]![1]).toEqual({ status: "completed", lastProgress: sent });
  });

  it("reports when the first attempt itself meets an earlier terminal result", async () => {
    manager = build({ terminalIntents: {} });
    updateSessionMock.mockResolvedValueOnce(undefined);
    // The sweep had already ended the session as lost before the worker exited.
    updateSessionMock.mockResolvedValueOnce({ status: "lost" });
    await start();
    await callbacks.onExit(0, null);

    expect(manager.activeCount).toBe(0);
    expect(record()).toEqual([]);
    expect(events).toEqual([
      { level: "warn", message: expect.stringContaining("already ended lost on the API, so the recorded completed was dropped") },
    ]);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(updateSessionMock).toHaveBeenCalledTimes(2);
  });

  it("retains a release the API does not acknowledge at stop, and replays it as it was sent", async () => {
    manager = build({ terminalIntents: {} });
    await start();
    updateSessionMock.mockClear();

    await manager.shutdownAll(async () => {
      throw new Error("deadline reached");
    });

    expect(manager.activeCount).toBe(0);
    expect(record()).toEqual([{ sessionId: SESSION, taskId: "task-0001", status: "released", recordedAt: expect.any(String) }]);
    // Retries end with the stopping process; the next start replays the outcome.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(updateSessionMock).not.toHaveBeenCalled();

    expect(await manager.replayTerminalIntents()).toEqual([]);
    expect(updateSessionMock.mock.calls).toEqual([[SESSION, { status: "released" }, expect.any(AbortSignal)]]);
    expect(record()).toEqual([]);
  });

  it("replays the record a previous process left and reports the result the API kept", async () => {
    writeFileSync(join(dataDir, TERMINAL_INTENT_FILE), JSON.stringify([
      { sessionId: "daemon-session-7", taskId: "task-7", status: "completed", lastProgress: "done", recordedAt: new Date().toISOString() },
    ]));
    manager = build({ terminalIntents: {} });
    updateSessionMock.mockRejectedValueOnce(new TypeError("fetch failed"));

    expect(await manager.replayTerminalIntents()).toEqual(["daemon-session-7"]);
    expect(record()).toHaveLength(1);

    updateSessionMock.mockResolvedValueOnce({ status: "lost" });
    expect(await manager.replayTerminalIntents()).toEqual([]);
    expect(record()).toEqual([]);
    expect(events.map((event) => event.level)).toEqual(["warn"]);
    expect(events[0]!.message).toContain("already ended lost on the API");
  });

  it("a record that cannot be written never stops the first attempt", async () => {
    rmSync(dataDir, { recursive: true, force: true });
    writeFileSync(dataDir, "not a directory");
    manager = build({ terminalIntents: {} });
    const session = await start();
    updateSessionMock.mockClear();
    await callbacks.onExit(0, null);

    expect(updateSessionMock.mock.calls).toEqual([[SESSION, { status: "completed", lastProgress: session.lastProgress }]]);
    expect(manager.activeCount).toBe(0);
    expect(events.map((event) => event.message)).toEqual([
      expect.stringContaining("could not be recorded. It will be sent once and cannot be retried."),
    ]);
  });

  it("an outcome with no record is sent once and never retried", async () => {
    rmSync(dataDir, { recursive: true, force: true });
    writeFileSync(dataDir, "not a directory");
    manager = build({ terminalIntents: {} });
    updateSessionMock.mockResolvedValueOnce(undefined);
    updateSessionMock.mockRejectedValueOnce(new Error("api down"));
    await start();
    updateSessionMock.mockClear();
    await callbacks.onExit(0, null);

    expect(updateSessionMock).toHaveBeenCalledTimes(1);
    expect(manager.activeCount).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(updateSessionMock).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.level === "warn")).toEqual([]);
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

    expect(record().map((intent) => [intent.sessionId, intent.status])).toEqual([
      [SESSION, "failed"],
      ["daemon-session-2", "failed"],
    ]);
    expect(record()[1]!.lastProgress).toBe("Session timed out after 10s of inactivity");
    expect(manager.activeCount).toBe(0);
  });

  it("writes nothing and retries nothing without the option, as for the embedded engine", async () => {
    manager = build();
    updateSessionMock.mockResolvedValueOnce(undefined);
    updateSessionMock.mockRejectedValueOnce(new Error("api down"));
    const session = await start();
    // Without retention the worker's progress is sent exactly as it was, however long.
    const printed = "z".repeat(10_100);
    callbacks.onStdout(`${printed}\n`);
    await callbacks.onExit(1, null);

    expect(session.lastProgress).toBe(printed);
    expect(updateSessionMock).toHaveBeenLastCalledWith(SESSION, { status: "failed", lastProgress: printed });
    expect(existsSync(join(dataDir, TERMINAL_INTENT_FILE))).toBe(false);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(updateSessionMock).toHaveBeenCalledTimes(2);
    expect(await manager.replayTerminalIntents()).toEqual([]);
  });
});
