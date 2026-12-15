// Raw argv → main() → resolveAction → commander action in-process (no spawn).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import "./helpers/setup.js";
import { createAgentConfigDir, createPatchFile, defaultSkillRoot, execLog, setExecHook, tempHome } from "./helpers/setup.js";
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
});
