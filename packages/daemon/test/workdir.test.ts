import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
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

const { execFileSyncMock, execFileMock } = vi.hoisted(() => ({
  execFileSyncMock: vi.fn(),
  execFileMock: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  execFileSync: execFileSyncMock,
  execFile: execFileMock,
}));

const { validateWorktreeConfig, createWorkdir, cleanupOwnedWorkdir, WorkdirError } =
  await import("../src/workdir.js");

interface ClaimResultLike {
  task: {
    id: string;
    title: string;
    description: string | null;
    missionId: string;
    habitatId: string;
    priority: string;
    requiredDomain: string | null;
    requiredCapabilities: string[] | null;
  };
  worktreeSettings: {
    repoPath: string;
    branchPrefix: string;
    autoCleanup: boolean;
  } | null;
}

function makeClaim(repoPath = "/tmp/test-repo"): ClaimResultLike {
  return {
    task: {
      id: "01234567-89ab-cdef-0123-456789abcdef",
      title: "Test task",
      description: "desc",
      missionId: "mission-1",
      habitatId: "habitat-1",
      priority: "high",
      requiredDomain: null,
      requiredCapabilities: [],
    },
    worktreeSettings: {
      repoPath,
      branchPrefix: "task/",
      autoCleanup: true,
    },
  };
}

