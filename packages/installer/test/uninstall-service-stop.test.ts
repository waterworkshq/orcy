import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

const scratch: string[] = [];
const fullUninstall = ["uninstall", "--yes", "--purge"];
const serviceUninstall = ["service", "uninstall"];

// Compile the CLI once per file into a private temp dir mirroring the built package layout
// (dist/, package.json, skills/, node_modules/) so each scenario runs the real CLI in its own
// process with the same package-root resolution and without tsx's loader startup.
let compiledCliDir: string | undefined;
function compiledCliEntry(): string {
  if (!compiledCliDir) {
    const packageDir = path.resolve(import.meta.dirname, "..");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orcy-teardown-build-"));
    try {
      const built = spawnSync(
        process.execPath,
        [
          path.join(packageDir, "node_modules/typescript/bin/tsc"),
          "-p", path.join(packageDir, "tsconfig.json"),
          "--outDir", path.join(dir, "dist"),
          "--declaration", "false",
          "--declarationMap", "false",
          "--sourceMap", "false",
        ],
        { encoding: "utf8", timeout: 60_000 },
      );
      if (built.error) throw built.error;
      if (built.status !== 0) throw new Error(`tsc failed: ${built.stdout}\n${built.stderr}`);
      fs.copyFileSync(path.join(packageDir, "package.json"), path.join(dir, "package.json"));
      fs.symlinkSync(path.join(packageDir, "skills"), path.join(dir, "skills"), "junction");
      fs.symlinkSync(path.join(packageDir, "node_modules"), path.join(dir, "node_modules"), "junction");
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    compiledCliDir = dir;
  }
  return path.join(compiledCliDir, "dist", "index.js");
}

afterAll(() => {
  if (compiledCliDir) fs.rmSync(compiledCliDir, { recursive: true, force: true });
});

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function scenario(platform: "linux" | "darwin", {
  installed = true, active = installed, enabled = platform === "linux" && installed, fail = "", legacy = false,
}: { installed?: boolean; active?: boolean; enabled?: boolean; fail?: string; legacy?: boolean } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "orcy-teardown-"));
  scratch.push(home);
  const stubDir = path.join(home, "stubs");
  const stateFile = path.join(home, "state.json");
  const orcy = path.join(home, ".orcy");
  const unit = path.join(home, platform === "linux"
    ? ".config/systemd/user/orcy-api.service"
    : "Library/LaunchAgents/ai.orcy.api.plist");
  const wrapper = path.join(orcy, "bin/orcy-api-wrapper");
  const legacyUnit = path.join(home, platform === "linux"
    ? ".config/systemd/user/kanban-api.service"
    : "Library/LaunchAgents/ai.kanban.api.plist");
  const runtime = path.join(orcy, "node_modules/@orcy/api/dist/index.js");
  const settings = path.join(orcy, ".env");
  const manifest = path.join(orcy, "install-manifest.json");
  const managed = installed ? [unit, wrapper] : [];
  if (legacy) managed.push(legacyUnit);
  const data = "ORCY_API_URL=http://127.0.0.1:1\n";
  const manifestContent = JSON.stringify({
    version: 1,
    installedAt: "2026-01-01T00:00:00Z",
    components: ["api"],
    files: [...managed, runtime].map((file) => ({ path: file, action: "created" })),
  });
  for (const file of [...managed, runtime, settings, manifest]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, file === manifest ? manifestContent : file === settings ? data : file);
  }

  // A closed PATH and disposable HOME prevent access to real service managers
  // and install files. The preload also lets tests inject a targeted filesystem failure.
  fs.mkdirSync(stubDir);
  const preload = path.join(home, "platform.cjs");
  const faultInjection = [
    'const fs = require("node:fs");',
    'const unlink = fs.unlinkSync;',
    'fs.unlinkSync = (file) => {',
    '  if (process.env.TEARDOWN_FAULT === "staged-unlink" && String(file).includes(".orcy-uninstall")) {',
    '    throw new Error("Injected failure removing staged unit");',
    '  }',
    '  unlink(file);',
    '  if (process.env.TEARDOWN_FAULT === "interrupt-cleanup" && file === process.env.UNIT + ".orcy-uninstall") process.exit(92);',
    '};',
    'const rename = fs.renameSync;',
    'fs.renameSync = (from, to) => {',
    '  rename(from, to);',
    '  if (process.env.TEARDOWN_FAULT === "interrupt-stage" && to === process.env.UNIT + ".orcy-uninstall") process.exit(91);',
    '};',
  ].join("\n");
  fs.writeFileSync(preload, `require("node:os").platform = () => ${JSON.stringify(platform)};\n${faultInjection}`);
  fs.writeFileSync(path.join(stubDir, "id"), "#!/bin/sh\nprintf '501\\n'\n", { mode: 0o755 });
  const manager = `#!${process.execPath}
const fs = require("node:fs");
const file = process.env.MANAGER_STATE;
const state = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const verb = args[0] === "--user" ? args[1] : args[0];
const target = args.at(-1);
function reject(status, detail) {
  console.error(detail);
  process.exit(status);
}
if (target.includes("kanban")) {
  if (state.legacy && state.fail === "legacy") reject(1, "Failed to " + verb + " " + target + ": Access denied");
  if (target.startsWith("gui/")) {
    if (verb === "print") reject(113, "Bad request.\\nCould not find service \\"ai.kanban.api\\" in domain for user gui: 501");
    if (state.legacy) {
      state.legacy = false;
      fs.writeFileSync(file, JSON.stringify(state));
      process.exit(0);
    }
    reject(3, "Boot-out failed: 3: No such process");
  }
  if (state.legacy) {
    if (verb === "disable") {
      state.legacy = false;
      fs.writeFileSync(file, JSON.stringify(state));
    }
    process.exit(0);
  }
  reject(verb === "stop" || state.fail === "disable-absent" ? 5 : 1, verb === "stop"
    ? "Failed to stop kanban-api.service: Unit kanban-api.service not loaded."
    : "Failed to disable unit: Unit file kanban-api.service does not exist.");
}
const targets = ["orcy-api.service", "orcy-api", "gui/501/ai.orcy.api", "daemon-reload"];
if (!targets.includes(target)) reject(91, "Unexpected service target: " + target);
state.calls.push(verb);
fs.writeFileSync(file, JSON.stringify(state));
if (!fs.existsSync(process.env.RUNTIME)) reject(90, "teardown happened after runtime removal");
if (state.fail === "manager") reject(1, "Failed to connect to bus: Permission denied");
if (state.fail === "launchd-probe") {
  if (verb === "bootout") reject(5, "Boot-out failed: 5: Input/output error");
  if (verb === "print") reject(1, "Could not access the GUI domain");
}
if (state.fail === verb) reject(verb === "bootout" ? 5 : 1, verb === "stop"
  ? "Failed to stop orcy-api.service: Access denied"
  : verb === "bootout" ? "Boot-out failed: 5: Input/output error" : "Failed to " + verb + ": Access denied");
switch (verb) {
  case "stop":
    if (state.fail === "stop-other-unit") reject(5, "Failed to stop unrelated.service: Unit unrelated.service not loaded.");
    if (!state.active && !state.enabled && !fs.existsSync(process.env.UNIT)) {
      reject(5, "Failed to stop orcy-api.service: Unit orcy-api.service not loaded.");
    }
    state.active = false;
    break;
  case "disable":
    if (state.fail === "disable-other-unit") reject(5, "Failed to disable unit: Unit file unrelated.service does not exist.");
    if (!state.enabled && !fs.existsSync(process.env.UNIT)) {
      reject(state.fail === "disable-absent" ? 5 : 1, "Failed to disable unit: Unit file orcy-api.service does not exist.");
    }
    state.enabled = false;
    break;
  case "bootout":
    if (!state.active) reject(5, "Boot-out failed: 5: Input/output error");
    state.active = false;
    break;
  case "print":
    if (!state.active) reject(113, "Bad request.\\nCould not find service \\"ai.orcy.api\\" in domain for user gui: 501");
    console.log("state = running");
    break;
  case "daemon-reload":
    state.cachedUnits = [process.env.UNIT, process.env.LEGACY_UNIT].filter((file) => fs.existsSync(file));
    break;
  default: reject(91, "Unexpected manager command: " + args.join(" "));
}
fs.writeFileSync(file, JSON.stringify(state));
`;
  function installManager() {
    for (const command of ["systemctl", "launchctl"]) {
      fs.writeFileSync(path.join(stubDir, command), manager, { mode: 0o755 });
    }
  }
  if (fail !== "missing-manager") installManager();
  function state(): {
    active: boolean; enabled: boolean; fail: string; legacy: boolean; calls: string[]; cachedUnits: string[];
  } {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  }
  fs.writeFileSync(stateFile, JSON.stringify({
    active,
    enabled,
    fail,
    legacy,
    calls: [],
    cachedUnits: platform === "linux" ? managed.filter((file) => file.endsWith(".service")) : [],
  }));
  function run(args: string[]) {
    const result = spawnSync(process.execPath, ["--require", preload, compiledCliEntry(), ...args], {
      cwd: import.meta.dirname,
      encoding: "utf8",
      env: {
        HOME: home, TMPDIR: home, PATH: stubDir, MANAGER_STATE: stateFile, RUNTIME: runtime, UNIT: unit, LEGACY_UNIT: legacyUnit,
        TEARDOWN_FAULT: state().fail,
      },
      timeout: 8_000,
    });
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
  }
  return {
    run, state, managed, runtime, settings, data, manifest, manifestContent, unit,
    recover: () => {
      installManager();
      fs.writeFileSync(stateFile, JSON.stringify({ ...state(), fail: "", calls: [] }));
    },
  };
}

