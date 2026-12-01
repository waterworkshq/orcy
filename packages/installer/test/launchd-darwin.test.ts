import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import type { execFileSync } from "node:child_process";

// Force a darwin platform so the wizard dispatches to installLaunchd.
vi.mock("../src/context.js", async () => {
  const shared = await import("@orcy/shared");
  const os = await import("node:os");
  const npath = await import("node:path");
  return {
    getContext: () => ({
      orcyHome: shared.ORCY_PATHS.home,
      binDir: platform.current === "darwin"
        ? npath.join(shared.ORCY_PATHS.home, "bin & <tools>'")
        : shared.ORCY_PATHS.bin,
      uiDir: shared.ORCY_PATHS.ui,
      runDir: npath.join(shared.ORCY_PATHS.home, "run $'files"),
      logsDir: shared.ORCY_PATHS.logs,
      apiUrl: shared.getOrcyConfig().apiUrl,
      platform: platform.current,
      shell: npath.basename(process.env.SHELL || "bash"),
      homeDir: platform.current === "darwin" ? npath.join(os.homedir(), "user & 'home") : os.homedir(),
    }),
  };
});

import "./helpers/setup.js";
import { wizard } from "../src/wizard.js";
import { countEntries, execLog, orcyHome, setExecHook, tempHome } from "./helpers/setup.js";
import { getContext } from "../src/context.js";
import { readJournal } from "../src/journal.js";

const platform = vi.hoisted(() => ({ current: "darwin" as NodeJS.Platform }));
const { execFileSync: runFixture } = await vi.importActual<{ execFileSync: typeof execFileSync }>("node:child_process");
const entrypoint = () => path.join(orcyHome(), "node_modules", "@orcy", "api", "dist", "index.js");
const wrapper = () => path.join(getContext().binDir, "orcy-api-wrapper");
const plistFile = () => path.join(getContext().homeDir, "Library", "LaunchAgents", "ai.orcy.api.plist");
const apiFixture = `
process.loadEnvFile();
console.log(JSON.stringify({
  pid: process.pid, cwd: process.cwd(), argv: process.argv.slice(1),
  nodeEnv: process.env.NODE_ENV, apiUrl: process.env.ORCY_API_URL,
  port: process.env.PORT,
}));
`;

beforeEach(() => {
  fs.mkdirSync(getContext().homeDir, { recursive: true });
  fs.rmSync(plistFile(), { force: true });
});

afterEach(() => {
  platform.current = "darwin";
  setExecHook(null);
  vi.restoreAllMocks();
});

async function runServiceCommand(): Promise<number | undefined> {
  const argv = process.argv;
  const exitCode = process.exitCode;
  process.argv = [process.execPath, "orcy-install", "service", "install"];
  process.exitCode = undefined;
  try {
    // Re-evaluate the registered Commander command while keeping fixture mocks.
    vi.resetModules();
    await import("../src/index.js");
    return process.exitCode;
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
  }
}

function seedInstalledApi(): void {
  fs.mkdirSync(path.dirname(entrypoint()), { recursive: true });
  fs.writeFileSync(entrypoint(), apiFixture);
  fs.mkdirSync(getContext().binDir, { recursive: true });
  fs.mkdirSync(getContext().runDir, { recursive: true });
  fs.mkdirSync(getContext().logsDir, { recursive: true });
  fs.writeFileSync(path.join(orcyHome(), ".env"), "PORT=4567\n");
}

function assertOwnedOnce(...paths: string[]): void {
  for (const file of paths) {
    expect(countEntries((entry) => entry.path === file && entry.action === "created")).toBe(1);
  }
}

