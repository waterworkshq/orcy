import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";

const {
  spawnMock,
  updateSessionMock,
  createWorkdirMock,
  cleanupOwnedWorkdirMock,
  validateWorktreeConfigMock,
  terminateProcessMock,
} = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  updateSessionMock: vi.fn(),
  createWorkdirMock: vi.fn(),
  cleanupOwnedWorkdirMock: vi.fn(),
  validateWorktreeConfigMock: vi.fn(),
  terminateProcessMock: vi.fn(() => true),
}));

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

vi.mock("../../src/session/spawner.js", () => ({
  spawnCli: spawnMock,
  terminateProcess: terminateProcessMock,
}));

vi.mock("../../src/workdir.js", () => ({
  validateWorktreeConfig: validateWorktreeConfigMock,
  createWorkdir: createWorkdirMock,
  cleanupOwnedWorkdir: cleanupOwnedWorkdirMock,
  WorkdirError: class extends Error {},
}));

const { SessionManager } = await import("../../src/session/manager.js");
const { HttpHeartbeatStrategy } = await import("../../src/httpHeartbeatStrategy.js");

function makeMockChild(pid = 12345) {
  const child = new EventEmitter() as any;
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  return child;
}

function makeClaim() {
  return {
    task: {
      id: "task-001",
      title: "Fix auth",
      description: null,
      missionId: "mission-1",
      habitatId: "hab-1",
      priority: "high",
      requiredDomain: null,
      requiredCapabilities: [],
    },
    worktreeSettings: {
      repoPath: "/tmp/repo",
      branchPrefix: "task/",
      autoCleanup: true,
    },
  };
}

