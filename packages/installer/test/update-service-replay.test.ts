// Raw argv → main() → resolveAction → commander action in-process (no spawn).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import "./helpers/setup.js";
import { createAgentConfigDir, createPatchFile, defaultSkillRoot, execLog, manifestPath, orcyHome, setExecHook, tempHome } from "./helpers/setup.js";
import { wizard } from "../src/wizard.js";

const saved = { argv: process.argv, exitCode: process.exitCode };
let lines: string[];

beforeEach(() => {
  vi.resetModules();
  process.exitCode = 0;
  lines = [];
  const capture = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(capture);
});

afterEach(() => {
  process.argv = saved.argv;
  process.exitCode = saved.exitCode;
  setExecHook(null);
  vi.restoreAllMocks();
});

async function runUpdateCli(): Promise<void> {
  process.argv = [process.execPath, "/disposable/orcy-install", "update"];
  await import("../src/index.js");
}

describe("orcy-install update service-replay outcome", () => {
  it("failed replay runs remaining steps, prints service remediation instead of Update complete, and exits 1", async () => {
    createAgentConfigDir();
    const patch = createPatchFile("AGENTS.md");
    await wizard({ components: ["api", "mcp"], mcpClients: ["claude-code"], patchFiles: [patch], skillRoots: [defaultSkillRoot()], interactive: false });
    lines.length = 0;
    fs.writeFileSync(patch, "# block removed by user\n");
    const mcpPath = `${tempHome()}/.claude/settings.json`;
    const skillDir = `${defaultSkillRoot()}/orcy-overview`;
    fs.rmSync(mcpPath);
    fs.rmSync(skillDir, { recursive: true });
    setExecHook((cmd) => {
      if (cmd.includes("daemon-reload")) throw Object.assign(new Error("exit 1"), { status: 1, stderr: "Access denied" });
    });
    await runUpdateCli();
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    const output = lines.join("\n");
    expect(output).toMatch(/service installation or startup failed/i);
    expect(output).toContain("orcy-install service install");
    expect(lines).not.toContain("    Update complete");
    expect(fs.readFileSync(patch, "utf-8")).toContain("<!-- orcy:start -->");
    expect(JSON.parse(fs.readFileSync(mcpPath, "utf-8")).mcpServers?.orcy).toBeDefined();
    expect(fs.existsSync(`${skillDir}/SKILL.md`)).toBe(true);
  });

  it("successful replay prints Update complete, enables and starts the service, and exits 0", async () => {
    await wizard({ components: ["api"], mcpClients: [], patchFiles: [], skillRoots: [], interactive: false });
    lines.length = 0;
    const before = execLog().length;
    await runUpdateCli();
    await vi.waitFor(() => expect(lines).toContain("    Update complete"));
    expect(process.exitCode).toBe(0);
    expect(execLog().slice(before).map((e) => e.cmd)).toEqual(
      expect.arrayContaining(["systemctl --user daemon-reload", "systemctl --user enable --now orcy-api"]),
    );
  });

  const brokenIntents: Array<[string, unknown, RegExp]> = [
    ["empty object", {}, /intent\.mcpClients/],
    ["mcpClients string", { mcpClients: "claude-code", patchFiles: [], skillRoots: [] }, /intent\.mcpClients/],
    ["apiConfig.port string", { mcpClients: [], patchFiles: [], skillRoots: [], apiConfig: { port: "4000", host: "127.0.0.1", autostart: true } }, /intent\.apiConfig\.port/],
    ["non-object", "not-an-object", /non-object intent/],
    ["missing patchFiles", { mcpClients: [], skillRoots: [] }, /intent\.patchFiles/],
  ];

  it.each(brokenIntents)("refuses malformed intent (%s) before package install or any replay side effect", async (_label, badIntent, reason) => {
    createAgentConfigDir();
    const patch = createPatchFile("AGENTS.md");
    await wizard({ components: ["api", "mcp"], mcpClients: ["claude-code"], patchFiles: [patch], skillRoots: [defaultSkillRoot()], interactive: false });
    lines.length = 0;
    fs.writeFileSync(patch, "# user-edited-sentinel\n");
    const mcpPath = `${tempHome()}/.claude/settings.json`;
    const skillDir = `${defaultSkillRoot()}/orcy-overview`;
    fs.rmSync(mcpPath, { force: true });
    fs.rmSync(skillDir, { recursive: true, force: true });
    const manifest = JSON.parse(fs.readFileSync(manifestPath(), "utf-8"));
    manifest.intent = badIntent;
    const badText = JSON.stringify(manifest, null, 2);
    fs.writeFileSync(manifestPath(), badText);
    const beforeExec = execLog().length;
    await runUpdateCli();
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    const out = lines.join("\n");
    expect(out).toContain(manifestPath());
    expect(out).toMatch(reason);
    expect(out).toMatch(/repair it and run the command again/i);
    expect(out).not.toContain("TypeError");
    expect(lines.some((l) => l.includes("Re-installing components"))).toBe(false);
    expect(execLog().slice(beforeExec)).toEqual([]);
    expect(fs.existsSync(mcpPath)).toBe(false);
    expect(fs.existsSync(skillDir)).toBe(false);
    expect(fs.readFileSync(patch, "utf-8")).toBe("# user-edited-sentinel\n");
    expect(fs.readFileSync(manifestPath(), "utf-8")).toBe(badText);
  });

  it("treats a recorded null intent as legacy through update", async () => {
    await wizard({ components: ["api"], mcpClients: [], patchFiles: [], skillRoots: [], interactive: false });
    lines.length = 0;
    const manifest = JSON.parse(fs.readFileSync(manifestPath(), "utf-8"));
    manifest.intent = null;
    fs.writeFileSync(manifestPath(), JSON.stringify(manifest, null, 2));
    await runUpdateCli();
    await vi.waitFor(() => expect(lines).toContain("    Update complete"));
    expect(process.exitCode).toBe(0);
    expect(lines.join("\n")).toContain("Install intent not recorded (older install); replaying packages + markdown only.");
  });
});

