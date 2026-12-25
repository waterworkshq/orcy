import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

// Synthetic service-manager state shared by the context double and the
// intercepted child_process boundary. No real systemd/launchd is ever invoked.
const env = vi.hoisted(() => ({
  platform: "linux" as NodeJS.Platform,
  running: false,
  loaded: false,
  printState: "running",
  restartCount: 0,
  linuxProbe: "auto" as
    | "auto"
    | "active"
    | "inactive"
    | "failed"
    | "activating"
    | "reloading"
    | "unknown"
    | "probe-error",
}));

vi.mock("../src/context.js", async () => {
  const shared = await import("@orcy/shared");
  const os = await import("node:os");
  return {
    getContext: () => ({
      orcyHome: shared.ORCY_PATHS.home,
      binDir: shared.ORCY_PATHS.bin,
      uiDir: shared.ORCY_PATHS.ui,
      runDir: shared.ORCY_PATHS.run,
      logsDir: shared.ORCY_PATHS.logs,
      apiUrl: shared.getOrcyConfig().apiUrl,
      platform: env.platform,
      shell: "bash",
      homeDir: os.homedir(),
    }),
  };
});

import "./helpers/setup.js";
import { createPatchFile, execLog, orcyHome, setExecHook, tempHome } from "./helpers/setup.js";
import { wizard } from "../src/wizard.js";
import { updateInstall } from "../src/lifecycle.js";
import { getContext } from "../src/context.js";

let lines: string[];

function installServiceManagerDouble(): void {
  setExecHook((cmd) => {
    if (cmd === "systemctl --user is-active orcy-api") {
      if (env.linuxProbe === "probe-error") {
        throw Object.assign(new Error("Failed to connect to bus"), {
          status: 1,
          stderr: "Failed to connect to bus",
        });
      }
      if (env.linuxProbe === "inactive" || env.linuxProbe === "failed") {
        throw Object.assign(new Error(env.linuxProbe), {
          status: 3,
          stdout: `${env.linuxProbe}\n`,
        });
      }
      if (env.linuxProbe !== "auto") return `${env.linuxProbe}\n`;
      if (env.running) return "active\n";
      throw Object.assign(new Error("inactive"), { status: 3, stdout: "inactive\n" });
    }
    if (cmd === "systemctl --user enable --now orcy-api") {
      env.running = true;
      return "";
    }
    if (cmd === "systemctl --user restart orcy-api") {
      env.restartCount += 1;
      env.running = true;
      return "";
    }
    if (cmd === "systemctl --user daemon-reload") return "";
    if (cmd === "id -u") return "1000";
    if (cmd.startsWith("launchctl print ")) {
      if (!env.loaded) throw new Error("Could not find service");
      return env.printState === "running" ? "state = running\n" : "state = waiting\n";
    }
    if (cmd.startsWith("launchctl bootstrap ")) {
      env.loaded = true;
      env.running = true;
      return "";
    }
    if (cmd.startsWith("launchctl bootout ")) {
      env.loaded = false;
      env.running = false;
      return "";
    }
    if (cmd.startsWith("launchctl kickstart ")) {
      env.running = true;
      return "";
    }
    return undefined;
  });
}

function output(): string {
  return lines.join("\n");
}

function activationReport(): string {
  return lines
    .filter((line) => /^\s*(API service:|systemctl |launchctl )/.test(line))
    .join("\n");
}

function serviceCommandsSince(index: number): string[] {
  return execLog()
    .slice(index)
    .map((entry) => entry.cmd)
    .filter((cmd) => /^(systemctl|launchctl)\b/.test(cmd));
}

async function seedManagedInstall(): Promise<void> {
  await wizard({
    components: ["api"],
    mcpClients: [],
    patchFiles: [],
    skillRoots: [],
    interactive: false,
  });
  lines.length = 0;
}

