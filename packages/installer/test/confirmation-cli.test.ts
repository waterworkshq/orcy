import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Keep the real Commander registration and Clack prompts. Only their terminal
// streams and the install/uninstall effect boundaries are substituted.
const state = vi.hoisted(() => ({
  answer: "\r",
  effects: [] as Array<[string, ...unknown[]]>,
  prompts: [] as string[],
  effectsAtFinalPrompt: 0,
}));
vi.mock("@clack/prompts", async (original) => {
  const clack = await original<typeof import("@clack/prompts")>();
  const run = (fn: Function, opts: any) => {
    const input = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void };
    input.isTTY = true;
    input.setRawMode = () => {};
    const output = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    state.prompts.push(opts.message);
    const result = fn({ ...opts, input, output });
    const final = opts.message === "Proceed with installation?" || opts.message === "Remove all orcy components?";
    if (final) state.effectsAtFinalPrompt = state.effects.length;
    setImmediate(() => input.write(final ? state.answer : opts.message === "API port?" ? "4000\r" : opts.message === "API host?" ? "127.0.0.1\r" : "\r"));
    return result;
  };
  return {
    ...clack,
    confirm: (opts: any) => run(clack.confirm, opts),
    multiselect: (opts: any) => run(clack.multiselect, opts),
    text: (opts: any) => run(clack.text, opts),
  };
});
const homeDir = mkdtempSync(path.join(tmpdir(), "orcy-confirmation-"));
afterAll(() => rmSync(homeDir, { recursive: true, force: true }));
vi.mock("../src/context.js", () => ({ getContext: () => ({ homeDir, orcyHome: "/disposable/orcy", platform: "linux" }) }));
vi.mock("../src/doctor.js", () => ({ doctor: vi.fn() }));
vi.mock("../src/verify.js", () => ({ verify: vi.fn() }));
vi.mock("../src/lifecycle.js", () => ({
  updateInstall: vi.fn(), listInstall: vi.fn(), serviceStatus: vi.fn(),
  uninstallAll: (...args: unknown[]) => { state.effects.push(["uninstallAll", ...args]); return { agentDeletion: "none", hadFailure: false }; },
  rollbackJournal: vi.fn(), isJournalViable: vi.fn(), orphanedAgentIds: vi.fn(), isJournalCommitted: vi.fn(),
}));
vi.mock("../src/service-installer.js", () => ({
  installService: (...args: unknown[]) => state.effects.push(["installService", ...args]),
  stopService: vi.fn(), uninstallService: vi.fn(),
}));
vi.mock("../src/journal.js", () => ({
  journalExists: () => false, readJournal: vi.fn(), discardJournal: vi.fn(), journalPath: vi.fn(),
  createJournal: (...args: unknown[]) => state.effects.push(["createJournal", ...args]),
  commitJournal: () => state.effects.push(["commitJournal"]),
}));
vi.mock("../src/install-packages.js", () => ({ installPackages: (...args: unknown[]) => state.effects.push(["installPackages", ...args]) }));
vi.mock("../src/env-bootstrap.js", () => ({ generateEnvFile: (...args: unknown[]) => state.effects.push(["generateEnvFile", ...args]) }));
vi.mock("../src/credentials.js", () => ({ registerAgent: (...args: unknown[]) => { state.effects.push(["registerAgent", ...args]); return null; }, generateMcpServerBlock: vi.fn() }));
vi.mock("../src/writers/index.js", () => ({ ALL_WRITERS: [], writeMcpConfig: vi.fn() }));
vi.mock("../src/markdown-injector.js", () => ({ injectIntoFile: vi.fn() }));
vi.mock("../src/skill-installer.js", () => ({ determineSkillsToInstall: () => [], installSkills: (...args: unknown[]) => state.effects.push(["installSkills", ...args]) }));
vi.mock("../src/manifest.js", () => ({ addComponent: (...args: unknown[]) => state.effects.push(["addComponent", ...args]) }));
vi.mock("node:os", async (original) => {
  const actual = await original<typeof import("node:os")>();
  return { ...actual, default: { ...actual, homedir: () => "/disposable/home" } };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, default: { ...actual, existsSync: () => false, mkdirSync: (...args: unknown[]) => state.effects.push(["mkdirSync", ...args]) } };
});

