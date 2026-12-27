/**
 * Hermetic bootstrap contract for install.sh (REL-INFRA-2.3).
 *
 * MOCK BOUNDARY: unlike the other installer suites this file does NOT import
 * `helpers/setup.ts` (whose global child_process mock would break spawning).
 * Instead it runs the REAL `install.sh` via `sh` in a fully controlled
 * environment: a temp HOME and a PATH containing only stubs plus symlinks to
 * the real node/coreutils. Every subprocess invocation is recorded to one
 * ordered log so selection, propagation, and the download → extract →
 * install → build → installer-exec order are all observable.
 *
 * Contract under test:
 *   1. The pnpm version comes from the EXTRACTED source's `packageManager`
 *      pin — validated strictly, failing closed on anything else.
 *   2. `corepack pnpm@<version>` is preferred; `npx --yes pnpm@<version>`
 *      is the fallback; neither being able to run the pin fails closed with
 *      an actionable message.
 *   3. No bare `pnpm` is ever invoked and no global pnpm is installed
 *      (forbidden-command stubs fail the test if touched).
 *   4. Download, extraction, build, staging and the installer keep their order,
 *      all of it under the one supervisor (see 8).
 *   5. The installer is handed off as a STANDALONE copy: the built installer
 *      package is deployed, production-only, into ~/.orcy/installer through
 *      the same pinned runner once the build is done — carrying the dependency
 *      graph the workspace lockfile resolved, workspace packages included,
 *      instead of leaning on the workspace's node_modules or resolving version
 *      ranges afresh. (The package manager itself is a stub here;
 *      `clean-install.test.ts` runs the real one.)
 *   6. A failed deploy, one that produced no entry point, or one that cannot be
 *      moved into place exits non-zero with the cause and leaves a previous
 *      installer working — including one that an interrupted run left moved
 *      aside, which the next run restores before anything else — and nothing
 *      claims completion before the installer has run.
 *   7. The documented `curl … | bash` leaves the installer a drained pipe as
 *      stdin; when a terminal exists, the handoff gives the installer that
 *      terminal instead, so the interactive wizard can read its answers.
 *   8. One installer run at a time per ORCY_HOME. The lock is a directory,
 *      created atomically; a second run stops before it touches anything
 *      and is told which lock to remove by hand if no run is active. From the
 *      download to the installer, the work runs in one process group under a
 *      supervisor. The lock is held until the work has ended and nothing of
 *      the run is running — a worker left behind by the install, the build or
 *      the staging keeps it, whatever became of that step — on success,
 *      failure, a termination request; it is released only by the run that
 *      created it, kept and named when something of the run is still running,
 *      and the work's exit status becomes the script's. A signal sent to the
 *      script's process stops the work and every process it started, before
 *      the lock is released, and nothing outside the run's group; with no
 *      process-listing tool where there is a /proc to look at; the dead
 *      waiting to be reaped do not count as running; the installer keeps
 *      reading the terminal, and Ctrl-Z and resume are passed on; and an
 *      interrupted or cancelled run never exits 0. An installer left moved
 *      aside by an interrupted promotion is restored before anything fallible
 *      runs. A stale backup that cannot be cleared stops promotion with the
 *      working installer untouched; a backup that cannot be deleted after
 *      promotion does not stop the handoff.
 *   9. The supervisor, and inside it the anchor, reach node as the programs
 *      that were written, and the work reaches the shell as it was written:
 *      the shell script parses, and so does each program inside it.
 */
import { describe, it, expect, afterAll } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Script } from "node:vm";
import { nodeVersionRefusal } from "../src/node-support.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const INSTALL_SH = path.join(REPO_ROOT, "install.sh");

/** Every scenario's disposable HOME; removed once this file has finished. */
const scenarioHomes: string[] = [];
/** Stops a fixture process, and only once its command line says it is one. */
function stopFixture(pid: string, isFixture: (args: string) => boolean): void {
  const args = spawnSync(resolveBin("ps"), ["-ww", "-o", "args=", "-p", pid], { encoding: "utf8" }).stdout;
  if (isFixture(args)) process.kill(Number(pid), "SIGKILL");
}
/** Every process and its command line, unabbreviated. A record starts at a line
 *  that begins with a PID, so a command line that itself holds newlines — which
 *  a `ps` that prints them raw gives the anchor — stays one record. */
function processTable(): [pid: string, args: string][] {
  return spawnSync(resolveBin("ps"), ["-ww", "-eo", "pid=,args="], { encoding: "utf8" }).stdout
    .split(/\n(?=\s*\d+\s)/)
    .map((record) => /^\s*(\d+)\s+([\s\S]*)$/.exec(record))
    .filter((row): row is RegExpExecArray => row !== null)
    .map((row) => [row[1], row[2]]);
}
/** The PID of a scenario's anchor — the process the supervisor starts for its
 *  work, recognisable by the program it carries and by the Orcy home it is
 *  handed — or 0 when there is none. The supervisor carries that same program
 *  inside its own and names the lock: that is what tells the two apart. */
