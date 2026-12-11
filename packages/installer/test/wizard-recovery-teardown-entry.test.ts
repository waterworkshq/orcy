/**
 * Compiled-entry boundary for wizard recovery teardown: spawn the installer
 * (`src/index.ts` via tsx, the house CLI-boundary pattern) in a disposable
 * HOME with synthetic systemd/launchd managers on a closed PATH, an
 * interrupted journal recording the service definition, wrapper, API entry
 * point and a missing artifact, and assert exit codes plus the file and
 * journal postimages for denied, ambiguous, absent and partial teardown.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const installer = path.join(import.meta.dirname, "../src/index.ts");
const repoPin = (
  JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, "../../../package.json"), "utf-8"),
  ) as { packageManager: string }
).packageManager;
const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

type FailMode = "deny" | "ambiguous" | "absent" | "reload-deny" | "ok";

function scenario(
  platform: "linux" | "darwin",
  fail: FailMode,
  { withService = true }: { withService?: boolean } = {},
) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "orcy-wizard-recovery-"));
  scratch.push(home);
  const stubDir = path.join(home, "stubs");
  const stateFile = path.join(home, "state.json");
  const orcy = path.join(home, ".orcy");
  const defn = path.join(
    home,
    platform === "linux"
      ? ".config/systemd/user/orcy-api.service"
      : "Library/LaunchAgents/ai.orcy.api.plist",
  );
  const wrapper = path.join(orcy, "bin/orcy-api-wrapper");
  const apiEntry = path.join(orcy, "node_modules/@orcy/api/dist/index.js");
  const runtimePkg = path.join(orcy, "package.json");
  const journalFile = path.join(orcy, "install-journal.json");

  const recorded: Array<{ path: string; action: string }> = [];
  if (withService) {
    for (const file of [wrapper, defn, apiEntry]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `content:${path.basename(file)}\n`);
      recorded.push({ path: file, action: "created" });
    }
  } else {
    fs.mkdirSync(path.dirname(apiEntry), { recursive: true });
    fs.writeFileSync(apiEntry, "api-entry\n");
    recorded.push({ path: apiEntry, action: "created" });
  }
  fs.mkdirSync(path.dirname(runtimePkg), { recursive: true });
  fs.writeFileSync(runtimePkg, '{"private":true,"dependencies":{}}\n');
  // A recorded-but-missing artifact makes the journal non-viable → rollback.
  recorded.push({ path: path.join(orcy, "missing-recorded.txt"), action: "created" });

  const journalRaw = JSON.stringify(
    {
      version: 1,
      id: "tx-entry-recovery",
      startedAt: "2026-01-01T00:00:00Z",
      components: ["cli"],
      steps: recorded.map((s, i) => ({ step: i, status: "done", ts: "t", ...s })),
    },
    null,
    2,
  );
  fs.writeFileSync(journalFile, journalRaw);

  fs.mkdirSync(stubDir);
  const preload = path.join(home, "platform.cjs");
  fs.writeFileSync(preload, `require("node:os").platform = () => ${JSON.stringify(platform)};\n`);
  fs.writeFileSync(path.join(stubDir, "id"), "#!/bin/sh\nprintf '501\\n'\n", { mode: 0o755 });

  const manager = `#!${process.execPath}
const fs = require("node:fs");
const file = process.env.MANAGER_STATE;
const state = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const verb = args[0] === "--user" ? args[1] : args[0];
function reject(status, detail) { console.error(detail); process.exit(status); }
const fail = state.fail;
if (fail === "deny") {
  if (verb === "stop") reject(1, "Failed to stop orcy-api.service: Access denied");
  if (verb === "disable") reject(1, "Failed to disable unit: Access denied");
  if (verb === "daemon-reload") reject(1, "Access denied");
  if (verb === "bootout") reject(5, "Boot-out failed: 5: Input/output error");
  if (verb === "print") reject(1, "Could not access the GUI domain");
}
if (fail === "ambiguous") {
  if (verb === "stop") reject(5, "Failed to stop unrelated.service: Unit unrelated.service not loaded.");
  if (verb === "disable") reject(5, "Failed to disable unit: Unit file unrelated.service does not exist.");
  if (verb === "daemon-reload") reject(33, "Something unexpected happened");
  if (verb === "bootout") reject(1, "weird failure");
  if (verb === "print") reject(1, "Could not access the GUI domain");
}
if (fail === "reload-deny") {
  if (verb === "daemon-reload") reject(1, "Failed to reload: Access denied");
  process.exit(0);
}
if (fail === "absent") {
  if (verb === "stop") reject(5, "Failed to stop orcy-api.service: Unit orcy-api.service not loaded.");
  if (verb === "disable") reject(1, "Failed to disable unit: Unit file orcy-api.service does not exist.");
  if (verb === "bootout") reject(5, "Boot-out failed: 5: Input/output error");
  if (verb === "print") reject(113, "Bad request.\\nCould not find service \\"ai.orcy.api\\" in domain for user gui: 501");
  process.exit(0);
}
process.exit(0);
`;
  for (const command of ["systemctl", "launchctl"]) {
    fs.writeFileSync(path.join(stubDir, command), manager, { mode: 0o755 });
  }
  // Fresh-install stubs (mirror test/helpers/setup.ts fake source tree).
  fs.writeFileSync(
    path.join(stubDir, "curl"),
    `#!${process.execPath}
const fs = require("node:fs"); const path = require("node:path");
const args = process.argv.slice(2); const out = args[args.indexOf("-o") + 1];
fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, "fake-archive");
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(stubDir, "tar"),
    `#!${process.execPath}
const fs = require("node:fs"); const path = require("node:path");
const args = process.argv.slice(2); const dir = args[args.indexOf("-C") + 1];
fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "orcy", packageManager: ${JSON.stringify(repoPin)} }));
for (const c of ["cli", "api", "mcp"]) {
  const dist = path.join(dir, "packages", c, "dist");
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, "index.js"), "#!/usr/bin/env node\\n");
  fs.writeFileSync(path.join(dir, "packages", c, "package.json"), JSON.stringify({ name: "@orcy/" + c, version: "1.0.0", type: "module", dependencies: {} }));
}
const ui = path.join(dir, "packages", "ui", "dist"); fs.mkdirSync(ui, { recursive: true });
fs.writeFileSync(path.join(ui, "index.html"), "fake ui");
const dri = path.join(dir, "packages", "api", "drizzle"); fs.mkdirSync(dri, { recursive: true });
fs.writeFileSync(path.join(dri, "0000_schema.sql"), "-- fake\\n");
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(stubDir, "corepack"), `#!${process.execPath}\nprocess.exit(0);\n`, {
    mode: 0o755,
  });

  function setFail(f: FailMode) {
    fs.writeFileSync(stateFile, JSON.stringify({ fail: f }));
  }
  setFail(fail);

  function run() {
    const result = spawnSync(
      process.execPath,
      ["--require", preload, "--import", "tsx", installer, "--yes", "--recover", "--components=cli"],
      {
        cwd: import.meta.dirname,
        encoding: "utf8",
        env: { HOME: home, PATH: stubDir, MANAGER_STATE: stateFile },
        timeout: 20_000,
      },
    );
    if (result.error) throw result.error;
    return { status: result.status, output: (result.stdout ?? "") + (result.stderr ?? "") };
  }

  return {
    run,
    liftFault: () => setFail("ok"),
    defn,
    wrapper,
    apiEntry,
    runtimePkg,
    journalFile,
    journalRaw,
    manifest: path.join(orcy, "install-manifest.json"),
  };
}

function expectPreserved(s: ReturnType<typeof scenario>) {
  expect(fs.readFileSync(s.journalFile, "utf8")).toBe(s.journalRaw);
  expect(fs.existsSync(s.defn), "service definition").toBe(true);
  expect(fs.existsSync(s.wrapper), "wrapper").toBe(true);
  expect(fs.existsSync(s.apiEntry), "api entry").toBe(true);
  expect(fs.existsSync(s.runtimePkg), "runtime").toBe(true);
  expect(fs.existsSync(s.manifest), "no fresh install").toBe(false);
}

function expectRolledBack(s: ReturnType<typeof scenario>) {
  expect(fs.existsSync(s.defn), "service definition").toBe(false);
  expect(fs.existsSync(s.wrapper), "wrapper").toBe(false);
  expect(fs.existsSync(s.journalFile), "journal replaced").toBe(false);
  expect(fs.existsSync(s.manifest), "fresh install committed").toBe(true);
}

describe.skipIf(process.platform === "win32")("wizard --recover teardown at the entry boundary", () => {
  it.each(["linux", "darwin"] as const)(
    "%s: denied teardown preserves files+journal, exits nonzero, retry succeeds",
    (platform) => {
      const s = scenario(platform, "deny");
      const first = s.run();
      expect(first.status, first.output).toBe(1);
      expect(first.output).toMatch(/Rollback incomplete/);
      expect(first.output).toMatch(/retry/i);
      expectPreserved(s);

      s.liftFault();
      const retry = s.run();
      expect(retry.status, retry.output).toBe(0);
      expect(retry.output).toMatch(/Rolled back 4 step\(s\)\./);
      expectRolledBack(s);
    },
  );

  it.each(["linux", "darwin"] as const)(
    "%s: ambiguous teardown preserves files+journal, exits nonzero, retry succeeds",
    (platform) => {
      const s = scenario(platform, "ambiguous");
      const first = s.run();
      expect(first.status, first.output).toBe(1);
      expect(first.output).toMatch(/Rollback incomplete/);
      expectPreserved(s);

      s.liftFault();
      const retry = s.run();
      expect(retry.status, retry.output).toBe(0);
      expectRolledBack(s);
    },
  );

  it.each(["linux", "darwin"] as const)(
    "%s: manager-confirmed absent service lets recovery proceed",
    (platform) => {
      const s = scenario(platform, "absent");
      const result = s.run();
      expect(result.status, result.output).toBe(0);
      expect(result.output).toMatch(/Rolled back 4 step\(s\)\./);
      expectRolledBack(s);
    },
  );

  it("linux: daemon-reload failure mid-teardown preserves state and retry leaves no staging files", () => {
    const s = scenario("linux", "reload-deny");
    const first = s.run();
    expect(first.status, first.output).toBe(1);
    expect(first.output).toMatch(/Rollback incomplete/);
    expectPreserved(s);
    // The staged unit was restored and its staging record dropped with it.
    expect(fs.readdirSync(path.dirname(s.defn))).toEqual(["orcy-api.service"]);

    s.liftFault();
    const retry = s.run();
    expect(retry.status, retry.output).toBe(0);
    expectRolledBack(s);
    expect(fs.readdirSync(path.dirname(s.defn))).toEqual([]);
  });

  it("linux: no recorded service artifacts — recovery proceeds without consulting the manager", () => {
    const s = scenario("linux", "deny", { withService: false });
    const result = s.run();
    expect(result.status, result.output).toBe(0);
    expect(fs.existsSync(s.manifest)).toBe(true);
  });
});
