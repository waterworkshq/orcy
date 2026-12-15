import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import type {
  ClaimResult,
  WorkdirResult,
  WorkdirGcOptions,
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

const SAFE_BRANCH_RE = /^[a-zA-Z0-9._/-]+$/;
const WINDOWS_DRIVE_PATH_RE = /^[a-zA-Z]:[/\\]/;
const WINDOWS_DRIVE_PATH_DETAIL =
  "must be an absolute path starting with '/' (native Windows paths are not supported by standalone daemon worktree sessions)";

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

function gitExec(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function getWorkspacesBase(dataDir?: string): string {
  const base = dataDir ?? join(homedir(), ".orcy");
  return join(base, "workspaces");
}

/** Materialises a git worktree for a claimed task — validates settings, creates the worktree + branch, and drops a workspace link. */
export function createWorkdir(claim: ClaimResult, dataDir?: string): WorkdirResult {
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
      gitExec(["worktree", "add", worktreePath, "-b", branchName], repoPath);
    } catch {
      gitExec(["worktree", "add", worktreePath, "-b", branchName, "--detach", "HEAD"], repoPath);
    }
  } catch {
    try {
      const listing = gitExec(["branch", "--list", branchName], repoPath).trim();
      if (listing) {
        gitExec(["worktree", "add", worktreePath, branchName], repoPath);
      } else {
        throw new WorkdirError(`Failed to create git worktree at ${worktreePath}`);
      }
    } catch (err) {
      throw new WorkdirError(
        `Failed to create git worktree: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const habitatDir = join(getWorkspacesBase(dataDir), claim.task.habitatId);
  if (!existsSync(habitatDir)) {
    mkdirSync(habitatDir, { recursive: true });
  }

  const linkPath = join(habitatDir, claim.task.id.slice(0, 8));
  try {
    writeFileSync(linkPath, worktreePath, "utf-8");
  } catch {}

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

function safeRealpath(targetPath: string): string | null {
  try {
    return realpathSync(targetPath);
  } catch {
    return null;
  }
}

function hasInProgressGitOperation(worktreePath: string): boolean {
  const rawGitDir = gitExec(["rev-parse", "--git-dir"], worktreePath).trim();
  const gitDir = resolve(worktreePath, rawGitDir);
  return (
    existsSync(join(gitDir, "MERGE_HEAD")) ||
    existsSync(join(gitDir, "REBASE_HEAD")) ||
    existsSync(join(gitDir, "CHERRY_PICK_HEAD")) ||
    existsSync(join(gitDir, "REVERT_HEAD")) ||
    existsSync(join(gitDir, "rebase-merge")) ||
    existsSync(join(gitDir, "rebase-apply"))
  );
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

function removeOwnedWorkspaceLink(workspace: OwnedWorktree): void {
  const taskSegment = workspace.taskId.slice(0, 8);
  if (!isSafePathSegment(workspace.habitatId) || !isSafePathSegment(taskSegment)) return;
  const workspacesBase = resolve(getWorkspacesBase(workspace.dataDir));
  const linkPath = resolve(workspacesBase, workspace.habitatId, taskSegment);
  if (!linkPath.startsWith(workspacesBase + sep)) return;
  try {
    if (!existsSync(linkPath)) return;
    if (lstatSync(linkPath).isSymbolicLink()) return;
    const realBase = safeRealpath(workspacesBase);
    const realLink = safeRealpath(linkPath);
    if (!realBase || !realLink || !realLink.startsWith(realBase + sep)) return;
    const target = readFileSync(linkPath, "utf-8").trim();
    if (target === workspace.worktreePath) {
      rmSync(linkPath, { force: true });
    }
  } catch {}
}

/**
 * Verifies workspace ownership and cleanliness, then removes only the owned
 * clean git worktree while preserving its Task branch and any uncommitted or
 * unverified workspaces.
 */
export function cleanupOwnedWorkdir(workspace: OwnedWorktree): WorktreeCleanupStatus {
  const preserved = (detail: string): WorktreeCleanupStatus => ({
    outcome: "preserved",
    reason: "unverified_ownership",
    message: `Worktree preserved (${detail}): ${workspace.worktreePath}`,
  });
  const unverified = (detail: string): WorktreeCleanupStatus =>
    preserved(`ownership could not be verified: ${detail}`);

  if (
    !workspace.worktreePath ||
    !workspace.taskId ||
    !workspace.habitatId ||
    !isSafePathSegment(workspace.habitatId) ||
    !isSafePathSegment(workspace.taskId.slice(0, 8)) ||
    !workspace.branch ||
    !SAFE_BRANCH_RE.test(workspace.branch)
  ) {
    return unverified("invalid workspace descriptor");
  }
  if (!workspace.worktreePath.startsWith("/")) {
    return WINDOWS_DRIVE_PATH_RE.test(workspace.worktreePath)
      ? preserved(`worktreePath ${WINDOWS_DRIVE_PATH_DETAIL}`)
      : unverified("invalid workspace descriptor");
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

  if (!existsSync(repoPath) || !existsSync(resolvedWorktree)) {
    return unverified("workspace or repository path does not exist");
  }

  try {
    if (lstatSync(resolvedWorktree).isSymbolicLink()) {
      return unverified("workspace path is a symlink");
    }
  } catch {
    return unverified("workspace stat failed");
  }

  const realWorktree = safeRealpath(resolvedWorktree);
  const realRepo = safeRealpath(repoPath);
  const realParent = safeRealpath(resolve(repoPath, ".."));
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
    entries = parseWorktreeListPorcelain(gitExec(["worktree", "list", "--porcelain"], repoPath));
    worktreeTopLevel = safeRealpath(gitExec(["rev-parse", "--show-toplevel"], resolvedWorktree).trim());
    worktreeCommonDir = safeRealpath(
      resolve(resolvedWorktree, gitExec(["rev-parse", "--git-common-dir"], resolvedWorktree).trim()),
    );
    repoCommonDir = safeRealpath(
      resolve(repoPath, gitExec(["rev-parse", "--git-common-dir"], repoPath).trim()),
    );
  } catch {
    return unverified("git worktree inspection failed");
  }

  const linkedEntry = entries
    .slice(1)
    .find((entry) => safeRealpath(entry.path) === realWorktree);
  if (!linkedEntry || linkedEntry.bare || linkedEntry.branch !== `refs/heads/${workspace.branch}`) {
    return unverified("worktree is not registered to the expected repository and task branch");
  }

  if (worktreeTopLevel !== realWorktree || !worktreeCommonDir || worktreeCommonDir !== repoCommonDir) {
    return unverified("worktree git common dir does not match repository");
  }

  let dirty = false;
  try {
    const statusOut = gitExec(["status", "--porcelain", "--untracked-files=all"], resolvedWorktree);
    dirty = statusOut.trim().length > 0 || hasInProgressGitOperation(resolvedWorktree);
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
    gitExec(["worktree", "remove", resolvedWorktree], repoPath);
  } catch (err) {
    const detail = redact(err instanceof Error ? err.message : String(err));
    return {
      outcome: "failed",
      reason: "remove_failed",
      message: `Worktree cleanup failed for ${resolvedWorktree}: ${detail}`,
    };
  }

  removeOwnedWorkspaceLink({ ...workspace, worktreePath: resolvedWorktree });

  return {
    outcome: "removed",
    reason: "cleaned",
    message: `Worktree removed: ${resolvedWorktree} (branch ${workspace.branch} preserved)`,
  };
}

/** Tears down a worktree (and its branch) for a completed or released session; returns `true` on best-effort success. */
export function removeWorkdir(workdirPath: string, repoPath: string): boolean {
  try {
    try {
      gitExec(["worktree", "remove", workdirPath, "--force"], repoPath);
    } catch {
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
        gitExec(["branch", "-D", branch], repoPath);
      }
    } catch {}

    return true;
  } catch {
    return false;
  }
}

/** Sweeps stale workspace link files under `<dataDir>/workspaces` whose mtime is older than `options.retentionMs`. */
export function gcWorkdirs(
  dataDir: string,
  options: WorkdirGcOptions = { retentionMs: 24 * 60 * 60 * 1000 },
): string[] {
  const base = getWorkspacesBase(dataDir);
  if (!existsSync(base)) return [];

  const now = options.now ?? Date.now();
  const removed: string[] = [];

  function walk(dir: string): void {
    if (!existsSync(dir)) return;
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else {
        try {
          const stat = statSync(fullPath);
          if (now - stat.mtimeMs > options.retentionMs) {
            removed.push(fullPath);
            rmSync(fullPath, { force: true });
          }
        } catch {}
      }
    }
  }

  walk(base);
  return removed;
}
