import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execSync } from "node:child_process";
import type { InstallContext } from "./context.js";
import { withInstallTransaction } from "./install-transaction.js";
import { ALL_WRITERS, removeMcpConfig, writeMcpConfig } from "./writers/index.js";
import { injectIntoFile, removeFromFile } from "./markdown-injector.js";
import { readManifest, writeManifest, hashFile, hashDir, MalformedManifestError, MANIFEST_ACTIONS, type ManifestEntry } from "./manifest.js";
import { describeManifestIssue, inspectLedgerFile } from "./ledger-validation.js";
import {
  JOURNAL_STEP_STATUSES,
  JOURNAL_VERSION,
  journalExists,
  journalPath,
  readJournal,
  toManifestEntry,
  type Journal,
} from "./journal.js";
import { removeShims, SENTINEL_START, SENTINEL_END } from "./path-shim.js";
import { generateMcpServerBlock, readCredentials } from "./credentials.js";
import { stopService, installService, uninstallManagedService, uninstallService } from "./service-installer.js";
import { generateEnvFile } from "./env-bootstrap.js";
import { installSkills, determineSkillsToInstall } from "./skill-installer.js";
import { nodeVersionRefusal, runningNodeVersion } from "./node-support.js";
import { shellWord } from "./shell-quote.js";

const OLD_SENTINEL_START = "# >>> agent-kanban PATH >>>";
const OLD_SENTINEL_END = "# <<< agent-kanban PATH <<<";
const OLD_SERVICE_UNIT = "kanban-api";
const OLD_SERVICE_PLIST = "ai.kanban.api";

function stopLegacyService(ctx: InstallContext): void {
  if (ctx.platform === "linux") {
    try {
      execSync(`systemctl --user stop ${OLD_SERVICE_UNIT}`, { stdio: "ignore" });
    } catch {}
    try {
      execSync(`systemctl --user disable ${OLD_SERVICE_UNIT}`, { stdio: "ignore" });
    } catch {}
  }
  if (ctx.platform === "darwin") {
    try {
      const uid = execSync("id -u", { encoding: "utf-8" }).trim();
      execSync(`launchctl bootout gui/${uid}/${OLD_SERVICE_PLIST}`, { stdio: "ignore" });
    } catch {}
  }
}

function tryInstallService(ctx: InstallContext, phase: "migration" | "update"): boolean {
  try {
    return installService(ctx);
  } catch (error) {
    console.warn(`    Service install failed (continuing ${phase}): ${error}`);
    return false;
  }
}

type LegacyMigrationOutcome = "not-needed" | "migrated" | "migrated-service" | "service-failed";

export async function migrateLegacyInstallation(ctx: InstallContext): Promise<boolean> {
  return (await migrateLegacyInstallationWithOutcome(ctx)) !== "not-needed";
}

