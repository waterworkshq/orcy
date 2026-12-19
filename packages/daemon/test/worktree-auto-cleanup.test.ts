import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { SessionManager, createWorkdir, cleanupOwnedWorkdir } from "../src/index.js";
import type { ClaimResult } from "../src/types.js";

// Partial fs/promises mock (calls through) that can swap the workspace link for a
// new same-content file just before `open` or before the second link `lstat`.
const linkSwap = vi.hoisted(() => ({ linkPath: "", content: "", swapAt: "" as "" | "open" | "second-lstat", linkLstats: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  async function swapInLinkFile(): Promise<void> {
    const tmpPath = `${linkSwap.linkPath}.swap-tmp`;
    await actual.writeFile(tmpPath, linkSwap.content);
    await actual.unlink(linkSwap.linkPath);
    await actual.rename(tmpPath, linkSwap.linkPath);
  }
  return {
    ...actual,
    open: async (path: string, flags?: string) => {
      if (linkSwap.swapAt === "open" && path === linkSwap.linkPath) { linkSwap.swapAt = ""; await swapInLinkFile(); }
      const handle = await actual.open(path, flags);
      if (linkSwap.swapAt === "second-lstat" && path === linkSwap.linkPath) {
        // Phase trigger: swap after the handle has read the original link, so the
        // re-verification lstat is the check that sees the new file.
        linkSwap.swapAt = "";
        const originalReadFile = handle.readFile.bind(handle);
        (handle as unknown as { readFile: (...args: never[]) => Promise<unknown> }).readFile = async (...args: never[]) => {
          const out = await (originalReadFile as (...a: never[]) => Promise<unknown>)(...args);
          await swapInLinkFile();
          return out;
        };
      }
      return handle;
    },
    lstat: async (path: string) => actual.lstat(path),
  };
});

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function initRepo(repoPath: string): void {
  mkdirSync(repoPath, { recursive: true });
  git(["init", "-b", "main"], repoPath);
  git(["config", "user.email", "test@orcy.local"], repoPath);
  git(["config", "user.name", "Orcy Test"], repoPath);
  writeFileSync(join(repoPath, "README.md"), "# test\n", "utf8");
  git(["add", "."], repoPath);
  git(["commit", "-m", "init"], repoPath);
}

function makeClaim(
  taskId: string,
  repoPath: string,
  autoCleanup: boolean,
  branchPrefix = "task/",
): ClaimResult {
  return {
    daemonSessionId: `ds-${taskId.slice(0, 8)}`,
    task: {
      id: taskId,
      title: `Task ${taskId}`,
      description: null,
      missionId: "mission-1",
      habitatId: "habitat-1",
      priority: "high",
      requiredDomain: null,
      requiredCapabilities: [],
      executionToken: `tok-${taskId.slice(0, 8)}`,
    },
    worktreeSettings: {
      repoPath,
      branchPrefix,
      autoCleanup,
    },
  };
}

async function waitForIdle(manager: SessionManager, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  // activeCount falls at process exit, before the async cleanup settles; the session
  // leaves the live map only after its completion is recorded, so wait for both.
  const liveSessions = () => (manager as unknown as { sessions: Map<string, unknown> }).sessions;
  while ((manager.activeCount > 0 || liveSessions().size > 0) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (manager.activeCount > 0 || liveSessions().size > 0) {
    throw new Error(`waitForIdle timed out after ${timeoutMs}ms with ${manager.activeCount} active and ${liveSessions().size} live session(s)`);
  }
  await new Promise((resolve) => setTimeout(resolve, 25));
}

describe("daemon worktree auto-cleanup (real Git)", () => {
  let rootDir: string;
  let repoDir: string;
  let dataDir: string;
  let exitZeroCli: string;
  let exitOneCli: string;
  let commitCli: string;
  let dirtyCli: string;

  beforeEach(() => {
    linkSwap.linkPath = ""; linkSwap.content = ""; linkSwap.swapAt = ""; linkSwap.linkLstats = 0;
    rootDir = mkdtempSync(join(tmpdir(), "orcy-wt-autoclean-"));
    repoDir = join(rootDir, "repo");
    dataDir = join(rootDir, "data");
    initRepo(repoDir);

    exitZeroCli = join(rootDir, "cli-ok.mjs");
    writeFileSync(exitZeroCli, "#!/usr/bin/env node\nconsole.log('Done.');\nprocess.exit(0);\n", {
      mode: 0o755,
    });

    exitOneCli = join(rootDir, "cli-fail.mjs");
    writeFileSync(exitOneCli, "#!/usr/bin/env node\nconsole.error('Failed.');\nprocess.exit(1);\n", {
      mode: 0o755,
    });

    commitCli = join(rootDir, "cli-commit.mjs");
    writeFileSync(
      commitCli,
      `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
writeFileSync("deliverable.txt", "committed work\\n", "utf8");
execFileSync("git", ["add", "deliverable.txt"]);
execFileSync("git", ["commit", "-m", "agent commit"]);
console.log("Committed.");
process.exit(0);
`,
      { mode: 0o755 },
    );

    dirtyCli = join(rootDir, "cli-dirty.mjs");
    writeFileSync(
      dirtyCli,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync("uncommitted.txt", "wip\\n", "utf8");
console.log("Left uncommitted file.");
process.exit(0);
`,
      { mode: 0o755 },
    );
  });

  afterEach(() => {
    try {
      rmSync(rootDir, { recursive: true, force: true });
    } catch {}
  });

  // Git wrapper first on PATH: "delay-status"/"delay-remove" sleep 300 ms before that one
  // command, "fail" exits 1 for `worktree remove`; all calls reach real git.
  function installGitWrapper(mode: "delay-status" | "delay-remove" | "fail"): () => void {
    const realGit = process.env.PATH!.split(":").map((d) => join(d, "git")).find(existsSync)!;
    const wrapDir = join(rootDir, `wrap-${mode}`);
    mkdirSync(wrapDir, { recursive: true });
    const body =
      mode === "fail"
        ? 'if [ "$1" = "worktree" ] && [ "$2" = "remove" ]; then echo "forced remove failure" >&2; exit 1; fi\n'
        : mode === "delay-status"
          ? 'if [ "$1" = "status" ]; then sleep 0.3; fi\n'
          : 'if [ "$1" = "worktree" ] && [ "$2" = "remove" ]; then sleep 0.3; fi\n';
    writeFileSync(join(wrapDir, "git"), `#!/bin/sh\n${body}exec ${realGit} "$@"\n`);
    chmodSync(join(wrapDir, "git"), 0o755);
    const origPath = process.env.PATH;
    process.env.PATH = `${wrapDir}:${origPath}`;
    return () => { process.env.PATH = origPath; };
  }
  function ownedWorkspace(taskId: string) {
    const wt = createWorkdir(makeClaim(taskId, repoDir, true), dataDir);
    const input = { worktreePath: wt.worktreePath, repoPath: repoDir, branch: wt.branch, habitatId: "habitat-1", taskId, dataDir };
    return { ...wt, input };
  }

  it("removes clean owned worktree on completion when autoCleanup is true, preserves task branch SHA, and lets a second session for the same task succeed", async () => {
    const taskId = "11111111-2222-4333-8444-555555555555";
    const updates: Array<Record<string, unknown>> = [];
    const completions: Array<Record<string, unknown>> = [];
    const manager = new SessionManager({
      sessionUpdater: {
        async updateSession(id, data) {
          updates.push({ id, ...data });
        },
      },
      apiUrl: "http://127.0.0.1:0",
      dataDir,
      sessionTimeoutSeconds: 30,
      onSessionComplete: (session) => {
        completions.push({
          id: session.id,
          status: session.status,
          worktreeCleanup: session.worktreeCleanup,
          lastProgress: session.lastProgress,
        });
      },
    });

    const first = await manager.startSession(
      makeClaim(taskId, repoDir, true),
      "agent-1",
      "key-1",
      "claude-code",
      commitCli,
      "sess-1",
    );
    await waitForIdle(manager);

    expect(existsSync(first.workdir)).toBe(false);
    expect(existsSync(join(dataDir, "workspaces", "habitat-1", taskId.slice(0, 8)))).toBe(false);
    expect(git(["worktree", "list", "--porcelain"], repoDir)).not.toContain(first.workdir);
    const branchShaAfterFirst = git(["rev-parse", `task/${taskId}`], repoDir).trim();
    const mainSha = git(["rev-parse", "main"], repoDir).trim();
    expect(branchShaAfterFirst).not.toBe(mainSha);

    expect(completions[0]).toMatchObject({
      id: "sess-1",
      status: "completed",
      worktreeCleanup: { outcome: "removed", reason: "cleaned" },
    });
    expect(updates.at(-1)).toMatchObject({
      id: "sess-1",
      status: "completed",
      lastProgress: expect.stringContaining("Worktree removed:"),
    });

    const second = await manager.startSession(
      makeClaim(taskId, repoDir, true),
      "agent-1",
      "key-1",
      "claude-code",
      exitZeroCli,
      "sess-2",
    );
    expect(second.workdir).toBe(first.workdir);
    expect(existsSync(join(second.workdir, "deliverable.txt"))).toBe(true);
    await waitForIdle(manager);

    expect(existsSync(second.workdir)).toBe(false);
    expect(git(["rev-parse", `task/${taskId}`], repoDir).trim()).toBe(branchShaAfterFirst);
    expect(completions[1]).toMatchObject({
      id: "sess-2",
      status: "completed",
      worktreeCleanup: { outcome: "removed", reason: "cleaned" },
    });
  });

  it("preserves worktree when autoCleanup is false or non-boolean", async () => {
    const cases: Array<{ label: string; rawSetting: boolean; prefix: string }> = [
      { label: "false", rawSetting: false, prefix: "22222221" },
      { label: "undefined", rawSetting: undefined as unknown as boolean, prefix: "22222222" },
      { label: "string-true", rawSetting: "true" as unknown as boolean, prefix: "22222223" },
    ];
    for (const { label, rawSetting, prefix } of cases) {
      const taskId = `${prefix}-0000-4333-8444-555555555555`;
      const subRepo = join(rootDir, `case-${label}`, "repo");
      initRepo(subRepo);
      const completions: Array<Record<string, unknown>> = [];
      const manager = new SessionManager({
        sessionUpdater: { async updateSession() {} },
        apiUrl: "http://127.0.0.1:0",
        dataDir,
        sessionTimeoutSeconds: 30,
        onSessionComplete: (session) => {
          completions.push({ status: session.status, worktreeCleanup: session.worktreeCleanup });
        },
      });

      const session = await manager.startSession(
        makeClaim(taskId, subRepo, rawSetting),
        "agent-1",
        "key-1",
        "claude-code",
        exitZeroCli,
        `sess-${taskId}`,
      );
      await waitForIdle(manager);

      expect(existsSync(session.workdir)).toBe(true);
      expect(git(["worktree", "list", "--porcelain"], subRepo)).toContain(session.workdir);
      expect(completions[0]).toMatchObject({
        status: "completed",
        worktreeCleanup: { outcome: "preserved", reason: "auto_cleanup_disabled" },
      });
    }
  });

  it("preserves worktree and dirty files when uncommitted work exists", async () => {
    const taskId = "33333333-2222-4333-8444-555555555555";
    const updates: Array<Record<string, unknown>> = [];
    const manager = new SessionManager({
      sessionUpdater: {
        async updateSession(id, data) {
          updates.push({ id, ...data });
        },
      },
      apiUrl: "http://127.0.0.1:0",
      dataDir,
      sessionTimeoutSeconds: 30,
    });

    const session = await manager.startSession(
      makeClaim(taskId, repoDir, true),
      "agent-1",
      "key-1",
      "claude-code",
      dirtyCli,
      "sess-dirty",
    );
    await waitForIdle(manager);

    expect(existsSync(session.workdir)).toBe(true);
    expect(readFileSync(join(session.workdir, "uncommitted.txt"), "utf8")).toBe("wip\n");
    expect(updates.at(-1)).toMatchObject({
      id: "sess-dirty",
      status: "completed",
      lastProgress: expect.stringContaining("uncommitted changes"),
    });
  });

  it("removes a completed session's worktree when it holds only ignored files and preserves the branch SHA", async () => {
    const taskId = "33333334-2222-4333-8444-555555555555";
    const ignoredRepo = join(rootDir, "repo-ignored");
    initRepo(ignoredRepo);
    writeFileSync(join(ignoredRepo, ".gitignore"), "node_modules/\n.env\ndist/\n", "utf8");
    git(["add", ".gitignore"], ignoredRepo);
    git(["commit", "-m", "add gitignore"], ignoredRepo);

    const ignoredCli = join(rootDir, "cli-ignored-only.mjs");
    writeFileSync(
      ignoredCli,
      `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
writeFileSync(".env", "SECRET=1\\n", "utf8");
mkdirSync("node_modules/pkg", { recursive: true });
writeFileSync("node_modules/pkg/index.js", "x\\n", "utf8");
mkdirSync("dist", { recursive: true });
writeFileSync("dist/bundle.js", "built\\n", "utf8");
writeFileSync("work.txt", "committed\\n", "utf8");
execFileSync("git", ["add", "work.txt"]);
execFileSync("git", ["commit", "-m", "agent work"]);
process.exit(0);
`,
      { mode: 0o755 },
    );

    const completions: Array<Record<string, unknown>> = [];
    const manager = new SessionManager({
      sessionUpdater: { async updateSession() {} },
      apiUrl: "http://127.0.0.1:0",
      dataDir,
      sessionTimeoutSeconds: 30,
      onSessionComplete: (session) => {
        completions.push({ status: session.status, worktreeCleanup: session.worktreeCleanup });
      },
    });

    const session = await manager.startSession(
      makeClaim(taskId, ignoredRepo, true),
      "agent-1",
      "key-1",
      "claude-code",
      ignoredCli,
      "sess-ignored-only",
    );
    await waitForIdle(manager);

    const mainSha = git(["rev-parse", "main"], ignoredRepo).trim();
    const branchSha = git(["rev-parse", `refs/heads/task/${taskId}`], ignoredRepo).trim();
    expect(existsSync(session.workdir)).toBe(false);
    expect(git(["worktree", "list", "--porcelain"], ignoredRepo)).not.toContain(session.workdir);
    expect(branchSha).not.toBe(mainSha);
    expect(completions[0]).toMatchObject({
      status: "completed",
      worktreeCleanup: { outcome: "removed", reason: "cleaned" },
    });
  });

  it("preserves workspace when ownership cannot be established (wrong branch, foreign repo, or symlink)", async () => {
    const taskId = "44444444-2222-4333-8444-555555555555";
    const branchSwitchCli = join(rootDir, "cli-branch.mjs");
    writeFileSync(
      branchSwitchCli,
      `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
execFileSync("git", ["checkout", "-b", "unexpected-branch"]);
process.exit(0);
`,
      { mode: 0o755 },
    );

    const completions: Array<Record<string, unknown>> = [];
    const manager = new SessionManager({
      sessionUpdater: { async updateSession() {} },
      apiUrl: "http://127.0.0.1:0",
      dataDir,
      sessionTimeoutSeconds: 30,
      onSessionComplete: (session) => {
        completions.push({ status: session.status, worktreeCleanup: session.worktreeCleanup });
      },
    });

    const session = await manager.startSession(
      makeClaim(taskId, repoDir, true),
      "agent-1",
      "key-1",
      "claude-code",
      branchSwitchCli,
      "sess-unowned-branch",
    );
    await waitForIdle(manager);

    expect(existsSync(session.workdir)).toBe(true);
    expect(completions[0]).toMatchObject({
      status: "completed",
      worktreeCleanup: { outcome: "preserved", reason: "unverified_ownership" },
    });

    // Direct cleanupOwnedWorkdir checks for foreign repo and symlink replacement.
    const foreignRepo = join(rootDir, "foreign-repo");
    initRepo(foreignRepo);
    const foreignClaim = makeClaim("55555555-2222-4333-8444-555555555555", foreignRepo, true);
    const foreignWorkdir = createWorkdir(foreignClaim, dataDir);
    const foreignAttempt = await cleanupOwnedWorkdir({
      worktreePath: foreignWorkdir.worktreePath,
      repoPath: repoDir,
      branch: foreignWorkdir.branch,
      habitatId: "habitat-1",
      taskId: foreignClaim.task.id,
      dataDir,
    });
    expect(foreignAttempt.outcome).toBe("preserved");
    expect(foreignAttempt.reason).toBe("unverified_ownership");
    expect(existsSync(foreignWorkdir.worktreePath)).toBe(true);

    const victimDir = join(rootDir, "victim-dir");
    mkdirSync(victimDir, { recursive: true });
    writeFileSync(join(victimDir, "keep.txt"), "keep", "utf8");
    const symlinkPath = join(rootDir, "task-66666666");
    symlinkSync(victimDir, symlinkPath);
    const symlinkAttempt = await cleanupOwnedWorkdir({
      worktreePath: symlinkPath,
      repoPath: repoDir,
      branch: "task/66666666-2222-4333-8444-555555555555",
      habitatId: "habitat-1",
      taskId: "66666666-2222-4333-8444-555555555555",
      dataDir,
    });
    expect(symlinkAttempt).toMatchObject({
      outcome: "preserved",
      reason: "unverified_ownership",
    });
    expect(existsSync(join(victimDir, "keep.txt"))).toBe(true);

    // Traversal segments in habitatId/taskId must fail closed before joining workspace link paths.
    const traversalClaim = makeClaim("aaaaaaaa-1111-4333-8444-555555555555", repoDir, true);
    const traversalWorkdir = createWorkdir(traversalClaim, dataDir);
    const escapedTarget = join(rootDir, traversalClaim.task.id.slice(0, 8));
    writeFileSync(escapedTarget, traversalWorkdir.worktreePath, "utf8");
    const traversalAttempt = await cleanupOwnedWorkdir({
      worktreePath: traversalWorkdir.worktreePath,
      repoPath: repoDir,
      branch: traversalWorkdir.branch,
      habitatId: "../..",
      taskId: traversalClaim.task.id,
      dataDir,
    });
    expect(traversalAttempt).toMatchObject({
      outcome: "preserved",
      reason: "unverified_ownership",
    });
    expect(existsSync(escapedTarget)).toBe(true);
    expect(existsSync(traversalWorkdir.worktreePath)).toBe(true);
  });

  it("reports cleanup failures without breaking session finality", async () => {
    const taskId = "77777777-2222-4333-8444-555555555555";
    const lockCli = join(rootDir, "cli-lock.mjs");
    writeFileSync(
      lockCli,
      `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
execFileSync("git", ["worktree", "lock", process.cwd()]);
console.log("Locked worktree.");
process.exit(0);
`,
      { mode: 0o755 },
    );

    const updates: Array<Record<string, unknown>> = [];
    const completions: Array<Record<string, unknown>> = [];
    const manager = new SessionManager({
      sessionUpdater: {
        async updateSession(id, data) {
          updates.push({ id, ...data });
        },
      },
      apiUrl: "http://127.0.0.1:0",
      dataDir,
      sessionTimeoutSeconds: 30,
      onSessionComplete: (session) => {
        completions.push({
          status: session.status,
          worktreeCleanup: session.worktreeCleanup,
          lastProgress: session.lastProgress,
        });
      },
    });

    const session = await manager.startSession(
      makeClaim(taskId, repoDir, true),
      "agent-1",
      "key-1",
      "claude-code",
      lockCli,
      "sess-locked",
    );
    await waitForIdle(manager);

    try {
      expect(session.status).toBe("completed");
      expect(manager.activeCount).toBe(0);
      expect(existsSync(session.workdir)).toBe(true);
      expect(completions[0]).toMatchObject({
        status: "completed",
        worktreeCleanup: { outcome: "failed", reason: "remove_failed" },
      });
      expect(updates.at(-1)).toMatchObject({
        id: "sess-locked",
        status: "completed",
        lastProgress: expect.stringContaining("Worktree cleanup failed"),
      });
    } finally {
      git(["worktree", "unlock", session.workdir], repoDir);
    }
  });

  it("leaves concurrent and unrelated sibling workspaces untouched and preserves worktrees on failed/released sessions", async () => {
    const taskA = "88888888-2222-4333-8444-555555555555";
    const taskB = "99999999-2222-4333-8444-555555555555";
    const taskFail = "aaaaaaaa-2222-4333-8444-555555555555";
    const unrelatedDir = join(rootDir, "unrelated-workspace");
    mkdirSync(unrelatedDir, { recursive: true });
    writeFileSync(join(unrelatedDir, "notes.txt"), "do not touch\n", "utf8");

    // B runs until the stop file appears (15 s hard cap), so its lifetime does not
    // rest on a fixed duration the assertions race against.
    const bStopFile = join(rootDir, "b-stop");
    const slowCli = join(rootDir, "cli-slow.mjs");
    writeFileSync(
      slowCli,
      `#!/usr/bin/env node
import { existsSync } from "node:fs";
const startedAt = Date.now();
const timer = setInterval(() => {
  if (existsSync(${JSON.stringify(bStopFile)}) || Date.now() - startedAt > 15000) {
    clearInterval(timer);
    process.exit(0);
  }
}, 10);
`,
      { mode: 0o755 },
    );

    const manager = new SessionManager({
      sessionUpdater: { async updateSession() {} },
      apiUrl: "http://127.0.0.1:0",
      dataDir,
      sessionTimeoutSeconds: 30,
    });

    const sessionB = await manager.startSession(
      makeClaim(taskB, repoDir, true),
      "agent-2",
      "key-2",
      "claude-code",
      slowCli,
      "sess-b",
    );
    const sessionA = await manager.startSession(
      makeClaim(taskA, repoDir, true),
      "agent-1",
      "key-1",
      "claude-code",
      exitZeroCli,
      "sess-a",
    );

    // Wait for A to finish while B is still running. A's status leaves `running` before
    // its asynchronous removal ends, so also wait until the cleanup result is stored.
    const deadline = Date.now() + 2000;
    while ((sessionA.status === "running" || sessionA.worktreeCleanup === undefined) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    await new Promise((resolve) => setTimeout(resolve, 25));

    try {
      expect(existsSync(sessionA.workdir)).toBe(false);
      expect(existsSync(sessionB.workdir)).toBe(true);
      expect(existsSync(join(unrelatedDir, "notes.txt"))).toBe(true);
    } finally {
      writeFileSync(bStopFile, "stop\n");
    }

    await waitForIdle(manager);
    expect(existsSync(sessionB.workdir)).toBe(false);
    expect(existsSync(join(unrelatedDir, "notes.txt"))).toBe(true);

    const failedSession = await manager.startSession(
      makeClaim(taskFail, repoDir, true),
      "agent-1",
      "key-1",
      "claude-code",
      exitOneCli,
      "sess-fail",
    );
    await waitForIdle(manager);
    expect(failedSession.status).toBe("failed");
    expect(existsSync(failedSession.workdir)).toBe(true);
  });

  it("preserves Windows drive and UNC paths with platform diagnostic and keeps POSIX mismatch message", async () => {
    const base = { branch: "task/abcdef12-2222-4333-8444-555555555555", taskId: "abcdef12-2222-4333-8444-555555555555", dataDir };
    for (const [worktreePath, repoPath, habitatId] of [["C:\\Users\\name\\repo\\task-abcdef12", repoDir, "habitat-1"], ["C:\\Users\\name\\repo\\task-abcdef12", repoDir, "../.."], [join(rootDir, "task-abcdef12"), "C:\\Users\\name\\repo", "habitat-1"], ["\\\\fileserver\\share\\repo\\task-abcdef12", repoDir, "habitat-1"]]) {
      const res = await cleanupOwnedWorkdir({ ...base, worktreePath, repoPath, habitatId });
      expect(res).toMatchObject({ outcome: "preserved", reason: "unverified_ownership" });
      expect(res.message).toMatch(/must be an absolute path starting with '\/'.*native Windows paths are not supported/);
    }
    for (const [worktreePath, expected] of [[join(rootDir, "task-99999999"), "path does not match task workspace"], ["relative/task-abcdef12", "invalid workspace descriptor"]]) {
      expect(await cleanupOwnedWorkdir({ ...base, habitatId: "habitat-1", worktreePath, repoPath: repoDir })).toMatchObject({ outcome: "preserved", reason: "unverified_ownership", message: expect.stringContaining(expected) });
    }
    expect(existsSync(repoDir)).toBe(true);
  });

  async function expectTimerFiresDuring(mode: "delay-status" | "delay-remove", taskId: string) {
    const { input, worktreePath } = ownedWorkspace(taskId);
    const restore = installGitWrapper(mode);
    try {
      let timerFiredAt = -1;
      const startedAt = performance.now();
      const timer = setTimeout(() => { timerFiredAt = performance.now() - startedAt; }, 50);
      const result = await cleanupOwnedWorkdir(input);
      const firedBeforeAnswer = timerFiredAt >= 0;
      clearTimeout(timer);
      expect(firedBeforeAnswer).toBe(true);
      expect(timerFiredAt).toBeLessThan(200);
      expect(result).toMatchObject({ outcome: "removed", reason: "cleaned" });
      expect(existsSync(worktreePath)).toBe(false);
    } finally {
      restore();
    }
  }

  it("lets a 50 ms timer fire while `git status` sleeps 300 ms", async () => {
    await expectTimerFiresDuring("delay-status", "abababab-2222-4333-8444-555555555555");
  });

  it("lets a 50 ms timer fire while `worktree remove` sleeps 300 ms", async () => {
    await expectTimerFiresDuring("delay-remove", "cdcdcdcd-2222-4333-8444-555555555555");
  });

  it("answers failed with today's reason and message when `worktree remove` exits 1, worktree still there", async () => {
    const { input, worktreePath } = ownedWorkspace("cccccccc-2222-4333-8444-555555555555");
    const restore = installGitWrapper("fail");
    try {
      const result = await cleanupOwnedWorkdir(input);
      expect(result).toMatchObject({ outcome: "failed", reason: "remove_failed", message: expect.stringContaining("Worktree cleanup failed") });
      expect(result.message).toContain("forced remove failure");
      expect(existsSync(worktreePath)).toBe(true);
    } finally {
      restore();
    }
  });

  function seedLegacyLink(taskId: string, content: string): string {
    const linkDir = join(dataDir, "workspaces", "habitat-1");
    mkdirSync(linkDir, { recursive: true });
    const linkPath = join(linkDir, taskId.slice(0, 8));
    writeFileSync(linkPath, content);
    return linkPath;
  }

  async function cleanupWithLinkSwap(swapAt: "open" | "second-lstat", taskId: string) {
    const wt = createWorkdir(makeClaim(taskId, repoDir, true), dataDir);
    const linkPath = seedLegacyLink(taskId, wt.worktreePath);
    const before = lstatSync(linkPath);
    linkSwap.linkPath = linkPath; linkSwap.content = wt.worktreePath; linkSwap.swapAt = swapAt; linkSwap.linkLstats = 0;
    const result = await cleanupOwnedWorkdir({ worktreePath: wt.worktreePath, repoPath: repoDir, branch: wt.branch, habitatId: "habitat-1", taskId, dataDir });
    const after = existsSync(linkPath) ? lstatSync(linkPath) : null;
    return { result, linkPath, before, after, worktreePath: wt.worktreePath };
  }

  it("keeps the link when it is swapped for a new same-content file before the handle is opened", async () => {
    const { result, linkPath, before, after, worktreePath } = await cleanupWithLinkSwap("open", "dddddddd-2222-4333-8444-555555555555");
    expect(result).toMatchObject({ outcome: "removed", reason: "cleaned" });
    expect(after).not.toBeNull();
    expect([after!.ino, after!.dev]).not.toEqual([before.ino, before.dev]);
    expect(readFileSync(linkPath, "utf8")).toBe(worktreePath);
  });

  it("keeps the link when it is swapped for a new same-content file before the second identity check", async () => {
    const { result, linkPath, before, after, worktreePath } = await cleanupWithLinkSwap("second-lstat", "eeeeeeee-2222-4333-8444-555555555555");
    expect(result).toMatchObject({ outcome: "removed", reason: "cleaned" });
    expect(after).not.toBeNull();
    expect([after!.ino, after!.dev]).not.toEqual([before.ino, before.dev]);
    expect(readFileSync(linkPath, "utf8")).toBe(worktreePath);
  });

  it("keeps a link whose content names another path while reporting removed", async () => {
    const wt = createWorkdir(makeClaim("ffffffff-2222-4333-8444-555555555555", repoDir, true), dataDir);
    const linkPath = seedLegacyLink("ffffffff-2222-4333-8444-555555555555", "/somewhere/else\n");
    const result = await cleanupOwnedWorkdir({ worktreePath: wt.worktreePath, repoPath: repoDir, branch: wt.branch, habitatId: "habitat-1", taskId: "ffffffff-2222-4333-8444-555555555555", dataDir });
    expect(result).toMatchObject({ outcome: "removed", reason: "cleaned" });
    expect(readFileSync(linkPath, "utf8")).toBe("/somewhere/else\n");
  });
});
