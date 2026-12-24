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

export const CLI_NAME = "orcy";
export const CLI_DESCRIPTION = "Orcy — orchestrate your AI fleet";
export const CLI_VERSION = "1.0.0";

/**
 * Build the fully configured CLI program without parsing argv.
 *
 * Applies the root name, description, version and positional parsing mode,
 * and registers every command group. Production `index.ts` parses this
 * program; unit tests can parse it or inspect its command tree.
 */
export function createProgram(): Command {
  const program = new Command();

  program.name(CLI_NAME).description(CLI_DESCRIPTION).version(CLI_VERSION);

  // Positional options bind each flag to the command it follows, so a
  // subcommand keeps its own `--version` (for example `task update <id>
  // --version 3` and `triage release-trigger --version v0.24.0`).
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

  return program;
}

/**
 * With positional options, the root `--version` stops at the first
 * subcommand, so `orcy habitat list --version` failed with an unknown option.
 * A command that defines its own `--version` keeps it, value or not
 * (`task update <id> --version 3`); everywhere else the flag answers like the
 * root one does. `--` ends the options, so a literal `--version` after it is
 * an operand (`task add-comment <id> -- --version` posts that comment), and
 * the short `-V` is claimed only by a command that defines the short form.
 */
export function rootVersionRequested(program: Command, argv: string[]): boolean {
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
