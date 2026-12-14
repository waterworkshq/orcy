import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { getContext, type InstallContext } from "./context.js";
import { withInstallTransaction } from "./install-transaction.js";
import { installPackages } from "./install-packages.js";
import { generateEnvFile } from "./env-bootstrap.js";
import { registerAgent, generateMcpServerBlock } from "./credentials.js";
import { ALL_WRITERS, writeMcpConfig } from "./writers/index.js";
import { injectIntoFile } from "./markdown-injector.js";
import { installSkills, determineSkillsToInstall } from "./skill-installer.js";
import { installService } from "./service-installer.js";
import { addComponent, type ManifestEntry } from "./manifest.js";
import {
  journalExists,
  createJournal,
  commitJournal,
  discardJournal,
  findRuntimeManifestStep,
  journalPath,
  toManifestEntry,
} from "./journal.js";
import {
  rollbackJournal,
  isJournalViable,
  orphanedAgentIds,
} from "./lifecycle.js";
import { classifyWizardJournal, describeManifestIssue, hasPathEntry, inspectLedgerFile } from "./ledger-validation.js";

export interface WizardOptions {
  components?: string[];
  mcpClients?: string[];
  patchFiles?: string[];
  skillRoots?: string[];
  local?: boolean;
  interactive?: boolean;
  recover?: boolean;
}

async function askComponents(interactive: boolean): Promise<string[]> {
  if (!interactive) return ["cli", "api", "mcp"];
  const { multiselect } = await import("@clack/prompts");
  const selected = await multiselect<string>({
    message: "Which components to install?",
    options: [
      { value: "cli", label: "CLI (orcy)", hint: "Command-line tool for habitat management" },
      { value: "api", label: "API (orcy-api)", hint: "REST API server + Web UI (served at /app)" },
      { value: "mcp", label: "MCP (orcy-mcp)", hint: "MCP server for AI agents" },
    ],
    initialValues: ["cli", "api", "mcp"],
  });
  return (selected as string[]) || [];
}

async function askApiConfig(
  interactive: boolean,
): Promise<{ port: number; host: string; autostart: boolean } | null> {
  if (!interactive) return { port: 4000, host: "127.0.0.1", autostart: true };
  const { text, confirm } = await import("@clack/prompts");
  const portStr = await text({
    message: "API port?",
    defaultValue: "4000",
    // Empty submit accepts the offered default: Clack validation runs before
    // its finalize step substitutes defaultValue, so pass empty through here.
    validate: (v) => {
      if (!v) return undefined;
      if (!/^\d+$/.test(v)) return "Must be a number";
      const port = parseInt(v, 10);
      return port >= 1 && port <= 65535 ? undefined : "Must be between 1 and 65535";
    },
  });
  // @clack/prompts returns a cancel symbol on Ctrl-C/Esc; a non-string result
  // means the operator canceled — signal abort instead of feeding the symbol
  // to parseInt or carrying it into the install plan.
  if (typeof portStr !== "string") return null;
  const host = await text({ message: "API host?", defaultValue: "127.0.0.1" });
  if (typeof host !== "string") return null;
  const autostart = await confirm({
    message: "Install as a system service (auto-start on login)?",
    initialValue: true,
  });
  return {
    port: parseInt(portStr, 10),
    host: host || "127.0.0.1",
    // @clack/prompts returns a cancel symbol on Ctrl-C/Esc; require strict `true`
    // instead of casting `as boolean` so cancellation never authorizes autostart.
    autostart: autostart === true,
  };
}

async function askMcpClients(interactive: boolean): Promise<string[]> {
  if (!interactive) return ALL_WRITERS.filter((w) => w.isAvailable).map((w) => w.id);
  const { multiselect } = await import("@clack/prompts");
  const available = ALL_WRITERS.filter((w) => w.isAvailable);
  if (!available.length) {
    console.log("    No agent clients detected on this machine.");
    return [];
  }
  const selected = await multiselect<string>({
    message: "Register MCP with which agent clients?",
    options: available.map((w) => ({ value: w.id, label: w.label, hint: w.configPath })),
  });
  return (selected as string[]) || [];
}