async function migrateLegacyInstallationWithOutcome(ctx: InstallContext): Promise<LegacyMigrationOutcome> {
  const legacyHome = path.join(os.homedir(), ".kanban");

  if (!fs.existsSync(legacyHome)) return "not-needed";
  if (fs.existsSync(ctx.orcyHome)) return "not-needed";

  // Migration would move this journal into the active path before recording
  // new service and config artifacts. Recover it in its original home first.
  const legacyJournal = path.join(legacyHome, path.basename(journalPath()));
  const recovery =
    `The wizard's --recover only checks ${journalPath()}. ` +
    `Back up ${legacyHome} and reconcile the changes recorded in ${legacyJournal} against the legacy install manifest. ` +
    "Once reconciled, archive the journal outside the legacy installation and retry update.";
  if (inspectJournal(legacyJournal, recovery)) {
    throw new Error(`Update blocked: unresolved legacy installation journal. ${recovery}`);
  }

  // Refuse a malformed legacy manifest before the first change: step 1 stops
  // the service and step 2 renames the directory irreversibly, and both later
  // manifest reads sit after those steps. An absent legacy manifest is fine
  // and migration proceeds as before.
  const legacyManifestPath = path.join(legacyHome, "install-manifest.json");
  const legacyInspect = inspectLedgerFile(legacyManifestPath);
  if (legacyInspect.status === "error") {
    throw new MalformedManifestError(legacyManifestPath, legacyInspect.reason);
  }
  if (legacyInspect.status === "ok") {
    const legacyIssue = describeManifestIssue(legacyInspect.data);
    if (legacyIssue !== null) {
      throw new MalformedManifestError(legacyManifestPath, legacyIssue);
    }
  }

  console.log("\n==> Detected legacy ~/.kanban/ installation. Migrating...\n");

  // 1. Stop old service before migration
  console.log("    Stopping legacy service...");
  stopLegacyService(ctx);
  stopService(ctx);

  // 2. Rename directory
  console.log("    Moving ~/.kanban/ → ~/.orcy/...");
  try {
    fs.renameSync(legacyHome, ctx.orcyHome);
    console.log("    Directory migrated.");
  } catch (err) {
    console.error("    Failed to rename ~/.kanban/ → ~/.orcy/:", err);
    throw err;
  }

  // B6: rewrite manifest paths immediately after the rename, BEFORE any other
  // post-rename step. If a later step throws, the manifest must already reflect
  // the new ~/.orcy location — a stale ~/.kanban path makes post-migrate
  // uninstall silently skip the file (existsSync fails → reversal try/catch
  // swallows it).
  const migratedManifest = readManifest();
  if (migratedManifest) {
    let rewrote = false;
    for (const entry of migratedManifest.files) {
      // T2.1: separator-aware match so a sibling like ~/.kanban-notes is NOT
      // rewritten to ~/.orcy-notes (which would redirect later deletion).
      if (entry.path === legacyHome || entry.path.startsWith(legacyHome + path.sep)) {
        entry.path = ctx.orcyHome + entry.path.slice(legacyHome.length);
        rewrote = true;
      }
    }
    if (rewrote) {
      // T3.3: a manifest-write failure here must NOT abort the remaining migrate
      // steps (service/MCP/skills) — the rename is already irreversible, so
      // future runs can't re-enter migrate. Best-effort: log + continue. The
      // stale paths are reconciled to ~/.orcy on the next `update` (reconcile.ts).
      try {
        writeManifest(migratedManifest);
        console.log("    Rewrote manifest paths ~/.kanban → ~/.orcy.");
      } catch (e) {
        console.warn(`    Could not rewrite manifest paths (will reconcile on next update): ${e}`);
      }
    }
  }

  // 3. Rewrite PATH shim sentinels in shell rc files
  console.log("    Updating PATH shims...");
  const rcCandidates: Record<string, string> = {
    bash: path.join(ctx.homeDir, ".bashrc"),
    zsh: path.join(ctx.homeDir, ".zshrc"),
    fish: path.join(ctx.homeDir, ".config", "fish", "config.fish"),
  };
  for (const rcPath of Object.values(rcCandidates)) {
    if (!fs.existsSync(rcPath)) continue;
    try {
      let content = fs.readFileSync(rcPath, "utf-8");
      const hasOld = content.includes(OLD_SENTINEL_START);
      if (hasOld) {
        content = content.replaceAll(OLD_SENTINEL_START, SENTINEL_START);
        content = content.replaceAll(OLD_SENTINEL_END, SENTINEL_END);
        fs.writeFileSync(rcPath, content, "utf-8");
        console.log(`    Updated sentinels in ${rcPath}`);
      }
    } catch {}
  }

  // 4. Remove old service files; keep the legacy default only when no
  // component choice was recorded.
  const shouldInstallService = migratedManifest?.components?.includes("api") ?? true;
  if (shouldInstallService) console.log("    Re-installing service...");
  try {
    uninstallService(ctx);
  } catch {}
  const serviceFailed = shouldInstallService && !tryInstallService(ctx, "migration");

  // 5. Update MCP config key "kanban" → "orcy" in client configs
  console.log("    Updating MCP config...");
  const creds = readCredentials();
  if (creds) {
    const block = generateMcpServerBlock(creds, ctx);
    for (const writer of ALL_WRITERS) {
      if (!writer.isAvailable) continue;
      try {
        if (fs.existsSync(writer.configPath)) {
          if (writer.format === "toml") {
            const { parse, stringify } = await import("smol-toml");
            const data = parse(fs.readFileSync(writer.configPath, "utf-8")) as any;
            if (data.mcp_servers?.kanban) delete data.mcp_servers.kanban;
            data.mcp_servers ??= {};
            fs.writeFileSync(writer.configPath, stringify(data), "utf-8");
          } else {
            const raw = JSON.parse(fs.readFileSync(writer.configPath, "utf-8"));
            const key = writer.format === "opencode" ? "mcp" : "mcpServers";
            if (raw[key]?.kanban) delete raw[key].kanban;
            fs.writeFileSync(writer.configPath, JSON.stringify(raw, null, 2), "utf-8");
          }
        }
        writeMcpConfig(writer, block);
        console.log(`    Updated MCP config: ${writer.label}`);
      } catch (e) {
        console.warn(`    Failed MCP config for ${writer.label}: ${e}`);
      }
    }
  }

  // 6. Rewrite markdown injected blocks (handle old + new markers)
  console.log("    Updating markdown blocks...");
  const manifest = readManifest();
  if (manifest) {
    for (const entry of manifest.files) {
      if (
        entry.action === "fenced" &&
        (entry.path.includes("AGENTS") || entry.path.includes("CLAUDE"))
      ) {
        try {
          const filePath = entry.path;
          if (fs.existsSync(filePath)) {
            let content = fs.readFileSync(filePath, "utf-8");
            const oldStart = "<!-- agent-kanban:start -->";
            const oldEnd = "<!-- agent-kanban:end -->";
            const newStart = "<!-- orcy:start -->";
            const newEnd = "<!-- orcy:end -->";
            if (content.includes(oldStart)) {
              content = content.replace(oldStart, newStart).replace(oldEnd, newEnd);
              fs.writeFileSync(filePath, content, "utf-8");
            }
          }
          removeFromFile(entry.path);
          injectIntoFile(entry.path, ctx);
        } catch (e) {
          console.warn(`    Could not rewrite markdown block in ${entry.path}: ${e}`);
        }
      }
    }
  }

  // 7. Rename skill directories
  console.log("    Updating skill directories...");
  const skillRoots = [
    path.join(os.homedir(), ".claude", "skills"),
    path.join(os.homedir(), ".kilo", "skills"),
    path.join(os.homedir(), ".codex", "skills"),
  ];
  const oldSkills = ["kanban-overview", "kanban-cli-usage", "kanban-mcp-usage"];
  const newSkills = ["orcy-overview", "orcy-cli-usage", "orcy-mcp-usage"];
  for (const root of skillRoots) {
    if (!fs.existsSync(root)) continue;
    for (let i = 0; i < oldSkills.length; i++) {
      const oldSkill = path.join(root, oldSkills[i]);
      const newSkill = path.join(root, newSkills[i]);
      if (fs.existsSync(oldSkill) && !fs.existsSync(newSkill)) {
        try {
          fs.renameSync(oldSkill, newSkill);
          console.log(`    Renamed skill: ${oldSkills[i]} → ${newSkills[i]}`);
        } catch (e) {
          console.warn(`    Could not rename ${oldSkills[i]}: ${e}`);
        }
      }
    }
  }

  if (serviceFailed) {
    console.warn("    Migration finished, but the service was not installed or started.\n");
    return "service-failed";
  }
  console.log("    Migration complete.\n");
  return shouldInstallService ? "migrated-service" : "migrated";
}