describe("orcy-install update legacy migration service outcome", () => {
  function seedLegacyInstall(withManifest = true, components = ["api"]): string {
    const legacyHome = path.join(tempHome(), ".kanban");
    fs.rmSync(orcyHome(), { recursive: true, force: true });
    fs.mkdirSync(path.join(legacyHome, "bin"), { recursive: true });
    const patch = createPatchFile("AGENTS.md");
    if (withManifest) {
      fs.writeFileSync(path.join(legacyHome, "install-manifest.json"), JSON.stringify({
        version: 1,
        installedAt: "2024-01-01T00:00:00Z",
        components,
        files: [{ path: patch, action: "fenced" }],
      }));
    }
    return patch;
  }

  function throwOnWrapperWrite(): void {
    const writeFileSync = fs.writeFileSync.bind(fs);
    const wrapper = path.join(orcyHome(), "bin", "orcy-api-wrapper");
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
      if (file === wrapper) throw new Error("simulated wrapper write failure");
      return writeFileSync(file, data, options);
    });
  }

  it.each(["manager refusal", "wrapper write failure"])(
    "reports an incomplete update after %s without undoing other steps",
    async (failure) => {
      const patch = seedLegacyInstall();
      if (failure === "manager refusal") {
        setExecHook((cmd) => {
          if (cmd === "systemctl --user enable --now orcy-api") throw new Error("simulated service refusal");
        });
      } else {
        throwOnWrapperWrite();
      }

      await runUpdateCli();
      await vi.waitFor(() => expect(lines.some((line) => /Update (complete|incomplete)/.test(line))).toBe(true));
      expect(lines).not.toContain("    Update complete");
      expect(process.exitCode).toBe(1);
      const output = lines.join("\n");
      expect(output).toMatch(/Update incomplete: service installation or startup failed/i);
      expect(output).toContain("orcy-install service install");
      expect(output).toContain("Re-installing components: api");
      expect(fs.readFileSync(patch, "utf-8")).toContain("<!-- orcy:start -->");
    },
  );

  it("reports the thrown service failure even when the legacy install has no manifest", async () => {
    seedLegacyInstall(false);
    throwOnWrapperWrite();

    await runUpdateCli();
    await vi.waitFor(() => expect(lines.some((line) => /Update incomplete|No install manifest found/.test(line))).toBe(true));
    expect(process.exitCode).toBe(1);
    expect(lines.join("\n")).toContain("orcy-install service install");
  });

  it("does not attempt service setup for an explicitly CLI-only legacy install", async () => {
    seedLegacyInstall(true, ["cli"]);
    throwOnWrapperWrite();

    await runUpdateCli();
    await vi.waitFor(() => expect(lines.some((line) => /Update (complete|incomplete)/.test(line))).toBe(true));
    expect(lines).toContain("    Update complete");
    expect(process.exitCode).toBe(0);
    expect(lines.join("\n")).not.toContain("Re-installing service");
    expect(execLog().some((entry) => entry.cmd === "systemctl --user enable --now orcy-api")).toBe(false);
  });

  it("uses a successful recorded replay after an earlier migration setup failure", async () => {
    seedLegacyInstall();
    const legacyManifest = path.join(tempHome(), ".kanban", "install-manifest.json");
    const manifest = JSON.parse(fs.readFileSync(legacyManifest, "utf-8"));
    manifest.version = 2;
    manifest.intent = {
      components: ["api"],
      apiConfig: { host: "127.0.0.1", port: 4000, autostart: true },
      mcpClients: [],
      patchFiles: [],
      skillRoots: [],
    };
    fs.writeFileSync(legacyManifest, JSON.stringify(manifest));
    let attempts = 0;
    setExecHook((cmd) => {
      if (cmd === "systemctl --user enable --now orcy-api" && ++attempts === 1) {
        throw new Error("simulated first setup refusal");
      }
    });

    await runUpdateCli();
    await vi.waitFor(() => expect(lines.some((line) => /Update (complete|incomplete)/.test(line))).toBe(true));
    expect(attempts).toBe(2);
    expect(lines).toContain("    Update complete");
    expect(process.exitCode).toBe(0);
    expect(lines.join("\n")).not.toContain("Update incomplete:");
  });

  it("reports a recorded service setup exception after finishing the other replay steps", async () => {
    const patch = createPatchFile("AGENTS.md");
    await wizard({ components: ["api"], mcpClients: [], patchFiles: [patch], skillRoots: [], interactive: false });
    lines.length = 0;
    fs.writeFileSync(patch, "# user text\n");
    throwOnWrapperWrite();

    await runUpdateCli();
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(lines.join("\n")).toContain("Update incomplete: service installation or startup failed");
    expect(lines).not.toContain("    Update complete");
    expect(fs.readFileSync(patch, "utf-8")).toContain("<!-- orcy:start -->");
  });

  it("keeps the successful legacy update and its older-manifest behavior", async () => {
    seedLegacyInstall();

    await runUpdateCli();
    await vi.waitFor(() => expect(lines).toContain("    Update complete"));
    expect(process.exitCode).toBe(0);
    expect(execLog().filter((entry) => entry.cmd === "systemctl --user enable --now orcy-api")).toHaveLength(1);
  });
});