// Store observations outside the launchctl catch so fixture errors fail the test.
function observeBootstrap(wizardInstall: boolean) {
  let observed: unknown;
  let bootstrapError: unknown;
  setExecHook((cmd) => {
    if (cmd.includes("launchctl print ")) throw new Error("job absent");
    if (!cmd.includes("launchctl bootstrap ")) return;
    try {
      const plist = fs.readFileSync(plistFile(), "utf-8");
      const target = plist.match(/<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/)?.[1];
      expect(target).toBe(path.join(orcyHome(), "bin &amp; &lt;tools&gt;'", "orcy-api-wrapper"));
      const executable = target!.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
      fs.accessSync(executable, fs.constants.X_OK);
      expect(fs.readdirSync(getContext().binDir)).not.toContainEqual(expect.stringMatching(/^\.orcy-api-wrapper-/));
      expect(fs.statSync(getContext().logsDir).isDirectory()).toBe(true);
      const env = Object.fromEntries(
        [...(plist.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/)?.[1] ?? "")
          .matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g)]
          .map(([, key, value]) => [key, value]),
      );
      const args = ["two words", "$(literal)"];
      const output = runFixture(executable, args, {
        cwd: tempHome(), env: { PATH: "/usr/bin:/bin", HOME: tempHome(), ...env },
        encoding: "utf-8", timeout: 5_000,
      });
      const pid = Number(fs.readFileSync(path.join(getContext().runDir, "api.pid"), "utf-8"));
      if (wizardInstall) {
        expect(countEntries((entry) => entry.path === wrapper())).toBe(0);
        expect(readJournal()?.steps.filter((step) => [wrapper(), plistFile()].includes(step.path)))
          .toEqual(expect.arrayContaining([wrapper(), plistFile()].map((file) =>
            expect.objectContaining({ path: file, action: "created", status: "done" }))));
      }
      observed = { ...JSON.parse(output), wrapperPid: pid };
    } catch (error) {
      bootstrapError = error;
    }
    return "";
  });
  return () => {
    if (bootstrapError) throw bootstrapError;
    expect(observed).toEqual({
      cwd: fs.realpathSync(orcyHome()), argv: [entrypoint(), "two words", "$(literal)"],
      pid: expect.any(Number), wrapperPid: (observed as { pid?: number })?.pid,
      nodeEnv: "production", apiUrl: getContext().apiUrl, port: wizardInstall ? "4000" : "4567",
    });
    expect(execLog().find((call) => call.cmd.includes("launchctl bootstrap "))?.args?.at(-1))
      .toBe(plistFile());
  };
}

