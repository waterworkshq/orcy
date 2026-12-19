import { afterAll, beforeAll, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "orcy-transaction-cli-"));
const installer = path.resolve(import.meta.dirname, "..");
const entry = path.join(root, "dist", "index.js");
const preload = path.join(import.meta.dirname, "helpers", "transaction-cli-preload.mjs");
const install = ["--yes", "--components=cli"];
// Report a version far above any floor of the 24 line, so the bootstrap preflight passes on whatever Node a runner or developer has and a later raise does not break it.
const SUPPORTED_NODE_VERSION: string = "v24.9999.999";

beforeAll(() => {
  fs.symlinkSync(path.join(installer, "node_modules"), path.join(root, "node_modules"), "junction");
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  execFileSync(path.join(installer, "node_modules", ".bin", "tsc"), ["--outDir", path.dirname(entry)], {
    cwd: installer,
    timeout: 30_000,
  });
}, 35_000);

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function scenario(label: string) {
  const home = path.join(root, label);
  fs.mkdirSync(home);
  const orcy = path.join(home, ".orcy");
  const journal = path.join(orcy, "install-journal.json");
  const lock = path.join(home, ".orcy-install.lock");
  const files = [
    path.join(orcy, "node_modules", "@orcy", "api", "dist", "index.js"),
    path.join(orcy, "bin", "orcy-api"),
    path.join(orcy, "package.json"),
    path.join(orcy, "install-manifest.json"),
  ];
  return { home, orcy, journal, files, lock };
}

function startProcess(
  home: string,
  executable: string,
  args: string[],
  release: string,
  pause: string,
  extraEnv: NodeJS.ProcessEnv = {},
  timeoutSignal: NodeJS.Signals = "SIGKILL",
) {
  const barrier = path.join(home, pause);
  const child = spawn(executable, args, {
    cwd: home,
    env: { HOME: home, USERPROFILE: home, SHELL: "/bin/bash", FIXTURE_RELEASE: release, FIXTURE_PAUSE: pause, FIXTURE_BARRIER: barrier, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += String(chunk); });
  child.stderr.on("data", (chunk) => { output += String(chunk); });
  const timeout = setTimeout(() => child.kill(timeoutSignal), 15_000);
  const result = new Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, output }));
  }).finally(() => {
    clearTimeout(timeout);
  });
  return { child, barrier, result };
}

function start(home: string, args: string[], release = "1.0.0", pause = "") {
  return startProcess(home, process.execPath, ["--import", preload, entry, ...args], release, pause);
}

async function waitAt(run: ReturnType<typeof start>) {
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(run.barrier + ".ready")) {
    if (run.child.exitCode !== null || run.child.signalCode !== null) {
      throw new Error("installer exited before the barrier: " + (await run.result).output);
    }
    if (Date.now() >= deadline) throw new Error("installer did not reach the barrier");
    await delay(10);
  }
}

function accept(result: Awaited<ReturnType<typeof start>["result"]>) {
  expect(result.code, result.output).toBe(0);
}

function busy(result: Awaited<ReturnType<typeof start>["result"]>) {
  expect(result.code, result.output).toBe(1);
  expect(result.output).toMatch(/another orcy installer (?:transaction|run)/i);
}

const snapshot = (files: string[]) => files.map((file) => fs.readFileSync(file));

const brokenManifests: Array<[string, string]> = [
  ["not-json", "{"],
  ["files-object", JSON.stringify({ version: 1, installedAt: "2026-01-01", components: [], files: {} })],
  ["array-root", "[]"],
];
const manifestCommands: Array<[string, string[]]> = [
  ["update", ["update"]],
  ["list", ["list"]],
  ["verify", ["verify"]],
  ["uninstall", ["uninstall", "--yes"]],
];
for (const [shape, content] of brokenManifests) {
  for (const [name, args] of manifestCommands) {
    it(`refuses ${name} on a ${shape} manifest: exit 1, path and advice, no stack, bytes unchanged`, async () => {
      const s = scenario(`malformed-${name}-${shape}`);
      fs.mkdirSync(s.orcy, { recursive: true });
      const file = path.join(s.orcy, "install-manifest.json");
      fs.writeFileSync(file, content);
      const r = await start(s.home, args).result;
      expect(r.code, r.output).toBe(1);
      expect(r.output).toContain(file);
      expect(r.output).toMatch(/repair it and run the command again/i);
      if (name === "uninstall") {
        expect(r.output).toMatch(/instead of removing the manifest/i);
      }
      expect(r.output).not.toMatch(/\n\s+at\s/);
      expect(fs.readFileSync(file, "utf8")).toBe(content);
    }, 20_000);
  }
}