describe("workdir", () => {
  let tempDir: string;
  let repoDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "orcy-workdir-test-"));
    repoDir = join(tempDir, "repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSyncMock.mockReset();
  });

  afterEach(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  describe("validateWorktreeConfig", () => {
    it("returns error when worktreeSettings is null", () => {
      const claim = makeClaim();
      claim.worktreeSettings = null;
      expect(validateWorktreeConfig(claim as any)).toContain("no gitWorktreeSettings");
    });

    it("returns error for relative repoPath", () => {
      const claim = makeClaim();
      claim.worktreeSettings = {
        repoPath: "relative/path",
        branchPrefix: "task/",
        autoCleanup: true,
      };
      expect(validateWorktreeConfig(claim as any)).toContain("absolute path");
    });

    it("returns error for empty branchPrefix", () => {
      const claim = makeClaim();
      claim.worktreeSettings = {
        repoPath: "/tmp/repo",
        branchPrefix: "",
        autoCleanup: true,
      };
      expect(validateWorktreeConfig(claim as any)).toContain("non-empty string");
    });

    it("returns error for disallowed branchPrefix chars", () => {
      const claim = makeClaim();
      claim.worktreeSettings = {
        repoPath: "/tmp/repo",
        branchPrefix: "bad;rm -rf",
        autoCleanup: true,
      };
      expect(validateWorktreeConfig(claim as any)).toContain("disallowed characters");
    });
  });

  describe("createWorkdir", () => {
    it("throws WorkdirError when worktreeSettings is null", () => {
      const claim = makeClaim();
      claim.worktreeSettings = null;
      expect(() => createWorkdir(claim as any)).toThrow(WorkdirError);
    });

    it("throws WorkdirError for invalid branchPrefix", () => {
      const claim = makeClaim();
      claim.worktreeSettings = {
        repoPath: repoDir,
        branchPrefix: "bad;prefix",
        autoCleanup: true,
      };
      expect(() => createWorkdir(claim as any)).toThrow(WorkdirError);
    });

    it("creates worktree using git worktree add", () => {
      const claim = makeClaim(repoDir);
      execFileSyncMock.mockReturnValue("");

      const result = createWorkdir(claim as any, tempDir);

      expect(result.branch).toBe("task/01234567-89ab-cdef-0123-456789abcdef");
      expect(execFileSyncMock).toHaveBeenCalledWith(
        "git",
        expect.arrayContaining(["worktree", "add"]),
        expect.any(Object),
      );
    });

    it("falls back when initial worktree add fails", () => {
      const claim = makeClaim(repoDir);
      let callCount = 0;
      execFileSyncMock.mockImplementation((_file: string, args: string[]) => {
        callCount++;
        if (args?.[0] === "worktree" && callCount === 1) {
          throw new Error("already exists");
        }
        if (args?.[0] === "worktree" && callCount === 2) return "";
        if (args?.[0] === "branch") {
          return "  task/01234567-89ab-cdef-0123-456789abcdef";
        }
        return "";
      });

      const result = createWorkdir(claim as any, tempDir);
      expect(result.branch).toContain("task/");
    });

    it("throws WorkdirError when git worktree add fails completely", () => {
      const claim = makeClaim(repoDir);
      execFileSyncMock.mockImplementation(() => {
        throw new Error("git failed");
      });

      expect(() => createWorkdir(claim as any, tempDir)).toThrow(WorkdirError);
    });

    it("refuses Windows drive and UNC paths with platform diagnostic while keeping generic error for relative paths", () => {
      for (const winPath of ["C:\\Users\\name\\repo", "C:/Users/name/repo", "\\\\fileserver\\share\\repo"]) {
        expect(() => createWorkdir(makeClaim(winPath) as any, tempDir)).toThrow(
          /must be an absolute path starting with '\/'.*native Windows paths are not supported/,
        );
      }
      expect(() => createWorkdir(makeClaim("relative/path") as any, tempDir)).toThrow(
        /^repoPath must be an absolute path$/,
      );
      expect(execFileSyncMock).not.toHaveBeenCalled();
    });

    it("leaves a planted symlink and its sentinel target untouched", () => {
      const claim = makeClaim(repoDir);
      execFileSyncMock.mockReturnValue("");
      const habitatDir = join(tempDir, "workspaces", claim.task.habitatId);
      mkdirSync(habitatDir, { recursive: true });
      const sentinel = join(tempDir, "sentinel.txt");
      writeFileSync(sentinel, "keep-me", "utf-8");
      const linkPath = join(habitatDir, claim.task.id.slice(0, 8));
      symlinkSync(sentinel, linkPath);

      createWorkdir(claim as any, tempDir);

      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(sentinel, "utf-8")).toBe("keep-me");
    });

    it("does not truncate an existing file at the former link path", () => {
      const claim = makeClaim(repoDir);
      execFileSyncMock.mockReturnValue("");
      const habitatDir = join(tempDir, "workspaces", claim.task.habitatId);
      mkdirSync(habitatDir, { recursive: true });
      const linkPath = join(habitatDir, claim.task.id.slice(0, 8));
      writeFileSync(linkPath, "existing-content", "utf-8");

      createWorkdir(claim as any, tempDir);

      expect(readFileSync(linkPath, "utf-8")).toBe("existing-content");
    });

    it("does not create a workspaces directory under dataDir", () => {
      const claim = makeClaim(repoDir);
      execFileSyncMock.mockReturnValue("");
      const dataDir = join(tempDir, "data");
      mkdirSync(dataDir, { recursive: true });

      createWorkdir(claim as any, dataDir);

      expect(existsSync(join(dataDir, "workspaces"))).toBe(false);
    });
  });

  describe("cleanupOwnedWorkdir legacy link removal", () => {
    it("removes a legacy workspace link that matches the cleaned worktree", async () => {
      const claim = makeClaim(repoDir);
      const taskId = claim.task.id;
      const branch = `task/${taskId}`;
      const worktreePath = join(tempDir, `task-${taskId.slice(0, 8)}`);
      mkdirSync(worktreePath, { recursive: true });
      mkdirSync(join(repoDir, ".git", "worktrees", "wt"), { recursive: true });
      const habitatDir = join(tempDir, "workspaces", claim.task.habitatId);
      mkdirSync(habitatDir, { recursive: true });
      const linkPath = join(habitatDir, taskId.slice(0, 8));
      writeFileSync(linkPath, worktreePath, "utf-8");

      execFileMock.mockImplementation(
        (_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
          if (args[0] === "worktree" && args[1] === "list") {
            cb(null, `worktree ${repoDir}\nbranch refs/heads/main\n\nworktree ${worktreePath}\nbranch refs/heads/${branch}\n`);
          } else if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
            cb(null, `${worktreePath}\n`);
          } else if (args[0] === "rev-parse" && args[1] === "--git-common-dir") {
            cb(null, `${join(repoDir, ".git")}\n`);
          } else if (args[0] === "rev-parse" && args[1] === "--git-dir") {
            cb(null, `${join(repoDir, ".git", "worktrees", "wt")}\n`);
          } else {
            cb(null, "");
          }
        },
      );

      const result = await cleanupOwnedWorkdir({
        worktreePath,
        repoPath: repoDir,
        branch,
        habitatId: claim.task.habitatId,
        taskId,
        dataDir: tempDir,
      });

      expect(result).toMatchObject({ outcome: "removed", reason: "cleaned" });
      expect(existsSync(linkPath)).toBe(false);
    });
  });
});