function inspectJournal(file: string, recovery: string): fs.Stats | undefined {
  try {
    // Only ENOENT establishes absence. A symlink, directory, or inaccessible
    // path must not be mistaken for a clean journal slot.
    return fs.lstatSync(file, { throwIfNoEntry: false });
  } catch (cause) {
    throw new Error(`Update blocked: cannot inspect the installation journal. ${recovery}`, { cause });
  }
}

function resolveJournalBeforeUpdate(): void {
  const file = journalPath();
  const recovery = `Inspect ${file} and resolve it with the installer wizard (interactively or with --recover) before retrying update.`;
  const stat = inspectJournal(file, recovery);
  if (!stat) return;

  const journal = stat.isFile() ? readJournal() : null;
  const manifest = readManifest();
  // A completed step can match a much older install. The commit ID is
  // written atomically with the new ledger before commitJournal unlinks it.
  if (
    journal?.version !== JOURNAL_VERSION ||
    typeof journal.id !== "string" ||
    journal.id.length === 0 ||
    typeof journal.startedAt !== "string" ||
    !Array.isArray(journal.components) ||
    !Array.isArray(journal.steps) ||
    !journal.steps.every(
      (step, index) =>
        step?.step === index &&
        typeof step.ts === "string" &&
        typeof step.path === "string" &&
        MANIFEST_ACTIONS.includes(step.action) &&
        JOURNAL_STEP_STATUSES.includes(step.status),
    ) ||
    !Array.isArray(manifest?.files) ||
    !Array.isArray(manifest.components) ||
    manifest.committedJournalId !== journal.id
  ) {
    throw new Error(`Update blocked: unresolved installation journal. ${recovery}`);
  }

  try {
    fs.unlinkSync(file);
  } catch (cause) {
    throw new Error(`Update blocked: cannot clear the committed installation journal. ${recovery}`, { cause });
  }
  console.log("A previous install committed successfully but left a stale journal; cleared it.");
}

export async function updateInstall(ctx: InstallContext): Promise<boolean> {
  // Refuse an unsupported Node before anything changes, lock included, with
  // install.sh's own wording; returning false is the exit-1 path.
  const refusal = nodeVersionRefusal(runningNodeVersion());
  if (refusal) {
    console.error(refusal);
    return false;
  }
  return withInstallTransaction(ctx.homeDir, () => updateInstallation(ctx));
}

function reportIncompleteServiceUpdate(): false {
  console.error(
    "    Update incomplete: service installation or startup failed. The packages and other steps already applied stay applied; nothing was rolled back. Resolve the service error shown above and run `orcy-install service install`.",
  );
  return false;
}

const UPDATE_SERVICE_UNIT = "orcy-api";
const UPDATE_LAUNCHD_LABEL = "ai.orcy.api";

type LinuxServiceState = "active" | "inactive" | "unknown";

type UpdateServiceActivation =
  | { platform: "linux"; state: LinuxServiceState; replay: boolean }
  | { platform: "darwin"; alreadyActive: false; plistPath: string }
  | {
      platform: "darwin";
      alreadyActive: true;
      previousProcessRunning: boolean;
      launchdUid: string;
      plistPath: string;
    }
  | { platform: "other" };