beforeEach(() => {
  env.platform = "linux";
  env.running = false;
  env.loaded = false;
  env.printState = "running";
  env.restartCount = 0;
  env.linuxProbe = "auto";
  lines = [];
  const capture = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(capture);
  }
  installServiceManagerDouble();
});

afterEach(() => {
  fs.rmSync(path.join(tempHome(), ".orcy-install.lock"), { force: true });
  fs.rmSync(path.join(tempHome(), ".kanban"), { recursive: true, force: true });
  setExecHook(null);
  vi.restoreAllMocks();
});

describe("update activation reporting for the managed API service", () => {
  it("reports the previous Linux process still running and the real restart command without restarting it", async () => {
    env.platform = "linux";
    await seedManagedInstall();
    expect(env.running, "precondition: install started orcy-api").toBe(true);
    const before = execLog().length;

    const result = await updateInstall(getContext());

    expect(result).toBe(true);
    const report = activationReport();
    expect(report).toContain("previous orcy-api process is still running");
    expect(report).toContain("systemctl --user restart orcy-api");
    expect(report).not.toMatch(/started a new|loaded a new/i);
    const commands = serviceCommandsSince(before);
    expect(commands).toContain("systemctl --user is-active orcy-api");
    expect(commands).toContain("systemctl --user enable --now orcy-api");
    expect(commands).not.toContain("systemctl --user restart orcy-api");
    expect(commands.some((cmd) => /\b(restart|stop|kill|try-restart|reload-or-restart)\b/.test(cmd))).toBe(
      false,
    );
    expect(env.restartCount).toBe(0);
    expect(output()).toContain("    Update complete");
  });

  it.each(["inactive", "failed"] as const)(
    "reports a newly started Linux process when the service probe reports %s",
    async (probe) => {
      env.platform = "linux";
      await seedManagedInstall();
      env.running = false;
      env.linuxProbe = probe;
      const before = execLog().length;

      const result = await updateInstall(getContext());

      expect(result).toBe(true);
      const commands = serviceCommandsSince(before);
      expect(commands).toContain("systemctl --user daemon-reload");
      expect(commands).toContain("systemctl --user enable --now orcy-api");
      expect(commands).not.toContain("systemctl --user restart orcy-api");
      expect(env.running).toBe(true);
      const report = activationReport();
      expect(report).toContain("systemd started a new orcy-api process");
      expect(report).not.toContain("still running");
      expect(report).not.toContain("systemctl --user restart");
    },
  );

  it.each(["activating", "reloading", "unknown", "probe-error"] as const)(
    "does not claim Linux activation when the probe reports %s",
    async (probe) => {
      env.platform = "linux";
      await seedManagedInstall();
      env.linuxProbe = probe;
      const before = execLog().length;

      const result = await updateInstall(getContext());

      expect(result).toBe(true);
      const report = activationReport();
      expect(report).toContain("could not confirm that systemd activated a new orcy-api process");
      expect(report).toContain("systemctl --user restart orcy-api");
      expect(report).not.toContain("still running");
      expect(report).not.toContain("systemd started a new");
      const commands = serviceCommandsSince(before);
      expect(commands.some((cmd) => /\b(restart|stop|kill|try-restart|reload-or-restart)\b/.test(cmd))).toBe(
        false,
      );
      expect(env.restartCount).toBe(0);
    },
  );

  it("reports activation when a no-intent legacy migration installed the service before replacing the runtime", async () => {
    env.platform = "linux";
    fs.rmSync(orcyHome(), { recursive: true, force: true });
    const legacyHome = path.join(tempHome(), ".kanban");
    fs.rmSync(legacyHome, { recursive: true, force: true });
    fs.mkdirSync(path.join(legacyHome, "bin"), { recursive: true });
    const patch = createPatchFile("AGENTS.md");
    fs.writeFileSync(
      path.join(legacyHome, "install-manifest.json"),
      JSON.stringify({
        version: 1,
        installedAt: "2024-01-01T00:00:00Z",
        components: ["api"],
        files: [{ path: patch, action: "fenced" }],
      }),
    );
    const before = execLog().length;

    const result = await updateInstall(getContext());

    expect(result).toBe(true);
    const commands = serviceCommandsSince(before);
    expect(commands).toContain("systemctl --user enable --now orcy-api");
    expect(commands).not.toContain("systemctl --user restart orcy-api");
    const report = activationReport();
    expect(report).toContain("previous orcy-api process is still running");
    expect(report).toContain("systemctl --user restart orcy-api");
    expect(output()).toContain("    Update complete");
  });

  it("reports an already-loaded launchd job with exact unload and rebootstrap guidance from the installed plist", async () => {
    env.platform = "darwin";
    await seedManagedInstall();
    expect(env.loaded, "precondition: install bootstrapped ai.orcy.api").toBe(true);
    const plistPath = path.join(tempHome(), "Library", "LaunchAgents", "ai.orcy.api.plist");
    const plist = fs.readFileSync(plistPath, "utf-8");
    const label = plist.match(/<key>Label<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
    expect(label).toBe("ai.orcy.api");
    const before = execLog().length;

    const result = await updateInstall(getContext());

    expect(result).toBe(true);
    const report = activationReport();
    expect(report).toContain("previous API process is still running");
    expect(report).toContain(`launchctl bootout gui/1000/${label}`);
    expect(report).toContain(`launchctl bootstrap gui/1000 ${plistPath}`);
    expect(report).not.toMatch(/started a new|loaded a new/i);
    const commands = serviceCommandsSince(before);
    expect(commands).toContain("launchctl print gui/1000/ai.orcy.api");
    expect(commands.some((cmd) => /\b(bootout|bootstrap|kickstart)\b/.test(cmd))).toBe(false);
    expect(output()).toContain("    Update complete");
  });

  it("reports an already-loaded but not running launchd job without claiming a new process", async () => {
    env.platform = "darwin";
    await seedManagedInstall();
    env.loaded = true;
    env.running = false;
    env.printState = "waiting";
    const before = execLog().length;

    const result = await updateInstall(getContext());

    expect(result).toBe(true);
    const report = activationReport();
    expect(report).toContain("no new API process was activated");
    expect(report).not.toContain("still running");
    expect(report).toContain("launchctl bootout gui/1000/ai.orcy.api");
    expect(serviceCommandsSince(before).some((cmd) => /\b(bootout|bootstrap|kickstart)\b/.test(cmd))).toBe(
      false,
    );
  });

  it("reports a newly bootstrapped macOS process when the launchd job was unloaded", async () => {
    env.platform = "darwin";
    await seedManagedInstall();
    env.loaded = false;
    env.running = false;
    const plistPath = path.join(tempHome(), "Library", "LaunchAgents", "ai.orcy.api.plist");
    const before = execLog().length;

    const result = await updateInstall(getContext());

    expect(result).toBe(true);
    const commands = serviceCommandsSince(before);
    expect(commands).toContain(`launchctl bootstrap gui/1000 ${plistPath}`);
    expect(commands.some((cmd) => cmd.startsWith("launchctl bootout "))).toBe(false);
    expect(commands.some((cmd) => cmd.startsWith("launchctl kickstart "))).toBe(false);
    expect(env.loaded).toBe(true);
    const report = activationReport();
    expect(report).toContain("launchd loaded a new ai.orcy.api process");
    expect(report).not.toContain("still running");
    expect(report).not.toContain("launchctl bootout");
  });

  it("preserves clean-install behavior without probing or restarting the service", async () => {
    env.platform = "linux";
    const before = execLog().length;

    await wizard({
      components: ["api"],
      mcpClients: [],
      patchFiles: [],
      skillRoots: [],
      interactive: false,
    });

    expect(serviceCommandsSince(before)).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable --now orcy-api",
    ]);
    expect(output()).toContain("systemd user service installed and started");
    expect(output()).toContain("Installation complete!");
  });
});
