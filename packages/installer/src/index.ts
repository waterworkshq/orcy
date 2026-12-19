#!/usr/bin/env node
import { execSync } from "node:child_process";
import { Command } from "commander";
import { getContext } from "./context.js";
import { doctor } from "./doctor.js";
import { updateInstall, uninstallAll, listInstall, serviceStatus } from "./lifecycle.js";
import { installService, stopService, uninstallManagedService } from "./service-installer.js";
import { verify } from "./verify.js";
import { shellQuote } from "./shell-quote.js";
import { MalformedManifestError } from "./manifest.js";

/**
 * Map a typed malformed-manifest refusal to one short message and exit 1 —
 * the path and the advice, no stack trace. Returns true when handled.
 */
function reportMalformedManifest(err: unknown): boolean {
  if (typeof MalformedManifestError === "function" && err instanceof MalformedManifestError) {
    console.error(err.message);
    process.exitCode = 1;
    return true;
  }
  return false;
}

function parseYesArgs(args: string[]): Record<string, string> {
  const opts: Record<string, string> = {};
  for (const arg of args) {
    if (arg.startsWith("--components=")) opts["components"] = arg.split("=")[1];
    if (arg.startsWith("--mcp-clients=")) opts["mcpClients"] = arg.split("=")[1];
    if (arg.startsWith("--patch-files=")) opts["patchFiles"] = arg.split("=")[1];
    if (arg.startsWith("--skill-roots=")) opts["skillRoots"] = arg.split("=")[1];
    if (arg === "--local") opts["local"] = "true";
    if (arg === "--recover") opts["recover"] = "true";
    if (arg === "--yes" || arg === "-y") opts["yes"] = "true";
  }
  return opts;
}

const program = new Command();
program
  .name("orcy-install")
  .description("Install and configure orcy on your machine")
  .version("1.0.0");

program
  .command("doctor")
  .description("Verify installation health")
  .action(async () => {
    await doctor();
  });

/**
 * Run the update action and map a failed service replay to exit status 1,
 * after the uninstall command's pattern. Never `process.exit` mid-run.
 */
export async function runUpdateCommand(): Promise<void> {
  try {
    const ctx = getContext();
    if (!(await updateInstall(ctx))) process.exitCode = 1;
  } catch (err) {
    if (!reportMalformedManifest(err)) throw err;
  }
}

program
  .command("update")
  .description("Update to the latest version")
  .action(runUpdateCommand);

/**
 * Run the full uninstall action and map its outcome to the process exit code.
 * Service teardown failures, removal failures, and agent-deletion blockers
 * exit 1. Successful uninstall, including the unreachable-API case, exits 0.
 */
export async function runUninstallCommand(opts: { yes?: boolean; purge?: boolean }): Promise<void> {
  try {
    const ctx = getContext();
    if (!opts.yes) {
      const { confirm } = await import("@clack/prompts");
      const confirmed = await confirm({ message: "Remove all orcy components?" });
      if (confirmed !== true) {
        console.log("Aborted");
        return;
      }
    }
    const outcome = await uninstallAll(ctx, { purge: opts.purge ?? false, yes: opts.yes ?? false });
    if (outcome.agentDeletion === "blocked" || outcome.hadFailure) {
      process.exitCode = 1;
    }
  } catch (err) {
    if (!reportMalformedManifest(err)) throw err;
  }
}

program
  .command("uninstall")
  .description("Remove all installed components")
  .option("-y, --yes", "Skip confirmation prompt")
  .option("--purge", "Also remove settings and data (.env, orcy.db, credentials)")
  .action(async (opts) => {
    await runUninstallCommand({ yes: opts.yes, purge: opts.purge });
  });

program
  .command("list")
  .description("Show installed components and files")
  .action(() => {
    try {
      listInstall(getContext());
    } catch (err) {
      if (!reportMalformedManifest(err)) throw err;
    }
  });

program
  .command("verify")
  .description("Audit installation consistency")
  .action(() => {
    try {
      const r = verify(getContext());
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      if (!reportMalformedManifest(err)) throw err;
    }
  });

const service = program.command("service").description("Manage the API systemd/launchd service");

function getDefaultServiceAction(platform: string) {
  if (platform === "linux")
    return () => {
      execSync("systemctl --user start orcy-api", { stdio: "inherit" });
    };
  if (platform === "darwin")
    return () => {
      execSync("launchctl kickstart -k gui/$(/usr/bin/id -u)/ai.orcy.api", { stdio: "inherit" });
    };
  return () => {
    console.log("Service management not available on this platform");
  };
}

service
  .command("install")
  .description("Install and enable the service")
  .action(() => {
    const ctx = getContext();
    if (!installService(ctx)) process.exitCode = 1;
  });

