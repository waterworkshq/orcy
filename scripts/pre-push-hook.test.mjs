// Run: node --test scripts/ (or pnpm test:scripts).
//
// Drives the committed pre-push hook (hooks/pre-push) in throwaway
// repositories. The real `corepack` is never invoked: a fake one, first on
// PATH, records each call and passes or fails by reading a tracked marker file
// (gate-migration, gate-boundary) from the working tree it runs in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HOOK = fileURLToPath(new URL("../hooks/pre-push", import.meta.url));
const INSTALLER = fileURLToPath(new URL("./install-hooks.sh", import.meta.url));
const ZERO = "0".repeat(40);
const GATES = [
  "pnpm --filter @orcy/api test:production-migration",
  "pnpm --filter @orcy/installer exec vitest run test/root-package-manager-boundary.test.ts",
];
const PASSED = "pre-push: production-migration and package-manager boundary gates passed";

/** One pre-push stdin line: <local-ref> <local-sha> <remote-ref> <remote-sha>. */
const update = (localRef, localSha, remoteRef = localRef, remoteSha = ZERO) =>
  `${localRef} ${localSha} ${remoteRef} ${remoteSha}\n`;
const mainUpdate = (sha) => update("refs/heads/main", sha);
const mainDeletion = (sha) => update("(delete)", ZERO, "refs/heads/main", sha);

