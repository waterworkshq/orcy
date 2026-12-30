import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  return {
    tempHome: "",
    orcyHome: "",
    portAnswer: "4000\r" as string | string[],
    hostAnswer: "127.0.0.1\r",
    promptOutput: "",
    autostartAnswer: "\r",
    finalAnswer: "\r",
    prompts: [] as string[],
    serviceCommands: [] as string[],
    installServiceCalls: 0,
    installPackagesCalls: 0,
    registerAgentCalls: 0,
    journalIntents: [] as Array<Record<string, unknown>>,
    installHold: null as Promise<void> | null,
    markInstallStarted: null as (() => void) | null,
  };
});

state.tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "orcy-endpoint-cancel-test-"));
state.orcyHome = path.join(state.tempHome, ".orcy");

vi.mock("@clack/prompts", async (original) => {
  const clack = await original<typeof import("@clack/prompts")>();
  const run = (fn: Function, opts: Record<string, unknown>) => {
    const input = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: () => void };
    input.isTTY = true;
    input.setRawMode = () => {};
    const output = new Writable({
      write(chunk, _encoding, callback) {
        state.promptOutput += chunk.toString();
        callback();
      },
    });
    const message = String(opts.message ?? "");
    state.prompts.push(message);
    const result = fn({ ...opts, input, output });
    let reply: string | string[] = "\r";
    if (message === "API port?") reply = state.portAnswer;
    else if (message === "API host?") reply = state.hostAnswer;
    else if (message === "Install as a system service (auto-start on login)?") reply = state.autostartAnswer;
    else if (message === "Proceed with installation?") reply = state.finalAnswer;
    const replies = Array.isArray(reply) ? reply : [reply];
    setImmediate(() =>
      input.write(replies.map((r, i) => (i === 0 ? r : `\x15${r}`)).join("")),
    );
    return result;
  };
  return {
    ...clack,
    confirm: (opts: Record<string, unknown>) => run(clack.confirm, opts),
    multiselect: (opts: Record<string, unknown>) => run(clack.multiselect, opts),
    select: (opts: Record<string, unknown>) =>
      run(
        clack.select,
        opts.message === "How would you like to proceed?"
          ? { ...opts, initialValue: "resume" }
          : opts,
      ),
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
    throw new Error(`Unexpected child_process command in endpoint-cancel test: ${cmd}`);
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
    state.installPackagesCalls += 1;
    state.markInstallStarted?.();
    await state.installHold;
    fs.mkdirSync(path.join(ctx.orcyHome, "bin"), { recursive: true });
  },
}));

