import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  return {
    tempHome: "",
    orcyHome: "",
    autostartAnswer: "\r",
    finalAnswer: "\r",
    prompts: [] as string[],
    serviceCommands: [] as string[],
    installServiceCalls: 0,
    journalIntents: [] as Array<Record<string, unknown>>,
  };
});

state.tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "orcy-autostart-test-"));
state.orcyHome = path.join(state.tempHome, ".orcy");

vi.mock("@clack/prompts", async (original) => {
  const clack = await original<typeof import("@clack/prompts")>();
  const run = (fn: Function, opts: Record<string, unknown>) => {
    const input = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void };
    input.isTTY = true;
    input.setRawMode = () => {};
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const message = String(opts.message ?? "");
    state.prompts.push(message);
    const result = fn({ ...opts, input, output });
    let reply = "\r";
    if (message === "API port?") reply = "4000\r";
    else if (message === "API host?") reply = "127.0.0.1\r";
    else if (message === "Install as a system service (auto-start on login)?") reply = state.autostartAnswer;
    else if (message === "Proceed with installation?") reply = state.finalAnswer;
    setImmediate(() => input.write(reply));
    return result;
  };
  return {
    ...clack,
    confirm: (opts: Record<string, unknown>) => run(clack.confirm, opts),
    multiselect: (opts: Record<string, unknown>) => run(clack.multiselect, opts),
    text: (opts: Record<string, unknown>) => run(clack.text, opts),
  };
});

vi.mock("@orcy/shared", () => {
  const j = (...parts: string[]) => parts.join("/").replace(/\/{2,}/g, "/");
  const getHome = () => state.orcyHome;
  return {
    get ORCY_HOME() {
      return getHome();
    },
    get ORCY_PATHS() {
      const h = getHome();
      return {
        home: h,
        bin: j(h, "bin"),
        ui: j(h, "ui"),
        envFile: j(h, ".env"),
        credentialsFile: j(h, "credentials.json"),
        databaseFile: j(h, "orcy.db"),
        run: j(h, "run"),
        logs: j(h, "logs"),
      };
    },
    getOrcyConfig: () => ({
      apiUrl: "http://127.0.0.1:4000",
      agentId: "",
      apiKey: "",
      orcyHome: getHome(),
    }),
    resetConfig: () => {},
    getRemoteConfig: () => ({
      apiUrl: "http://127.0.0.1:4000",
      remoteKey: "",
      orcyHome: getHome(),
    }),
    getAuthMode: () => "local_agent" as const,
  };
});

vi.mock("node:os", async (original) => {
  const actual = await original<typeof import("node:os")>();
  return { ...actual, default: { ...actual, homedir: () => state.tempHome } };
});

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  const capture = (cmd: string) => {
    if (/systemctl|launchctl/.test(cmd)) {
      state.serviceCommands.push(cmd);
      return "";
    }
    throw new Error(`Unexpected child_process command in service-double test: ${cmd}`);
  };
  return {
    ...actual,
    execSync: (cmd: string) => capture(cmd),
    execFileSync: (file: string, args: string[] = []) => capture([file, ...args].join(" ")),
  };
});

vi.mock("../src/context.js", () => ({
  getContext: () => ({ homeDir: state.tempHome, orcyHome: state.orcyHome, platform: "linux" }),
}));

vi.mock("../src/service-installer.js", async (original) => {
  const actual = await original<typeof import("../src/service-installer.js")>();
  return {
    ...actual,
    installService: (ctx: Parameters<typeof actual.installService>[0]) => {
      state.installServiceCalls += 1;
      return actual.installService(ctx);
    },
  };
});

vi.mock("../src/journal.js", async (original) => {
  const actual = await original<typeof import("../src/journal.js")>();
  return {
    ...actual,
    createJournal: (opts: Parameters<typeof actual.createJournal>[0]) => {
      if (opts?.intent) state.journalIntents.push(opts.intent as unknown as Record<string, unknown>);
      return actual.createJournal(opts);
    },
  };
});

vi.mock("../src/install-packages.js", () => ({
  installPackages: async (ctx: { orcyHome: string }) => {
    fs.mkdirSync(path.join(ctx.orcyHome, "bin"), { recursive: true });
  },
}));

vi.mock("../src/credentials.js", () => ({
  registerAgent: async () => null,
  generateMcpServerBlock: vi.fn(),
}));

vi.mock("../src/writers/index.js", () => ({ ALL_WRITERS: [], writeMcpConfig: vi.fn() }));
vi.mock("../src/markdown-injector.js", () => ({ injectIntoFile: vi.fn() }));
vi.mock("../src/skill-installer.js", () => ({
  determineSkillsToInstall: () => [],
  installSkills: vi.fn(),
}));

