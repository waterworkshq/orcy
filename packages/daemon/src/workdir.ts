import { execFile, execFileSync } from "node:child_process";
import { access, lstat, open, realpath, rm } from "node:fs/promises";
import {
  existsSync,
  rmSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import type {
  ClaimResult,
  WorkdirResult,
  WorktreeCleanupStatus,
} from "./types.js";
import { WorkdirError } from "@orcy/shared";
import { redact } from "./redact.js";
export { WorkdirError } from "@orcy/shared";

/** Ownership descriptor required to safely verify and auto-clean a session's git worktree. */
export interface OwnedWorktree {
  worktreePath: string;
  repoPath: string;
  branch: string;
  habitatId: string;
  taskId: string;
  dataDir?: string;
}

/** Per-command bound for every git call made for a task worktree. */
export const GIT_COMMAND_BOUND_MS = 10_000;
/** Async grace after SIGTERM before SIGKILL ends a stalled git call. */
export const GIT_KILL_GRACE_MS = 2_000;
/** Whole-cleanup budget for one `cleanupOwnedWorkdir` call. */
export const CLEANUP_BUDGET_MS = 30_000;

/** Optional bound overrides (tests pass small bounds; production callers use the defaults). */
export interface WorkdirGitBounds {
  commandMs?: number;
  graceMs?: number;
  cleanupBudgetMs?: number;
}

class GitTimeoutError extends Error {
  readonly isGitTimeout = true;
  constructor(
    readonly command: string,
    readonly boundMs: number,
    readonly budgetMs?: number,
  ) {
    super(
      budgetMs !== undefined
        ? boundMs > 0
          ? `git ${command} exceeded cleanup budget of ${budgetMs}ms (timed out after ${boundMs}ms)`
          : `git ${command} exceeded cleanup budget of ${budgetMs}ms (no budget remaining)`
        : `git ${command} timed out after ${boundMs}ms`,
    );
    this.name = "GitTimeoutError";
  }
}

function isGitTimeout(err: unknown): err is GitTimeoutError {
  return err instanceof GitTimeoutError;
}

const SAFE_BRANCH_RE = /^[a-zA-Z0-9._/-]+$/;
const WINDOWS_DRIVE_PATH_RE = /^(?:[a-zA-Z]:[/\\]|\\\\)/;
const WINDOWS_DRIVE_PATH_DETAIL =
  "must be an absolute path starting with '/' (native Windows paths are not supported by daemon worktree sessions)";

function validateRepoPath(repoPath: string): string {
  if (!repoPath || typeof repoPath !== "string") {
    throw new WorkdirError("repoPath must be a non-empty string");
  }
  if (!repoPath.startsWith("/")) {
    throw new WorkdirError(
      WINDOWS_DRIVE_PATH_RE.test(repoPath)
        ? `repoPath ${WINDOWS_DRIVE_PATH_DETAIL}`
        : "repoPath must be an absolute path",
    );
  }
  const resolved = resolve(repoPath);
  if (resolved !== repoPath.replace(/\/+$/, "")) {
    throw new WorkdirError("repoPath contains path traversal segments");
  }
  return resolved;
}

function validateBranchPrefix(prefix: string): string {
  if (!prefix || typeof prefix !== "string") {
    throw new WorkdirError("branchPrefix must be a non-empty string");
  }
  if (!SAFE_BRANCH_RE.test(prefix)) {
    throw new WorkdirError(
      "branchPrefix contains disallowed characters (only alphanumeric, dash, underscore, dot, slash allowed)",
    );
  }
  return prefix;
}

function validateWorktreeSettings(settings: NonNullable<ClaimResult["worktreeSettings"]>): {
  repoPath: string;
  branchPrefix: string;
} {
  const repoPath = validateRepoPath(settings.repoPath);
  const branchPrefix = validateBranchPrefix(settings.branchPrefix);
  return { repoPath, branchPrefix };
}

function computeWorktreePath(repoPath: string, taskId: string): string {
  const shortId = taskId.slice(0, 8);
  const parentDir = resolve(repoPath, "..");
  const worktreePath = join(parentDir, `task-${shortId}`);
  const resolved = resolve(worktreePath);
  if (!resolved.startsWith(parentDir + sep) && resolved !== parentDir) {
    throw new WorkdirError("generated worktree path escapes parent directory");
  }
  return resolved;
}

function gitExec(args: string[], cwd: string, bounds?: WorkdirGitBounds): string {
  const commandMs = bounds?.commandMs ?? GIT_COMMAND_BOUND_MS;
  try {
    // Synchronous path: SIGKILL at the bound — a sync caller cannot wait out a grace period.
    return execFileSync("git", args, {
      cwd,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: commandMs,
      killSignal: "SIGKILL",
    });
  } catch (err) {
    if ((err as { code?: string })?.code === "ETIMEDOUT") {
      throw new GitTimeoutError(args.join(" "), commandMs);
    }
    throw err;
  }
}

function gitExecAsync(
  args: string[],
  cwd: string,
  bounds?: WorkdirGitBounds,
  deadlineMs?: number,
): Promise<string> {
  const commandMs = bounds?.commandMs ?? GIT_COMMAND_BOUND_MS;
  const graceMs = bounds?.graceMs ?? GIT_KILL_GRACE_MS;
  const budgetMs = bounds?.cleanupBudgetMs ?? CLEANUP_BUDGET_MS;
  let effectiveMs = commandMs;
  let overBudget = false;
  if (deadlineMs !== undefined) {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      return Promise.reject(new GitTimeoutError(args.join(" "), 0, budgetMs));
    }
    if (remaining < commandMs) {
      effectiveMs = remaining;
      overBudget = true;
    }
  }
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    let timedOut = false;
    let termTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTimers = () => {
      if (termTimer) clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
    };
    const child = execFile(
      "git",
      args,
      { cwd, encoding: "utf-8" },
      (error: Error | null, stdout: string) => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (error) {
          reject(timedOut ? new GitTimeoutError(args.join(" "), effectiveMs, overBudget ? budgetMs : undefined) : error);
        } else {
          resolvePromise(stdout);
        }
      },
    );
    if (settled) return; // synchronous mock callbacks settle before timers exist
    termTimer = setTimeout(() => {
      timedOut = true;
      try { child?.kill?.("SIGTERM"); } catch {}
      killTimer = setTimeout(() => {
        try { child?.kill?.("SIGKILL"); } catch {}
        // Settle at bound+grace even if a descendant holds stdio open past the kill.
        if (!settled) {
          settled = true;
          clearTimers();
          reject(new GitTimeoutError(args.join(" "), effectiveMs, overBudget ? budgetMs : undefined));
        }
      }, graceMs);
    }, effectiveMs);
  });
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function getWorkspacesBase(dataDir?: string): string {
  const base = dataDir ?? join(homedir(), ".orcy");
  return join(base, "workspaces");
}