vi.mock("../src/credentials.js", () => ({
  registerAgent: async () => {
    state.registerAgentCalls += 1;
    return null;
  },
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

const journalFile = () => path.join(state.orcyHome, "install-journal.json");
const envFile = () => path.join(state.orcyHome, ".env");

beforeEach(() => {
  vi.resetModules();
  fs.rmSync(state.orcyHome, { recursive: true, force: true });
  fs.rmSync(path.join(state.tempHome, ".config"), { recursive: true, force: true });
  fs.rmSync(path.join(state.tempHome, ".claude"), { recursive: true, force: true });
  fs.rmSync(path.join(state.tempHome, ".orcy-install.lock"), { force: true });
  fs.mkdirSync(state.orcyHome, { recursive: true });
  process.env.HOME = state.tempHome;
  process.exitCode = savedExitCode;
  state.portAnswer = "4000\r";
  state.hostAnswer = "127.0.0.1\r";
  state.promptOutput = "";
  state.autostartAnswer = "\r";
  state.finalAnswer = "\r";
  state.prompts = [];
  state.serviceCommands = [];
  state.installServiceCalls = 0;
  state.installPackagesCalls = 0;
  state.registerAgentCalls = 0;
  state.journalIntents = [];
  state.installHold = null;
  state.markInstallStarted = null;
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
  const { cliDone } = await import("../src/index.js");
  await cliDone;
  if (errorLog.mock.calls.length > 0) {
    const details = errorLog.mock.calls.map((c: unknown[]) => c.map(String).join(" ")).join("\n");
    throw new Error(`CLI logged error instead of reaching "${terminalMessage}":\n${details}`);
  }
  expect(log.mock.calls.some((callArgs: unknown[]) => String(callArgs[0]).includes(terminalMessage))).toBe(true);
}

async function runCliWithHeldInstall(args: string[], terminalMessage: string) {
  let releaseInstall!: () => void;
  const installStarted = new Promise<void>((resolve) => {
    state.markInstallStarted = () => resolve();
  });
  state.installHold = new Promise<void>((resolve) => {
    releaseInstall = () => resolve();
  });
  const cli = runCli(args, terminalMessage);
  let settled = false;
  const settle = () => {
    settled = true;
    return "settled" as const;
  };
  let failure: unknown;
  try {
    const reached = await Promise.race([
      installStarted.then(() => "started" as const),
      cli.then(settle, settle),
    ]);
    expect(reached).toBe("started");
    expect(settled).toBe(false);
  } catch (error) {
    failure = error;
  } finally {
    releaseInstall();
  }
  try {
    await cli;
  } catch (error) {
    if (failure === undefined) throw error;
  }
  if (failure !== undefined) throw failure;
}

function expectNoInstallSideEffects() {
  expect(state.journalIntents).toEqual([]);
  expect(fs.existsSync(journalFile())).toBe(false);
  expect(fs.existsSync(envFile())).toBe(false);
  expect(state.installPackagesCalls).toBe(0);
  expect(state.registerAgentCalls).toBe(0);
  expect(state.installServiceCalls).toBe(0);
  expect(state.serviceCommands).toEqual([]);
}

describe("API endpoint prompt cancellation", () => {
  it.each([
    ["Ctrl-C", "\x03"],
    ["Esc", "\x1b"],
  ])("aborts cleanly without later prompts or writes when the port prompt is canceled (%s)", async (_label, answer) => {
    state.portAnswer = answer;

    await runCli([], "Aborted.");

    expect(state.prompts).toContain("API port?");
    expect(state.prompts).not.toContain("API host?");
    expect(state.prompts).not.toContain("Install as a system service (auto-start on login)?");
    expect(state.prompts).not.toContain("Proceed with installation?");
    expectNoInstallSideEffects();
  });

  it.each([
    ["Ctrl-C", "\x03"],
    ["Esc", "\x1b"],
  ])("aborts cleanly without later prompts or writes when the host prompt is canceled (%s)", async (_label, answer) => {
    state.hostAnswer = answer;

    await runCli([], "Aborted.");

    expect(state.prompts).toContain("API port?");
    expect(state.prompts).toContain("API host?");
    expect(state.prompts).not.toContain("Install as a system service (auto-start on login)?");
    expect(state.prompts).not.toContain("Proceed with installation?");
    expectNoInstallSideEffects();
  });

  const invalidPortCases: Array<[invalid: string, message: string, holdInstall: boolean]> = [
    ["0", "Must be between 1 and 65535", true],
    ["65536", "Must be between 1 and 65535", false],
    ["99999", "Must be between 1 and 65535", false],
    ["abc", "Must be a number", false],
  ];
  it.each(invalidPortCases)("rejects port %s with validation feedback and re-prompts", async (invalid, message, holdInstall) => {
    state.portAnswer = [`${invalid}\r`, "5050\r"];
    state.hostAnswer = "127.0.0.1\r";
    state.autostartAnswer = "n\r";
    state.finalAnswer = "y\r";

    if (holdInstall) await runCliWithHeldInstall([], "Installation complete");
    else await runCli([], "Installation complete");

    const output = state.promptOutput;
    const errorIndex = output.indexOf(message);
    expect(errorIndex).toBeGreaterThanOrEqual(0);
    expect(output.indexOf("API port?", errorIndex)).toBeGreaterThan(errorIndex);
    expect(state.journalIntents[0]?.apiConfig).toEqual({
      port: 5050,
      host: "127.0.0.1",
      autostart: false,
    });
  });

  it.each([1, 65535])("preserves explicitly entered valid port %i", async (port) => {
    state.portAnswer = `${port}\r`;
    state.hostAnswer = "127.0.0.1\r";
    state.autostartAnswer = "n\r";
    state.finalAnswer = "y\r";

    await runCli([], "Installation complete");

    expect(state.journalIntents[0]?.apiConfig).toEqual({
      port,
      host: "127.0.0.1",
      autostart: false,
    });
  });

  it("installs with explicitly entered valid port and host", async () => {
    state.portAnswer = "5050\r";
    state.hostAnswer = "0.0.0.0\r";
    state.autostartAnswer = "n\r";
    state.finalAnswer = "y\r";

    await runCli([], "Installation complete");

    expect(state.journalIntents[0]?.apiConfig).toEqual({
      port: 5050,
      host: "0.0.0.0",
      autostart: false,
    });
    const env = fs.readFileSync(envFile(), "utf-8");
    expect(env).toContain("PORT=5050");
    expect(env).toContain("HOST=0.0.0.0");
  });

  // Host defaults through the `host || "127.0.0.1"` fallback: this test still passes with the host prompt defaultValue removed.
  it("accepts both offered defaults on Enter", async () => {
    state.portAnswer = "\r";
    state.hostAnswer = "\r";
    state.autostartAnswer = "n\r";
    state.finalAnswer = "y\r";

    await runCli([], "Installation complete");

    expect(state.journalIntents[0]?.apiConfig).toEqual({
      port: 4000,
      host: "127.0.0.1",
      autostart: false,
    });
  });

  it("keeps authorized stale-journal resume effects when the port prompt is then canceled", async () => {
    const artifact = path.join(state.orcyHome, "stale-artifact.txt");
    const completedBytes = Buffer.from("partial");
    fs.writeFileSync(artifact, completedBytes);
    fs.writeFileSync(
      journalFile(),
      JSON.stringify({
        version: 1,
        id: "stale-endpoint-test",
        startedAt: "2026-12-09T00:00:00.000Z",
        components: ["cli", "api", "mcp"],
        steps: [
          {
            step: 0,
            status: "done",
            ts: "2026-12-09T00:00:00.000Z",
            path: artifact,
            action: "created",
          },
        ],
      }),
    );
    state.portAnswer = "\x03";

    await runCli([], "Aborted.");

    // Enter accepts the harness's explicit Resume selection. The stale
    // journal is discarded and the completed artifact survives port cancellation.
    expect(fs.readFileSync(artifact)).toEqual(completedBytes);
    expect(state.prompts[0]).toBe("How would you like to proceed?");
    expect(state.prompts).toContain("API port?");
    expect(state.prompts).not.toContain("API host?");
    expect(state.prompts).not.toContain("Proceed with installation?");
    expectNoInstallSideEffects();
  });

  it("settles the entry promise on usage errors instead of exiting", async () => {
    await expect(runCli(["--bogus"], "Installation complete")).rejects.toThrow(
      /Unknown command or flag: --bogus/,
    );
    const logged = errorLog.mock.calls
      .map((callArgs: unknown[]) => callArgs.map(String).join(" "))
      .join("\n");
    expect(logged).toContain("Unknown command or flag: --bogus");
    expect(logged).not.toContain("process.exit unexpectedly called");
    expect(process.exitCode).toBe(1);
  });

  it("reports a thrown CLI error after the entry promise settles", async () => {
    fs.writeFileSync(path.join(state.orcyHome, "install-manifest.json"), "{");
    await expect(runCli([], "Installation complete")).rejects.toThrow(
      /malformed or unreadable installation manifest/,
    );
    expect(process.exitCode).toBe(1);
  });

  it("preserves noninteractive defaults (port 4000, host 127.0.0.1, autostart on)", async () => {
    await runCli(["--yes"], "Installation complete");

    expect(state.prompts).toEqual([]);
    expect(state.journalIntents[0]?.apiConfig).toEqual({
      port: 4000,
      host: "127.0.0.1",
      autostart: true,
    });
  });
});