function readLinuxServiceState(): LinuxServiceState {
  try {
    const state = execSync(`systemctl --user is-active ${UPDATE_SERVICE_UNIT}`, {
      encoding: "utf-8",
    }).trim();
    if (state === "active") return "active";
    if (state === "inactive" || state === "failed") return "inactive";
    return "unknown";
  } catch (error) {
    const failure = error as { stdout?: string | Buffer };
    const state = String(failure.stdout ?? "").trim();
    return state === "inactive" || state === "failed" ? "inactive" : "unknown";
  }
}

/**
 * Observe whether the managed API is already running before an update replays
 * service installation. systemd's `enable --now` and launchd's loaded-job
 * guard leave an existing process alone, so the update must report that state
 * truthfully instead of claiming a new process was activated.
 */
function probeUpdateServiceActivation(
  ctx: InstallContext,
  replay: boolean,
): UpdateServiceActivation {
  if (ctx.platform === "linux") {
    return { platform: "linux", state: readLinuxServiceState(), replay };
  }
  if (ctx.platform === "darwin") {
    const plistPath = path.join(
      ctx.homeDir,
      "Library",
      "LaunchAgents",
      `${UPDATE_LAUNCHD_LABEL}.plist`,
    );
    try {
      const launchdUid = execSync("id -u", { encoding: "utf-8" }).trim();
      const output = execSync(`launchctl print gui/${launchdUid}/${UPDATE_LAUNCHD_LABEL}`, {
        encoding: "utf-8",
      });
      return {
        platform: "darwin",
        alreadyActive: true,
        previousProcessRunning: /state\s*=\s*"?running"?/i.test(output),
        launchdUid,
        plistPath,
      };
    } catch {
      return { platform: "darwin", alreadyActive: false, plistPath };
    }
  }
  return { platform: "other" };
}

function reportUpdateServiceActivation(activation: UpdateServiceActivation): void {
  if (activation.platform === "linux") {
    if (activation.state === "active") {
      console.log(
        "    API service: previous orcy-api process is still running the old version; the update was not activated automatically.",
      );
      console.log("    To activate the updated API, restart the systemd user service:");
      console.log(`      systemctl --user restart ${UPDATE_SERVICE_UNIT}`);
    } else if (activation.state === "inactive" && activation.replay) {
      console.log(
        "    API service: systemd started a new orcy-api process with the updated version.",
      );
    } else {
      console.log(
        "    API service: could not confirm that systemd activated a new orcy-api process with the updated version.",
      );
      console.log("    To ensure the updated API is active, restart the systemd user service:");
      console.log(`      systemctl --user restart ${UPDATE_SERVICE_UNIT}`);
    }
    return;
  }
  if (activation.platform !== "darwin") return;
  if (!activation.alreadyActive) {
    console.log(
      "    API service: launchd loaded a new ai.orcy.api process with the updated version.",
    );
    return;
  }
  console.log(
    activation.previousProcessRunning
      ? "    API service: previous API process is still running the old version; the launchd job was already loaded and the update was not activated automatically."
      : "    API service: launchd job ai.orcy.api was already loaded; no new API process was activated by this update.",
  );
  console.log("    To activate the updated API, unload and rebootstrap the launchd job:");
  console.log(`      launchctl bootout gui/${activation.launchdUid}/${UPDATE_LAUNCHD_LABEL}`);
  console.log(
    `      launchctl bootstrap gui/${activation.launchdUid} ${shellWord(activation.plistPath)}`,
  );
}