/** Materialises a git worktree for a claimed task — validates settings and creates the worktree + branch. */
export function createWorkdir(claim: ClaimResult, _dataDir?: string, bounds?: WorkdirGitBounds): WorkdirResult {
  const settings = claim.worktreeSettings;
  if (!settings) {
    throw new WorkdirError(
      `Cannot create workdir: habitat has no gitWorktreeSettings for task ${claim.task.id}`,
    );
  }

  const { repoPath, branchPrefix } = validateWorktreeSettings(settings);
  const normalizedPrefix = branchPrefix.endsWith("/") ? branchPrefix : `${branchPrefix}/`;
  const branchName = `${normalizedPrefix}${claim.task.id}`;

  if (!SAFE_BRANCH_RE.test(branchName)) {
    throw new WorkdirError("generated branch name contains disallowed characters");
  }

  const worktreePath = computeWorktreePath(repoPath, claim.task.id);

  if (!existsSync(repoPath)) {
    throw new WorkdirError(`repoPath does not exist: ${repoPath}`);
  }

  try {
    try {
      gitExec(["worktree", "add", worktreePath, "-b", branchName], repoPath, bounds);
    } catch (err) {
      if (isGitTimeout(err)) throw err;
      gitExec(["worktree", "add", worktreePath, "-b", branchName, "--detach", "HEAD"], repoPath, bounds);
    }
  } catch (err) {
    if (isGitTimeout(err)) {
      throw new WorkdirError(`Failed to create git worktree: ${err.message}`);
    }
    try {
      const listing = gitExec(["branch", "--list", branchName], repoPath, bounds).trim();
      if (listing) {
        gitExec(["worktree", "add", worktreePath, branchName], repoPath, bounds);
      } else {
        throw new WorkdirError(`Failed to create git worktree at ${worktreePath}`);
      }
    } catch (inner) {
      throw new WorkdirError(
        `Failed to create git worktree: ${inner instanceof Error ? inner.message : String(inner)}`,
      );
    }
  }

  return {
    path: worktreePath,
    branch: branchName,
    worktreePath,
  };
}