const savedArgv = process.argv;
const savedHome = process.env.HOME;
const savedExitCode = process.exitCode;
const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
let log: ReturnType<typeof vi.spyOn>;
let errorLog: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetModules();
  fs.rmSync(state.orcyHome, { recursive: true, force: true });
  fs.rmSync(path.join(state.tempHome, ".config"), { recursive: true, force: true });
  fs.rmSync(path.join(state.tempHome, ".claude"), { recursive: true, force: true });
  fs.mkdirSync(state.orcyHome, { recursive: true });
  process.env.HOME = state.tempHome;
  process.exitCode = savedExitCode;
  state.autostartAnswer = "\r";
  state.finalAnswer = "\r";
  state.prompts = [];
  state.serviceCommands = [];
  state.installServiceCalls = 0;
  state.journalIntents = [];
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  process.argv = savedArgv;
  process.exitCode = savedExitCode;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (ttyDescriptor) Object.defineProperty(process.stdin, "isTTY", ttyDescriptor);
  else Reflect.deleteProperty(process.stdin, "isTTY");
  vi.restoreAllMocks();
});

afterAll(() => {
  if (state.tempHome) {
    fs.rmSync(state.tempHome, { recursive: true, force: true });
  }
});

async function runCli(args: string[], terminalMessage: string) {
  process.argv = [process.execPath, "/disposable/orcy-install", ...args];
  await import("../src/index.js");
  await vi.waitFor(() => {
    if (errorLog.mock.calls.length > 0) {
      const details = errorLog.mock.calls.map((c: unknown[]) => c.map(String).join(" ")).join("\n");
      throw new Error(`CLI logged error instead of reaching "${terminalMessage}":\n${details}`);
    }
    expect(log.mock.calls.some((callArgs: unknown[]) => String(callArgs[0]).includes(terminalMessage))).toBe(true);
  });
}

describe("API autostart prompt cancellation and service-manager double", () => {
  it("does not install or enable the service when autostart is canceled (Ctrl-C) even if final confirmation is Yes", async () => {
    state.autostartAnswer = "\x03";
    state.finalAnswer = "y\r";

    await runCli([], "Installation complete");

    expect(state.prompts).toContain("Install as a system service (auto-start on login)?");
    expect(state.prompts).toContain("Proceed with installation?");
    expect(state.installServiceCalls).toBe(0);
    expect(state.serviceCommands).toEqual([]);
    expect(state.journalIntents[0]?.apiConfig).toEqual({
      port: 4000,
      host: "127.0.0.1",
      autostart: false,
    });
    expect(
      fs.existsSync(path.join(state.tempHome, ".config", "systemd", "user", "orcy-api.service")),
    ).toBe(false);
  });

  it("installs and enables the service on explicit Yes with final confirmation", async () => {
    state.autostartAnswer = "y\r";
    state.finalAnswer = "y\r";

    await runCli([], "Installation complete");

    expect(state.installServiceCalls).toBe(1);
    expect(state.serviceCommands).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable --now orcy-api",
    ]);
    expect(
      fs.existsSync(path.join(state.tempHome, ".config", "systemd", "user", "orcy-api.service")),
    ).toBe(true);
  });

  it("does not install or enable the service on explicit No with final confirmation", async () => {
    state.autostartAnswer = "n\r";
    state.finalAnswer = "y\r";

    await runCli([], "Installation complete");

    expect(state.installServiceCalls).toBe(0);
    expect(state.serviceCommands).toEqual([]);
    expect(state.journalIntents[0]?.apiConfig).toEqual({
      port: 4000,
      host: "127.0.0.1",
      autostart: false,
    });
  });

  it.each([
    ["Ctrl-C", "\x03"],
    ["No", "n\r"],
  ])("aborts without installing service when final confirmation is %s", async (_label, answer) => {
    state.autostartAnswer = "y\r";
    state.finalAnswer = answer;

    await runCli([], "Aborted.");

    expect(state.installServiceCalls).toBe(0);
    expect(state.serviceCommands).toEqual([]);
    expect(state.journalIntents).toEqual([]);
  });

  it("preserves noninteractive --yes default (autostart enabled)", async () => {
    await runCli(["--yes"], "Installation complete");

    expect(state.prompts).toEqual([]);
    expect(state.installServiceCalls).toBe(1);
    expect(state.serviceCommands).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable --now orcy-api",
    ]);
  });
});