service
  .command("start")
  .description("Start the service")
  .action(() => {
    getDefaultServiceAction(getContext().platform)();
  });

service
  .command("stop")
  .description("Stop the service")
  .action(() => {
    const ctx = getContext();
    stopService(ctx);
  });

service
  .command("status")
  .description("Check if the service is running")
  .action(() => {
    serviceStatus(getContext());
  });

service
  .command("uninstall")
  .description("Remove the service")
  .action(() => {
    const ctx = getContext();
    if (!uninstallManagedService(ctx)) {
      console.error("Resolve the service error and retry `orcy-install service uninstall`.");
      process.exitCode = 1;
      return;
    }
    console.log("Service removed.");
  });

const KNOWN_COMMANDS = new Set([
  "doctor",
  "update",
  "uninstall",
  "list",
  "service",
  "help",
  "verify",
]);

const BUILTIN_FLAGS = new Set(["--help", "-h", "--version", "-V"]);
const WIZARD_FLAG_PREFIXES = [
  "--components=",
  "--mcp-clients=",
  "--patch-files=",
  "--skill-roots=",
];
const WIZARD_FLAG_EXACT = new Set(["--local", "--yes", "-y", "--recover"]);

export type Action =
  | { kind: "interactive-wizard" }
  | { kind: "noninteractive-wizard"; opts: Record<string, string> }
  | { kind: "command" }
  | { kind: "error"; message: string };

/**
 * Determine the CLI dispatch action from raw argv (pure, testable without
 * spawning). `interactive` says whether stdin can carry the wizard's answers
 * and `entry` is this program's own path; both default to the live process so
 * `main` reads it, not this function.
 */
export function resolveAction(
  rawArgs: string[],
  {
    interactive = process.stdin.isTTY === true,
    entry = import.meta.filename,
  }: { interactive?: boolean; entry?: string } = {},
): Action {
  if (!rawArgs.length) {
    // On end-of-input the wizard prints its first question and exits 0 having
    // installed nothing (`curl … | bash` without a terminal, CI) — fail instead.
    // The way out names this very entry point: it is the only installer path
    // that surely exists (the bootstrap stages it without a PATH shim).
    return interactive
      ? { kind: "interactive-wizard" }
      : {
          kind: "error",
          message:
            "The interactive wizard needs a terminal to read your answers.\n" +
            "Re-run from a terminal, or install non-interactively:\n" +
            `  node ${shellQuote(String(entry))} --yes --components=cli,api,mcp`,
        };
  }

  const first = rawArgs[0];

  if (KNOWN_COMMANDS.has(first)) return { kind: "command" };
  if (BUILTIN_FLAGS.has(first)) return { kind: "command" };
  if (isWizardArg(first)) {
    // T4.3: validate EVERY arg, not just the first — `--yes --bogus` or
    // `--recover updtae` must error rather than silently installing while
    // ignoring the junk. The noninteractive wizard takes only recognized flags.
    for (const arg of rawArgs) {
      if (!isWizardArg(arg) && !BUILTIN_FLAGS.has(arg)) {
        return {
          kind: "error",
          message: `Unknown argument: ${arg}\nRun 'orcy-install --help' for usage.`,
        };
      }
    }
    return { kind: "noninteractive-wizard", opts: parseYesArgs(rawArgs) };
  }

  return {
    kind: "error",
    message: `Unknown command or flag: ${first}\nRun 'orcy-install --help' for usage.`,
  };
}

function isWizardArg(arg: string): boolean {
  return WIZARD_FLAG_EXACT.has(arg) || WIZARD_FLAG_PREFIXES.some((p) => arg.startsWith(p));
}

async function main() {
  const action = resolveAction(process.argv.slice(2));

  switch (action.kind) {
    case "interactive-wizard": {
      const { wizard } = await import("./wizard.js");
      await wizard({ interactive: true });
      return;
    }
    case "noninteractive-wizard": {
      const { wizard } = await import("./wizard.js");
      const opts = action.opts;
      await wizard({
        components: opts["components"] ? opts["components"].split(",") : ["cli", "api", "mcp"],
        mcpClients: opts["mcpClients"] ? opts["mcpClients"].split(",") : [],
        patchFiles: opts["patchFiles"] ? opts["patchFiles"].split(",") : [],
        skillRoots: opts["skillRoots"] ? opts["skillRoots"].split(",") : [],
        local: opts["local"] === "true",
        interactive: false,
        recover: opts["recover"] === "true",
      });
      return;
    }
    case "command": {
      program.parse(process.argv);
      return;
    }
    case "error": {
      console.error(action.message);
      process.exit(1);
    }
  }
}

// T4.1: a thrown error (e.g. the stale-journal hard-fail) must propagate a
// non-zero exit code so CI detects the failure — `console.error` alone exits 0.
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