async function updateInstallation(ctx: InstallContext): Promise<boolean> {
  // record() routes to any journal on disk. Resolve it before reconciliation
  // or runtime changes can touch either install ledger.
  resolveJournalBeforeUpdate();
  const migration = await migrateLegacyInstallationWithOutcome(ctx);
  let serviceFailed = migration === "service-failed";
  const migrationInstalledService = migration === "migrated-service";

  // G11: reconcile a v1 (or versionless) manifest to v2 before replaying. Update
  // runs non-interactively, so reconcile auto-applies (it only dedups/rewrites
  // paths/bumps version — never deletes user data).
  const { reconcileManifest } = await import("./reconcile.js");
  await reconcileManifest(ctx, { interactive: false });

  const manifest = readManifest();
  if (!manifest) {
    if (serviceFailed) return reportIncompleteServiceUpdate();
    console.log("No install manifest found. Run install first.");
    return true;
  }
  const components = manifest.components;
  console.log(`    Re-installing components: ${components.join(", ")}`);
  const { installPackages } = await import("./install-packages.js");
  await installPackages(ctx, components);

  const intent = manifest.intent;
  let activation: UpdateServiceActivation | undefined;
  if (intent) {
    // Replay env (generateEnvFile self-guards on existing secrets)
    if (components.includes("api") && intent.apiConfig) {
      generateEnvFile(ctx, { port: intent.apiConfig.port, host: intent.apiConfig.host });
    }

    // Recorded replay is the final service attempt. If it succeeds, an earlier
    // failure during migration no longer means that the service is down.
    if (components.includes("api") && intent.apiConfig?.autostart) {
      activation = probeUpdateServiceActivation(ctx, true);
      serviceFailed = !tryInstallService(ctx, "update");
      if (serviceFailed) activation = undefined;
    }

    // Replay MCP config writes (agent already registered — do NOT call registerAgent)
    if (components.includes("mcp") && intent.mcpClients.length) {
      const creds = readCredentials();
      if (creds) {
        const block = generateMcpServerBlock(creds, ctx);
        for (const clientId of intent.mcpClients) {
          const writer = ALL_WRITERS.find((w) => w.id === clientId);
          if (!writer) continue;
          try {
            writeMcpConfig(writer, block);
            console.log(`    Replayed MCP config: ${writer.label}`);
          } catch (e) {
            console.warn(`    Failed to replay MCP config for ${clientId}: ${e}`);
          }
        }
      } else {
        console.log("    Credentials not found — skipping MCP config replay.");
      }
    }

    // Replay markdown patches (remove-then-inject is idempotent via P4.2)
    for (const filePath of intent.patchFiles) {
      try {
        injectIntoFile(filePath, ctx);
      } catch (e) {
        console.warn(`    Could not re-patch ${filePath}: ${e}`);
      }
    }

    // Replay skills
    if (intent.skillRoots.length) {
      installSkills(ctx, intent.skillRoots, determineSkillsToInstall(components));
    }
  } else {
    // Old manifest (no intent recorded) — fall back to packages + markdown re-injection
    console.log(
      "    Install intent not recorded (older install); replaying packages + markdown only.",
    );
    console.log("    Re-run `orcy-install` to enable full update replay.");
    for (const entry of manifest.files) {
      if (entry.action === "fenced") {
        try {
          injectIntoFile(entry.path, ctx);
        } catch (e) {
          console.warn(`    Could not re-patch ${entry.path}: ${e}`);
        }
      }
    }
  }

  if (serviceFailed) return reportIncompleteServiceUpdate();
  if (!activation && migrationInstalledService) {
    activation = probeUpdateServiceActivation(ctx, false);
  }
  if (activation) reportUpdateServiceActivation(activation);
  console.log("    Update complete");
  return true;
}

/**
 * Preserve artifacts with a changed hash. Copied artifacts and the runtime
 * package.json also require a recorded hash to establish ownership.
 */
function shouldPreserveArtifact(ctx: InstallContext, entry: ManifestEntry): boolean {
  if (!fs.existsSync(entry.path)) return false;
  if (!entry.hash) {
    return entry.action === "copied" || entry.path === path.join(ctx.orcyHome, "package.json");
  }
  const currentHash = fs.statSync(entry.path).isDirectory()
    ? hashDir(entry.path)
    : hashFile(entry.path);
  return currentHash !== entry.hash;
}

export interface UninstallOptions {
  /** When true, remove .env, orcy.db, and credentials.json instead of preserving them. */
  purge?: boolean;
  /** When true, skip all interactive prompts (set by `--yes` in the CLI). */
  yes?: boolean;
}

/**
 * Reverse a single manifest/journal entry's on-disk artifact. Shared by
 * {@link uninstallAll} (manifest reversal) and {@link rollbackJournal} (journal
 * reversal). Preserves artifacts modified since install via the P3.2 hash-guard.
 */
function reverseEntry(ctx: InstallContext, entry: ManifestEntry): void {
  switch (entry.action) {
    case "created":
    case "copied":
      if (fs.existsSync(entry.path)) {
        if (shouldPreserveArtifact(ctx, entry)) {
          console.warn(`    ${entry.path} changed since install or installer ownership unverified — preserved`);
          break;
        }
        if (fs.statSync(entry.path).isDirectory()) {
          fs.rmSync(entry.path, { recursive: true });
        } else {
          fs.unlinkSync(entry.path);
        }
      }
      break;
    case "appended":
      if (fs.existsSync(entry.path)) {
        const content = fs.readFileSync(entry.path, "utf-8");
        const start = content.indexOf(SENTINEL_START);
        const end = content.indexOf(SENTINEL_END);
        // T2.7: only splice when END follows START. A misordered/incomplete
        // sentinel pair is left untouched rather than spliced corruptly.
        if (start !== -1 && end !== -1 && end > start) {
          const next = end + SENTINEL_END.length;
          fs.writeFileSync(
            entry.path,
            content.slice(0, start).trimEnd() + "\n" + content.slice(next).trimStart(),
          );
        }
      }
      break;
    case "fenced":
      removeFromFile(entry.path);
      break;
    case "merged-json": {
      const writer = ALL_WRITERS.find((w) => w.configPath === entry.path);
      if (writer) removeMcpConfig(writer);
      break;
    }
  }
}

/**
 * Structured uninstall outcome (F3): what the remote agent-deactivation step
 * actually did, plus whether service teardown or later cleanup failed. The CLI maps a typed
 * deletion blocker (admin cleanup required) or a truthful failure to a
 * NONZERO exit code.
 */