describe("P2.2 (B3/G7): macOS launchd service installation", () => {
  it("runs the installed API from the wizard and commits its service artifact ownership", async () => {
    const observe = observeBootstrap(true);
    // Write the probe into the installed package when packaging finishes.
    const log = console.log;
    vi.spyOn(console, "log").mockImplementation((message) => {
      if (message === "    Packages installed.") fs.writeFileSync(entrypoint(), apiFixture);
      log(message);
    });
    await wizard({
      components: ["cli", "api"],
      mcpClients: [],
      patchFiles: [],
      skillRoots: [],
      interactive: false,
    });

    // The plist exists — proving the wizard reached installService on darwin
    // (previously the `=== 'linux'` gate silently dropped macOS).
    observe();
    assertOwnedOnce(wrapper(), plistFile());
    expect(readJournal()).toBeNull();
    const plist = fs.readFileSync(plistFile(), "utf-8");

    // G7: crash-only KeepAlive — restart on non-zero exit, NOT unconditionally.
    expect(
      plist,
      "must NOT contain unconditional KeepAlive=true",
    ).not.toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(plist, "must contain crash-only KeepAlive dict").toContain(
      "SuccessfulExit",
    );
    expect(
      plist,
      "SuccessfulExit must be false (restart only on crash)",
    ).toContain("<false/>");

    // RunAtLoad should still be true (start on login).
    expect(plist).toContain("RunAtLoad");
  });

  it("creates the direct command's executable before bootstrap and skips bootstrap on retry", async () => {
    seedInstalledApi();
    const observe = observeBootstrap(false);
    expect(await runServiceCommand()).toBeUndefined();
    observe();
    setExecHook(null); // launchctl print now reports already loaded.
    expect(await runServiceCommand()).toBeUndefined();
    expect(execLog().filter((call) => call.cmd.includes("launchctl bootstrap "))).toHaveLength(1);
    assertOwnedOnce(wrapper(), plistFile());
  });

  it("exits unsuccessfully when launchd refuses the registered command", async () => {
    seedInstalledApi();
    const output = vi.spyOn(console, "log");
    setExecHook((cmd) => {
      if (cmd.includes("launchctl print ") || cmd.includes("launchctl bootstrap ")) {
        throw new Error("manager refused");
      }
    });
    expect(await runServiceCommand()).toBe(1);
    expect(output).not.toHaveBeenCalledWith(expect.stringMatching(/launchd service (installed|is already loaded)/));
    assertOwnedOnce(wrapper(), plistFile());
  });

  it.each([undefined, "EINVAL", "ENOSYS", "ENOTSUP", "EIO"])(
    "syncs the published wrapper before recording ownership or bootstrapping (%s)",
    async (syncError) => {
      seedInstalledApi();
      const binDir = fs.statSync(getContext().binDir);
      const fsync = fs.fsyncSync;
      const events: string[] = [];
      vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        const target = fs.fstatSync(fd);
        if (target.dev !== binDir.dev || target.ino !== binDir.ino) {
          return fsync(fd);
        }
        fs.accessSync(wrapper(), fs.constants.X_OK);
        expect(countEntries((entry) => entry.path === wrapper())).toBe(0);
        expect(fs.existsSync(plistFile())).toBe(false);
        events.push("sync bin");
        if (syncError) throw Object.assign(new Error("wrapper directory sync failed"), { code: syncError });
      });
      setExecHook((cmd) => {
        if (cmd.includes("launchctl print ")) throw new Error("job absent");
        if (cmd.includes("launchctl bootstrap ")) events.push("bootstrap");
      });

      const exitCode = await runServiceCommand();
      if (syncError === "EIO") {
        expect(exitCode).toBe(1);
        expect(events).toEqual(["sync bin"]);
        expect(execLog()).toEqual([]);
        expect(countEntries((entry) => entry.path === wrapper())).toBe(0);
        expect(fs.existsSync(plistFile())).toBe(false);
      } else {
        expect(exitCode).toBeUndefined();
        expect(events).toEqual(["sync bin", "bootstrap"]);
        assertOwnedOnce(wrapper(), plistFile());
      }
    },
  );

  it("completes the package install with a warning when launchd refuses wizard startup", async () => {
    const warnings = vi.spyOn(console, "warn");
    setExecHook((cmd) => {
      if (cmd.includes("launchctl print ") || cmd.includes("launchctl bootstrap ")) {
        throw new Error("manager refused");
      }
    });
    await wizard({ components: ["api"], patchFiles: [], skillRoots: [], interactive: false });
    expect(warnings).toHaveBeenCalledWith(expect.stringContaining("Packages are installed"));
    expect(readJournal()).toBeNull();
    assertOwnedOnce(wrapper(), plistFile());
  });

  it("continues to create and start the systemd user unit through the registered command", async () => {
    platform.current = "linux";
    seedInstalledApi();
    expect(await runServiceCommand()).toBeUndefined();
    const unit = path.join(tempHome(), ".config", "systemd", "user", "orcy-api.service");
    expect(fs.readFileSync(unit, "utf-8")).toContain(`ExecStart=${wrapper()}`);
    fs.accessSync(wrapper(), fs.constants.X_OK);
    expect(execLog().map((call) => call.cmd)).toEqual([
      "systemctl --user daemon-reload", "systemctl --user enable --now orcy-api",
    ]);
    assertOwnedOnce(wrapper(), unit);
  });
});