/** Pure validator for the worktree settings on a {@link ClaimResult}; returns the first error message or `null` if usable. */
export function validateWorktreeConfig(claim: ClaimResult): string | null {
  if (!claim.worktreeSettings) {
    return `Habitat ${claim.task.habitatId} has no gitWorktreeSettings configured`;
  }

  try {
    validateWorktreeSettings(claim.worktreeSettings);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }

  if (!existsSync(claim.worktreeSettings.repoPath)) {
    return `repoPath does not exist: ${claim.worktreeSettings.repoPath}`;
  }

  return null;
}

interface WorktreeListEntry {
  path: string;
  branch?: string;
  bare?: boolean;
}

function parseWorktreeListPorcelain(output: string): WorktreeListEntry[] {
  const entries: WorktreeListEntry[] = [];
  let current: WorktreeListEntry | null = null;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = { path: line.slice("worktree ".length) };
    } else if (current) {
      if (line.startsWith("branch ")) {
        current.branch = line.slice("branch ".length);
      } else if (line === "bare") {
        current.bare = true;
      }
    }
  }
  if (current) entries.push(current);
  return entries;
}

async function safeRealpathAsync(targetPath: string): Promise<string | null> {
  try {
    return await realpath(targetPath);
  } catch {
    return null;
  }
}

async function hasInProgressGitOperationAsync(worktreePath: string, bounds?: WorkdirGitBounds, deadlineMs?: number): Promise<boolean> {
  const rawGitDir = (await gitExecAsync(["rev-parse", "--git-dir"], worktreePath, bounds, deadlineMs)).trim();
  const gitDir = resolve(worktreePath, rawGitDir);
  const markers = ["MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"];
  const found = await Promise.all(markers.map((marker) => pathExists(join(gitDir, marker))));
  return found.some(Boolean);
}

function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes(sep) &&
    !segment.includes("/") &&
    !segment.includes("\\")
  );
}

async function removeOwnedWorkspaceLinkAsync(workspace: OwnedWorktree): Promise<void> {
  const taskSegment = workspace.taskId.slice(0, 8);
  if (!isSafePathSegment(workspace.habitatId) || !isSafePathSegment(taskSegment)) return;
  const workspacesBase = resolve(getWorkspacesBase(workspace.dataDir));
  const linkPath = resolve(workspacesBase, workspace.habitatId, taskSegment);
  if (!linkPath.startsWith(workspacesBase + sep)) return;
  try {
    if (!(await pathExists(linkPath))) return;
    const linkStat = await lstat(linkPath);
    if (linkStat.isSymbolicLink()) return;
    const [realBase, realLink] = await Promise.all([
      safeRealpathAsync(workspacesBase),
      safeRealpathAsync(linkPath),
    ]);
    if (!realBase || !realLink || !realLink.startsWith(realBase + sep)) return;
    // Read through one open handle and confirm it is the file lstat saw, then
    // re-confirm the path still names that file immediately before unlinking
    // it while the handle is still open, so a swap cannot steer the removal.
    const handle = await open(linkPath, "r");
    try {
      const openedStat = await handle.stat();
      if (openedStat.ino !== linkStat.ino || openedStat.dev !== linkStat.dev) return;
      const target = (await handle.readFile("utf-8")).trim();
      if (target !== workspace.worktreePath) return;
      const currentStat = await lstat(linkPath);
      if (currentStat.isSymbolicLink() || currentStat.ino !== openedStat.ino || currentStat.dev !== openedStat.dev) return;
      await rm(linkPath, { force: true });
    } finally {
      await handle.close();
    }
  } catch {}
}