export interface UninstallOutcome {
  /** True when teardown or cleanup failed and the manifest was kept for retry. */
  hadFailure: boolean;
  /**
   * The remote agent self-deactivation result:
   *   `not_attempted` — no manifest / no registered agent / no consent;
   *   `deactivated`   — API confirmed;
   *   `blocked`       — typed 409 refusal (see {@link blockedCode}); admin cleanup required;
   *   `unreachable`   — network error (existing policy: warn + manual instructions);
   *   `non_ok`        — any other non-ok response (existing policy: warn).
   */
  agentDeletion: "not_attempted" | "deactivated" | "blocked" | "unreachable" | "non_ok";
  /** The typed blocker code when `agentDeletion === "blocked"`. */
  blockedCode?: string;
}

export async function uninstallAll(
  ctx: InstallContext,
  opts?: UninstallOptions,
): Promise<UninstallOutcome> {
  // G9 step 1: warn on stale install journal (proceed against the manifest regardless).
  if (journalExists()) {
    console.warn(
      "    Warning: install journal found (interrupted install?). Proceeding with manifest-based uninstall.",
    );
  }

  // G9 step 2: read manifest (absent → exit).
  const manifest = readManifest();
  if (!manifest) {
    console.log("No install manifest found.");
    return { hadFailure: false, agentDeletion: "not_attempted" };
  }

  console.log("==> Uninstalling orcy...");

  // Legacy paths can still be in a migrated manifest. Confirm both services
  // are down before touching any recorded files or the runtime.
  if (
    (ctx.platform === "linux" || ctx.platform === "darwin") &&
    !uninstallManagedService(ctx, manifest.files)
  ) {
    console.error("Uninstall stopped before runtime cleanup. Resolve the service error and retry uninstall.");
    return { hadFailure: true, agentDeletion: "not_attempted" };
  }

  // Reverse order
  let hadFailure = false;
  const reversed = manifest.files.toReversed();
  for (const entry of reversed) {
    try {
      reverseEntry(ctx, entry);
    } catch (e) {
      hadFailure = true;
      console.warn(`    Could not remove ${entry.path}: ${e}`);
    }
  }

  // G4: Sweep disposable build artifacts not individually recorded in the
  // manifest. These are ephemeral — update re-fetches them on every run
  // (install-packages.ts:45). package.json is NOT swept: P3.2 hash-guards it
  // when recorded, or it is deliberately preserved for the user's deps.
  for (const dir of ["src", "cache", "node_modules"]) {
    const sweepPath = path.join(ctx.orcyHome, dir);
    if (fs.existsSync(sweepPath)) {
      try {
        fs.rmSync(sweepPath, { recursive: true });
        console.log(`    Swept ${dir}/`);
      } catch (e) {
        // T2.4: a sweep failure indicates a real problem (busy/locked files,
        // e.g. node_modules held by a running API). Count it so the manifest is
        // preserved for retry instead of being deleted while files remain.
        hadFailure = true;
        console.warn(`    Could not sweep ${dir}/: ${e}`);
      }
    }
  }

  removeShims(ctx);

  // G9 step 6: G5 consent-gated remote agent deactivation.
  // G9 step 7: D1 conditional preserve/remove of user data.
  const creds = readCredentials();
  const explicitPurge = opts?.purge ?? false;
  const interactive = process.stdin.isTTY === true && !opts?.yes;

  // Interactive: show the preserve-prompt (also surfaces G5 deactivation note
  // when an agent is registered).
  let willPurge = explicitPurge;
  if (interactive && !explicitPurge) {
    const { confirm } = await import("@clack/prompts");
    const message = creds
      ? `Also remove settings and data (.env, orcy.db, credentials)? This deactivates agent "${creds.agentName}" with the API.`
      : `Also remove settings and data (.env, orcy.db, credentials)?`;
    willPurge = (await confirm({ message, initialValue: false })) === true;
  }

  // G5: consent-gated remote DELETE.
  let agentDeletion: UninstallOutcome["agentDeletion"] = "not_attempted";
  let blockedCode: string | undefined;
  if (creds) {
    const consent = willPurge || interactive;
    if (consent) {
      try {
        const resp = await fetch(`${ctx.apiUrl}/api/agents/${creds.agentId}/self`, {
          method: "DELETE",
          headers: { "x-agent-api-key": creds.apiKey },
        });
        if (resp.ok) {
          console.log(`    Agent ${creds.agentId} deactivated.`);
          agentDeletion = "deactivated";
        } else {
          // Typed deletion blockers (REC-06 atomic agent deletion): the API
          // REFUSED the deletion — the agent is still registered and its
          // tasks/reviews are intact. Purging the only credential here would
          // strand a live agent unrecoverably, so the uninstall STOPS with
          // every data file preserved and says so truthfully. This is a
          // separate policy from the unreachable-API case below.
          const body = (await resp.json().catch(() => null)) as {
            code?: string;
            error?: string;
          } | null;
          if (
            resp.status === 409 &&
            (body?.code === "deletion_blocked_review_in_flight" ||
              body?.code === "deletion_blocked_budget" ||
              // Internal teardown invariant: the deletion ROLLED BACK and the
              // agent is STILL REGISTERED — same data-loss handling (preserve
              // + report for operator/admin investigation), not user-triggerable.
              body?.code === "AGENT_TEARDOWN_REFERENCES_REMAIN")
          ) {
            willPurge = false; // never destroy the recoverable credential
            hadFailure = true; // manifest preserved for a retry uninstall
            agentDeletion = "blocked";
            blockedCode = body.code;
            console.error(
              `    Agent ${creds.agentId} was NOT deleted (API blocker: ${body.code}).`,
            );
            if (body.error) console.error(`    ${body.error}`);
            console.error(
              "    An administrator must resolve the blocked tasks and delete the agent",
            );
            console.error(`    (admin route: DELETE ${ctx.apiUrl}/api/agents/${creds.agentId}).`);
            console.error(
              "    Preserved .env, orcy.db, and credentials.json — uninstall blocked, nothing was purged.",
            );
          } else {
            console.warn(
              `    API deactivation returned ${resp.status}. Manual cleanup may be needed.`,
            );
            agentDeletion = "non_ok";
          }
        }
      } catch (e) {
        console.warn(
          `    Could not deactivate agent (API unreachable): ${e instanceof Error ? e.message : e}`,
        );
        agentDeletion = "unreachable";
        console.warn(
          `    Manual: DELETE ${ctx.apiUrl}/api/agents/${creds.agentId}/self (header: x-agent-api-key)`,
        );
      }
    } else {
      // Non-interactive without explicit consent: skip, log orphan instructions.
      console.log(`    Agent ${creds.agentId} still registered. To deactivate manually:`);
      console.log(
        `    DELETE ${ctx.apiUrl}/api/agents/${creds.agentId}/self (header: x-agent-api-key: <key>)`,
      );
    }
  }

  // D1: purge or preserve user data files (.env, orcy.db, credentials.json).
  const dataFiles = [".env", "orcy.db", "credentials.json"];
  if (willPurge) {
    const removed: string[] = [];
    for (const f of dataFiles) {
      const fp = path.join(ctx.orcyHome, f);
      try {
        // Unconditional unlink: existsSync returns false not only for absent
        // files but also when stat fails (EACCES) or the path is a dangling
        // symlink — guarding on it would mask those failures as removals.
        fs.unlinkSync(fp);
        removed.push(f);
      } catch (e) {
        // Genuinely absent (or vanished before unlink): the purge goal for
        // this target is already met.
        if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
          removed.push(f);
        } else {
          // Report the failure truthfully: name the file, keep the manifest
          // for retry (hadFailure), and never claim it was removed.
          hadFailure = true;
          console.warn(`    Could not remove ${fp}: ${e}`);
        }
      }
    }
    if (removed.length) console.log(`    Removed: ${removed.join(", ")}`);
  } else {
    console.log("    Preserved: .env, orcy.db, credentials.json");
  }

  // G9 step 8: delete manifest LAST and ONLY on success (B4).
  if (!hadFailure) {
    const manifestPath = path.join(ctx.orcyHome, "install-manifest.json");
    if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
    // Claim completion only when nothing failed; the failure branch names the retry.
    console.log("    Uninstall complete.");
  } else {
    console.log("    Some entries could not be removed. Manifest preserved for retry.");
  }

  return { hadFailure, agentDeletion, blockedCode };
}