it("refuses service install on a damaged manifest: exit 1, path and advice, no stack", async () => {
  const s = scenario("malformed-service-install");
  fs.mkdirSync(path.join(s.orcy, "bin"), { recursive: true });
  const file = path.join(s.orcy, "install-manifest.json");
  fs.writeFileSync(file, "{");
  const r = await start(s.home, ["service", "install"]).result;
  expect(r.code, r.output).toBe(1);
  expect(r.output).toContain(file);
  expect(r.output).toMatch(/repair it and run the command again/i);
  expect(r.output).not.toMatch(/\n\s+at\s/);
  expect(fs.readFileSync(file, "utf8")).toBe("{");
  expect(r.output).toMatch(/manifest itself was not changed/i);
}, 20_000);

it("keeps a competing wizard out while update finalizes a committed journal", async () => {
  const s = scenario("committed-leftover");
  const interrupted = await start(s.home, install, "1.0.0", "fail-unlink").result;
  expect(interrupted.code).toBe(1);
  expect(interrupted.output).toContain("fixture interrupted after commit");
  const pinned = [...s.files, s.journal];
  const before = snapshot(pinned);
  const journal = JSON.parse(fs.readFileSync(s.journal, "utf8"));
  const manifest = JSON.parse(fs.readFileSync(s.files[3], "utf8"));
  expect(journal.id).toEqual(expect.any(String));
  expect(manifest.committedJournalId).toBe(journal.id);

  const owner = start(s.home, ["update"], "2.0.0", "unlink");
  try {
    await waitAt(owner);
    const receipt = fs.readFileSync(s.lock, "utf8");
    expect(receipt).toBe(`${owner.child.pid}\n`);
    busy(await start(s.home, [...install, "--recover"], "3.0.0").result);
    expect(snapshot(pinned)).toEqual(before);
    expect(fs.readFileSync(s.lock, "utf8")).toBe(receipt);
  } finally {
    fs.writeFileSync(owner.barrier + ".resume", "");
    await owner.result;
  }
  accept(await owner.result);
  expect(fs.existsSync(s.journal)).toBe(false);
  expect(fs.existsSync(s.lock)).toBe(false);
  expect(fs.readFileSync(s.files[0], "utf8")).toContain("2.0.0");
}, 20_000);

it("excludes wizard creation after update's journal check and permits a different home", async () => {
  const s = scenario("update-first");
  const independent = scenario("independent");
  accept(await start(s.home, install).result);
  const owner = start(s.home, ["update"], "2.0.0", "download");
  try {
    await waitAt(owner);
    const files = [...s.files, s.lock];
    const before = snapshot(files);
    busy(await start(s.home, install, "3.0.0").result);
    expect(fs.existsSync(s.journal)).toBe(false);
    expect(snapshot(files)).toEqual(before);
    accept(await start(independent.home, install).result);
    expect(fs.existsSync(independent.journal)).toBe(false);
  } finally {
    fs.writeFileSync(owner.barrier + ".resume", "");
    await owner.result;
  }
  accept(await owner.result);
  expect(fs.readFileSync(s.files[0], "utf8")).toContain("2.0.0");
}, 20_000);

it("excludes update while a wizard owns a journal and supports sequential retry", async () => {
  const s = scenario("wizard-first");
  accept(await start(s.home, install).result);
  const owner = start(s.home, install, "2.0.0", "download");
  try {
    await waitAt(owner);
    const pinned = [...s.files, s.journal, s.lock];
    const before = snapshot(pinned);
    busy(await start(s.home, ["update"], "3.0.0").result);
    expect(snapshot(pinned)).toEqual(before);
  } finally {
    fs.writeFileSync(owner.barrier + ".resume", "");
    await owner.result;
  }
  accept(await owner.result);
  accept(await start(s.home, ["update"], "3.0.0").result);
  expect(fs.readFileSync(s.files[0], "utf8")).toContain("3.0.0");
}, 20_000);