/** A throwaway repository with one passing commit, plus helpers that drive the hook. */
function withRepo(t, run) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orcy-pre-push-")));
  try {
    mkdirSync(join(root, "bin"));
    writeFileSync(
      join(root, "bin", "corepack"),
      [
        "#!/bin/sh",
        'echo "$PWD|$*" >> "$PRE_PUSH_CALLS"',
        'case "$*" in',
        `  "${GATES[0]}") marker=gate-migration ;;`,
        `  "${GATES[1]}") marker=gate-boundary ;;`,
        '  *) echo "fake corepack: unexpected call: $*" >&2; exit 99 ;;',
        "esac",
        '[ "$(cat "$marker")" = pass ]',
        "",
      ].join("\n"),
    );
    chmodSync(join(root, "bin", "corepack"), 0o755);

    const repo = join(root, "repo");
    // Git sees only this environment: no inherited git context, and hooks come
    // from one directory whether set per command or by the installer.
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      PRE_PUSH_CALLS: join(root, "calls.log"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: join(root, "hooks"),
    };
    const sh = (command, args, options = {}) =>
      spawnSync(command, args, { cwd: repo, env, encoding: "utf8", ...options });
    const gitIn = (cwd, ...args) => {
      const result = sh("git", args, { cwd });
      assert.equal(result.status, 0, `git ${args.join(" ")}\n${result.stderr}`);
      return result.stdout.trim();
    };
    mkdirSync(repo);
    mkdirSync(join(repo, "hooks"));
    copyFileSync(HOOK, join(repo, "hooks", "pre-push")); // what the installer copies
    gitIn(repo, "init", "-q", "-b", "main");
    gitIn(repo, "config", "commit.gpgsign", "false");
    gitIn(repo, "config", "user.name", "pre-push test");
    gitIn(repo, "config", "user.email", "pre-push@example.com");
    // Untracked files must be refused whatever the checkout's status settings say.
    gitIn(repo, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(repo, "gate-migration"), "pass\n");
    writeFileSync(join(repo, "gate-boundary"), "pass\n");
    gitIn(repo, "add", ".");
    gitIn(repo, "commit", "-qm", "base");

    return run({
      root,
      repo,
      env,
      gitIn,
      git: (...args) => gitIn(repo, ...args),
      head: () => gitIn(repo, "rev-parse", "HEAD"),
      /** Runs the hook the way git does, with the given stdin lines. */
      hook: (input, options = {}) => sh("bash", [HOOK, "origin", "git@remote:repo.git"], { input, ...options }),
      /** A real `git push` from `cwd`, so git feeds the hook its ref lines. */
      push: (cwd, ...refs) => sh("git", ["push", "-q", "origin", ...refs], { cwd }),
      /** Installs the committed hook the way a contributor does. */
      installHooks: () => sh("bash", [INSTALLER]),
      calls: () => {
        try {
          return readFileSync(env.PRE_PUSH_CALLS, "utf8").trim().split("\n");
        } catch {
          return []; // no check has run yet
        }
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const setMarker = (r, name, value) => writeFileSync(join(r.repo, name), `${value}\n`);
const commitMarker = (r, name, value, message) => {
  setMarker(r, name, value);
  r.git("commit", "-qm", message, "--", name);
};

/** A bare `origin` for `r`; returns the sha a remote ref points at ("" when absent). */
function addOrigin(r) {
  const url = join(r.root, "remote.git");
  mkdirSync(url);
  r.git("init", "-q", "--bare", url);
  r.git("remote", "add", "origin", url);
  return (ref) => r.git("ls-remote", "origin", ref).split("\t")[0];
}

test("a dirty marker cannot make a failing commit pass", (t) =>
  withRepo(t, (r) => {
    commitMarker(r, "gate-migration", "fail", "candidate fails the migration gate");
    const candidate = r.head();
    setMarker(r, "gate-migration", "pass"); // only the working tree says pass

    const dirty = r.hook(mainUpdate(candidate));
    assert.equal(dirty.status, 1, dirty.stderr);
    assert.match(dirty.stderr, /BLOCKED — .* has uncommitted changes.*candidate/);
    assert.ok(dirty.stderr.includes(`candidate ${candidate}`), dirty.stderr);
    assert.match(dirty.stderr, / M gate-migration/);
    assert.deepEqual(r.calls(), []);

    // The same candidate with a clean tree is tested, and fails: the block was honest.
    r.git("checkout", "--", "gate-migration");
    const clean = r.hook(mainUpdate(candidate));
    assert.equal(clean.status, 1, clean.stderr);
    assert.match(clean.stderr, /production-migration gate FAILED/);
    assert.deepEqual(r.calls(), [`${r.repo}|${GATES[0]}`]);
  }));

test("a checked-out, clean candidate passes and the pass names it", (t) =>
  withRepo(t, (r) => {
    const candidate = r.head();
    const result = r.hook(mainUpdate(candidate) + update("refs/tags/v1", candidate));
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stderr.includes(`${PASSED} for refs/heads/main candidate ${candidate}`), result.stderr);
    assert.deepEqual(r.calls(), GATES.map((gate) => `${r.repo}|${gate}`));
  }));

test("either failing check still blocks and names itself", (t) => {
  const rows = [
    ["gate-migration", "production-migration gate FAILED", 1],
    ["gate-boundary", "package-manager boundary guard FAILED", 2],
  ];
  for (const [marker, failure, ran] of rows) {
    withRepo(t, (r) => {
      commitMarker(r, marker, "fail", `${marker} fails`);
      const result = r.hook(mainUpdate(r.head()));
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(failure), result.stderr);
      assert.equal(r.calls().length, ran);
    });
  }
});

test("a push is blocked before any check runs when the checkout cannot vouch for the candidate", (t) => {
  const main = (r) => mainUpdate(r.head());
  const rows = [
    ["it deletes refs/heads/main", (r) => mainDeletion(r.head()), () => /BLOCKED — the update deletes refs\/heads\/main/],
    [
      "the candidate is another branch's commit",
      (r) => {
        const base = r.head();
        r.git("checkout", "-qb", "feature");
        r.git("commit", "--allow-empty", "-qm", "feature");
        return mainUpdate(base);
      },
      (r, base) =>
        new RegExp(`BLOCKED — candidate ${base} is not checked out in ${r.repo} \\(HEAD is ${r.head()}\\)`),
    ],
    [
      "a change is staged",
      (r) => {
        setMarker(r, "gate-boundary", "fail");
        r.git("add", "gate-boundary");
        return main(r);
      },
      () => /BLOCKED — .* has uncommitted changes[^\n]*\nM  gate-boundary/,
    ],
    [
      "a change is unstaged",
      (r) => {
        setMarker(r, "gate-boundary", "fail");
        return main(r);
      },
      () => /BLOCKED — .* has uncommitted changes[^\n]*\n M gate-boundary/,
    ],
    [
      "a file is untracked",
      (r) => {
        mkdirSync(join(r.repo, "packages", "api"), { recursive: true });
        writeFileSync(join(r.repo, "packages", "api", "new-test.ts"), "");
        return main(r);
      },
      () => /BLOCKED — .* has uncommitted changes[^\n]*\n\?\? packages\//,
    ],
    [
      "a tracked file is hidden from git status",
      (r) => {
        r.git("update-index", "--skip-worktree", "gate-boundary");
        setMarker(r, "gate-boundary", "fail");
        return main(r);
      },
      () => /BLOCKED — .* hidden from git status[^\n]*\nS gate-boundary/,
    ],
  ];
  for (const [why, arrange, blocked] of rows) {
    withRepo(t, (r) => {
      const base = r.head();
      const result = r.hook(arrange(r));
      assert.equal(result.status, 1, `${why}\n${result.stderr}`);
      assert.match(result.stderr, blocked(r, base), why);
      assert.deepEqual(r.calls(), [], why);
    });
  }
});

test("pushes that do not touch refs/heads/main pass through untouched", (t) =>
  withRepo(t, (r) => {
    const head = r.head();
    setMarker(r, "gate-migration", "fail");
    const result = r.hook(
      update("refs/heads/feature", head) +
        update("(delete)", ZERO, "refs/heads/main-old", head) +
        update("refs/heads/main-staging", head),
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(`${result.stdout}${result.stderr}`, "");
    assert.deepEqual(r.calls(), []);
  }));

test("every ref line is read before the hook decides", (t) =>
  withRepo(t, (r) => {
    // Well past the pipe buffer: a hook that decided on the first line would
    // close the pipe on git's remaining lines.
    const head = r.head();
    const rest = Array.from({ length: 4000 }, (_, i) => update(`refs/heads/b${i}`, head)).join("");
    const result = r.hook(mainDeletion(head) + rest);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1, result.stderr);
  }));

test("a repository without a working tree is refused", (t) =>
  withRepo(t, (r) => {
    const bare = join(r.root, "bare.git");
    r.git("clone", "-q", "--bare", r.repo, bare);
    const result = r.hook(mainUpdate(r.head()), { cwd: bare });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /BLOCKED — .* has none/);
    assert.deepEqual(r.calls(), []);
  }));

test("a tracked-file listing that cannot be read blocks instead of reading as clean", (t) =>
  withRepo(t, (r) => {
    // Seen by the hook alone: the real git, except that listing the index fails.
    const shim = join(r.root, "unreadable-index");
    mkdirSync(shim);
    writeFileSync(
      join(shim, "git"),
      [
        "#!/bin/sh",
        'case "$*" in *ls-files*) echo "fatal: unreadable index" >&2; exit 128 ;; esac',
        // The shell resolves `git` through PATH again: drop this directory from it.
        'PATH="${PATH#*:}" exec git "$@"',
        "",
      ].join("\n"),
    );
    chmodSync(join(shim, "git"), 0o755);

    const result = r.hook(mainUpdate(r.head()), { env: { ...r.env, PATH: `${shim}:${r.env.PATH}` } });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /BLOCKED — cannot read the tracked files/);
    assert.deepEqual(r.calls(), []);
  }));