/**
 * Actively reverse a stale journal's `done` steps to return disk state to
 * pre-install. Unlike `uninstallAll` (which reverses a committed manifest),
 * this operates on an in-flight journal and does NOT delete the journal file
 * (the caller decides that).
 *
 * Best-effort: each step is reversed in isolation; a failure increments `failed`
 * but does not abort the loop. The caller MUST treat `failed > 0` as incomplete
 * (the wizard aborts rather than discarding the journal in that case — G2H.3).
 *
 * G2H.3: if the partial install recorded a service artifact (it started the
 * service), tear the service down BEFORE reversing files — mirrors
 * uninstallAll's B1 order. Without this, reversal deletes the unit/wrapper
 * while the service is still alive.
 *
 * Teardown must be CONFIRMED before any file is reversed: either the strict
 * managed teardown (`uninstallManagedService`, which only succeeds on a clean
 * stop/disable/bootout or a manager-confirmed absent service) completes, or
 * rollback reverses nothing and reports every done step as failed, so the
 * caller preserves the service definition, wrapper, runtime and the original
 * journal and a later retry can resume from that retained state. A denied or
 * ambiguous manager result is never treated as "service gone".
 */
const SERVICE_ARTIFACT_SUFFIXES = ["orcy-api-wrapper", "orcy-api.service", "ai.orcy.api.plist"];

