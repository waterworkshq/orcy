import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execSync } from "node:child_process";
import { setTimeout as realSetTimeout } from "node:timers/promises";

const { updateSessionMock, heartbeatMock, heldCleanup } = vi.hoisted(() => ({
  updateSessionMock: vi.fn().mockResolvedValue(undefined),
  heartbeatMock: vi.fn().mockResolvedValue({ nextCheckInSeconds: 30 }),
  heldCleanup: { delayMs: 0, calls: 0 },
}));

// Partial workdir mock: every actual export stays intact; only
// cleanupOwnedWorkdir gains an optional real-timer hold (enabled by the two
// completed-session cases) before delegating to the real cleanup.
vi.mock("../src/workdir.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/workdir.js")>();
  const { setTimeout: delay } = await import("node:timers/promises");
  return {
    ...actual,
    cleanupOwnedWorkdir: async (...args: Parameters<typeof actual.cleanupOwnedWorkdir>) => {
      if (heldCleanup.delayMs > 0) {
        heldCleanup.calls += 1;
        await delay(heldCleanup.delayMs);
      }
      return actual.cleanupOwnedWorkdir(...args);
    },
  };
});

vi.mock("../src/api-client.js", () => ({
  DaemonApiClient: vi.fn().mockImplementation(() => ({
    updateSession: updateSessionMock,
    heartbeat: heartbeatMock,
    claimNext: vi.fn().mockResolvedValue(null),
    setDaemonToken: vi.fn(),
  })),
}));

import { SessionManager } from "../src/session/manager.js";
import { PollLoop } from "../src/poll-loop.js";
import { recoverSessions } from "../src/recovery.js";
import type { ClaimResult, RegisteredAgent } from "../src/types.js";

let workDir: string;
let fakeCliPath: string;
let fakeFailCliPath: string;
let gitRepo: string;

// Polls on real timers (node:timers/promises), so it observes settlement
// without advancing any fake clock a test has installed.
async function waitForSettlement(predicate: () => boolean, description: string): Promise<void> {
  const pollMs = 10;
  const timeoutMs = 3000;
  for (let waited = 0; !predicate(); waited += pollMs) {
    if (waited >= timeoutMs) throw new Error(`Timed out waiting for ${description}`);
    await realSetTimeout(pollMs);
  }
}

function makeClaim(taskId = "task-00000001-0000-0000-0000-000000000000"): ClaimResult {
  return {
    task: {
      id: taskId,
      title: "Fix auth bug",
      description: "The login page crashes",
      missionId: "miss-00000000-0000-0000-0000-000000000001",
      habitatId: "hab-00000000-0000-0000-0000-000000000001",
      priority: "high",
      requiredDomain: null,
      requiredCapabilities: [],
    },
    worktreeSettings: {
      repoPath: gitRepo,
      branchPrefix: "task/",
      autoCleanup: true,
    },
  };
}

function makeAgent(binPath?: string): RegisteredAgent {
  return {
    id: "agent-00000000-0000-0000-0000-000000000001",
    name: "daemon-test-0",
    type: "claude-code",
    apiKey: "test-api-key-00000000000000000000000000000000000000000000",
    binPath,
  };
}

function makeApiClient() {
  return {
    updateSession: updateSessionMock,
    heartbeat: heartbeatMock,
    claimNext: vi.fn().mockResolvedValue(null),
    getActiveSessions: vi.fn().mockResolvedValue([]),
    setDaemonToken: vi.fn(),
  };
}

beforeEach(() => {
  updateSessionMock.mockReset().mockResolvedValue(undefined);
  heartbeatMock.mockReset().mockResolvedValue({ nextCheckInSeconds: 30 });
  heldCleanup.delayMs = 0;
  heldCleanup.calls = 0;

  workDir = mkdtempSync(join(tmpdir(), "orcy-integ-"));

  fakeCliPath = join(workDir, "fake-cli");
  writeFileSync(
    fakeCliPath,
    `#!/usr/bin/env node
console.log("Starting task...");
console.log("Working on fix...");
console.log("Done.");
process.exit(0);
`,
    { mode: 0o755 },
  );

  fakeFailCliPath = join(workDir, "fake-cli-fail");
  writeFileSync(
    fakeFailCliPath,
    `#!/usr/bin/env node
console.error("Something went wrong");
process.exit(1);
`,
    { mode: 0o755 },
  );

  gitRepo = join(workDir, "repo");
  mkdirSync(gitRepo, { recursive: true });
  execSync("git init", { cwd: gitRepo });
  execSync("git config user.email test@test.com", { cwd: gitRepo });
  execSync("git config user.name Test", { cwd: gitRepo });
  writeFileSync(join(gitRepo, "README.md"), "test");
  execSync("git add .", { cwd: gitRepo });
  execSync("git commit -m init", { cwd: gitRepo });
});

afterEach(() => {
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {}
});