async function askPatchFiles(interactive: boolean): Promise<string[]> {
  const home = os.homedir();
  const candidates = [
    { value: path.join(home, "AGENTS.md"), label: "~/AGENTS.md" },
    { value: path.join(home, "CLAUDE.md"), label: "~/CLAUDE.md" },
    { value: path.join(home, ".claude", "CLAUDE.md"), label: "~/.claude/CLAUDE.md" },
  ].filter((c) => fs.existsSync(c.value));

  if (!interactive) return candidates.map((c) => c.value);
  if (!candidates.length) return [];

  const { multiselect } = await import("@clack/prompts");
  const selected = await multiselect<string>({
    message: "Patch which agent instruction files?",
    options: candidates,
  });
  return (selected as string[]) || [];
}

async function askSkillRoots(interactive: boolean): Promise<string[]> {
  const home = os.homedir();
  const candidates = [
    {
      value: path.join(home, ".claude", "skills"),
      label: "~/.claude/skills/",
      hint: "Claude Code, Claude Desktop",
    },
    { value: path.join(home, ".kilo", "skills"), label: "~/.kilo/skills/", hint: "Kilo CLI" },
    { value: path.join(home, ".codex", "skills"), label: "~/.codex/skills/", hint: "OpenAI Codex" },
  ].filter((c) => fs.existsSync(path.dirname(c.value)));

  if (!interactive) return [path.join(home, ".claude", "skills")];
  if (!candidates.length) {
    const defaultPath = path.join(home, ".claude", "skills");
    fs.mkdirSync(defaultPath, { recursive: true });
    return [defaultPath];
  }
  const { multiselect } = await import("@clack/prompts");
  const selected = await multiselect<string>({
    message: "Install skill files to which roots?",
    options: candidates,
  });
  return (selected as string[]) || [];
}

function warnOrphanedAgents(stale: Parameters<typeof orphanedAgentIds>[0]): void {
  // G2H.2: surface orphaned remote agents (a registerAgent POST that succeeded
  // but whose local credential write did not). The installer can't self-delete
  // them (the apiKey was never stored), so warn the user to clean them up.
  const orphans = orphanedAgentIds(stale);
  if (orphans.length) {
    console.error(
      `\n⚠ Interrupted registration left ${orphans.length} orphaned remote agent(s): ${orphans.join(", ")}`,
    );
    console.error(
      "  These were created on the API but never activated locally. Delete them via the admin API/UI.",
    );
  }
}

function failPreservedLedger(
  kind: "malformed" | "ambiguous" | "overlap",
  reason: string,
  jFile: string,
  mFile: string,
): never {
  const header =
    kind === "malformed"
      ? "Error: malformed or unreadable installation ledger detected."
      : kind === "overlap"
        ? "Error: installation journal overlaps committed manifest entries; automatic rollback blocked."
        : "Error: ambiguous installation journal cannot be matched to the committed manifest.";
  console.error(header);
  console.error(`  Detail: ${reason}`);
  console.error(`  Journal: ${jFile}`);
  console.error(`  Manifest: ${mFile}`);
  console.error(
    "  Both ledgers and installed artifacts were preserved without automatic rollback or removal.",
  );
  console.error(
    kind === "malformed"
      ? "  To resolve: inspect and back up both files, reconcile or remove the malformed ledger manually, then re-run."
      : "  To resolve: inspect and back up both files, verify your installation (`orcy-install verify`), reconcile or remove the stale journal manually, then re-run.",
  );
  const errorLabel =
    kind === "malformed"
      ? "malformed installation ledger"
      : kind === "overlap"
        ? "installation journal rollback blocked on overlapping committed entries"
        : "ambiguous installation journal";
  throw new Error(
    `${errorLabel} (${reason}) — preserved ${jFile} and ${mFile}; ${kind === "malformed" ? "inspect and repair or remove the malformed ledger" : "inspect, verify, and remove the stale journal"} manually before retrying`,
  );
}