const savedArgv = process.argv;
const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.resetModules();
  state.effects = [];
  state.prompts = [];
  state.effectsAtFinalPrompt = 0;
  state.answer = "\r";
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  log = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  process.argv = savedArgv;
  if (ttyDescriptor) Object.defineProperty(process.stdin, "isTTY", ttyDescriptor);
  else Reflect.deleteProperty(process.stdin, "isTTY");
  vi.restoreAllMocks();
});

async function launch(args: string[], answer: string, terminalMessage: string) {
  state.answer = answer;
  process.argv = [process.execPath, "/disposable/orcy-install", ...args];
  await import("../src/index.js");
  await vi.waitFor(() => expect(log.mock.calls.some((args: unknown[]) => String(args[0]).includes(terminalMessage))).toBe(true));
}

describe("registered confirmation boundaries", () => {
  for (const [label, answer] of [["Ctrl-C", "\x03"], ["No", "n\r"]]) {
    it(`aborts purge uninstall on ${label}`, async () => {
      await launch(["uninstall", "--purge"], answer, "Aborted");
      expect(state.prompts).toEqual(["Remove all orcy components?"]);
      expect(state.effects).toEqual([]);
    });
    it(`aborts installation before journal creation on ${label}`, async () => {
      await launch([], answer, "Aborted.");
      expect(state.prompts).toContain("Proceed with installation?");
      // Earlier default selection may touch the disposable skill root.
      expect(state.effects.slice(state.effectsAtFinalPrompt)).toEqual([]);
      expect(log.mock.calls.some((args: unknown[]) => String(args[0]).includes("Installation complete"))).toBe(false);
    });
  }
  it.each([false, true])("dispatches confirmed uninstall with purge=%s", async (purge) => {
    // The effect itself is the completion signal for the registered action.
    state.answer = "y\r";
    process.argv = [process.execPath, "/disposable/orcy-install", "uninstall", ...(purge ? ["--purge"] : [])];
    await import("../src/index.js");
    await vi.waitFor(() => expect(state.effects).toHaveLength(1));
    expect(state.effects[0]).toEqual(["uninstallAll", expect.anything(), { purge, yes: false }]);
  });
  it("preserves --yes bypass and purge option", async () => {
    process.argv = [process.execPath, "/disposable/orcy-install", "uninstall", "--yes", "--purge"];
    await import("../src/index.js");
    await vi.waitFor(() => expect(state.effects).toHaveLength(1));
    expect(state.prompts).toEqual([]);
    expect(state.effects[0]).toEqual(["uninstallAll", expect.anything(), { purge: true, yes: true }]);
  });
  it("runs the selected installation after Yes", async () => {
    await launch([], "y\r", "Installation complete");
    expect(state.effects.find(([name]) => name === "createJournal")?.[1]).toEqual({
      intent: { components: ["cli", "api", "mcp"], mcpClients: [], patchFiles: [],
        skillRoots: [expect.stringContaining(".claude/skills")],
        apiConfig: { port: 4000, host: "127.0.0.1", autostart: true } },
    });
    expect(state.effects.find(([name]) => name === "installPackages")?.slice(2)).toEqual([["cli", "api", "mcp"], { local: false }]);
    expect(state.effects.map(([name]) => name)).toEqual([
      "mkdirSync", "createJournal", "mkdirSync", "generateEnvFile", "addComponent", "addComponent",
      "installPackages", "installService", "registerAgent", "addComponent", "installSkills", "commitJournal",
    ]);
  });
});