/**
 * Verifies workspace ownership and cleanliness, then removes only the owned
 * clean git worktree while preserving its Task branch and any uncommitted or
 * unverified workspaces.
 */
export async function cleanupOwnedWorkdir(workspace: OwnedWorktree, bounds?: WorkdirGitBounds): Promise<WorktreeCleanupStatus> {
  const deadlineMs = Date.now() + (bounds?.cleanupBudgetMs ?? CLEANUP_BUDGET_MS);
  const git = (args: string[], cwd: string) => gitExecAsync(args, cwd, bounds, deadlineMs);
  const preserved = (detail: string): WorktreeCleanupStatus => ({
    outcome: "preserved",
    reason: "unverified_ownership",
    message: `Worktree preserved (${detail}): ${workspace.worktreePath}`,
  });
  const unverified = (detail: string): WorktreeCleanupStatus =>
    preserved(`ownership could not be verified: ${detail}`);

  if (typeof workspace.worktreePath === "string" && WINDOWS_DRIVE_PATH_RE.test(workspace.worktreePath)) {
    return preserved(`worktreePath ${WINDOWS_DRIVE_PATH_DETAIL}`);
  }
  if (
    !workspace.worktreePath ||
    !workspace.worktreePath.startsWith("/") ||
    !workspace.taskId ||
    !workspace.habitatId ||
    !isSafePathSegment(workspace.habitatId) ||
    !isSafePathSegment(workspace.taskId.slice(0, 8)) ||
    !workspace.branch ||
    !SAFE_BRANCH_RE.test(workspace.branch)
  ) {
    return unverified("invalid workspace descriptor");
  }

  let repoPath: string;
  let expectedPath: string;
  try {
    repoPath = validateRepoPath(workspace.repoPath);
    expectedPath = computeWorktreePath(repoPath, workspace.taskId);
  } catch (err) {
    return typeof workspace.repoPath === "string" && WINDOWS_DRIVE_PATH_RE.test(workspace.repoPath)
      ? preserved(err instanceof Error ? err.message : `repoPath ${WINDOWS_DRIVE_PATH_DETAIL}`)
      : unverified("invalid repository path");
  }

  const resolvedWorktree = resolve(workspace.worktreePath);
  if (resolvedWorktree !== expectedPath) {
    return unverified("path does not match task workspace");
  }

  const [repoExists, worktreeExists] = await Promise.all([
    pathExists(repoPath),
    pathExists(resolvedWorktree),
  ]);
  if (!repoExists || !worktreeExists) {
    return unverified("workspace or repository path does not exist");
  }

  try {
    if ((await lstat(resolvedWorktree)).isSymbolicLink()) {
      return unverified("workspace path is a symlink");
    }
  } catch {
    return unverified("workspace stat failed");
  }

  const [realWorktree, realRepo, realParent] = await Promise.all([
    safeRealpathAsync(resolvedWorktree),
    safeRealpathAsync(repoPath),
    safeRealpathAsync(resolve(repoPath, "..")),
  ]);
  if (
    !realWorktree ||
    !realRepo ||
    !realParent ||
    realWorktree === realRepo ||
    realWorktree === realParent ||
    !realWorktree.startsWith(realParent + sep)
  ) {
    return unverified("workspace escapes repository parent directory");
  }

  let entries: WorktreeListEntry[];
  let worktreeTopLevel: string | null;
  let worktreeCommonDir: string | null;
  let repoCommonDir: string | null;
  try {
    entries = parseWorktreeListPorcelain(await git(["worktree", "list", "--porcelain"], repoPath));
    worktreeTopLevel = await safeRealpathAsync(
      (await git(["rev-parse", "--show-toplevel"], resolvedWorktree)).trim(),
    );
    worktreeCommonDir = await safeRealpathAsync(
      resolve(resolvedWorktree, (await git(["rev-parse", "--git-common-dir"], resolvedWorktree)).trim()),
    );
    repoCommonDir = await safeRealpathAsync(
      resolve(repoPath, (await git(["rev-parse", "--git-common-dir"], repoPath)).trim()),
    );
  } catch (err) {
    const detail = redact(err instanceof Error ? err.message : String(err));
    return unverified(`git worktree inspection failed: ${detail}`);
  }

  let linkedEntry: WorktreeListEntry | undefined;
  for (const entry of entries.slice(1)) {
    if ((await safeRealpathAsync(entry.path)) === realWorktree) {
      linkedEntry = entry;
      break;
    }
  }
  if (!linkedEntry || linkedEntry.bare || linkedEntry.branch !== `refs/heads/${workspace.branch}`) {
    return unverified("worktree is not registered to the expected repository and task branch");
  }

  if (worktreeTopLevel !== realWorktree || !worktreeCommonDir || worktreeCommonDir !== repoCommonDir) {
    return unverified("worktree git common dir does not match repository");
  }

  let dirty = false;
  try {
    const statusOut = await git(["status", "--porcelain", "--untracked-files=all"], resolvedWorktree);
    dirty = statusOut.trim().length > 0 || (await hasInProgressGitOperationAsync(resolvedWorktree, bounds, deadlineMs));
  } catch (err) {
    const detail = redact(err instanceof Error ? err.message : String(err));
    return {
      outcome: "failed",
      reason: "remove_failed",
      message: `Worktree cleanup failed for ${resolvedWorktree}: ${detail}`,
    };
  }

  if (dirty) {
    return {
      outcome: "preserved",
      reason: "uncommitted_changes",
      message: `Worktree preserved (uncommitted changes): ${resolvedWorktree}`,
    };
  }

  try {
    await git(["worktree", "remove", resolvedWorktree], repoPath);
  } catch (err) {
    const detail = redact(err instanceof Error ? err.message : String(err));
    return {
      outcome: "failed",
      reason: "remove_failed",
      message: `Worktree cleanup failed for ${resolvedWorktree}: ${detail}`,
    };
  }

  await removeOwnedWorkspaceLinkAsync({ ...workspace, worktreePath: resolvedWorktree });

  return {
    outcome: "removed",
    reason: "cleaned",
    message: `Worktree removed: ${resolvedWorktree} (branch ${workspace.branch} preserved)`,
  };
}

/** Tears down a worktree (and its branch) for a completed or released session; returns `true` on best-effort success. */
export function removeWorkdir(workdirPath: string, repoPath: string, bounds?: WorkdirGitBounds): boolean {
  try {
    let gitRemoveFailed = false;
    try {
      gitExec(["worktree", "remove", workdirPath, "--force"], repoPath, bounds);
    } catch {
      gitRemoveFailed = true;
      if (existsSync(workdirPath)) {
        const parentDir = resolve(repoPath, "..");
        const resolved = resolve(workdirPath);
        if (resolved.startsWith(parentDir + sep)) {
          rmSync(resolved, { recursive: true, force: true });
        }
      }
    }

    const branch = `task/${workdirPath.split("/").pop()?.replace("task-", "") ?? ""}`;
    try {
      if (SAFE_BRANCH_RE.test(branch)) {
        gitExec(["branch", "-D", branch], repoPath, bounds);
      }
    } catch {}

    return !gitRemoveFailed;
  } catch {
    return false;
  }
}