describe.skipIf(process.platform === "win32")("uninstall service teardown at the CLI boundary", () => {
  describe.each([
    { command: "full", args: fullUninstall },
    { command: "service-only", args: serviceUninstall },
  ])("$command uninstall", ({ args, command }) => {
    it.each([
      { platform: "linux", fail: "stop", message: "Access denied", active: true, enabled: true },
      { platform: "linux", fail: "stop-other-unit", message: "Unit unrelated.service not loaded.", active: true, enabled: true },
      { platform: "linux", fail: "disable", message: "Access denied", active: false, enabled: true },
      { platform: "linux", fail: "disable-other-unit", message: "Unit file unrelated.service does not exist.", active: false, enabled: true },
      { platform: "linux", fail: "daemon-reload", message: "Access denied", active: false, enabled: false },
      { platform: "linux", fail: "manager", message: "Permission denied", active: true, enabled: true },
      { platform: "linux", fail: "missing-manager", message: "ENOENT", active: true, enabled: true },
      { platform: "darwin", fail: "bootout", message: "Input/output error", active: true, enabled: false },
      { platform: "darwin", fail: "manager", message: "Permission denied", active: true, enabled: false },
      { platform: "darwin", fail: "missing-manager", message: "ENOENT", active: true, enabled: false },
    ] as const)("preserves the installation on $platform $fail failure and retries", ({ platform, fail, message, active, enabled }) => {
      const alreadyDisabled = fail === "daemon-reload";
      const install = scenario(platform, { fail, active: !alreadyDisabled, enabled: platform === "linux" && !alreadyDisabled });
      const result = install.run(args);
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain(message);
      expect(result.output).toMatch(/retry/i);
      expect(result.output).not.toMatch(/Service removed|Uninstall complete/);
      expect(install.state()).toMatchObject({ active, enabled });
      for (const file of [...install.managed, install.runtime]) {
        expect(fs.readFileSync(file, "utf8"), file).toBe(file);
      }
      expect(fs.readFileSync(install.settings, "utf8")).toBe(install.data);
      expect(fs.readFileSync(install.manifest, "utf8")).toBe(install.manifestContent);

      install.recover();
      const retry = install.run(args);
      expect(retry.status, retry.output).toBe(0);
      expect(install.state()).toMatchObject({ active: false, enabled: false });
      expectRemoval(install, command === "full");
    });

    it("retains the unit after a staged deletion failure, then removes it on retry", () => {
      const install = scenario("linux", { fail: "staged-unlink" });
      const failure = install.run(args);
      expect(failure.status, failure.output).toBe(1);
      expect(failure.output).toContain("Injected failure removing staged unit");
      expect(fs.readFileSync(install.unit, "utf8")).toBe(install.unit);
      expect(fs.existsSync(install.runtime)).toBe(true);
      expect(fs.readFileSync(install.manifest, "utf8")).toBe(install.manifestContent);

      install.recover();
      const retry = install.run(args);
      expect(retry.status, retry.output).toBe(0);
      expect(fs.readdirSync(path.dirname(install.unit))).toEqual([]);
      expectRemoval(install, command === "full");
    });

    it.each([false, true])("preserves and reports an unowned backup with original=%s", (installed) => {
      const install = scenario("linux", { installed, active: false, enabled: false });
      const backup = `${install.unit}.orcy-uninstall`;
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.writeFileSync(backup, "operator's file");
      const result = install.run(args);
      expect(fs.readFileSync(backup, "utf8"), result.output).toBe("operator's file");
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain(backup);
      expect(fs.existsSync(install.unit)).toBe(installed);
      if (installed) expect(fs.readFileSync(install.unit, "utf8")).toBe(install.unit);
      expect(fs.existsSync(install.runtime)).toBe(true);
      expect(fs.readFileSync(install.manifest, "utf8")).toBe(install.manifestContent);
    });

    it("accepts systemd's not-installed status with an exact absent-unit diagnostic", () => {
      const install = scenario("linux", { installed: false, fail: "disable-absent" });
      const result = install.run(args);
      expect(result.status, result.output).toBe(0);
      expectRemoval(install, command === "full");
    });

    it("reports both launchd errors when the absence probe fails after bootout", () => {
      const install = scenario("darwin", { fail: "launchd-probe" });
      const result = install.run(args);
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain("Boot-out failed: 5: Input/output error");
      expect(result.output).toContain("Could not access the GUI domain");
      expect(install.state().active).toBe(true);
      expect(fs.readFileSync(install.manifest, "utf8")).toBe(install.manifestContent);
      for (const file of [...install.managed, install.runtime]) expect(fs.existsSync(file), file).toBe(true);
    });

    it("finishes a teardown interrupted while Orcy was staging the unit", () => {
      const install = scenario("linux", { fail: "interrupt-stage" });
      const backup = `${install.unit}.orcy-uninstall`;
      const interruption = install.run(args);
      expect(interruption.status, interruption.output).toBe(91);
      expect(fs.existsSync(install.unit)).toBe(false);
      expect(fs.readFileSync(backup, "utf8")).toBe(install.unit);
      expect(fs.readFileSync(install.manifest, "utf8")).toBe(install.manifestContent);

      install.recover();
      const retry = install.run(args);
      expect(retry.status, retry.output).toBe(0);
      expect(install.state().cachedUnits).toEqual([]);
      expect(fs.readdirSync(path.dirname(backup))).toEqual([]);
      expectRemoval(install, command === "full");
    });

    it("preserves a substituted backup even when there is a staging record", () => {
      const install = scenario("linux", { fail: "interrupt-stage" });
      const backup = `${install.unit}.orcy-uninstall`;
      expect(install.run(args).status).toBe(91);
      fs.writeFileSync(`${backup}.replacement`, install.unit);
      fs.renameSync(`${backup}.replacement`, backup);

      install.recover();
      const retry = install.run(args);
      expect(fs.readFileSync(backup, "utf8"), retry.output).toBe(install.unit);
      expect(retry.status, retry.output).toBe(1);
      expect(retry.output).toContain(backup);
      expect(fs.existsSync(install.unit)).toBe(false);
      expect(fs.existsSync(install.runtime)).toBe(true);
      expect(fs.readFileSync(install.manifest, "utf8")).toBe(install.manifestContent);
    });

    it("finishes a teardown interrupted after deleting the verified backup", () => {
      const install = scenario("linux", { fail: "interrupt-cleanup" });
      const interruption = install.run(args);
      expect(interruption.status, interruption.output).toBe(92);
      expect(fs.existsSync(install.unit)).toBe(false);
      expect(fs.existsSync(install.runtime)).toBe(true);
      expect(fs.readFileSync(install.manifest, "utf8")).toBe(install.manifestContent);

      install.recover();
      const retry = install.run(args);
      expect(retry.status, retry.output).toBe(0);
      expect(fs.readdirSync(path.dirname(install.unit))).toEqual([]);
      expectRemoval(install, command === "full");
    });

    it.each([
      { platform: "linux", installed: true, active: true },
      { platform: "linux", installed: true, active: false },
      { platform: "linux", installed: false, active: false },
      { platform: "darwin", installed: true, active: true },
      { platform: "darwin", installed: true, active: false },
      { platform: "darwin", installed: false, active: false },
    ] as const)("cleans up $platform with installed=$installed and active=$active", ({ platform, installed, active }) => {
      const install = scenario(platform, { installed, active });
      const result = install.run(args);
      expect(result.status, result.output).toBe(0);
      expect(install.state()).toMatchObject({ active: false, enabled: false });
      expect(install.state().calls.filter((verb) => verb === "stop" || verb === "bootout")).toHaveLength(1);
      expectRemoval(install, command === "full");
      const retry = install.run(args);
      expect(retry.status, retry.output).toBe(0);
      expectRemoval(install, command === "full");
    });
  });

  it.each([true, false])("reloads systemd after removing a recorded legacy unit with current unit=%s", (installed) => {
    const install = scenario("linux", { installed, legacy: true });
    const result = install.run(fullUninstall);
    expect(result.status, result.output).toBe(0);
    expect(install.state().cachedUnits).toEqual([]);
    expectRemoval(install, true);
  });

  it("restores both definitions when the systemd reload fails", () => {
    const install = scenario("linux", { legacy: true, fail: "daemon-reload" });
    const failure = install.run(fullUninstall);
    expect(failure.status, failure.output).toBe(1);
    expect(failure.output).toContain("daemon-reload");
    for (const file of [...install.managed, install.runtime]) {
      expect(fs.readFileSync(file, "utf8"), file).toBe(file);
    }
    expect(fs.readFileSync(install.manifest, "utf8")).toBe(install.manifestContent);
    install.recover();
    const retry = install.run(fullUninstall);
    expect(retry.status, retry.output).toBe(0);
    expect(install.state().cachedUnits).toEqual([]);
    expectRemoval(install, true);
  });

  it.each(["linux", "darwin"] as const)("protects recorded legacy definitions on %s", (platform) => {
    const install = scenario(platform, { installed: false, legacy: true, fail: "legacy" });
    const result = install.run(fullUninstall);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toMatch(/kanban.*Access denied/);
    expect(install.state().legacy).toBe(true);
    expect(fs.existsSync(install.managed[0])).toBe(true);
    expect(fs.existsSync(install.runtime)).toBe(true);
    expect(fs.readFileSync(install.manifest, "utf8")).toBe(install.manifestContent);

    install.recover();
    const retry = install.run(fullUninstall);
    expect(retry.status, retry.output).toBe(0);
    expect(install.state().legacy).toBe(false);
    expectRemoval(install, true);
  });

  it("preserves a full install without service artifacts when the manager is unavailable", () => {
    const install = scenario("linux", { installed: false, fail: "missing-manager" });
    const result = install.run(fullUninstall);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toMatch(/ENOENT[\s\S]*retry/i);
    expect(fs.existsSync(install.runtime)).toBe(true);
    expect(fs.readFileSync(install.manifest, "utf8")).toBe(install.manifestContent);
  });
});

function expectRemoval(install: ReturnType<typeof scenario>, full: boolean) {
  for (const file of install.managed) expect(fs.existsSync(file), file).toBe(false);
  for (const file of [install.runtime, install.settings, install.manifest]) {
    expect(fs.existsSync(file), file).toBe(!full);
  }
  if (!full) expect(fs.readFileSync(install.manifest, "utf8")).toBe(install.manifestContent);
}