export function rollbackJournal(
  ctx: InstallContext,
  journal: Journal,
): { reversed: number; failed: number } {
  const doneSteps = journal.steps.filter((s) => s.status === "done");
  // Stop a service the partial install started, before reversing its files.
  const hasServiceStep = doneSteps.some((s) =>
    SERVICE_ARTIFACT_SUFFIXES.some((suf) => s.path.endsWith(suf)),
  );
  if (hasServiceStep) {
    if (!uninstallManagedService(ctx)) {
      console.error(
        "    Could not confirm service teardown during rollback — no files were reversed; " +
          "the service definition, wrapper, runtime and journal are preserved. " +
          "Resolve the service error and retry recovery.",
      );
      return { reversed: 0, failed: doneSteps.length };
    }
  }
  let reversed = 0;
  let failed = 0;
  for (const step of doneSteps.toReversed()) {
    try {
      reverseEntry(ctx, toManifestEntry(step));
      reversed++;
    } catch (e) {
      failed++;
      console.warn(`    Could not reverse ${step.path}: ${e}`);
    }
  }
  return { reversed, failed };
}

/**
 * Check whether every `done` step's recorded artifact is still present on disk
 * in the expected form. When true, resuming the install (discarding the journal
 * and re-running the wizard) is safe — G8 idempotency guarantees done steps
 * converge. When false, the journal is not viable and must be rolled back.
 *
 * G2H.2: an UNRESOLVED `registerAgent` step (G3 phase `"credentials"`, status
 * not `done`) means the remote POST /api/agents already succeeded but the local
 * credential write did not — the agentId in `phasePayload` is an orphaned remote
 * agent. Such a journal is NEVER auto-resumable: resuming would POST a SECOND
 * agent. Recovery must surface the orphan and require rollback/abort.
 */
export function isJournalViable(journal: Journal): boolean {
  // An unresolved registration (POST done, local write not) blocks resume.
  if (journal.steps.some((s) => s.phase === "credentials" && s.status !== "done")) {
    return false;
  }
  const doneSteps = journal.steps.filter((s) => s.status === "done");
  for (const step of doneSteps) {
    switch (step.action) {
      case "created":
      case "copied":
      case "fenced":
      case "merged-json":
        if (!fs.existsSync(step.path)) return false;
        break;
      case "appended": {
        if (!fs.existsSync(step.path)) return false;
        const content = fs.readFileSync(step.path, "utf-8");
        // T2.7: require BOTH sentinels, START before END — a start-only or
        // misordered pair is not a viable append to resume over.
        const start = content.indexOf(SENTINEL_START);
        const end = content.indexOf(SENTINEL_END);
        if (start === -1 || end === -1 || end < start) return false;
        break;
      }
    }
  }
  return true;
}

/**
 * Collect agentIds from `registerAgent` steps that reached the remote POST but
 * did not finish the local credential write (G3 phase `"credentials"`, status
 * not `done`). These are orphaned remote agents the user must clean up
 * manually (the installer cannot self-delete them — the apiKey was never stored
 * locally, so the agentAuth self-delete route is unavailable). Used to surface
 * the orphans during recovery so they're not silently lost.
 */
export function orphanedAgentIds(journal: Journal): string[] {
  const ids: string[] = [];
  for (const s of journal.steps) {
    if (s.phase === "credentials" && s.status !== "done") {
      const id = s.phasePayload?.agentId;
      if (typeof id === "string" && id) ids.push(id);
    }
  }
  return ids;
}

export function listInstall(_ctx: InstallContext): void {
  const manifest = readManifest();
  if (!manifest) {
    console.log("No install manifest found. Run `orcy-install` first.");
    return;
  }
  console.log(`Installed: ${manifest.components.join(", ")}`);
  console.log(`Installed at: ${manifest.installedAt}`);
  console.log("\nFiles managed:");
  for (const entry of manifest.files) {
    console.log(`  [${entry.action}] ${entry.path}`);
  }
}

export function serviceStatus(ctx: InstallContext): boolean {
  if (ctx.platform === "linux") {
    try {
      const out = execSync("systemctl --user is-active orcy-api", { encoding: "utf-8" }).trim();
      console.log(`Service status: ${out}`);
      return out === "active";
    } catch {
      console.log("Service status: inactive");
      return false;
    }
  }
  if (ctx.platform === "darwin") {
    try {
      const uid = execSync("id -u", { encoding: "utf-8" }).trim();
      const out = execSync(`launchctl print gui/${uid}/ai.orcy.api`, { encoding: "utf-8" }).trim();
      // T2.8: match the run STATE, not just the substring "path" (which appears
      // in launchctl print output for loaded-but-stopped jobs too). A job is
      // active only when state = running. (Needs macOS validation — untested on
      // Linux; a false-negative here is safe, a false-positive was the bug.)
      const active = /state\s*=\s*"?running"?/i.test(out);
      console.log(`Service status: ${active ? "active" : "inactive"}`);
      return active;
    } catch {
      console.log("Service status: inactive");
      return false;
    }
  }
  console.log("No init system available");
  return false;
}