describe("integration: session lifecycle", () => {
  it("spawns fake CLI, captures output, and marks session completed on exit 0", async () => {
    heldCleanup.delayMs = 350;
    const apiClient = makeApiClient();
    const manager = new SessionManager({
      sessionUpdater: apiClient as any,
      apiUrl: "http://localhost:3000",
      dataDir: workDir,
      sessionTimeoutSeconds: 600,
    });

    const claim = makeClaim();
    const agent = makeAgent();

    const session = await manager.startSession(
      claim,
      agent.id,
      agent.apiKey,
      agent.type as any,
      fakeCliPath,
    );

    expect(session.status).toBe("running");
    expect(session.pid).toBeDefined();
    expect(manager.activeCount).toBe(1);

    await waitForSettlement(
      () =>
        updateSessionMock.mock.calls.some(
          ([id, payload]: unknown[]) =>
            id === session.id && (payload as { status?: string })?.status === "completed",
        ),
      "terminal completed status write for this session",
    );
    expect(heldCleanup.calls).toBeGreaterThanOrEqual(1);

    expect(session.status).toBe("completed");
    expect(session.lastProgress).toBeTruthy();
    expect(manager.activeCount).toBe(0);
    expect(updateSessionMock).toHaveBeenCalledWith(
      session.id,
      expect.objectContaining({ status: "completed" }),
    );
  });

  it("marks session failed when fake CLI exits non-zero", async () => {
    const apiClient = makeApiClient();
    const manager = new SessionManager({
      sessionUpdater: apiClient as any,
      apiUrl: "http://localhost:3000",
      dataDir: workDir,
      sessionTimeoutSeconds: 600,
    });

    const claim = makeClaim();
    const agent = makeAgent();

    const session = await manager.startSession(
      claim,
      agent.id,
      agent.apiKey,
      agent.type as any,
      fakeFailCliPath,
    );

    const deadline = Date.now() + 3000;
    while (session.status === "running" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    expect(session.status).toBe("failed");
    expect(updateSessionMock).toHaveBeenCalledWith(
      session.id,
      expect.objectContaining({ status: "failed" }),
    );
  });

  it("poll loop claims and starts a session for an idle agent", async () => {
    const apiClient = makeApiClient();
    const claim = makeClaim();
    apiClient.claimNext = vi.fn().mockResolvedValueOnce(claim).mockResolvedValue(null);

    const manager = new SessionManager({
      sessionUpdater: apiClient as any,
      apiUrl: "http://localhost:3000",
      dataDir: workDir,
      sessionTimeoutSeconds: 600,
    });

    const agent = makeAgent(fakeCliPath);

    const loop = new PollLoop({
      config: {
        apiUrl: "http://localhost:3000",
        registrationToken: null,
        name: "test",
        maxConcurrent: 2,
        pollIntervalSeconds: 600,
        heartbeatIntervalSeconds: 600,
        sessionTimeoutSeconds: 600,
        dataDir: workDir,
        habitatIds: ["hab-00000000-0000-0000-0000-000000000001"],
      },
      apiClient: apiClient as any,
      sessionManager: manager,
      agents: [agent],
    });

    (loop as any).running = true;
    await loop.tick();

    expect(apiClient.claimNext).toHaveBeenCalledWith(
      agent.id,
      "hab-00000000-0000-0000-0000-000000000001",
    );
    expect(manager.activeCount).toBe(1);
  });

  it("recovery marks orphaned sessions on startup", async () => {
    const apiClient = makeApiClient();
    apiClient.getActiveSessions = vi.fn().mockResolvedValue([
      {
        id: "s-00000000-0000-0000-0000-000000000001",
        agentId: "agent-00000000-0000-0000-0000-000000000001",
        taskId: "task-00000001-0000-0000-0000-000000000000",
        workdir: "/tmp/workdir",
      },
    ]);

    const results = await recoverSessions(apiClient as any, [makeAgent()]);

    expect(results).toHaveLength(1);
    expect(results[0].action).toBe("failed");
    expect(updateSessionMock).toHaveBeenCalledWith(
      "s-00000000-0000-0000-0000-000000000001",
      expect.objectContaining({ status: "failed" }),
    );
  });

  it("full flow: claim -> start -> complete -> heartbeat", async () => {
    heldCleanup.delayMs = 350;
    const apiClient = makeApiClient();
    const claim = makeClaim();
    apiClient.claimNext = vi.fn().mockResolvedValueOnce(claim).mockResolvedValue(null);

    const onSessionComplete = vi.fn();
    const manager = new SessionManager({
      sessionUpdater: apiClient as any,
      apiUrl: "http://localhost:3000",
      dataDir: workDir,
      sessionTimeoutSeconds: 600,
      onSessionComplete,
    });

    const agent = makeAgent(fakeCliPath);

    const loop = new PollLoop({
      config: {
        apiUrl: "http://localhost:3000",
        registrationToken: null,
        name: "test",
        maxConcurrent: 2,
        pollIntervalSeconds: 600,
        heartbeatIntervalSeconds: 600,
        sessionTimeoutSeconds: 600,
        dataDir: workDir,
        habitatIds: ["hab-00000000-0000-0000-0000-000000000001"],
      },
      apiClient: apiClient as any,
      sessionManager: manager,
      agents: [agent],
    });

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const tick = vi.spyOn(loop, "tick");
    try {
      loop.start();
      await tick.mock.results[0]?.value;

      expect(manager.activeCount).toBe(1);

      await waitForSettlement(
        () => onSessionComplete.mock.calls.length > 0,
        "onSessionComplete callback",
      );
      expect(heldCleanup.calls).toBeGreaterThanOrEqual(1);

      expect(manager.activeCount).toBe(0);
      expect(onSessionComplete).toHaveBeenCalled();
      const completedSession = onSessionComplete.mock.calls[0][0];
      expect(completedSession.status).toBe("completed");

      await vi.advanceTimersByTimeAsync(599_999);
      expect(heartbeatMock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(apiClient.claimNext).toHaveBeenCalledTimes(2);
      expect(heartbeatMock).toHaveBeenCalledExactlyOnceWith(
        [{ agentId: agent.id, status: "idle" }],
        [],
      );

      loop.stop();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(heartbeatMock).toHaveBeenCalledTimes(1);
    } finally {
      loop.stop();
      vi.useRealTimers();
      await manager.shutdownAll();
    }
  });
});