test("a directory git cannot open blocks instead of reading as clean", (t) =>
  withRepo(t, (r) => {
    const secret = join(r.repo, "secret");
    mkdirSync(secret);
    writeFileSync(join(secret, "new-test.ts"), "");
    // Root reads it anyway; then it is refused as a plain untracked directory.
    const unreadable = process.getuid?.() !== 0;
    if (unreadable) chmodSync(secret, 0o000);
    try {
      const result = r.hook(mainUpdate(r.head()));
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /BLOCKED — .* has uncommitted changes or a directory git cannot read/);
      if (unreadable) assert.match(result.stderr, /could not open directory 'secret\/'/);
      assert.deepEqual(r.calls(), []);
    } finally {
      chmodSync(secret, 0o755); // let the throwaway tree be removed
    }
  }));

test("a blocked push leaves local and remote refs and local changes as they were", (t) =>
  withRepo(t, (r) => {
    const remoteRef = addOrigin(r);
    assert.equal(r.installHooks().status, 0);
    assert.equal(r.push(r.repo, "main").status, 0);
    const base = r.head();

    // Other branches are not gated, alone or beside main.
    r.git("checkout", "-qb", "feature");
    r.git("commit", "--allow-empty", "-qm", "feature");
    const feature = r.head();
    const untouched = r.calls().length;
    assert.equal(r.push(r.repo, "feature").status, 0);
    assert.equal(remoteRef("refs/heads/feature"), feature);
    assert.equal(r.calls().length, untouched);

    r.git("checkout", "-q", "main");
    commitMarker(r, "gate-migration", "fail", "candidate fails the migration gate");
    const candidate = r.head();
    setMarker(r, "gate-migration", "pass");
    const blocked = r.push(r.repo, "main", "feature:refs/heads/backup");

    assert.equal(blocked.status, 1, blocked.stderr);
    assert.match(blocked.stderr, /BLOCKED — .* has uncommitted changes/);
    assert.equal(remoteRef("refs/heads/main"), base);
    assert.equal(remoteRef("refs/heads/backup"), "");
    assert.equal(r.git("rev-parse", "refs/heads/main"), candidate);
    assert.equal(r.git("rev-parse", "refs/remotes/origin/main"), base);
    assert.equal(readFileSync(join(r.repo, "gate-migration"), "utf8"), "pass\n");
    assert.equal(r.calls().length, untouched);

    // Once the fix is the commit, the same push goes through.
    commitMarker(r, "gate-migration", "pass", "fix the migration gate");
    const pushed = r.push(r.repo, "main");
    assert.equal(pushed.status, 0, pushed.stderr);
    assert.equal(remoteRef("refs/heads/main"), r.head());
    assert.equal(r.git("rev-parse", "refs/remotes/origin/main"), r.head());
    assert.ok(pushed.stderr.includes(`${PASSED} for refs/heads/main candidate ${r.head()}`), pushed.stderr);
  }));