function anchorOf(home: string): number {
  const anchor = processTable().find(
    ([, args]) =>
      args.includes(path.join(home, ".orcy")) &&
      args.includes("1 << 30") &&
      !args.includes("ORCY_INSTALLER_LOCK"),
  );
  return Number(anchor?.[0] ?? 0);
}
afterAll(() => {
  for (const home of scenarioHomes) {
    // A test that failed before its own cleanup must not leave its fixture
    // worker at work, nor the run's anchor, which outlives a run only when
    // something went wrong. The worker is recognised by its command line — or
    // by the name the odd one gives itself, which replaces that line.
    const worker = path.join(home, "child.pid");
    if (fs.existsSync(worker)) {
      stopFixture(
        fs.readFileSync(worker, "utf8").trim(),
        (args) =>
          args.includes("setInterval(() => {}, 1000)") ||
          args.includes("from-a-worker") ||
          /^build[\s\S]{0,2}orker \(1\)$/.test(args.trim()),
      );
    }
    const anchor = anchorOf(home);
    if (anchor > 0) {
      stopFixture(String(anchor), (args) => args.includes("1 << 30") && !args.includes("ORCY_INSTALLER_LOCK"));
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const REPO_PIN = (
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf-8")) as {
    packageManager?: string;
  }
).packageManager;
if (!REPO_PIN) throw new Error("repo packageManager pin missing");

// Use an independent valid pin in the runner-selection cases.
const ARCHIVE_PIN = "pnpm@10.30.0";

// Report a version far above any floor of the 24 line, so the suite passes on whatever Node a runner or developer has and a later raise does not break it; the preflight block drives explicit versions.
const DEFAULT_NODE_VERSION: string = "v24.9999.999";

/** Resolve a real binary through the test process's own PATH. */
function resolveBin(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // keep scanning
    }
  }
  throw new Error(`cannot resolve real ${name} on PATH`);
}

/** util-linux `script` runs a command inside a pseudo-terminal; null when unavailable. */
const SCRIPT = ((): string | null => {
  if (process.platform !== "linux") return null;
  try {
    return resolveBin("script");
  } catch {
    return null;
  }
})();

/**
 * Python on Linux, which can make a child subreaper. util-linux has only
 * reaping ones, so none of its tools stands in for an init that never reaps.
 */
const SUBREAPER = ((): string | null => {
  if (process.platform !== "linux") return null;
  try {
    return resolveBin("python3");
  } catch {
    return null;
  }
})();

/** Runs a command under a child subreaper that never reaps: the orphans of a
 *  cancelled install stay zombies, as under an init that does not reap — a
 *  container whose PID 1 is node or python. Prints the command's status once it
 *  has ended, and stays put — so the dead stay unreaped — until it is killed. */
const NO_REAP = `
import ctypes, os, sys, time
ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)  # PR_SET_CHILD_SUBREAPER
pid = os.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
done = os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)
print("NO_REAP_EXIT", done.si_status if done.si_code == os.CLD_EXITED else 128 + done.si_status, flush=True)
time.sleep(600)
`;

/** A process's state as `ps` reports it; empty once it is gone. */
function processState(pid: number): string {
  return spawnSync(resolveBin("ps"), ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
    .stdout.trim();
}

/** Whether a process is running. One that has exited and only waits to be
 *  reaped — a zombie — is not, although it still answers `kill -0`. */
const isRunning = (pid: number): boolean => {
  const state = processState(pid);
  return state !== "" && !state.startsWith("Z");
};

/** Polls until the condition holds, for 5 s at most. */
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !condition(); i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

/** The program of a worker that a step leaves behind (`buildScenario`'s `workerAt`):
 *  it waits for its permit, then writes into the directory it was started in. */
const LEFTOVER_WORKER = [
  "const fs = require(\"node:fs\");",
  "const timer = setInterval(() => {",
  "  if (!fs.existsSync(process.env.ORCY_FAKE_WORKER_PERMIT)) return;",
  "  clearInterval(timer);",
  "  fs.writeFileSync(\"from-a-worker\", \"written by a worker the step left behind\\n\");",
  "}, 20);",
].join("");

const onExit = (child: ChildProcess): Promise<void> =>
  new Promise<void>((resolve) => child.once("exit", () => resolve()));

function writeStub(dir: string, name: string, body: string): void {
  fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

interface Scenario {
  logPath: string;
  markerPath: string;
  home: string;
  stubDir: string;
  /** `<home>/.orcy/installer` — where install.sh stages the handed-off copy. */
  installerDir: string;
  /** `<home>/.orcy/bootstrap.lock` — a directory; held by a run until its installer has exited. */
  lockDir: string;
  /** `<home>/.orcy/src/orcy` — the extracted (built) source tree. */
  srcDir: string;
  /** What the scenario's fake installer does once it has started. */
  installer: InstallerBehavior;
  /** How long the scenario's (successful) build step takes. */
  slowBuildMs?: number;
  /** The step that leaves a worker behind, still at work once the step is over. */
  workerAt?: "install" | "build" | "staging";
  /** Whether the build step fails, with status 47. */
  failBuild?: boolean;
  /** Whether another run's lock replaces the scenario's during its build. */
  swapLockDuringBuild?: boolean;
  /** `<home>/supervisor.clock` — what the supervisor is told the time is, once
   *  the installer has started it; its reads are traced beside it, `.trace`. */
  clock: string;
}

/**
 * Build a hermetic environment: fake HOME, stub-only PATH, shared ordered log.
 * `pin` controls the packageManager spec seeded into the fake source; pass
 * `withCorepack`/`withNpx` false to omit those runners from PATH.
 * `failDeploy` makes the runner fail the installer deploy; `built` false seeds
 * a source tree whose installer was never built (no `packages/installer/dist`);
 * `failPromotion` makes the staged installer impossible to move into place;
 * `failDownload` makes the source download fail; `locked` seeds a bootstrap lock
 * left by another run; `installer` drives the fake installer; `failBackupRemoval`
 * makes `rm` refuse to remove the previous installer's backup; `slowBuildMs`
 * makes the (successful) build step take that long; `swapLockDuringBuild` replaces the
 * lock with another run's while the build runs; `workerAt` makes that step leave
 * a worker behind, in the source tree, until `worker-permit` exists in the HOME;
 * `failBuild` makes the build step fail; `clock` puts the supervisor's clock in
 * the test's hand, started by the installer on its way out.
 */

/** What the fake installer should do once it has started: wait, exit with a status, replace the lock, leave a child behind. */
interface InstallerBehavior {
  sleepMs?: number;
  exit?: number;
  ignoreSignals?: boolean;
  swapLock?: boolean;
  /** Leave a child process behind that would outlive the installer. */
  spawnChild?: boolean;
  /** Leave a worker behind whose parent has already exited. */
  orphanWorker?: boolean;
  /** Leave a worker behind whose name holds a newline and a parenthesis. */
  namedWorker?: boolean;
  /** Start the supervisor's clock — the test's, see `buildScenario`'s `clock` — at this installer's exit. */
  clock?: boolean;
  /** Report the installer's PID, so a test can act on that process. */
  writePid?: boolean;
  /** Read what is typed at the terminal, as the wizard's prompts do. */
  readLine?: boolean;
}

function buildScenario(opts: {
  pin?: string | null;
  withCorepack?: boolean;
  withNpx?: boolean;
  nodeVersion?: string | null;
  failDeploy?: boolean;
  built?: boolean;
  failPromotion?: boolean;
  failDownload?: boolean;
  locked?: boolean;
  installer?: InstallerBehavior;
  failBackupRemoval?: boolean;
  slowBuildMs?: number;
  swapLockDuringBuild?: boolean;
  workerAt?: "install" | "build" | "staging";
  failBuild?: boolean;
  clock?: boolean;
}): Scenario {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "orcy-installsh-"));
  scenarioHomes.push(home);
  const stubDir = path.join(home, "stubs");
  const logPath = path.join(home, "log");
  const markerPath = path.join(home, "installer-exec-marker");
  fs.mkdirSync(stubDir, { recursive: true });

  const pin = "pin" in opts ? opts.pin : REPO_PIN;
  const withCorepack = opts.withCorepack !== false;
  const withNpx = opts.withNpx !== false;

  const log = (s: string) => `printf '%s\\n' "${s}" >> "${logPath}"`;

  // Real node + coreutils so the genuine download/extract/copy flow executes.
  // When `nodeVersion` is specified, stub `node --version` while forwarding all
  // other invocations to the real binary (or omit `node` when null).
  const realNode = resolveBin("node");
  const clock = path.join(home, "supervisor.clock");
  if (opts.clock) {
    // The supervisor's clock, in the test's hand. Only the bootstrap's own `node`
    // calls go through this PATH entry — the supervisor's among them — so only
    // they load the preload: from then on the supervisor is told whatever time
    // the clock file holds, and each reading is traced with the real time. The
    // anchor and the installer are started by their real path: real clock.
    const preload = path.join(stubDir, "supervisor-clock.cjs");
    fs.writeFileSync(
      preload,
      [
        'const fs = require("node:fs");',
        'const realNow = Date.now.bind(Date);',
        'const clock = process.env.ORCY_FAKE_CLOCK;',
        "Date.now = function () {",
        "  let now;",
        '  try { now = Number(fs.readFileSync(clock, "utf8")); } catch { return realNow(); }',
        '  fs.appendFileSync(clock + ".trace", now + " " + realNow() + "\\n");',
        "  return now;",
        "};",
        "",
      ].join("\n"),
    );
    writeStub(stubDir, "node", `if [ "$1" = "--version" ]; then echo "${DEFAULT_NODE_VERSION}"; exit 0; fi\nexec "${realNode}" --require "${preload}" "$@"`);
  } else if (!("nodeVersion" in opts)) {
    writeStub(
      stubDir,
      "node",
      `if [ "$1" = "--version" ]; then echo "${DEFAULT_NODE_VERSION}"; exit 0; fi\nexec "${realNode}" "$@"`,
    );
  } else if (opts.nodeVersion !== null) {
    writeStub(
      stubDir,
      "node",
      `if [ "$1" = "--version" ]; then echo "${opts.nodeVersion}"; exit 0; fi\nexec "${realNode}" "$@"`,
    );
  }
  for (const b of ["sed", "mkdir", "rm", "mv", "cp", "cat", "ls", "rmdir"]) {
    fs.symlinkSync(resolveBin(b), path.join(stubDir, b));
  }
  // With failPromotion, `mv` refuses to move the staged installer into place
  // and passes every other move — the previous installer back included — to
  // the real binary.
  if (opts.failPromotion) {
    fs.rmSync(path.join(stubDir, "mv"));
    writeStub(
      stubDir,
      "mv",
      `first="$1"
for a in "$@"; do last="$a"; done
if [ "$first" = "${path.join(home, ".orcy", "installer.new")}" ]; then
  echo "mv: promotion refused" >&2
  exit 1
fi
exec "${resolveBin("mv")}" "$@"
`,
    );
  }

  // curl -fSL <url> -o <path.tmp> → materialize the archive target.
  writeStub(
    stubDir,
    "curl",
    `
out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out="$a"; fi
  prev="$a"
done
${log("curl")}
${opts.failDownload ? 'echo "curl: (22) The requested URL returned error: 404" >&2\nexit 22' : `printf 'fake-archive' > "$out"`}
`,
  );

  // tar -xzf <archive> -C <srcDir> --strip-components=1 → seed the fake source:
  // a built installer package that loads a workspace package (`@orcy/shared`).
  const pkgJson =
    pin === null
      ? JSON.stringify({ name: "orcy", private: true })
      : JSON.stringify({ name: "orcy", private: true, packageManager: pin });
  const installerDist = opts.built === false ? "" : "packages/installer/dist";
  writeStub(
    stubDir,
    "tar",
    `
dir=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-C" ]; then dir="$a"; fi
  prev="$a"
done
${log("tar")}
mkdir -p "$dir/${installerDist}" "$dir/packages/installer/skills" "$dir/packages/shared/dist"
cat > "$dir/package.json" <<'PKGEOF'
${pkgJson}
PKGEOF
cat > "$dir/packages/shared/package.json" <<'PKGEOF'
{ "name": "@orcy/shared", "type": "module", "main": "dist/index.js" }
PKGEOF
printf 'export const id = "shared";\\n' > "$dir/packages/shared/dist/index.js"
cat > "$dir/packages/installer/dist/index.js" <<'IDXEOF'
import { writeFileSync, existsSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { id } from "@orcy/shared";
const behavior = JSON.parse(process.env.ORCY_FAKE_INSTALLER ?? "{}");
if (behavior.writePid) writeFileSync(process.env.ORCY_FAKE_INSTALLER_PID, String(process.pid));
// Reported as soon as the installer starts: what it was given, and whether
// the bootstrap was still holding its lock at that point.
writeFileSync(
  process.env.ORCY_INSTALLER_EXEC_MARKER,
  JSON.stringify({
    args: process.argv.slice(2),
    shared: id,
    stdinIsTTY: process.stdin.isTTY ?? null,
    lockHeld: existsSync(process.env.ORCY_INSTALLER_LOCK),
    // The bootstrap's own marker, as the supervisor compares it.
    lockOwner: existsSync(process.env.ORCY_INSTALLER_LOCK + "/pid")
      ? readFileSync(process.env.ORCY_INSTALLER_LOCK + "/pid", "utf8").trim()
      : null,
  }),
);
// Simulates the user removing the bootstrap's lock and another run taking one.
if (behavior.swapLock) {
  rmSync(process.env.ORCY_INSTALLER_LOCK, { recursive: true, force: true });
  mkdirSync(process.env.ORCY_INSTALLER_LOCK);
  writeFileSync(process.env.ORCY_INSTALLER_LOCK + "/pid", "424242\\n");
}
// Stands in for a build whose own parent is gone — handed over to init, a real
// orphan, so no listing of the installer's process tree would find it.
if (behavior.orphanWorker) {
  const pidFile = process.env.ORCY_FAKE_CHILD_PID;
  const inner = [
    "const { spawn } = require('node:child_process');",
    "const fs = require('node:fs');",
    "const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    "fs.writeFileSync(process.argv[1] + '.parent', String(process.pid));",
    "fs.writeFileSync(process.argv[1], String(worker.pid));",
    "worker.unref();",
  ].join(";");
  // The outer one stays and reaps the inner one, which the installer — blocked
  // on its own build — could not do itself.
  const outer = [
    "const { spawn } = require('node:child_process');",
    "spawn(process.execPath, ['-e', " + JSON.stringify(inner) + ", '--', process.argv[1]], { stdio: 'ignore' });",
    "setInterval(() => {}, 1000);",
  ].join(";");
  spawn(process.execPath, ["-e", outer, "--", pidFile], { stdio: "ignore" }).unref();
}
// Stands in for a build the installer is waiting on: outlives it unless stopped.
if (behavior.spawnChild || behavior.namedWorker) {
  const child = spawn(process.execPath, ["-e", behavior.namedWorker
    ? "process.title = 'build\\\\n)orker (1)'; setInterval(() => {}, 1000)"
    : "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(process.env.ORCY_FAKE_CHILD_PID, String(child.pid));
  child.unref();
}
// An installer that will not stop when asked: only the supervisor's exit status
// can then say the run was cancelled.
if (behavior.ignoreSignals) {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {});
  writeFileSync(process.env.ORCY_INSTALLER_EXEC_MARKER + ".signal-ready", "");
}
// Reads the terminal as the wizard's prompts do — raw, until a line is in — and ends with that line.
if (behavior.readLine) {
  let typed = "";
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", (chunk) => {
    typed += chunk;
    // Enter, in raw mode — or in a terminal still cooked, which turns it into a newline.
    if (typed.includes(String.fromCharCode(13)) || typed.includes(String.fromCharCode(10))) {
      writeFileSync(process.env.ORCY_FAKE_INPUT, typed);
      process.exit(0);
    }
  });
  // Said only once the terminal is raw: input sent before that is not this fixture's to read.
  writeFileSync(process.env.ORCY_FAKE_INPUT + ".ready", "");
  await new Promise(() => {});
}
if (behavior.sleepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, behavior.sleepMs);
// The installer's last act, the supervisor's clock being the test's: that clock
// starts here, as the deadline does.
if (behavior.clock) writeFileSync(process.env.ORCY_FAKE_CLOCK, String(Date.now()));
process.exit(behavior.exit ?? 0);
IDXEOF
printf 'skill\\n' > "$dir/packages/installer/skills/overview.md"
`,
  );

  // Forbidden commands: any invocation is recorded and fails.
  writeStub(stubDir, "pnpm", `${log("FORBIDDEN-bare-pnpm")}\nexit 1`);
  writeStub(stubDir, "npm", `${log("FORBIDDEN-npm")}\nexit 1`);
  // A process-listing tool that is missing, as far as the script can tell: a
  // stop has to work without one. Where the script has a /proc to look at
  // instead — Linux — that is the whole story; elsewhere ps is what it looks
  // at, so there the real one stands in, or no run would ever end.
  if (process.platform === "linux") {
    writeStub(stubDir, "ps", `${log("FORBIDDEN-ps")}\nexit 127`);
  } else {
    fs.symlinkSync(resolveBin("ps"), path.join(stubDir, "ps"));
  }

  // Pin-aware runners: record args plus the working directory (single quoted
  // word — an unquoted "$*" would word-split across log lines). A deploy stands
  // in for the real one: it stages the built package files and injects the
  // workspace package as a real copy, under the last argument as the target.
  // With failDeploy it reports the failure the real one would.
  // A step that leaves a worker behind — `workerAt` names it. The worker is a
  // real process of the run, in the run's process group, and outlives its step:
  // it writes into the source tree it was started in once its permit exists.
  const leaveWorker = (step: "install" | "build" | "staging"): string =>
    opts.workerAt === step
      ? `
    node -e '${LEFTOVER_WORKER}' </dev/null >/dev/null 2>&1 &
    echo $! > "$ORCY_FAKE_CHILD_PID"`
      : "";
  const deploy = `
case "$*" in
  *" -r build")
    [ -z "$ORCY_FAKE_FAIL_BUILD" ] || exit 47${leaveWorker("build")}
    [ -z "$ORCY_FAKE_BUILD_MS" ] || node -e 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[1]))' "$ORCY_FAKE_BUILD_MS"
    if [ -n "$ORCY_FAKE_SWAP_LOCK" ]; then
      rm -rf "${path.join(home, ".orcy", "bootstrap.lock")}"
      mkdir "${path.join(home, ".orcy", "bootstrap.lock")}"
      echo 424242 > "${path.join(home, ".orcy", "bootstrap.lock")}/pid"
    fi
    ;;
  *" install "*)
${leaveWorker("install")}
    ;;
  *" deploy "*)
${leaveWorker("staging")}
    for a in "$@"; do target="$a"; done
    mkdir -p "$target/dist" "$target/skills" "$target/node_modules/@orcy"
    cp "$PWD/packages/installer/dist/index.js" "$target/dist/" 2>/dev/null
    cp "$PWD/packages/installer/skills/overview.md" "$target/skills/" 2>/dev/null
    cp -r "$PWD/packages/shared" "$target/node_modules/@orcy/shared" 2>/dev/null
    ${opts.failDeploy ? 'echo "ERR_PNPM_DEPLOY_STUBBED" >&2; exit 1 ;;' : ";;"}
esac
exit 0
`;
  if (withCorepack) {
    writeStub(
      stubDir,
      "corepack",
      `printf "corepack %s @PWD=%s\\n" "$*" "$PWD" >> "${logPath}"\n${deploy}`,
    );
  }
  if (withNpx) {
    writeStub(
      stubDir,
      "npx",
      `printf "npx %s @PWD=%s\\n" "$*" "$PWD" >> "${logPath}"\n${deploy}`,
    );
  }

  // With failBackupRemoval, `rm` refuses to remove the previous installer's
  // backup and passes every other removal to the real binary.
  if (opts.failBackupRemoval) {
    fs.rmSync(path.join(stubDir, "rm"));
    writeStub(
      stubDir,
      "rm",
      `for a in "$@"; do last="$a"; done
if [ "$last" = "${path.join(home, ".orcy", "installer.old")}" ] && [ -e "$last" ]; then
  echo "rm: backup refused" >&2
  exit 1
fi
exec "${resolveBin("rm")}" "$@"
`,
    );
  }

  const lockDir = path.join(home, ".orcy", "bootstrap.lock");
  // A bootstrap lock left by another run, if the scenario starts with one.
  if (opts.locked) fs.mkdirSync(lockDir, { recursive: true });

  return {
    logPath,
    markerPath,
    home,
    stubDir,
    installerDir: path.join(home, ".orcy", "installer"),
    lockDir,
    srcDir: path.join(home, ".orcy", "src", "orcy"),
    installer: { clock: opts.clock, ...opts.installer },
    slowBuildMs: opts.slowBuildMs,
    swapLockDuringBuild: opts.swapLockDuringBuild,
    workerAt: opts.workerAt,
    failBuild: opts.failBuild,
    clock,
  };
}

/** The environment install.sh runs in: stub-only PATH, disposable HOME. */
function installerEnv(s: Scenario): NodeJS.ProcessEnv {
  return {
    PATH: s.stubDir,
    HOME: s.home,
    ORCY_INSTALLER_EXEC_MARKER: s.markerPath,
    ORCY_INSTALLER_LOCK: s.lockDir,
    ORCY_FAKE_INSTALLER: JSON.stringify(s.installer),
    ORCY_FAKE_BUILD_MS: s.slowBuildMs ? String(s.slowBuildMs) : "",
    ORCY_FAKE_SWAP_LOCK: s.swapLockDuringBuild ? "1" : "",
    ORCY_FAKE_WORKER_AT: s.workerAt ?? "",
    ORCY_FAKE_FAIL_BUILD: s.failBuild ? "1" : "",
    ORCY_FAKE_WORKER_PERMIT: path.join(s.home, "worker-permit"),
    ORCY_FAKE_CHILD_PID: path.join(s.home, "child.pid"),
    ORCY_FAKE_INSTALLER_PID: path.join(s.home, "installer.pid"),
    ORCY_FAKE_CLOCK: s.clock,
    ORCY_FAKE_INPUT: path.join(s.home, "typed"),
  };
}

function runInstallSh(s: Scenario, args: string[] = []) {
  // Absolute path: the child's PATH is the stub dir only, which has no sh.
  return spawnSync(resolveBin("sh"), [INSTALL_SH, ...args], {
    env: installerEnv(s),
    cwd: s.home,
    encoding: "utf8",
    timeout: 60_000,
  });
}

/** Runs install.sh asynchronously under the scenario's fake clock (with `clock: true` and
 *  `installer.clock` false, so only the test writes the clock file) and moves that clock past
 *  the supervisor's 5 s settle deadline once the run has started settling and its leftover
 *  worker is confirmed running. Asserts on clock reads and process state, not elapsed time. */
async function runPastSettleDeadline(s: Scenario): Promise<{ status: number | null; output: string }> {
  const start = Date.now();
  fs.writeFileSync(s.clock, String(start));
  const child = spawn(resolveBin("sh"), [INSTALL_SH], {
    env: installerEnv(s),
    cwd: s.home,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let text = "";
  child.stdout!.on("data", (d) => (text += d));
  child.stderr!.on("data", (d) => (text += d));
  const done = onExit(child);
  const guard = setTimeout(() => child.kill("SIGKILL"), 10_000);
  const workerFile = path.join(s.home, "child.pid");
  try {
    await until(() => clockReads(s).length > 0 && fs.existsSync(workerFile));
    expect(clockReads(s).length).toBeGreaterThan(0);
    expect(clockReads(s).every((read) => read.startsWith(`${start} `))).toBe(true);
    const worker = Number(fs.readFileSync(workerFile, "utf8"));
    expect(isRunning(worker)).toBe(true);
    fs.writeFileSync(s.clock, String(start + 5001));
    await done;
    expect(clockReads(s).some((read) => Number(read.split(" ")[0]) >= start + 5001)).toBe(true);
    expect(isRunning(worker)).toBe(true);
    return { status: child.exitCode, output: text };
  } finally {
    clearTimeout(guard);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

const logLines = (s: Scenario): string[] => (fs.existsSync(s.logPath) ? readLog(s) : []);

function readLog(s: Scenario): string[] {
  if (!fs.existsSync(s.logPath)) return [];
  return fs
    .readFileSync(s.logPath, "utf8")
    .split("\n")
    .filter((l) => l.length > 0);
}

const firstIndex = (lines: string[], re: RegExp): number => lines.findIndex((l) => re.test(l));

/** That a stop needed no process-listing tool. That can only be said where the
 *  script has a /proc to look at, and there the stub would have logged one.
 *  Elsewhere `ps` is what the script looks with — the real one, which logs
 *  nothing — so there is nothing here to hold it to. */
const noProcessListingTool = (s: Scenario): boolean =>
  process.platform !== "linux" || !readLog(s).some((l) => l.startsWith("FORBIDDEN-ps"));

/** What the supervisor has been told the time is, each time it asked — its clock
 *  being the test's — oldest read first. A look at an occupied group ends with
 *  one; so does the reading that sets the deadline. */
const clockReads = (s: Scenario): string[] =>
  fs.existsSync(s.clock + ".trace")
    ? fs.readFileSync(s.clock + ".trace", "utf8").split("\n").filter(Boolean)
    : [];

/** Resolves as the supervisor asks its clock again — the end of a look — while
 *  the pause that follows still lies ahead: it is idle until its next look. A
 *  reading heard too late to act in that pause is left for the next one. It
 *  fails, and the watcher goes with it, once the run is over or no reading has
 *  come for a while: a supervisor that has stopped looking is not waited on. */
const justLooked = (s: Scenario, runOver: Promise<unknown>): Promise<void> =>
  new Promise((resolve, reject) => {
    const trace = path.basename(s.clock) + ".trace";
    let end: (why?: unknown) => void;
    const watcher = fs.watch(s.home, (_, name) => {
      if (name !== trace) return;
      const last = clockReads(s).at(-1);
      if (!last || Date.now() - Number(last.split(" ")[1]) > 60) return;
      end();
    });
    const timer = setTimeout(() => end(new Error("the supervisor stopped asking its clock")), 3000);
    // Every way out leaves nothing behind: no timer, no listener, no watcher.
    end = (why) => {
      clearTimeout(timer);
      watcher.removeAllListeners("error");
      watcher.close();
      if (why === undefined) resolve();
      else reject(why);
    };
    watcher.on("error", end);
    void runOver.then(() => end(new Error("the run ended before the supervisor looked again")));
  });

describe("install.sh — pin-aware pnpm bootstrap (hermetic)", () => {
  it("corepack branch: resolves the extracted pin and runs install/build through it", () => {
    expect(REPO_PIN.split("+")[0]).not.toBe(ARCHIVE_PIN);
    const s = buildScenario({ pin: ARCHIVE_PIN });
    const r = runInstallSh(s);
    expect(r.status).toBe(0);

    const lines = readLog(s);
    const curl = firstIndex(lines, /^curl/);
    const tar = firstIndex(lines, /^tar/);
    const probe = lines.findIndex((line) =>
      line.startsWith(`corepack ${ARCHIVE_PIN} --version @PWD=`),
    );
    const install = lines.indexOf(
      `corepack ${ARCHIVE_PIN} install --frozen-lockfile @PWD=${s.srcDir}`,
    );
    const build = lines.indexOf(`corepack ${ARCHIVE_PIN} -r build @PWD=${s.srcDir}`);
    expect(curl).toBeGreaterThanOrEqual(0);
    expect(tar).toBeGreaterThan(curl);
    expect(probe).toBeGreaterThan(tar);
    expect(install).toBeGreaterThan(probe);
    expect(build).toBeGreaterThan(install);

    // Preferred runner: npx is never invoked.
    expect(lines.some((l) => l.startsWith("npx"))).toBe(false);
    // The final installer exec ran (order preserved through the end).
    expect(fs.existsSync(s.markerPath)).toBe(true);
    // No bare pnpm / npm invocation anywhere.
    expect(lines.some((l) => l.startsWith("FORBIDDEN"))).toBe(false);
  });

  it("hands off a standalone installer: a production-only deploy of the built package, after the build", () => {
    const s = buildScenario({ pin: ARCHIVE_PIN });
    const r = runInstallSh(s, ["--yes", "--components=api"]);
    expect(r.status).toBe(0);

    const lines = readLog(s);
    const build = lines.indexOf(`corepack ${ARCHIVE_PIN} -r build @PWD=${s.srcDir}`);
    // The deploy runs AFTER the build, through the same source-derived pin,
    // from the built source tree, into a staging directory beside any previous
    // installer, and is swapped in only once its entry point exists.
    const deploy = lines.indexOf(
      `corepack ${ARCHIVE_PIN} --filter ./packages/installer deploy --prod --config.inject-workspace-packages=true ${s.installerDir}.new @PWD=${s.srcDir}`,
    );
    expect(build).toBeGreaterThanOrEqual(0);
    expect(deploy).toBeGreaterThan(build);
    // Production-only, and no version range is resolved afresh for code that
    // runs immediately: the deploy carries the locked dependency graph.
    expect(lines.some((l) => l.includes("install --prod"))).toBe(false);

    // The handed-off copy ran OUTSIDE the workspace, resolved its workspace
    // dependency from its own real copy, and received the caller's arguments.
    expect(JSON.parse(fs.readFileSync(s.markerPath, "utf8"))).toMatchObject({
      args: ["--yes", "--components=api"],
      shared: "shared",
    });

    // Built files the running installer needs (entry point + skill bundle), in
    // their final place; the staging directory is gone.
    expect(fs.existsSync(path.join(s.installerDir, "dist", "index.js"))).toBe(true);
    expect(fs.existsSync(path.join(s.installerDir, "skills", "overview.md"))).toBe(true);
    expect(fs.existsSync(`${s.installerDir}.new`)).toBe(false);
    expect(fs.existsSync(`${s.installerDir}.old`)).toBe(false);

    // Nothing outside the staged directory was relied on for resolution.
    expect(fs.existsSync(path.join(s.home, ".orcy", "node_modules"))).toBe(false);
  });

  it("npx branch: falls back to the same extracted pin when corepack is unavailable", () => {
    const s = buildScenario({ pin: ARCHIVE_PIN, withCorepack: false });
    const r = runInstallSh(s);
    expect(r.status).toBe(0);

    const lines = readLog(s);
    const probe = lines.findIndex((line) =>
      line.startsWith(`npx --yes ${ARCHIVE_PIN} --version @PWD=`),
    );
    const install = lines.indexOf(
      `npx --yes ${ARCHIVE_PIN} install --frozen-lockfile @PWD=${s.srcDir}`,
    );
    const build = lines.indexOf(`npx --yes ${ARCHIVE_PIN} -r build @PWD=${s.srcDir}`);
    const tar = firstIndex(lines, /^tar/);
    expect(tar).toBeGreaterThanOrEqual(0);
    expect(probe).toBeGreaterThan(tar);
    expect(install).toBeGreaterThan(probe);
    expect(build).toBeGreaterThan(install);
    const deploy = lines.indexOf(
      `npx --yes ${ARCHIVE_PIN} --filter ./packages/installer deploy --prod --config.inject-workspace-packages=true ${s.installerDir}.new @PWD=${s.srcDir}`,
    );
    expect(deploy).toBeGreaterThan(build);
    expect(lines.some((l) => l.startsWith("corepack"))).toBe(false);
    expect(fs.existsSync(s.markerPath)).toBe(true);
    expect(lines.some((l) => l.startsWith("FORBIDDEN"))).toBe(false);
  });

  it("fails closed with the pin in the message when neither corepack nor npx can run it", () => {
    const s = buildScenario({ pin: ARCHIVE_PIN, withCorepack: false, withNpx: false });
    const r = runInstallSh(s);
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}\n${r.stderr}`).toContain(
      `Unable to run the pinned pnpm (${ARCHIVE_PIN}) via corepack or npx.`,
    );
    // Extraction happened, but nothing ran after resolution failed.
    const lines = readLog(s);
    expect(lines.some((l) => l.startsWith("tar"))).toBe(true);
    expect(lines.some((l) => /install|build/.test(l))).toBe(false);
    expect(fs.existsSync(s.markerPath)).toBe(false);
  });

  it.each(["npm@10.0.0", "pnpm@^9.0.0", "pnpm", null])(
    "fails closed on a non-exact/non-pnpm source pin: %s",
    (pin) => {
      const s = buildScenario({ pin: pin as string | null });
      const r = runInstallSh(s);
      expect(r.status).not.toBe(0);
      expect(`${r.stdout}\n${r.stderr}`).toMatch(/packageManager/i);
      const lines = readLog(s);
      expect(lines.some((l) => /install --frozen-lockfile|-r build/.test(l))).toBe(false);
      expect(fs.existsSync(s.markerPath)).toBe(false);
    },
  );
});

const output = (r: { stdout: string; stderr: string }): string => `${r.stdout}\n${r.stderr}`;

/** A working installer from an earlier run, recognisable by its content. Returns its entry point. */
const seedPreviousInstaller = (s: Scenario): string => {
  const previous = path.join(s.installerDir, "dist", "index.js");
  fs.mkdirSync(path.dirname(previous), { recursive: true });
  fs.writeFileSync(previous, "previous installer");
  return previous;
};

/** The state a run leaves when interrupted while promoting: the previous
 *  installer moved aside, nothing active. Returns the moved-aside entry point. */
const seedInterruptedPromotion = (s: Scenario): string => {
  const aside = path.join(`${s.installerDir}.old`, "dist", "index.js");
  fs.mkdirSync(path.dirname(aside), { recursive: true });
  fs.writeFileSync(aside, "previous installer");
  return aside;
};

describe("install.sh — a failed handoff fails closed", () => {
  it("never prints the bootstrap's completion banner", () => {
    // Regression check for the removed "Setup complete" line: it fails against
    // the previous install.sh, which printed it before the installer ran. The
    // install's own completion is the wizard's to report (clean-install.test.ts).
    const s = buildScenario({});
    const r = runInstallSh(s);
    expect(r.status).toBe(0);
    expect(output(r)).not.toMatch(/setup complete/i);
  });

  it("exits non-zero, names the cause, and keeps the previous installer when the deploy fails", () => {
    const s = buildScenario({ failDeploy: true });
    const previous = seedPreviousInstaller(s);
    const r = runInstallSh(s);
    expect(r.status).not.toBe(0);
    expect(output(r)).toMatch(/failed to prepare the installer/i);
    expect(output(r)).not.toMatch(/setup complete/i);
    // The installer never started, and the one already in place is untouched.
    expect(fs.existsSync(s.markerPath)).toBe(false);
    expect(fs.readFileSync(previous, "utf8")).toBe("previous installer");
    expect(fs.existsSync(`${s.installerDir}.new`)).toBe(false);
  });

  it("exits non-zero, names the cause, and keeps the previous installer when the installer was never built", () => {
    const s = buildScenario({ built: false });
    const previous = seedPreviousInstaller(s);
    const r = runInstallSh(s);
    expect(r.status).not.toBe(0);
    expect(output(r)).toMatch(/failed to stage the installer/i);
    expect(fs.existsSync(s.markerPath)).toBe(false);
    expect(fs.readFileSync(previous, "utf8")).toBe("previous installer");
    expect(fs.existsSync(`${s.installerDir}.new`)).toBe(false);
  });

  it("exits non-zero and puts the previous installer back when the new one cannot be moved into place", () => {
    const s = buildScenario({ failPromotion: true });
    const previous = seedPreviousInstaller(s);
    const r = runInstallSh(s);
    expect(r.status).not.toBe(0);
    expect(output(r)).toMatch(/failed to put the new installer in place/i);
    expect(fs.existsSync(s.markerPath)).toBe(false);
    expect(fs.readFileSync(previous, "utf8")).toBe("previous installer");
    expect(fs.existsSync(`${s.installerDir}.old`)).toBe(false);
  });

  it("restores the installer a previous run left moved aside, even when this run then fails", () => {
    const s = buildScenario({ failDeploy: true });
    const aside = seedInterruptedPromotion(s);
    const r = runInstallSh(s);
    expect(r.status).not.toBe(0);
    // Restored before anything else could fail, so it is the active installer again.
    expect(fs.existsSync(aside)).toBe(false);
    expect(fs.readFileSync(path.join(s.installerDir, "dist", "index.js"), "utf8")).toBe(
      "previous installer",
    );
    expect(fs.existsSync(s.markerPath)).toBe(false);
  });

  it("replaces the installer a previous run left moved aside with a freshly staged one", () => {
    const s = buildScenario({});
    seedInterruptedPromotion(s);
    const r = runInstallSh(s, ["--yes", "--components=api"]);
    expect(r.status).toBe(0);
    // The newly staged installer is the active one, and it ran.
    expect(JSON.parse(fs.readFileSync(s.markerPath, "utf8"))).toMatchObject({
      args: ["--yes", "--components=api"],
    });
    expect(fs.existsSync(`${s.installerDir}.old`)).toBe(false);
    expect(fs.existsSync(`${s.installerDir}.new`)).toBe(false);
  });

  it("clears a backup left beside an active installer", () => {
    // A run interrupted right after promotion: the new installer is active and
    // the previous one was not deleted yet.
    const s = buildScenario({});
    seedPreviousInstaller(s);
    seedInterruptedPromotion(s);
    const r = runInstallSh(s);
    expect(r.status).toBe(0);
    expect(fs.existsSync(`${s.installerDir}.old`)).toBe(false);
    expect(fs.existsSync(`${s.installerDir}.new`)).toBe(false);
  });
});

describe("install.sh — one installer run at a time", () => {
  const marker = (s: Scenario) =>
    JSON.parse(fs.readFileSync(s.markerPath, "utf8")) as {
      lockHeld: boolean;
      lockOwner: string | null;
      args: string[];
    };

  it("stops before it touches anything while another run holds the lock, and leaves that lock alone", () => {
    const s = buildScenario({ locked: true });
    const r = runInstallSh(s);
    expect(r.status).not.toBe(0);
    expect(output(r)).toMatch(/another orcy installer run may be in progress/i);
    // Nothing was downloaded, staged or handed off, and the lock is still there.
    expect(readLog(s)).toEqual([]);
    expect(fs.existsSync(s.lockDir)).toBe(true);
    expect(fs.existsSync(s.markerPath)).toBe(false);
  });

  it("never takes a lock over: one left by a run that is gone is named for removal by hand", () => {
    // Taking a lock over cannot be told apart, safely, from removing a lock a
    // live run has just re-acquired — so it is not attempted.
    const s = buildScenario({ locked: true });
    const r = runInstallSh(s);
    expect(r.status).not.toBe(0);
    expect(output(r)).toMatch(/left by an interrupted run/i);
    expect(output(r)).toContain(`Remove ${s.lockDir} and run this again.`);
    expect(fs.existsSync(s.lockDir)).toBe(true);
  });

  it("holds the lock while the installer runs and releases it once the installer has exited", () => {
    // The wizard rebuilds the same source tree, so a second bootstrap must not
    // be let in before it is finished.
    const s = buildScenario({});
    const r = runInstallSh(s, ["--yes", "--components=api"]);
    expect(r.status).toBe(0);
    expect(marker(s).lockHeld).toBe(true);
    expect(marker(s).lockOwner).toBe(String(r.pid));
    expect(marker(s).args).toEqual(["--yes", "--components=api"]);
    expect(fs.existsSync(s.lockDir)).toBe(false);
  });

  it("gives the installer's exit status to the script and releases the lock when it fails", () => {
    const s = buildScenario({ installer: { exit: 3 } });
    const r = runInstallSh(s);
    expect(r.status).toBe(3);
    expect(fs.existsSync(s.lockDir)).toBe(false);
  });

  it("stops the installer on a termination request, then releases the lock and reports the cancellation", async () => {
    // The signal reaches the process the caller knows — the one install.sh
    // became. It must reach the installer, which here would run for 10 s.
    const s = buildScenario({ installer: { sleepMs: 10_000, exit: 4 } });
    const child = spawn(resolveBin("sh"), [INSTALL_SH], {
      env: installerEnv(s),
      cwd: s.home,
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Wait until the installer has started (it reports that in its marker).
    for (let i = 0; i < 100 && !fs.existsSync(s.markerPath); i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    expect(fs.existsSync(s.markerPath)).toBe(true);
    expect(fs.existsSync(s.lockDir)).toBe(true);
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    await exited;
    // 128 + SIGTERM (15), not the installer's own would-be status.
    expect(child.exitCode).toBe(143);
    expect(fs.existsSync(s.lockDir)).toBe(false);
  });

  it.each([
    ["SIGINT", 130],
    ["SIGHUP", 129],
    ["SIGQUIT", 131],
  ])("stops the install on %s and reports %i", async (name, status) => {
    // SIGTERM is covered above. SIGQUIT is Ctrl-\ at the terminal: the install
    // runs in a session of its own, so it would not get that one by itself.
    const s = buildScenario({ installer: { spawnChild: true, sleepMs: 10_000 } });
    const child = spawn(resolveBin("sh"), [INSTALL_SH], {
      env: installerEnv(s),
      cwd: s.home,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const childPidFile = path.join(s.home, "child.pid");
    await until(() => fs.existsSync(childPidFile));
    const build = Number(fs.readFileSync(childPidFile, "utf8"));
    const done = onExit(child);
    process.kill(child.pid!, name);
    await done;
    expect(child.exitCode).toBe(status);
    expect(fs.existsSync(s.lockDir)).toBe(false);
    expect(isRunning(build)).toBe(false);
  });

  it("leaves no anchor behind when the supervisor is killed outright after the install has ended", async () => {
    // The installer has exited and left a worker, and the supervisor is waiting
    // before it keeps the lock. Killed outright, it can no longer end the
    // anchor: the lock stays by design, and the anchor has to leave by itself.
    const s = buildScenario({ installer: { spawnChild: true, writePid: true } });
    const child = spawn(resolveBin("sh"), [INSTALL_SH], {
      env: installerEnv(s),
      cwd: s.home,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const installerPidFile = path.join(s.home, "installer.pid");
    await until(() => fs.existsSync(installerPidFile));
    const installer = Number(fs.readFileSync(installerPidFile, "utf8"));
    await until(() => processState(installer) === "");
    expect(processState(installer)).toBe("");
    const anchor = anchorOf(s.home);
    expect(anchor).toBeGreaterThan(0); // the anchor is not
    child.kill("SIGKILL");
    await onExit(child);
    expect(fs.existsSync(s.lockDir)).toBe(true);
    await until(() => !isRunning(anchor));
    expect(isRunning(anchor)).toBe(false);
  }, 15_000);

  it("stops the processes the installer started before the lock is released", async () => {
    // The wizard runs its build through blocking child processes. Stopping the
    // installer alone would leave them building in the shared source tree after
    // the lock is gone.
    const s = buildScenario({ installer: { spawnChild: true, sleepMs: 10_000 } });
    const child = spawn(resolveBin("sh"), [INSTALL_SH], {
      env: installerEnv(s),
      cwd: s.home,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const childPidFile = path.join(s.home, "child.pid");
    await until(() => fs.existsSync(childPidFile));
    const build = Number(fs.readFileSync(childPidFile, "utf8"));
    expect(isRunning(build)).toBe(true); // it is running
    const done = onExit(child);
    child.kill("SIGTERM");
    await done;
    expect(child.exitCode).toBe(143);
    expect(fs.existsSync(s.lockDir)).toBe(false);
    // The lock is gone, so nothing of this run may still be using the source tree.
    expect(isRunning(build)).toBe(false);
    // Nothing was looked up to be stopped through a process-listing tool.
    expect(noProcessListingTool(s)).toBe(true);
  });

  it("stops a worker whose parent already exited before the stop, so nothing of the run outlives the lock", async () => {
    // No walk of the installer's process tree could find this worker: its parent
    // is gone and it has been reparented. It still belongs to the install: it is
    // in the installer's process group, which outlives the parent.
    const s = buildScenario({ installer: { orphanWorker: true, sleepMs: 10_000 } });
    const child = spawn(resolveBin("sh"), [INSTALL_SH], {
      env: installerEnv(s),
      cwd: s.home,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const workerPidFile = path.join(s.home, "child.pid");
    await until(() => fs.existsSync(workerPidFile));
    const worker = Number(fs.readFileSync(workerPidFile, "utf8"));
    // The worker's parent is gone before the stop comes, so the worker really
    // has been reparented — and only then is the stop a test of that case.
    const formerParent = Number(fs.readFileSync(`${workerPidFile}.parent`, "utf8"));
    await until(() => processState(formerParent) === "");
    expect(processState(formerParent)).toBe("");
    expect(isRunning(worker)).toBe(true);
    const done = onExit(child);
    child.kill("SIGTERM");
    await done;
    expect(child.exitCode).toBe(143);
    expect(fs.existsSync(s.lockDir)).toBe(false);
    expect(isRunning(worker)).toBe(false);
    expect(noProcessListingTool(s)).toBe(true);
  });

  it("keeps the lock, and says which one to remove, while a process of the run is still running", async () => {
    // The installer has exited on its own and left a worker behind. Nothing
    // signalled it, so it is still at work in the tree the next run would
    // replace: the lock must not be handed back over its head. Its name holds
    // a newline and a parenthesis, which /proc does not quote.
    const s = buildScenario({ clock: true, installer: { clock: false, namedWorker: true } });
    const r = await runPastSettleDeadline(s);
    expect(r.status).toBe(1);
    expect(fs.existsSync(s.lockDir)).toBe(true);
    expect(r.output).toContain("still running, so the lock is kept");
    expect(r.output).toContain(`remove ${s.lockDir} and run this again.`);
    // The worker really was running all along, and is stopped here by hand.
    const worker = Number(fs.readFileSync(path.join(s.home, "child.pid"), "utf8"));
    // Its awkward name is the kernel's own record of it, newline included.
    if (process.platform === "linux") {
      expect(fs.readFileSync(`/proc/${worker}/stat`, "utf8")).toMatch(/\(build\n\)orker/);
    }
    expect(isRunning(worker)).toBe(true);
    process.kill(worker, "SIGKILL");
  }, 15_000);

  it.each(["install", "build", "staging"] as const)(
    "keeps the lock, and says which one to remove, once a run whose %s left a worker behind has ended",
    async (step) => {
      // The run itself went well: the installer ran and exited 0. Its worker is
      // still at work in the tree the next run would replace, so the lock is not
      // this run's to give back — whichever step started the worker.
      const s = buildScenario({ clock: true, installer: { clock: false }, workerAt: step });
      const r = await runPastSettleDeadline(s);
      expect(fs.existsSync(s.markerPath)).toBe(true);
      expect(r.status).toBe(1);
      expect(r.output).toContain("still running, so the lock is kept");
      expect(r.output).toContain(`remove ${s.lockDir} and run this again.`);
      expect(fs.existsSync(s.lockDir)).toBe(true);
      const worker = Number(fs.readFileSync(path.join(s.home, "child.pid"), "utf8"));
      expect(isRunning(worker)).toBe(true);
      process.kill(worker, "SIGKILL");
    },
    15_000,
  );

  it("keeps the lock while a failed run's build worker is still at work, so a second run cannot take the tree over under it", async () => {
    // The build leaves a worker behind; the run then fails at staging and ends.
    // The worker is still at work in the source tree, which a second run would
    // delete and extract anew under it — so the lock is not the failed run's to
    // give back while its worker is.
    const s = buildScenario({ clock: true, installer: { clock: false }, failDeploy: true, workerAt: "build" });
    const first = await runPastSettleDeadline(s);
    expect(first.status).toBe(1);
    expect(first.output).toMatch(/failed to prepare the installer/i);
    const worker = Number(fs.readFileSync(path.join(s.home, "child.pid"), "utf8"));
    expect(worker).toBeGreaterThan(0);
    expect(isRunning(worker)).toBe(true);
    expect(fs.existsSync(s.lockDir)).toBe(true);
    expect(first.output).toContain("still running, so the lock is kept");
    // The second run stops before it touches anything: the tree stays the first run's.
    const before = readLog(s);
    const second = runInstallSh(s);
    expect(second.status).toBe(1);
    expect(output(second)).toMatch(/another orcy installer run may be in progress/i);
    expect(readLog(s)).toEqual(before);
    // The worker's write lands in the tree it was started in — and the lock
    // outlives the worker, as the first run said: by hand it goes.
    fs.writeFileSync(path.join(s.home, "worker-permit"), "");
    await until(() => !isRunning(worker));
    expect(fs.readFileSync(path.join(s.srcDir, "from-a-worker"), "utf8")).toContain("worker");
    expect(fs.existsSync(s.lockDir)).toBe(true);
  }, 20_000);

  it("gives the run the status of the step that failed before the handoff, and releases the lock", () => {
    const s = buildScenario({ failBuild: true });
    const r = runInstallSh(s);
    expect(r.status).toBe(47);
    expect(fs.existsSync(s.markerPath)).toBe(false);
    expect(fs.existsSync(s.lockDir)).toBe(false);
  });

  it("releases the lock when the last process of the run ends at the deadline, not long before", async () => {
    // The supervisor's clock is the test's here. It starts at the installer's
    // exit, as the deadline does, and says the deadline has passed only once the
    // test says so — so where the worker's end falls is a matter of sequence, not
    // of timing:
    // 1. The supervisor looks and finds the group occupied, five times over. A
    //    look ends with a reading of the clock, and the supervisor is idle until
    //    the next one, 250 ms later by then.
    // 2. In that pause the test ends the worker, then moves the clock past the
    //    deadline: no look falls between the two.
    // 3. The next look finds the group empty with the deadline gone by. A group
    //    that has just emptied must not cost a lock: the look is confirmed, and
    //    the one after it releases.
    // A supervisor that does not confirm past the deadline keeps the lock at 3
    // and fails here. One told the deadline has passed while the worker is still
    // there keeps it too — on the real clock, in "keeps the lock, and says which
    // one to remove, while a process of the run is still running".
    const s = buildScenario({ clock: true, installer: { spawnChild: true } });
    const child = spawn(resolveBin("sh"), [INSTALL_SH], {
      env: installerEnv(s),
      cwd: s.home,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const done = onExit(child);
    // What the run says, for a failure to show.
    let said = "";
    child.stderr!.on("data", (d: Buffer) => (said += d));
    const workerPidFile = path.join(s.home, "child.pid");
    try {
      // The installer has started the clock on its way out, and the supervisor
      // has set its deadline by it.
      await until(() => clockReads(s).length > 0 && fs.existsSync(workerPidFile));
      const start = Number(fs.readFileSync(s.clock, "utf8"));
      const worker = Number(fs.readFileSync(workerPidFile, "utf8"));
      expect(worker).toBeGreaterThan(0);
      // Five looks, each ended by a reading — the deadline's own was the first —
      // and the group was occupied every time.
      await until(() => clockReads(s).length >= 6);
      expect(isRunning(worker)).toBe(true);
      expect(clockReads(s).every((read) => read.startsWith(start + " "))).toBe(true);
      await justLooked(s, done);
      process.kill(worker, "SIGKILL");
      fs.writeFileSync(s.clock, String(start + 5001));
      const passed = Date.now();
      await done;
      expect(child.exitCode, said).toBe(0);
      expect(fs.existsSync(s.lockDir)).toBe(false);
      // Confirmed, not waved through: the release came no sooner than the look
      // that found the group empty and the one after it, 250 ms apart. A group
      // that emptied before the clock passed the deadline would end the run one
      // look sooner.
      expect(Date.now() - passed).toBeGreaterThanOrEqual(350);
    } finally {
      // Nothing of the run outlives a failed test.
      child.kill("SIGKILL");
    }
  }, 15_000);

  it("stops what is left of the run when asked to stop while the lock is still waited for", async () => {
    // The installer has exited and left a worker, and the supervisor is waiting
    // before it keeps the lock. A termination request now must reach the worker
    // — the install's group is still this run's until the run is over.
    const s = buildScenario({ installer: { spawnChild: true, writePid: true } });
    const child = spawn(resolveBin("sh"), [INSTALL_SH], {
      env: installerEnv(s),
      cwd: s.home,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const done = onExit(child);
    const installerPidFile = path.join(s.home, "installer.pid");
    await until(() => fs.existsSync(installerPidFile));
    const installer = Number(fs.readFileSync(installerPidFile, "utf8"));
    const childPidFile = path.join(s.home, "child.pid");
    await until(() => fs.existsSync(childPidFile));
    const build = Number(fs.readFileSync(childPidFile, "utf8"));
    await until(() => processState(installer) === "");
    expect(processState(installer)).toBe("");
    expect(isRunning(build)).toBe(true); // the worker is not
    child.kill("SIGTERM");
    await done;
    expect(child.exitCode).toBe(143);
    expect(fs.existsSync(s.lockDir)).toBe(false);
    expect(isRunning(build)).toBe(false);
  }, 15_000);

  it.skipIf(!SUBREAPER)(
    "does not wait for the dead: releases the lock although nothing reaps a cancelled run",
    async () => {
      // A zombie has exited and only waits to be reaped; it uses no tree. Under
      // an init that never reaps, it stays in the process group for good — a
      // lock that waited for the group to vanish would be kept for good.
      const s = buildScenario({ installer: { spawnChild: true, sleepMs: 10_000 } });
      const child = spawn(SUBREAPER!, ["-c", NO_REAP, resolveBin("sh"), INSTALL_SH], {
        env: installerEnv(s),
        cwd: s.home,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout!.on("data", (d) => (out += d));
      child.stderr!.on("data", (d) => (out += d));
      let supervisor = 0;
      try {
        const lockMarker = path.join(s.lockDir, "pid");
        await until(() => fs.existsSync(lockMarker));
        supervisor = Number(fs.readFileSync(lockMarker, "utf8"));
        // A zero here would mean this test's own process group, never a run's.
        expect(supervisor).toBeGreaterThan(0);
        const childPidFile = path.join(s.home, "child.pid");
        await until(() => fs.existsSync(childPidFile));
        const build = Number(fs.readFileSync(childPidFile, "utf8"));
        process.kill(supervisor, "SIGTERM");
        await until(() => out.includes("NO_REAP_EXIT"));
        expect(out).toMatch(/NO_REAP_EXIT 143/);
        expect(fs.existsSync(s.lockDir)).toBe(false);
        // The dead really were never reaped: the worker is a zombie still.
        expect(processState(build)).toMatch(/^Z/);
      } finally {
        // Either way nothing of the fixture outlives the test.
        if (supervisor > 0) {
          try {
            process.kill(supervisor, "SIGKILL");
          } catch {}
        }
        child.kill("SIGKILL");
      }
    },
    15_000,
  );

  it("passes Ctrl-Z and resume on to the installer", async () => {
    // The installer runs in a session of its own, so a stop sent to this
    // script's process does not reach it by itself.
    const s = buildScenario({ installer: { writePid: true, sleepMs: 2500 } });
    const child = spawn(resolveBin("sh"), [INSTALL_SH], {
      env: installerEnv(s),
      cwd: s.home,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const installerPidFile = path.join(s.home, "installer.pid");
    await until(() => fs.existsSync(installerPidFile));
    const installer = Number(fs.readFileSync(installerPidFile, "utf8"));
    expect(processState(installer)).not.toMatch(/^T/);
    child.kill("SIGTSTP");
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    expect(processState(installer)).toMatch(/^T/);
    child.kill("SIGCONT");
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    const resumedState = processState(installer);
    expect(resumedState).toMatch(/^[^TZ]/);
    await onExit(child);
    expect(child.exitCode).toBe(0);
    expect(fs.existsSync(s.lockDir)).toBe(false);
  });

  it("does not report a cancelled run as successful, even when the installer ignores the signal", async () => {
    const s = buildScenario({ installer: { sleepMs: 1200, exit: 0, ignoreSignals: true } });
    const child = spawn(resolveBin("sh"), [INSTALL_SH], {
      env: installerEnv(s),
      cwd: s.home,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = onExit(child);
    const ready = `${s.markerPath}.signal-ready`;
    await until(() => fs.existsSync(ready));
    expect(fs.existsSync(ready)).toBe(true);
    expect(child.exitCode).toBeNull();
    child.kill("SIGTERM");
    await exited;
    expect(child.exitCode).toBe(143);
    expect(fs.existsSync(s.lockDir)).toBe(false);
  });

  it.each([
    ["SIGINT", 130],
    ["SIGHUP", 129],
    ["SIGQUIT", 131],
    ["SIGTERM", 143],
  ])(
    "stops a build in progress and the worker it left behind on %s, then releases the lock and reports %i",
    async (name, status) => {
      // The build is succeeding, a worker of its own already at work beside it,
      // when the signal reaches the script's process — the supervisor's, now. It
      // stops the whole group at once, and the run ends as interrupted, before
      // any installer is handed off to. The lock is released only once the
      // worker has gone with the rest; a process outside the group is not this
      // run's to stop.
      const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      try {
        const s = buildScenario({ slowBuildMs: 10_000, workerAt: "build" });
        const child = spawn(resolveBin("sh"), [INSTALL_SH], {
          env: installerEnv(s),
          cwd: s.home,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const childPidFile = path.join(s.home, "child.pid");
        await until(() => fs.existsSync(childPidFile) && readLog(s).some((l) => l.includes("-r build")));
        const worker = Number(fs.readFileSync(childPidFile, "utf8"));
        expect(isRunning(worker)).toBe(true);
        const done = onExit(child);
        const at = Date.now();
        process.kill(child.pid!, name);
        await done;
        // Stopped as it stood, not once the ten-second build had run out.
        expect(Date.now() - at).toBeLessThan(8000);
        expect(child.exitCode).toBe(status);
        expect(fs.existsSync(s.markerPath)).toBe(false);
        expect(isRunning(worker)).toBe(false);
        expect(fs.existsSync(s.lockDir)).toBe(false);
        expect(isRunning(bystander.pid!)).toBe(true);
      } finally {
        bystander.kill("SIGKILL");
      }
    },
    15_000,
  );

  it("never removes a lock another run has taken in the meantime", () => {
    // Only reachable if the user deletes a live lock by hand — but cleanup
    // must still not take the next run's lock with it, whether or not the new
    // directory reuses the old one's inode.
    const s = buildScenario({ installer: { swapLock: true } });
    const r = runInstallSh(s);
    expect(r.status, output(r)).toBe(0);
    expect(fs.readFileSync(path.join(s.lockDir, "pid"), "utf8").trim()).toBe("424242");
  });

  it("releases the lock when the run fails", () => {
    const s = buildScenario({ failDeploy: true });
    const r = runInstallSh(s);
    expect(r.status).toBe(1);
    expect(fs.existsSync(s.lockDir)).toBe(false);
  });

  it("never removes a lock another run has taken, when this run then fails before the handoff", () => {
    // Same as above for the shell's own cleanup, which is what runs when a
    // run ends before any installer exists.
    const s = buildScenario({ failDeploy: true, swapLockDuringBuild: true });
    const r = runInstallSh(s);
    expect(r.status).not.toBe(0);
    expect(fs.readFileSync(path.join(s.lockDir, "pid"), "utf8").trim()).toBe("424242");
  });

  it("restores an installer left moved aside even when this run fails before staging", () => {
    // The recovery must not wait for the download, install and build: a
    // failure in any of them would otherwise leave the machine without one.
    const s = buildScenario({ failDownload: true });
    const aside = seedInterruptedPromotion(s);
    const r = runInstallSh(s);
    expect(r.status).not.toBe(0);
    expect(output(r)).toMatch(/failed to download source/i);
    expect(fs.existsSync(aside)).toBe(false);
    expect(fs.readFileSync(path.join(s.installerDir, "dist", "index.js"), "utf8")).toBe(
      "previous installer",
    );
    expect(fs.existsSync(s.lockDir)).toBe(false);
  });
});

describe("install.sh — promotion versus the previous installer's backup", () => {
  const marker = (s: Scenario) =>
    JSON.parse(fs.readFileSync(s.markerPath, "utf8")) as { lockHeld: boolean };

  it("stops with the working installer untouched when a stale backup cannot be cleared", () => {
    // A run interrupted right after promotion leaves the new installer active
    // and the old one not deleted yet. If that old one will not go, the active
    // one is not replaced without a way back.
    const s = buildScenario({ failBackupRemoval: true });
    const previous = seedPreviousInstaller(s);
    seedInterruptedPromotion(s);
    const r = runInstallSh(s);
    expect(r.status).not.toBe(0);
    expect(output(r)).toMatch(/could not remove the previous installer's backup/i);
    expect(output(r)).toContain(`Remove ${s.installerDir}.old and run this again.`);
    expect(fs.readFileSync(previous, "utf8")).toBe("previous installer");
    expect(fs.existsSync(s.markerPath)).toBe(false);
    expect(fs.existsSync(`${s.installerDir}.new`)).toBe(false);
  });

  it("hands off to the new installer even when the old one cannot be deleted afterwards", () => {
    const s = buildScenario({ failBackupRemoval: true });
    seedPreviousInstaller(s);
    const r = runInstallSh(s);
    expect(r.status, output(r)).toBe(0);
    // The new installer ran, and the old one was kept and named.
    expect(marker(s).lockHeld).toBe(true);
    expect(output(r)).toMatch(/the previous installer is kept at .*installer\.old and can be deleted/i);
    expect(fs.readFileSync(path.join(`${s.installerDir}.old`, "dist", "index.js"), "utf8")).toBe(
      "previous installer",
    );
  });
});

describe.skipIf(!SCRIPT)("install.sh — interactive handoff through a terminal", () => {
  /** Runs the script inside a pseudo-terminal, its stdin at end-of-input — what
   *  a piped `curl … | bash` leaves — and lets the test type into that terminal. */
  const throughTerminal = (s: Scenario, args = "") => {
    const child = spawn(
      SCRIPT!,
      [
        "--quiet",
        "--return",
        "--command",
        `"${resolveBin("sh")}" "${INSTALL_SH}" ${args} < /dev/null`,
        "/dev/null",
      ],
      { env: installerEnv(s), cwd: s.home, stdio: ["pipe", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout!.on("data", (d) => (out += d));
    child.stderr!.on("data", (d) => (out += d));
    // A handoff that never ends must not hang about for good: closing the
    // terminal ends it, and with it all that was running in the scenario.
    const guard = setTimeout(() => child.kill("SIGKILL"), 10_000);
    child.once("exit", () => clearTimeout(guard));
    return { child, output: () => out, done: onExit(child) };
  };

  it("gives the installer the terminal when its stdin is the drained pipe of `curl … | bash`, and the installer reads it", async () => {
    // A controlling terminal exists (the pseudo-terminal), while the script's
    // stdin sits at end-of-input. The installer runs in a session of its own:
    // had it merely been a background job of the terminal's, reading would
    // stop it. It reads all the same.
    const s = buildScenario({ installer: { readLine: true } });
    const run = throughTerminal(s, "--yes --components=api");
    // Only once the installer has the terminal in raw mode is input its to read.
    const ready = path.join(s.home, "typed.ready");
    await until(() => fs.existsSync(ready));
    expect(fs.existsSync(ready), run.output()).toBe(true);
    run.child.stdin!.write("typed at the terminal\r");
    await run.done;
    expect(run.child.exitCode, run.output()).toBe(0);
    expect(JSON.parse(fs.readFileSync(s.markerPath, "utf8"))).toMatchObject({
      args: ["--yes", "--components=api"],
      stdinIsTTY: true,
    });
    const typed = path.join(s.home, "typed");
    expect(fs.existsSync(typed), run.output()).toBe(true);
    expect(fs.readFileSync(typed, "utf8")).toBe("typed at the terminal\r");
    expect(fs.existsSync(s.lockDir)).toBe(false);
  });

  it("stops on Ctrl-C at the terminal — installer and all — and reports 130", async () => {
    // The terminal signals its foreground process group: the script's process
    // alone, now that the installer runs in a session of its own.
    const s = buildScenario({ installer: { spawnChild: true, sleepMs: 10_000 } });
    const run = throughTerminal(s);
    const childPidFile = path.join(s.home, "child.pid");
    await until(() => fs.existsSync(childPidFile));
    const build = Number(fs.readFileSync(childPidFile, "utf8"));
    expect(isRunning(build)).toBe(true);
    run.child.stdin!.write("\x03");
    await run.done;
    expect(run.child.exitCode, run.output()).toBe(130);
    expect(fs.existsSync(s.lockDir)).toBe(false);
    expect(isRunning(build)).toBe(false);
  });

  it("stops on Ctrl-C at the terminal during the build — the build, its worker and all — and reports 130", async () => {
    // The same, one step earlier: the terminal signals its foreground process
    // group, the script's process alone, since the build and its worker run in
    // a session of their own.
    const s = buildScenario({ slowBuildMs: 10_000, workerAt: "build" });
    const run = throughTerminal(s);
    const childPidFile = path.join(s.home, "child.pid");
    await until(() => fs.existsSync(childPidFile));
    const worker = Number(fs.readFileSync(childPidFile, "utf8"));
    expect(isRunning(worker)).toBe(true);
    run.child.stdin!.write("\x03");
    await run.done;
    expect(run.child.exitCode, run.output()).toBe(130);
    expect(fs.existsSync(s.lockDir)).toBe(false);
    expect(isRunning(worker)).toBe(false);
    expect(fs.existsSync(s.markerPath)).toBe(false);
  });
});

describe("install.sh — the supervisor reaches node intact", () => {
  /** What a quoted heredoc of install.sh holds, between its fences. */
  const held = (name: string): string[] => {
    const lines = fs.readFileSync(INSTALL_SH, "utf8").split("\n");
    const from = lines.indexOf(`${name}=$(cat <<'EOF'`) + 1;
    return lines.slice(from, lines.indexOf("EOF", from));
  };

  it("is a script the shell parses, holding a program that node parses", () => {
    // `sh -n` alone passed a supervisor whose closing quote had been doubled:
    // still a valid script, and a program node refuses to run.
    expect(spawnSync(resolveBin("sh"), ["-n", INSTALL_SH]).status).toBe(0);
    const program = held("SUPERVISOR");
    expect(program.at(-1)).toBe("});");
    expect(() => new Script(program.join("\n"))).not.toThrow();
  });

  it("holds a work the shell parses, and inside the supervisor an anchor that node parses", () => {
    // Each is handed on as one string, and parsed where it lands rather than
    // where it is written: a doubled quote there is a script `sh -n` still takes.
    const work = held("BOOTSTRAP");
    expect(work.at(-1)).toBe('echo "==> Running installer..."');
    expect(spawnSync(resolveBin("sh"), ["-n", "-c", work.join("\n")]).status).toBe(0);
    const source = held("SUPERVISOR")
      .join("\n")
      .match(/\["-e", `([\s\S]*?)`, program, process\.execPath/)?.[1];
    expect(source).toBeDefined();
    // As node cooks it inside the supervisor's own template literal.
    const anchor: string = new Script("`" + source + "`").runInNewContext({});
    expect(() => new Script(anchor)).not.toThrow();
  });
});

describe("install.sh — supported Node.js preflight", () => {
  it.each(["v24.24.0", "v24.25.0", "v26.15.0", "v26.16.0"])(
    "proceeds past preflight for supported Node version %s",
    (nodeVersion) => {
      const s = buildScenario({ nodeVersion });
      const r = runInstallSh(s);
      expect(r.status).toBe(0);
      expect(readLog(s).some((l) => l === "curl")).toBe(true);
      expect(fs.existsSync(s.markerPath)).toBe(true);
    },
  );

  it("stops before download when node is missing", () => {
    const s = buildScenario({ nodeVersion: null });
    const r = runInstallSh(s);
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}\n${r.stderr}`).toMatch(/Node\.js not found.*supports .*24\.24\.0.*26\.15\.0/);
    expect(logLines(s)).toEqual([]);
    expect(fs.existsSync(s.markerPath)).toBe(false);
  });

  it.each([
    "v20.19.0", "v22.14.0", "v23.11.1", "v24.0.0-rc.1",
    "v24.23.9", "v24.24.0-rc.1",
    "v25.0.0", "v25.9.0", "v26.0.0-rc.1", "v27.0.0",
    "v26.14.9", "v24.", "v26.not-a-version", "invalid",
  ])(
    "stops before download for unsupported Node version %s",
    (nodeVersion) => {
      const s = buildScenario({ nodeVersion });
      const r = runInstallSh(s);
      expect(r.status).not.toBe(0);
      expect(`${r.stdout}\n${r.stderr}`).toMatch(/Unsupported Node\.js version: .*supports .*24\.24\.0.*26\.15\.0/);
      expect(logLines(s)).toEqual([]);
      expect(fs.existsSync(s.markerPath)).toBe(false);
    },
  );
});

describe("install.sh / node-support.ts — Node preflight parity", () => {
  // The preflight tables above, boundary rows included (24.24.0, 24.23.9,
  // 26.15.0, 26.14.9), plus the missing-Node row: both entry points must
  // answer the same way with the same sentence.
  it.each(["v24.24.0", "v24.25.0", "v26.15.0", "v26.16.0"])(
    "both proceed for %s",
    (nodeVersion) => {
      expect(nodeVersionRefusal(nodeVersion)).toBeNull();
      const s = buildScenario({ nodeVersion });
      const r = runInstallSh(s);
      expect(r.status).toBe(0);
      expect(`${r.stdout}\n${r.stderr}`).toContain(`Node ${nodeVersion} found`);
    },
  );

  it.each([
    "v20.19.0", "v22.14.0", "v23.11.1", "v24.0.0-rc.1",
    "v24.23.9", "v24.24.0-rc.1",
    "v25.0.0", "v25.9.0", "v26.0.0-rc.1", "v27.0.0",
    "v26.14.9", "v24.", "v26.not-a-version", "invalid",
  ])("both refuse %s with the same sentence", (nodeVersion) => {
    const refusal = nodeVersionRefusal(nodeVersion);
    expect(refusal).not.toBeNull();
    const s = buildScenario({ nodeVersion });
    const r = runInstallSh(s);
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}\n${r.stderr}`).toContain(refusal!);
    expect(logLines(s)).toEqual([]);
  });

  it("both refuse a missing Node with the same sentence", () => {
    const refusal = nodeVersionRefusal("");
    const s = buildScenario({ nodeVersion: null });
    const r = runInstallSh(s);
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}\n${r.stderr}`).toContain(refusal);
  });
});

describe("install.sh — structural global/bare pnpm ban", () => {
  it("contains no global pnpm bootstrap and no bare pnpm lookup", () => {
    const src = fs.readFileSync(INSTALL_SH, "utf8");
    expect(src).not.toContain("command -v pnpm");
    expect(src).not.toMatch(/install -g pnpm/);
  });
});
