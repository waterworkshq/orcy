import type { GitWorktreeSettings } from "../../../types/index.js";

interface WorktreeTabProps {
  boardGitWorktreeSettings: GitWorktreeSettings | null;
}

/** The value exactly as stored. Stored JSON is not validated, so anything but true or false is not a saved preference. */
function savedSwitch(value: unknown): string {
  return value === true ? "On" : value === false ? "Off" : "Not set";
}

/**
 * The Habitat's saved worktree settings, read-only.
 *
 * No served write accepts `gitWorktreeSettings`: the generic Habitat PATCH
 * schema strips the key and answers 200, so a Save control here reported
 * success for a value the server discarded. Restore editing only together with
 * a validated writer that carries the operator authority for this setting.
 */
export function WorktreeTab({ boardGitWorktreeSettings: settings }: WorktreeTabProps) {
  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground">
        Where the daemon creates git worktrees for autonomous sessions.
      </p>
      <p
        id="worktree-settings-unavailable"
        data-testid="worktree-settings-unavailable"
        className="rounded border border-border p-2 text-xs"
      >
        These settings can’t be changed from this screen. Saving them here isn’t available yet.
      </p>
      {!settings && (
        <p className="text-sm">No worktree settings are saved for this Habitat.</p>
      )}
      {settings && (
        <>
          <div>
            <label htmlFor="worktree-repo-path" className="mb-1 block text-sm font-medium">
              Repository Path
            </label>
            <input
              id="worktree-repo-path"
              type="text"
              value={settings.repoPath ?? ""}
              readOnly
              aria-describedby="worktree-settings-unavailable"
              className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              Absolute path to the git repository where worktrees will be created.
            </p>
          </div>
          <div>
            <label htmlFor="worktree-branch-prefix" className="mb-1 block text-sm font-medium">
              Branch Prefix
            </label>
            <input
              id="worktree-branch-prefix"
              type="text"
              value={settings.branchPrefix ?? ""}
              readOnly
              aria-describedby="worktree-settings-unavailable"
              className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              Prefix for branches created by the daemon.
            </p>
          </div>
          <div>
            <p className="text-sm font-medium">Auto Cleanup: {savedSwitch(settings.autoCleanup)}</p>
            <p className="text-xs text-muted-foreground">
              When On, successful daemon sessions remove their clean owned worktree while preserving the branch and any uncommitted or unverified workspaces; ignored files such as build output are removed with the worktree.
            </p>
          </div>
        </>
      )}
    </div>
  );
}