it("preserves an interrupted owner lock until explicit recovery", async () => {
  const s = scenario("interrupted");
  accept(await start(s.home, install).result);
  const owner = start(s.home, install, "2.0.0", "download");
  try {
    await waitAt(owner);
  } finally {
    owner.child.kill("SIGKILL");
    await owner.result;
  }
  expect((await owner.result).signal).toBe("SIGKILL");
  const pinned = [...s.files, s.journal, s.lock];
  const before = snapshot(pinned);
  busy(await start(s.home, [...install, "--recover"], "2.0.0").result);
  expect(snapshot(pinned)).toEqual(before);
  // The fixture has reaped the only owner and has no running build children.
  fs.unlinkSync(s.lock);
  accept(await start(s.home, [...install, "--recover"], "2.0.0").result);
  expect(fs.existsSync(s.journal)).toBe(false);
  expect(fs.existsSync(s.lock)).toBe(false);
}, 20_000);

it.skipIf(process.platform === "win32")("holds both distinct locks through the actual bootstrap handoff", async () => {
  const s = scenario("bootstrap-child");
  const bootstrapLock = path.join(s.orcy, "bootstrap.lock");
  const stubs = path.join(s.home, "stubs");
  fs.mkdirSync(stubs);
  const stub = (name: string, script: string) => {
    fs.writeFileSync(path.join(stubs, name), "#!/bin/sh\nset -eu\n" + script, { mode: 0o755 });
  };
  // Substitute archive contents and package-manager staging only. The real
  // shell, supervisor, anchor and compiled installer manage both locks.
  stub("node", `if [ "$1" = "--version" ]; then echo "${SUPPORTED_NODE_VERSION}"; exit 0; fi\nexec "${process.execPath}" "$@"`);
  stub("curl", 'for arg do dest=$arg; done\nprintf fixture > "$dest"\n');
  stub("tar", 'while [ "$1" != -C ]; do shift; done\nprintf \'{"packageManager":"pnpm@10.0.0"}\' > "$2/package.json"\n');
  stub("corepack", String.raw`
case "$*" in
  *" deploy "*)
    for arg do dest=$arg; done
    mkdir -p "$dest/dist"
    cp -r "$FIXTURE_COMPILED/." "$dest/dist/"
    ln -s "$FIXTURE_MODULES" "$dest/node_modules"
    printf '{"type":"module"}' > "$dest/package.json"
    mv "$dest/dist/index.js" "$dest/dist/compiled-cli.js"
    printf 'await import(process.env.FIXTURE_PRELOAD); await import("./compiled-cli.js");\n' > "$dest/dist/index.js"
    ;;
esac
`);
  const bootstrap = path.resolve(installer, "../../install.sh");
  const owner = startProcess(s.home, "/bin/sh", [bootstrap, ...install], "1.0.0", "download", {
    PATH: [stubs, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    FIXTURE_COMPILED: path.dirname(entry),
    FIXTURE_MODULES: path.join(root, "node_modules"),
    FIXTURE_PRELOAD: preload,
  }, "SIGTERM");
  try {
    await waitAt(owner);
    expect(fs.existsSync(path.join(s.orcy, "installer", "dist", "compiled-cli.js"))).toBe(true);
    const bootstrapPid = fs.readFileSync(path.join(bootstrapLock, "pid"), "utf8").trim();
    const installerPid = fs.readFileSync(s.lock, "utf8").trim();
    expect(bootstrapPid).toBe(String(owner.child.pid));
    expect(installerPid).toMatch(/^\d+$/);
    expect(installerPid).not.toBe(bootstrapPid);
  } finally {
    fs.writeFileSync(owner.barrier + ".resume", "");
    await owner.result;
  }
  accept(await owner.result);
  expect(fs.existsSync(s.lock)).toBe(false);
  expect(fs.existsSync(bootstrapLock)).toBe(false);
  expect(fs.existsSync(s.journal)).toBe(false);
}, 20_000);