test("the gate judges the worktree the push starts from", (t) =>
  withRepo(t, (r) => {
    const remoteRef = addOrigin(r);
    assert.equal(r.installHooks().status, 0);
    assert.equal(r.push(r.repo, "main").status, 0);
    r.git("checkout", "-qb", "feature");
    r.git("commit", "--allow-empty", "-qm", "candidate");
    const candidate = r.head();
    const worktree = join(r.root, "worktree");
    r.git("worktree", "add", "-q", "--detach", worktree, "feature");

    // Another checkout being dirty is not this push's concern.
    setMarker(r, "gate-migration", "fail");
    const clean = r.push(worktree, "HEAD:refs/heads/main");
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(remoteRef("refs/heads/main"), candidate);

    // A candidate that is not checked out in the pushing worktree is refused.
    r.git("commit", "--allow-empty", "-qm", "next");
    const other = r.push(worktree, "feature:refs/heads/main");
    assert.equal(other.status, 1, other.stderr);
    assert.match(other.stderr, /BLOCKED — candidate \w+ is not checked out/);
    assert.equal(remoteRef("refs/heads/main"), candidate);

    // So is dirt in the pushing worktree itself.
    r.gitIn(worktree, "checkout", "-q", "--detach", "feature");
    writeFileSync(join(worktree, "gate-migration"), "fail\n");
    const dirty = r.push(worktree, "HEAD:refs/heads/main");
    assert.equal(dirty.status, 1, dirty.stderr);
    assert.match(dirty.stderr, /BLOCKED — .* has uncommitted changes/);
    assert.equal(remoteRef("refs/heads/main"), candidate);
  }));
