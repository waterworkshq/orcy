import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, chmodSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createWorkdir, cleanupOwnedWorkdir, removeWorkdir } from "../src/workdir.js";

const REAL_GIT = (process.env.PATH ?? "")
  .split(":")
  .map((d) => join(d, "git"))
  .find((p) => existsSync(p))!;
const TASK_ID = "01234567-89ab-cdef-0123-456789abcdef";
const BRANCH = `task/${TASK_ID}`;

function git(args: string[], cwd: string) {
  return execFileSync(REAL_GIT, args, { cwd, encoding: "utf-8" });
}

function wrapperScript(hang: boolean): string {
  return `#!/bin/sh
echo "$@" >> "\${GIT_WRAPPER_LOG:-/dev/null}"
${hang ? `match=0
case "$GIT_HANG" in
  worktree-add) [ "$1 $2" = "worktree add" ] && match=1 ;;
  worktree-list) [ "$1 $2" = "worktree list" ] && match=1 ;;
  status) [ "$1" = "status" ] && match=1 ;;
  status-pipe) [ "$1" = "status" ] && match=1 ;;
  worktree-remove) [ "$1 $2" = "worktree remove" ] && match=1 ;;
esac
if [ "$match" = 1 ]; then
  [ "$GIT_IGNORE_TERM" = 1 ] && trap '' TERM
  [ "$GIT_HANG" = "status-pipe" ] && (sleep 5) &
  while :; do sleep 0.2; done
fi
` : `if [ "$GIT_FAIL_REMOVE" = 1 ] && [ "$1 $2" = "worktree remove" ]; then exit 1; fi
`}
exec "${REAL_GIT}" "$@"
`;
}