describe("SessionManager", () => {
  let manager: InstanceType<typeof SessionManager>;
  let apiClient: any;

  beforeEach(() => {
    apiClient = {
      updateSession: updateSessionMock.mockResolvedValue(undefined),
    };
    manager = new SessionManager({
      sessionUpdater: apiClient,
      apiUrl: "http://localhost:3000",
      dataDir: "/tmp/orcy",
      sessionTimeoutSeconds: 600,
    });
    spawnMock.mockReset();
    terminateProcessMock.mockReset().mockReturnValue(true);
    updateSessionMock.mockReset().mockResolvedValue(undefined);
    validateWorktreeConfigMock.mockReset();
    createWorkdirMock.mockReset();
    cleanupOwnedWorkdirMock.mockReset().mockResolvedValue({
      outcome: "removed",
      reason: "cleaned",
      message: "Worktree removed: /tmp/workdir",
    });
  });

  describe("activeCount", () => {
    it("returns 0 when no sessions", () => {
      expect(manager.activeCount).toBe(0);
    });
  });

  describe("startSession", () => {
    it("throws WorkdirError when worktree config is invalid", async () => {
      validateWorktreeConfigMock.mockReturnValue("missing settings");

      await expect(
        manager.startSession(makeClaim(), "agent-1", "key", "claude-code", "/bin/claude"),
      ).rejects.toThrow("missing settings");
    });

    it("marks the daemon session failed when worktree config is invalid after claim", async () => {
      validateWorktreeConfigMock.mockReturnValue("missing settings");

      await expect(
        manager.startSession(
          makeClaim(),
          "agent-1",
          "key",
          "claude-code",
          "/bin/claude",
          "daemon-session-1",
        ),
      ).rejects.toThrow("missing settings");

      expect(updateSessionMock).toHaveBeenCalledWith(
        "daemon-session-1",
        expect.objectContaining({
          status: "failed",
          lastProgress: "Cannot start session: missing settings",
        }),
      );
    });

    it("creates workdir and spawns process", async () => {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });

      const mockChild = makeMockChild();
      spawnMock.mockReturnValue({ pid: 12345, child: mockChild });

      const session = await manager.startSession(
        makeClaim(),
        "agent-1",
        "key",
        "claude-code",
        "/bin/claude",
      );

      expect(session.status).toBe("running");
      expect(session.pid).toBe(12345);
      expect(session.taskId).toBe("task-001");
      expect(manager.activeCount).toBe(1);
    });

    it("sets session to failed when spawn throws", async () => {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });
      spawnMock.mockImplementation(() => {
        throw new Error("spawn failed");
      });

      await expect(
        manager.startSession(makeClaim(), "agent-1", "key", "claude-code", "/bin/claude"),
      ).rejects.toThrow("spawn failed");
    });

    it("updates API session status on spawn", async () => {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });
      spawnMock.mockReturnValue({ pid: 999, child: makeMockChild() });

      await manager.startSession(
        makeClaim(),
        "agent-1",
        "key",
        "claude-code",
        "/bin/claude",
        "daemon-session-1",
      );

      expect(updateSessionMock).toHaveBeenCalledWith(
        "daemon-session-1",
        expect.objectContaining({ status: "running", pid: 999 }),
      );
    });

    it("terminates the child process if the running status update fails", async () => {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });
      const mockChild = makeMockChild(999);
      spawnMock.mockReturnValue({ pid: 999, child: mockChild });
      updateSessionMock.mockRejectedValueOnce(new Error("api down"));

      await expect(
        manager.startSession(
          makeClaim(),
          "agent-1",
          "key",
          "claude-code",
          "/bin/claude",
          "daemon-session-1",
        ),
      ).rejects.toThrow("api down");

      expect(terminateProcessMock).toHaveBeenCalledWith(mockChild);
      expect(manager.activeCount).toBe(0);
    });

    it("handles exit code 0 as completed", async () => {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });

      let capturedOnExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};
      spawnMock.mockImplementation((...args: unknown[]) => {
        const callbacks = (args as any[])[9] as { onExit: typeof capturedOnExit };
        capturedOnExit = callbacks.onExit;
        return { pid: 111, child: makeMockChild(111) };
      });

      const session = await manager.startSession(
        makeClaim(),
        "agent-1",
        "key",
        "claude-code",
        "/bin/claude",
      );

      expect(session.status).toBe("running");

      capturedOnExit(0, null);

      expect(session.status).toBe("completed");
      expect(manager.activeCount).toBe(0);
    });

    it("updates the daemon session id when a process exits", async () => {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });

      let capturedOnExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};
      spawnMock.mockImplementation((...args: unknown[]) => {
        const callbacks = (args as any[])[9] as { onExit: typeof capturedOnExit };
        capturedOnExit = callbacks.onExit;
        return { pid: 111, child: makeMockChild(111) };
      });

      await manager.startSession(
        makeClaim(),
        "agent-1",
        "key",
        "claude-code",
        "/bin/claude",
        "daemon-session-1",
      );
      updateSessionMock.mockClear();

      capturedOnExit(0, null);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(updateSessionMock).toHaveBeenCalledWith(
        "daemon-session-1",
        expect.objectContaining({ status: "completed" }),
      );
    });

    it("does not let a late process exit overwrite a released session", async () => {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });

      let capturedOnExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};
      spawnMock.mockImplementation((...args: unknown[]) => {
        const callbacks = (args as any[])[9] as { onExit: typeof capturedOnExit };
        capturedOnExit = callbacks.onExit;
        return { pid: 111, child: makeMockChild(111) };
      });

      const session = await manager.startSession(
        makeClaim(),
        "agent-1",
        "key",
        "claude-code",
        "/bin/claude",
        "daemon-session-1",
      );
      await manager.releaseSession(session.id);
      updateSessionMock.mockClear();

      capturedOnExit(null, "SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(session.status).toBe("released");
      expect(updateSessionMock).not.toHaveBeenCalled();
    });

    it("marks sessions failed when the child process emits an error", async () => {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });

      let capturedOnError: (error: Error) => void = () => {};
      spawnMock.mockImplementation((...args: unknown[]) => {
        const callbacks = (args as any[])[9] as { onError: typeof capturedOnError };
        capturedOnError = callbacks.onError;
        return { pid: 111, child: makeMockChild(111) };
      });

      const session = await manager.startSession(
        makeClaim(),
        "agent-1",
        "key",
        "claude-code",
        "/bin/claude",
        "daemon-session-1",
      );
      updateSessionMock.mockClear();

      capturedOnError(new Error("spawn ENOENT"));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(session.status).toBe("failed");
      expect(updateSessionMock).toHaveBeenCalledWith(
        "daemon-session-1",
        expect.objectContaining({ status: "failed", lastProgress: "spawn ENOENT" }),
      );
    });

    it("handles non-zero exit code as failed", async () => {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });

      let capturedOnExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};
      spawnMock.mockImplementation((...args: unknown[]) => {
        const callbacks = (args as any[])[9] as { onExit: typeof capturedOnExit };
        capturedOnExit = callbacks.onExit;
        return { pid: 111, child: makeMockChild(111) };
      });

      const session = await manager.startSession(
        makeClaim(),
        "agent-1",
        "key",
        "claude-code",
        "/bin/claude",
      );

      capturedOnExit(1, null);
      expect(session.status).toBe("failed");
    });

    it("handles signal exit as lost", async () => {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });

      let capturedOnExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};
      spawnMock.mockImplementation((...args: unknown[]) => {
        const callbacks = (args as any[])[9] as { onExit: typeof capturedOnExit };
        capturedOnExit = callbacks.onExit;
        return { pid: 111, child: makeMockChild(111) };
      });

      const session = await manager.startSession(
        makeClaim(),
        "agent-1",
        "key",
        "claude-code",
        "/bin/claude",
      );

      capturedOnExit(null, "SIGKILL");
      expect(session.status).toBe("lost");
    });
  });

  describe("releaseSession", () => {
    it("releases an active session", async () => {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });
      spawnMock.mockReturnValue({ pid: 111, child: makeMockChild(111) });

      const session = await manager.startSession(
        makeClaim(),
        "agent-1",
        "key",
        "claude-code",
        "/bin/claude",
      );

      await manager.releaseSession(session.id);
      expect(session.status).toBe("released");
    });
  });

  describe("inactivity timeout", () => {
    it("kills sessions with no activity beyond timeout", async () => {
      vi.useFakeTimers();
      const timeoutManager = new SessionManager({
        sessionUpdater: apiClient,
        apiUrl: "http://localhost:3000",
        dataDir: "/tmp/orcy",
        sessionTimeoutSeconds: 10,
      });

      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });

      let capturedOnExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};
      spawnMock.mockImplementation((...args: unknown[]) => {
        const callbacks = (args as any[])[9] as { onExit: typeof capturedOnExit };
        capturedOnExit = callbacks.onExit;
        return { pid: 222, child: makeMockChild(222) };
      });

      const session = await timeoutManager.startSession(
        makeClaim(),
        "agent-1",
        "key",
        "claude-code",
        "/bin/claude",
      );

      timeoutManager.startTimeoutCheck();

      vi.advanceTimersByTime(10_000);

      expect(session.status).toBe("failed");
      expect(updateSessionMock).toHaveBeenCalledWith(
        session.id,
        expect.objectContaining({ status: "failed" }),
      );

      timeoutManager.stopTimeoutCheck();
      vi.useRealTimers();
    });

    it("does not kill sessions with recent activity", async () => {
      vi.useFakeTimers();
      const timeoutManager = new SessionManager({
        sessionUpdater: apiClient,
        apiUrl: "http://localhost:3000",
        dataDir: "/tmp/orcy",
        sessionTimeoutSeconds: 10,
      });

      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });

      let capturedOnStdout: (data: string) => void = () => {};
      let capturedOnExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};
      spawnMock.mockImplementation((...args: unknown[]) => {
        const callbacks = (args as any[])[9] as {
          onStdout: typeof capturedOnStdout;
          onExit: typeof capturedOnExit;
        };
        capturedOnStdout = callbacks.onStdout;
        capturedOnExit = callbacks.onExit;
        return { pid: 333, child: makeMockChild(333) };
      });

      const session = await timeoutManager.startSession(
        makeClaim(),
        "agent-1",
        "key",
        "claude-code",
        "/bin/claude",
      );

      timeoutManager.startTimeoutCheck();

      vi.advanceTimersByTime(5_000);
      capturedOnStdout("still working...\n");

      vi.advanceTimersByTime(5_000);

      expect(session.status).toBe("running");

      capturedOnExit(0, null);

      timeoutManager.stopTimeoutCheck();
      vi.useRealTimers();
    });

    it("stops timeout check on shutdownAll", async () => {
      vi.useFakeTimers();
      const timeoutManager = new SessionManager({
        sessionUpdater: apiClient,
        apiUrl: "http://localhost:3000",
        dataDir: "/tmp/orcy",
        sessionTimeoutSeconds: 10,
      });

      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });
      spawnMock.mockReturnValue({ pid: 444, child: makeMockChild(444) });

      try {
        await timeoutManager.startSession(
          makeClaim(),
          "agent-1",
          "key",
          "claude-code",
          "/bin/claude",
        );

        const timerCount = vi.getTimerCount();
        timeoutManager.startTimeoutCheck();
        expect(vi.getTimerCount()).toBe(timerCount + 1);
        await timeoutManager.shutdownAll();
        const writesAtShutdown = updateSessionMock.mock.calls.length;
        const signalsAtShutdown = terminateProcessMock.mock.calls.length;

        await vi.advanceTimersByTimeAsync(10_000);
        expect(vi.getTimerCount()).toBe(timerCount);
        expect(updateSessionMock).toHaveBeenCalledTimes(writesAtShutdown);
        expect(terminateProcessMock).toHaveBeenCalledTimes(signalsAtShutdown);
        expect(updateSessionMock).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ lastProgress: expect.stringContaining("timed out") }),
        );
      } finally {
        timeoutManager.stopTimeoutCheck();
        vi.useRealTimers();
      }
    });
  });

  describe("shutdown release behavior (P2 — daemon-worker contract)", () => {
    it("releases sessions for ALL adapters on shutdown, with no fail path", async () => {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });
      spawnMock.mockReturnValue({ pid: 555, child: makeMockChild(555) });

      await manager.startSession(makeClaim(), "agent-1", "key", "claude-code", "/bin/claude");

      await manager.shutdownAll();

      // P2: the supportsResume split is dead code (all five adapters return
      // false) — shutdown releases in-flight sessions for EVERY adapter; the
      // terminal `released` write carries the existing recovery effects
      // server-side (on_fail gates, FailureContext, spawn) with no retry burn.
      expect(updateSessionMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: "released" }),
      );
      const statuses = updateSessionMock.mock.calls
        .map((call) => (call[1] as { status?: string }).status)
        .filter((s): s is string => typeof s === "string");
      expect(statuses).not.toContain("failed");
    });
  });

  describe("worktree auto-cleanup on completion", () => {
    it("invokes cleanupOwnedWorkdir on exit 0 when autoCleanup is true and skips it when false or failed", async () => {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });

      let capturedOnExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};
      spawnMock.mockImplementation((...args: unknown[]) => {
        const callbacks = (args as any[])[9] as { onExit: typeof capturedOnExit };
        capturedOnExit = callbacks.onExit;
        return { pid: 111, child: makeMockChild(111) };
      });

      const session1 = await manager.startSession(
        makeClaim(),
        "agent-1",
        "key",
        "claude-code",
        "/bin/claude",
        "ds-1",
      );
      capturedOnExit(0, null);
      await vi.waitFor(() => expect(manager.getSession("ds-1")).toBeUndefined());

      expect(cleanupOwnedWorkdirMock).toHaveBeenCalledTimes(1);
      expect(session1.worktreeCleanup).toEqual({
        outcome: "removed",
        reason: "cleaned",
        message: "Worktree removed: /tmp/workdir",
      });

      cleanupOwnedWorkdirMock.mockClear();
      const disabledClaim = makeClaim();
      disabledClaim.worktreeSettings.autoCleanup = false;
      const session2 = await manager.startSession(
        disabledClaim,
        "agent-1",
        "key",
        "claude-code",
        "/bin/claude",
        "ds-2",
      );
      capturedOnExit(0, null);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(cleanupOwnedWorkdirMock).not.toHaveBeenCalled();
      expect(session2.worktreeCleanup).toMatchObject({
        outcome: "preserved",
        reason: "auto_cleanup_disabled",
      });

      cleanupOwnedWorkdirMock.mockRejectedValueOnce(new Error("unexpected git error"));
      const session3 = await manager.startSession(
        makeClaim(),
        "agent-1",
        "key",
        "claude-code",
        "/bin/claude",
        "ds-3",
      );
      capturedOnExit(0, null);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(session3.status).toBe("completed");
      expect(session3.worktreeCleanup).toMatchObject({
        outcome: "failed",
        reason: "remove_failed",
      });
      expect(updateSessionMock).toHaveBeenLastCalledWith(
        "ds-3",
        expect.objectContaining({
          status: "completed",
          lastProgress: expect.stringContaining("Worktree cleanup failed"),
        }),
      );
    });

    async function startExiting(id: string) {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({ path: "/tmp/workdir", branch: "task/task-001", worktreePath: "/tmp/workdir" });
      let capturedOnExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};
      spawnMock.mockImplementation((...args: unknown[]) => {
        capturedOnExit = (args as any[])[9].onExit;
        return { pid: 111, child: makeMockChild(111) };
      });
      await manager.startSession(makeClaim(), "agent-1", "key", "claude-code", "/bin/claude", id);
      return () => capturedOnExit(0, null);
    }
    it("shutdown waits for a pending cleanup so the completed outcome is sent before the stop returns", async () => {
      let answerCleanup: (value: unknown) => void = () => {};
      cleanupOwnedWorkdirMock.mockImplementationOnce(() => new Promise((resolvePromise) => { answerCleanup = resolvePromise; }));
      const exit = await startExiting("ds-stop-wait");
      exit();
      let stopped = false;
      const stop = manager.shutdownAll().then(() => { stopped = true; });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(stopped).toBe(false);
      answerCleanup({ outcome: "removed", reason: "cleaned", message: "Worktree removed: /tmp/workdir" });
      await stop;
      expect(stopped).toBe(true);
      expect(updateSessionMock).toHaveBeenLastCalledWith(
        "ds-stop-wait",
        expect.objectContaining({ status: "completed", lastProgress: expect.stringContaining("Worktree removed:") }),
      );
    });
    it("shutdown returns at the bound when a cleanup never answers", async () => {
      cleanupOwnedWorkdirMock.mockImplementationOnce(() => new Promise(() => {}));
      const exit = await startExiting("ds-stop-bound");
      exit();
      vi.useFakeTimers();
      try {
        let stopped = false;
        const stop = manager.shutdownAll().then(() => { stopped = true; });
        await vi.advanceTimersByTimeAsync(4999);
        expect(stopped).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await stop;
        expect(stopped).toBe(true);
      } finally { vi.useRealTimers(); }
    });

    it("shutdown returns as soon as the releases end when they already used up the bound", async () => {
      cleanupOwnedWorkdirMock.mockImplementationOnce(() => new Promise(() => {}));
      const exit = await startExiting("ds-bound-exit");
      exit();
      await startExiting("ds-bound-running");
      vi.useFakeTimers();
      try {
        let stopped = false;
        const stop = manager.shutdownAll(() => new Promise<void>((resolveRelease) => setTimeout(resolveRelease, 6000))).then(() => { stopped = true; });
        await vi.advanceTimersByTimeAsync(6000);
        expect(stopped).toBe(true);
        await stop;
      } finally { vi.useRealTimers(); }
    });

    it("never exceeds the 10000-char lastProgress cap even when cleanup message leaves a 1-2 char budget", async () => {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({
        path: "/tmp/workdir",
        branch: "task/task-001",
        worktreePath: "/tmp/workdir",
      });

      const longCleanupMessage = "W".repeat(9997); // leaves budget = 10000 - 9997 - 1 = 2
      cleanupOwnedWorkdirMock.mockResolvedValueOnce({
        outcome: "removed",
        reason: "cleaned",
        message: longCleanupMessage,
      });

      let capturedOnStdout: (data: string) => void = () => {};
      let capturedOnExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};
      spawnMock.mockImplementation((...args: unknown[]) => {
        const callbacks = (args as any[])[9] as {
          onStdout: typeof capturedOnStdout;
          onExit: typeof capturedOnExit;
        };
        capturedOnStdout = callbacks.onStdout;
        capturedOnExit = callbacks.onExit;
        return { pid: 111, child: makeMockChild(111) };
      });

      const session = await manager.startSession(
        makeClaim(),
        "agent-1",
        "key",
        "claude-code",
        "/bin/claude",
        "ds-cap",
      );
      capturedOnStdout("ABCDEFGHIJ");
      capturedOnExit(0, null);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(session.lastProgress).toBe(`AB\n${longCleanupMessage}`);
      expect(session.lastProgress!.length).toBe(10_000);
    });
  });

  describe("captured progress", () => {
    const EXECUTION_TOKEN = "11111111-2222-4333-8444-555555555555";
    const AGENT_KEY = "123e4567-e89b-12d3-a456-426614174000-0123456789abcdef0123456789abcdef";
    const DAEMON_TOKEN = `daemon-${"a".repeat(48)}`;
    const ECHO = `key=${AGENT_KEY} daemon=${DAEMON_TOKEN} token=${EXECUTION_TOKEN}`;

    async function startCapturing(id: string) {
      validateWorktreeConfigMock.mockReturnValue(null);
      createWorkdirMock.mockReturnValue({ path: "/tmp/workdir", branch: "task/task-001", worktreePath: "/tmp/workdir" });
      let onStdout: (data: string) => void = () => {};
      let onExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};
      spawnMock.mockImplementation((...args: unknown[]) => {
        const callbacks = (args as any[])[9] as { onStdout: typeof onStdout; onExit: typeof onExit };
        onStdout = callbacks.onStdout;
        onExit = callbacks.onExit;
        return { pid: 111, child: makeMockChild(111) };
      });
      const claim = { ...makeClaim(), task: { ...makeClaim().task, executionToken: EXECUTION_TOKEN } };
      const session = await manager.startSession(claim as never, "agent-1", AGENT_KEY, "claude-code", "/bin/claude", id);
      return { session, emit: (data: string) => onStdout(data), exit: (code: number) => onExit(code, null) };
    }

    const expectClean = (value: string | null | undefined) => {
      expect(value).not.toContain(AGENT_KEY);
      expect(value).not.toContain(DAEMON_TOKEN);
      expect(value).not.toContain(EXECUTION_TOKEN);
    };

    it("stores an innocent line unchanged", async () => {
      const { session, emit } = await startCapturing("ds-clean");
      emit("Building the thing");
      expect(session.lastProgress).toBe("Building the thing");
    });

    it("captures none of the credentials a worker echoes", async () => {
      const { session, emit } = await startCapturing("ds-echo");
      emit(ECHO);
      expectClean(session.lastProgress);
      expect(session.lastProgress).toContain("[REDACTED]");
    });

    it("sends none of them in the heartbeat body", async () => {
      const { session, emit } = await startCapturing("ds-heartbeat");
      emit(ECHO);
      const heartbeat = vi.fn().mockResolvedValue(undefined);
      await new HttpHeartbeatStrategy({ heartbeat } as never).sendHeartbeat("daemon-1", [], [session]);
      expectClean(heartbeat.mock.calls[0][1][0].lastProgress);
    });

    it("sends none of them in the terminal write without retention", async () => {
      const { emit, exit } = await startCapturing("ds-terminal");
      emit(ECHO);
      exit(1);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expectClean(updateSessionMock.mock.calls.at(-1)?.[1]?.lastProgress);
    });

    it("cuts output longer than the bound to 10000 characters at capture", async () => {
      const { session, emit } = await startCapturing("ds-long");
      emit("x".repeat(10_001));
      expect(session.lastProgress).toHaveLength(10_000);
    });
  });
});