function failMalformedManifest(reason: string, mFile: string): never {
  console.error("Error: malformed or unreadable installation manifest detected.");
  console.error(`  Detail: ${reason}`);
  console.error(`  Manifest: ${mFile}`);
  console.error("  No journal was opened; the manifest and installed artifacts were preserved unchanged.");
  console.error("  To resolve: inspect and back up the manifest, repair or remove it manually, then re-run.");
  throw new Error(
    `malformed installation manifest (${reason}) — no journal was opened and nothing was changed; repair or remove ${mFile} manually before retrying`,
  );
}

export async function wizard(opts: WizardOptions = {}): Promise<void> {
  const ctx = getContext();
  await withInstallTransaction(ctx.homeDir, () => runWizard(ctx, opts));
}

async function runWizard(ctx: InstallContext, opts: WizardOptions): Promise<void> {
  const {
    components: initComponents,
    mcpClients: initMcpClients,
    patchFiles: initPatchFiles,
    skillRoots: initSkillRoots,
    local = false,
    interactive = true,
    recover = false,
  } = opts;

  let runtimeManifest: ManifestEntry | undefined;

  // G2.2: stale-journal detection with commit-identity verification and viability-aware recovery.
  // Committed leftover (matching committedJournalId): finalize safely.
  // Malformed or ambiguous ledger: preserve both ledgers and fail with actionable guidance.
  // Clearly interrupted journal: interactive select / --recover / safe-by-default fail (P1.4).
  const jFile = journalPath();
  const mFile = path.join(ctx.orcyHome, "install-manifest.json");
  const hasJournalSlot =
    journalExists() || (typeof jFile === "string" && jFile.length > 0 && hasPathEntry(jFile));
  if (hasJournalSlot) {
    const classification = classifyWizardJournal(ctx, jFile, isJournalViable);
    if (classification.kind === "committed") {
      // T2.5: both-files post-commit window — the commit's writeManifest finished
      // with this transaction's committedJournalId, but the journal unlink was
      // interrupted. Finalize silently instead of offering recovery, which could
      // roll back legitimately-committed artifacts.
      console.log(
        "A previous install committed successfully but left a stale journal; clearing it.",
      );
      discardJournal();
    } else if (classification.kind === "malformed" || classification.kind === "ambiguous") {
      if (classification.kind === "ambiguous") warnOrphanedAgents(classification.journal);
      failPreservedLedger(classification.kind, classification.reason, jFile, mFile);
    } else if (classification.kind === "interrupted") {
      const stale = classification.journal;
      const viable = isJournalViable(stale);
      const runtimeStep = findRuntimeManifestStep(stale, ctx.orcyHome);
      const nonViableOverlapKind = stale.id ? "overlap" : "ambiguous";
      const nonViableOverlapReason = stale.id
        ? `journal (${jFile}) completed entries overlap committed entries in ${mFile}, so automatic rollback is unsafe`
        : `journal (${jFile}) lacks a transaction id and mixes uncommitted work with prior entries in ${mFile}, so automatic rollback is unsafe`;
      warnOrphanedAgents(stale);
      if (interactive) {
        if (!viable && !classification.allowRollback) {
          failPreservedLedger(nonViableOverlapKind, nonViableOverlapReason, jFile, mFile);
        }
        console.log("\n⚠ A previous installation was interrupted.");
        const doneCount = stale.steps.filter((s) => s.status === "done").length;
        const lastDone = stale.steps.toReversed().find((s) => s.status === "done");
        console.log(`  Started: ${stale.startedAt}`);
        console.log(`  Steps recorded: ${stale.steps.length} (${doneCount} completed)`);
        if (lastDone) console.log(`  Last completed: ${lastDone.path} (${lastDone.action})`);
        const { select } = await import("@clack/prompts");
        const options: { value: string; label: string; hint?: string }[] = [];
        if (viable) {
          options.push({
            value: "resume",
            label: "Resume",
            hint: "complete the install — done steps converge",
          });
        }
        if (classification.allowRollback) {
          options.push({
            value: "rollback",
            label: "Roll back",
            hint: "undo partial, then start fresh",
          });
        }
        options.push({ value: "abort", label: "Abort" });
        const choice = await select({
          message: "How would you like to proceed?",
          options,
        });
        // T4.2: @clack returns a cancel symbol on Ctrl-C / Esc — treat ANY
        // non-string or unknown value as abort (don't fall through to resume).
        if (typeof choice !== "string" || (choice !== "resume" && choice !== "rollback")) {
          console.log("Aborted.");
          return;
        }
        if (choice === "rollback") {
          if (!classification.allowRollback) {
            failPreservedLedger(nonViableOverlapKind, nonViableOverlapReason, jFile, mFile);
          }
          const { reversed, failed } = rollbackJournal(ctx, stale);
          console.log(`  Rolled back ${reversed} step(s)${failed ? ` (${failed} failed)` : ""}.`);
          // G2H.3: an incomplete rollback must NOT be discarded + continued over —
          // the disk state is partly reversed; preserve the journal and abort so
          // the user can retry/inspect rather than install over a half-cleaned state.
          if (failed > 0) {
            console.error(
              "  Rollback incomplete — journal preserved. Re-run to retry or remove the journal manually.",
            );
            throw new Error(
              "Rollback incomplete — journal preserved. Re-run to retry or remove the journal manually.",
            );
          }
          discardJournal();
        } else {
          if (runtimeStep) runtimeManifest = toManifestEntry(runtimeStep);
          else discardJournal();
        }
      } else if (recover) {
        if (viable) {
          console.log("Stale journal detected — resuming (viable).");
          if (runtimeStep) runtimeManifest = toManifestEntry(runtimeStep);
          else discardJournal();
        } else {
          if (!classification.allowRollback) {
            failPreservedLedger(nonViableOverlapKind, nonViableOverlapReason, jFile, mFile);
          }
          console.log("Stale journal detected — rolling back (not viable), then starting fresh.");
          const { reversed, failed } = rollbackJournal(ctx, stale);
          console.log(`  Rolled back ${reversed} step(s)${failed ? ` (${failed} failed)` : ""}.`);
          if (failed > 0) {
            console.error(
              "  Rollback incomplete — aborting recovery (journal preserved). Re-run to retry.",
            );
            throw new Error(
              "Rollback incomplete — aborting recovery (journal preserved). Re-run to retry.",
            );
          }
          discardJournal();
        }
      } else {
        console.error("Error: stale installation journal detected.");
        console.error(`  Journal: ${jFile}`);
        const doneCount = stale.steps.filter((s) => s.status === "done").length;
        console.error(`  Started: ${stale.startedAt}`);
        console.error(`  Completed steps: ${doneCount}`);
        console.error(
          "  To resolve: run with --recover, remove the journal file, or run interactively.",
        );
        throw new Error(
          `stale installation journal detected — run with --recover, interactively, or remove ${jFile}`,
        );
      }
    } // end classification
  } else {
    const mInspect = inspectLedgerFile(mFile);
    if (mInspect.status === "error") {
      failMalformedManifest(`install manifest (${mFile}) ${mInspect.reason}`, mFile);
    } else if (mInspect.status === "ok") {
      const issue = describeManifestIssue(mInspect.data);
      if (issue !== null) failMalformedManifest(`install manifest (${mFile}) ${issue}`, mFile);
    }
  }

  console.log("orcy -- Installation wizard\n");

  const components = initComponents ?? (await askComponents(interactive));
  if (!components.length) {
    console.log("Nothing selected. Run `orcy-install --help` for usage.");
    return;
  }

  const apiConfig = components.includes("api")
    ? await askApiConfig(interactive)
    : { port: 4000, host: "127.0.0.1", autostart: false };
  if (!apiConfig) {
    console.log("Aborted.");
    return;
  }

  const mcpClients = components.includes("mcp")
    ? (initMcpClients ?? (await askMcpClients(interactive)))
    : [];

  const patchFiles = initPatchFiles ?? (await askPatchFiles(interactive));
  const skillRoots = initSkillRoots ?? (await askSkillRoots(interactive));

  if (interactive) {
    const { confirm } = await import("@clack/prompts");
    const confirmed = await confirm({ message: "Proceed with installation?", initialValue: true });
    if (confirmed !== true) {
      console.log("Aborted.");
      return;
    }
  } else {
    console.log("\n==> Installation plan:\n");
    console.log(`  Components:  ${components.join(", ")}`);
    console.log(
      `  API:         ${apiConfig.host}:${apiConfig.port}${apiConfig.autostart ? " (auto-start service)" : ""}`,
    );
    console.log(`  MCP clients: ${mcpClients.length ? mcpClients.join(", ") : "(none)"}`);
    console.log(
      `  Agent files: ${patchFiles.length ? patchFiles.map((p) => path.basename(p)).join(", ") : "(none)"}`,
    );
    console.log(`  Skill roots: ${skillRoots.length ? skillRoots.join(", ") : "(none)"}`);
    console.log("");
  }

  // Start the in-flight transaction journal. Must exist before any record()/
  // addComponent() call in the install body below. On success, commitJournal()
  // builds the manifest from done entries and deletes the journal. If the
  // wizard throws mid-install, commitJournal is never reached → the journal
  // stays on disk → the next run detects it as stale (G2).
  createJournal({ intent: { components, mcpClients, patchFiles, skillRoots, apiConfig }, runtimeManifest });

  console.log("\n==> Installing...\n");

  fs.mkdirSync(ctx.orcyHome, { recursive: true });

  if (components.includes("api")) {
    generateEnvFile(ctx, { port: apiConfig.port, host: apiConfig.host });
    addComponent("api");
  }
  if (components.includes("cli")) {
    addComponent("cli");
  }

  console.log("==> Installing packages...");
  await installPackages(ctx, components, { local });
  console.log("    Packages installed.");

  if (components.includes("api") && apiConfig.autostart === true) {
    console.log("==> Installing service...");
    if (!installService(ctx)) {
      console.warn("    Packages are installed, but service startup failed. Re-run `orcy-install service install` after resolving the service error.");
    }
  }

  if (components.includes("mcp")) {
    console.log("==> Registering agent...");
    const registered = await registerAgent(ctx);
    if (!registered) {
      console.log("    Could not register agent with the API. Skipping MCP config writes.");
      console.log("    Start the API server and run `orcy-install` again to configure MCP.");
    } else {
      const block = generateMcpServerBlock(registered, ctx);

      for (const clientId of mcpClients) {
        const writer = ALL_WRITERS.find((w) => w.id === clientId);
        if (!writer) continue;
        try {
          writeMcpConfig(writer, block);
          console.log(`    Registered MCP with ${writer.label}: ${writer.configPath}`);
        } catch (e) {
          console.warn(`    Failed to write MCP config for ${clientId}: ${e}`);
        }
      }
    }
    addComponent("mcp");
  }

  for (const filePath of patchFiles) {
    try {
      injectIntoFile(filePath, ctx);
      console.log(`    Patched: ${filePath}`);
    } catch (e) {
      console.warn(`    Could not patch ${filePath}: ${e}`);
    }
  }

  if (skillRoots.length) {
    const skills = determineSkillsToInstall(components);
    console.log("==> Installing skills...");
    installSkills(ctx, skillRoots, skills);
  }

  // Commit: build manifest from journal done-entries, write atomically, delete journal.
  commitJournal();

  console.log("\n==> Installation complete!\n");
  console.log("  ~/.orcy/bin/          PATH shims (ensure ~/.orcy/bin is on your PATH)");
  console.log("  ~/.orcy/.env          API configuration");
  console.log("  ~/.orcy/orcy.db       SQLite database (auto-created)");
  console.log("\n  Run `orcy-install doctor` to verify your installation.");
  console.log("  Run `orcy serve start` to start the API server.");
}