describe("workdir git bounds (real child processes)", () => {
  let root: string, repo: string, worktreePath: string, logPath: string;
  let hangDir: string, normalDir: string, savedEnv: NodeJS.ProcessEnv;

  function setupRepoAndWorktree() {
    git(["init", "-q", "-b", "main"], root);
    git(["config", "user.email", "t@example.com"], repo);
    git(["config", "user.name", "T"], repo);
    writeFileSync(join(repo, "f.txt"), "hi\n");
    git(["add", "."], repo);
    git(["commit", "-qm", "init"], repo);
    git(["worktree", "add", "-q", worktreePath, "-b", BRANCH], repo);
  }
  function useWrapper(dir: string, extra: Record<string, string>) {
    process.env.PATH = `${dir}:${savedEnv.PATH}`;
    process.env.GIT_WRAPPER_LOG = logPath;
    Object.assign(process.env, extra);
  }
  const bounds = { commandMs: 300, graceMs: 150, cleanupBudgetMs: 5000 };
  const ws = () => ({ worktreePath, repoPath: repo, branch: BRANCH, habitatId: "habitat1", taskId: TASK_ID });

  const ENV_KEYS = ["PATH", "GIT_HANG", "GIT_IGNORE_TERM", "GIT_FAIL_REMOVE", "GIT_WRAPPER_LOG"] as const;

  beforeEach(() => {
    savedEnv = {};
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    for (const k of ENV_KEYS) delete process.env[k];
    root = mkdtempSync(join(tmpdir(), "orcy-bounds-"));
    repo = join(root, "repo");
    worktreePath = join(root, `task-${TASK_ID.slice(0, 8)}`);
    logPath = join(root, "git.log");
    hangDir = join(root, "hang-bin");
    normalDir = join(root, "bin");
    mkdirSync(hangDir); mkdirSync(normalDir); mkdirSync(repo, { recursive: true });
    writeFileSync(logPath, "");
    for (const [dir, script] of [[hangDir, wrapperScript(true)], [normalDir, wrapperScript(false)]] as const) {
      const p = join(dir, "git"); writeFileSync(p, script); chmodSync(p, 0o755);
    }
  });
  afterEach(() => {
    // Restore per-key: wholesale `process.env = ...` replacement stops later
    // children from seeing PATH/GIT_HANG updates on some Node 24 builds.
    for (const k of ENV_KEYS) {
      const v = savedEnv[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  });

  it("creation whose first worktree add never answers settles at the bound, runs no fallback, names command and bound", { timeout: 15000 }, () => {
    setupRepoAndWorktree();
    rmSync(worktreePath, { recursive: true, force: true });
    git(["worktree", "prune"], repo);
    useWrapper(hangDir, { GIT_HANG: "worktree-add" });
    const claim: any = { task: { id: TASK_ID, habitatId: "habitat1" }, worktreeSettings: { repoPath: repo, branchPrefix: "task/", autoCleanup: true } };
    const start = Date.now();
    expect(() => createWorkdir(claim, undefined, { commandMs: 300 })).toThrow(/git worktree add.*300ms/);
    expect(Date.now() - start).toBeLessThan(4000);
    const adds = readFileSync(logPath, "utf-8").split("\n").filter((l) => l.startsWith("worktree add"));
    expect(adds).toHaveLength(1);
  });

  it("cleanup whose git status never answers fails closed with remove_failed and leaves the worktree", { timeout: 15000 }, async () => {
    setupRepoAndWorktree();
    useWrapper(hangDir, { GIT_HANG: "status" });
    const result = await cleanupOwnedWorkdir(ws(), bounds);
    expect(result).toMatchObject({ outcome: "failed", reason: "remove_failed" });
    expect(result.message).toMatch(/git status.*300ms/);
    expect(existsSync(worktreePath)).toBe(true);
  });

  it("cleanup whose inspection never answers is preserved unverified and names command and bound", { timeout: 15000 }, async () => {
    setupRepoAndWorktree();
    useWrapper(hangDir, { GIT_HANG: "worktree-list" });
    const result = await cleanupOwnedWorkdir(ws(), bounds);
    expect(result).toMatchObject({ outcome: "preserved", reason: "unverified_ownership" });
    expect(result.message).toMatch(/git worktree list.*300ms/);
    expect(existsSync(worktreePath)).toBe(true);
  });

  it("a wrapper ignoring SIGTERM is ended by the SIGKILL escalation within bound plus grace", { timeout: 15000 }, async () => {
    setupRepoAndWorktree();
    useWrapper(hangDir, { GIT_HANG: "status", GIT_IGNORE_TERM: "1" });
    const start = Date.now();
    const result = await cleanupOwnedWorkdir(ws(), { commandMs: 300, graceMs: 200, cleanupBudgetMs: 5000 });
    const elapsed = Date.now() - start;
    expect(result.reason).toBe("remove_failed");
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(elapsed).toBeLessThan(2500);
  });

  it("whole-cleanup budget settles a hanging status and names the budget", { timeout: 15000 }, async () => {
    setupRepoAndWorktree();
    useWrapper(hangDir, { GIT_HANG: "status", GIT_IGNORE_TERM: "1" });
    const start = Date.now();
    const result = await cleanupOwnedWorkdir(ws(), { commandMs: 3000, graceMs: 100, cleanupBudgetMs: 400 });
    expect(Date.now() - start).toBeLessThan(2000);
    expect(result).toMatchObject({ outcome: "failed", reason: "remove_failed" });
    expect(result.message).toMatch(/budget of 400ms/);
    expect(existsSync(worktreePath)).toBe(true);
  });

  it("cleanup whose worktree remove never answers fails with remove_failed and leaves the worktree", { timeout: 15000 }, async () => {
    setupRepoAndWorktree();
    useWrapper(hangDir, { GIT_HANG: "worktree-remove" });
    const result = await cleanupOwnedWorkdir(ws(), bounds);
    expect(result).toMatchObject({ outcome: "failed", reason: "remove_failed" });
    expect(result.message).toMatch(/git worktree remove.*300ms/);
    expect(existsSync(worktreePath)).toBe(true);
  });

  it("cleanup settles at bound plus grace even when a descendant holds the pipes open", { timeout: 15000 }, async () => {
    setupRepoAndWorktree();
    useWrapper(hangDir, { GIT_HANG: "status-pipe" });
    const start = Date.now();
    const result = await cleanupOwnedWorkdir(ws(), { commandMs: 300, graceMs: 150, cleanupBudgetMs: 5000 });
    expect(Date.now() - start).toBeLessThan(2500);
    expect(result).toMatchObject({ outcome: "failed", reason: "remove_failed" });
  });

  it("removeWorkdir answers false when the git removal failed", { timeout: 15000 }, () => {
    setupRepoAndWorktree();
    useWrapper(normalDir, { GIT_FAIL_REMOVE: "1" });
    expect(removeWorkdir(worktreePath, repo, { commandMs: 300 })).toBe(false);
  });
});
