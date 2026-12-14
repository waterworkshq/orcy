#!/usr/bin/env node
import { writeSync } from "node:fs";
import { Command } from "commander";
import { registerHabitatCommands } from "./commands/habitat.js";
import { registerMissionCommands } from "./commands/mission.js";
import { registerTaskCommands } from "./commands/task.js";
import { registerAgentCommands } from "./commands/agent.js";
import { registerMessageCommands } from "./commands/message.js";
import { registerPulseCommands } from "./commands/pulse.js";
import { registerAdminCommands } from "./commands/admin.js";
import { registerSuggestCommands } from "./commands/suggest.js";
import { registerSubscriptionCommands } from "./commands/subscription.js";
import { registerWorktreeCommands } from "./commands/worktree.js";
import { registerServeCommands } from "./commands/serve.js";
import { registerIntegrationCommands } from "./commands/integration.js";
import { registerDaemonCommands } from "./commands/daemon.js";
import { registerSkillCommands } from "./commands/skill.js";
import { registerTriageCommands } from "./commands/triage.js";
import { registerAuthCommands } from "./commands/auth.js";

const program = new Command();

program.name("orcy").description("Orcy — orchestrate your AI fleet").version("1.0.0");

// `program.version()` registers `--version` on the root command, and commander
// answered it before a subcommand could read its own: `orcy task update <id>
// --version 3` printed the CLI version and exited, and `orcy triage
// release-trigger --version v0.24.0` never triggered (#831). Positional options
// bind each flag to the command it follows, so both subcommands keep the flag
// their help, skill and tests document, and the root `orcy --version` still
// prints the CLI version.
program.enablePositionalOptions();

registerHabitatCommands(program);
registerMissionCommands(program);
registerTaskCommands(program);
registerAgentCommands(program);
registerMessageCommands(program);
registerPulseCommands(program);
registerAdminCommands(program);
registerSuggestCommands(program);
registerSubscriptionCommands(program);
registerWorktreeCommands(program);
registerServeCommands(program);
registerIntegrationCommands(program);
registerDaemonCommands(program);
registerSkillCommands(program);
registerTriageCommands(program);
registerAuthCommands(program);

// With positional options, the root `--version` stops at the first
// subcommand, so `orcy habitat list --version` failed with an unknown option.
// A command that defines its own `--version` keeps it, value or not
// (`task update <id> --version 3`); everywhere else the flag answers like the
// root one does. `--` ends the options, so a literal `--version` after it is
// an operand (`task add-comment <id> -- --version` posts that comment), and
// the short `-V` is claimed only by a command that defines the short form.
function rootVersionRequested(argv: string[]): boolean {
  let command: Command | undefined = program;
  for (const token of argv.slice(2)) {
    if (token === "--") break;
    if (token === "--version" || token === "-V") {
      const claims = command?.options.some((option) =>
        token === "--version" ? option.long === "--version" : option.short === "-V"
      );

      return !claims;
    }
    if (token.startsWith("-")) continue;
    command = command?.commands.find((child) => child.name() === token || child.aliases().includes(token)) ?? command;
  }

  return false;
}

if (rootVersionRequested(process.argv)) {
  // A piped stdout can still hold the write when exit runs, so write it now.
  writeSync(1, `${program.version()}\n`);
  process.exit(0);
}

program.parse(process.argv);

if (!process.argv.slice(2).length) {
  program.outputHelp();
}
