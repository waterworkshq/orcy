import fs, { type BigIntStats } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, execSync } from 'node:child_process';
import { ORCY_PATHS } from '@orcy/shared';
import type { InstallContext } from './context.js';
import { hashFile, record, type ManifestEntry } from './manifest.js';
import { atomicWriteJson } from './atomic-write.js';
import { shellQuote } from './shell-quote.js';

const PID_FILE = path.join(ORCY_PATHS.run, 'api.pid');
const WRAPPER_SCRIPT = path.join(ORCY_PATHS.bin, 'orcy-api-wrapper');

function createWrapperScript(ctx: InstallContext): string {
  const apiScript = path.join(ctx.orcyHome, 'bin', 'orcy-api');
  return `#!/bin/bash
echo $$ > "${PID_FILE}"
exec "${apiScript}" "$@"
`;
}

export function installService(ctx: InstallContext): boolean {
  if (ctx.platform === 'linux') return installSystemd(ctx);
  if (ctx.platform === 'darwin') return installLaunchd(ctx);
  console.log('No init system detected. Use `orcy serve --detach` instead.');
  return false;
}

function installSystemd(ctx: InstallContext): boolean {
  // Create wrapper script that writes PID before exec
  fs.writeFileSync(WRAPPER_SCRIPT, createWrapperScript(ctx), 'utf-8');
  try { fs.chmodSync(WRAPPER_SCRIPT, 0o755); } catch {}
  record({ path: WRAPPER_SCRIPT, action: 'created' });

  const unitPath = path.join(os.homedir(), '.config', 'systemd', 'user', 'orcy-api.service');
  const content = `[Unit]
Description=Orcy API
After=network-online.target

[Service]
ExecStart=${WRAPPER_SCRIPT}
Restart=on-failure
EnvironmentFile=${ctx.orcyHome}/.env
Environment=NODE_ENV=production

[Install]
WantedBy=default.target
`;
  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  fs.writeFileSync(unitPath, content, 'utf-8');
  record({ path: unitPath, action: 'created' });

  try {
    execSync('systemctl --user daemon-reload', { stdio: 'ignore' });
    execSync('systemctl --user enable --now orcy-api', { stdio: 'ignore' });
    console.log('systemd user service installed and started');
    return true;
  } catch (err) {
    console.error('Failed to start systemd service:', err instanceof Error ? err.message : 'unknown');
    return false;
  }
}

function escapePlistString(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function writeLaunchdWrapper(wrapperPath: string, content: string): void {
  const binDir = path.dirname(wrapperPath);
  fs.mkdirSync(binDir, { recursive: true });
  // Stage in a private directory on the same filesystem so a loaded job
  // always sees a complete wrapper, including during a reinstall.
  const stagingDir = fs.mkdtempSync(path.join(binDir, '.orcy-api-wrapper-'));
  try {
    const staged = path.join(stagingDir, 'wrapper');
    const fd = fs.openSync(staged, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, content);
      fs.fchmodSync(fd, 0o755);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(staged, wrapperPath);
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }

  // Persist the published wrapper before recording it or loading the plist.
  let dirFd: number | undefined;
  try {
    dirFd = fs.openSync(binDir, 'r');
    fs.fsyncSync(dirFd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EINVAL' && code !== 'ENOSYS' && code !== 'ENOTSUP') throw err;
  } finally {
    if (dirFd !== undefined) {
      try { fs.closeSync(dirFd); } catch { /* best effort */ }
    }
  }
}

function installLaunchd(ctx: InstallContext): boolean {
  const wrapperPath = path.join(ctx.binDir, 'orcy-api-wrapper');
  const pidFile = path.join(ctx.runDir, 'api.pid');
  const apiEntrypoint = path.join(ctx.orcyHome, 'node_modules', '@orcy', 'api', 'dist', 'index.js');
  // launchd has a minimal PATH. Use the installer's Node directly and let
  // the API load .env from the installed working directory.
  const wrapper = `#!/bin/sh
set -e
cd ${shellQuote(ctx.orcyHome)}
echo "$$" > ${shellQuote(pidFile)}
exec ${shellQuote(process.execPath)} ${shellQuote(apiEntrypoint)} "$@"
`;
  writeLaunchdWrapper(wrapperPath, wrapper);
  record({ path: wrapperPath, action: 'created' });

  const plistPath = path.join(ctx.homeDir, 'Library', 'LaunchAgents', 'ai.orcy.api.plist');
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>ai.orcy.api</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapePlistString(wrapperPath)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ORCY_API_URL</key>
    <string>${escapePlistString(ctx.apiUrl)}</string>
    <key>NODE_ENV</key>
    <string>production</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapePlistString(path.join(ctx.logsDir, 'api.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${escapePlistString(path.join(ctx.logsDir, 'api-error.log'))}</string>
</dict>
</plist>
`;
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.writeFileSync(plistPath, content, 'utf-8');
  record({ path: plistPath, action: 'created' });

  try {
    const uid = execSync('id -u', { encoding: 'utf-8' }).trim();
    // Guard: launchctl bootstrap is NOT idempotent — it errors if the job is
    // already loaded. Check via launchctl print; only bootstrap if absent.
    try {
      execFileSync('launchctl', ['print', `gui/${uid}/ai.orcy.api`], { stdio: 'ignore' });
    } catch {
      execFileSync('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { stdio: 'ignore' });
      console.log('launchd service installed and loaded');
      return true;
    }
    console.log('launchd service is already loaded');
    return true;
  } catch (err) {
    console.error('Failed to start launchd service:', err instanceof Error ? err.message : 'unknown');
    return false;
  }
}

export function stopService(ctx: InstallContext): boolean {
  if (ctx.platform === 'linux') {
    try {
      execSync('systemctl --user stop orcy-api', { stdio: 'inherit' });
      console.log('Service stopped.');
      return true;
    } catch {
      console.log('Service is not running.');
      return false;
    }
  }
  if (ctx.platform === 'darwin') {
    try {
      const uid = execSync('id -u', { encoding: 'utf-8' }).trim();
      execSync(`launchctl bootout gui/${uid}/ai.orcy.api`, { stdio: 'ignore' });
      console.log('Service stopped.');
      return true;
    } catch {
      console.log('Service is not running.');
      return false;
    }
  }
  console.log('No init system available');
  return false;
}

function runTeardownCommand(
  file: string,
  args: string[],
  isAbsent?: (status: number, stderr: string) => boolean,
): boolean {
  try {
    execFileSync(file, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
    });
    return true;
  } catch (error) {
    const failure = error as { status?: number | null; stderr?: string };
    const stderr = failure.stderr?.trim() ?? '';
    const diagnostic = `${file} ${args.join(' ')}: ${stderr || error}`;
    try {
      if (typeof failure.status === 'number' && isAbsent?.(failure.status, stderr)) return false;
    } catch (probeError) {
      const detail = probeError instanceof Error ? probeError.message : probeError;
      throw new Error(`${diagnostic}\nCould not confirm service absence: ${detail}`, { cause: probeError });
    }
    throw new Error(diagnostic, { cause: error });
  }
}

function stopAndDisableSystemd(unit: string): void {
  runTeardownCommand('systemctl', ['--user', 'stop', unit], (status, stderr) =>
    (status === 1 || status === 5) &&
    stderr.replace(/\.$/, '') === "Failed to stop " + unit + ": Unit " + unit + " not loaded",
  );
  // Stopping an absent unit doesn't establish that its enablement is absent.
  runTeardownCommand('systemctl', ['--user', 'disable', unit], (status, stderr) =>
    (status === 1 || status === 5) && ['Unit', 'Unit file'].some(prefix =>
      stderr.replace(/\.$/, '') === 'Failed to disable unit: ' + prefix + ' ' + unit + ' does not exist',
    ),
  );
}

function unitIdentity(file: string, stat: BigIntStats): string {
  if (!stat.isFile() && !stat.isSymbolicLink()) {
    throw new Error(`Cannot verify unit file ${file}.`);
  }
  const digest = stat.isSymbolicLink()
    ? createHash('sha256').update(fs.readlinkSync(file, { encoding: 'buffer' })).digest('hex')
    : hashFile(file);
  return `${stat.dev}:${stat.ino}:${digest}`;
}

function readUnitStagingRecord(file: string, unitPath: string): string | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  let entry: unknown;
  try {
    if (stat.isFile()) entry = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Could not verify the staging record ${file} for ${unitPath}.`, { cause: error });
  }
  if (!Array.isArray(entry) || entry.length !== 3 || entry[0] !== 1 || entry[1] !== unitPath ||
    typeof entry[2] !== 'string' || !/^\d+:\d+:[a-f0-9]{64}$/.test(entry[2])) {
    throw new Error(`Could not verify the staging record ${file} for ${unitPath}.`);
  }
  return entry[2];
}

function assertOwnedBackup(original: string, backup: string, recordPath: string): void {
  const identity = readUnitStagingRecord(recordPath, original);
  const stat = fs.lstatSync(backup, { bigint: true, throwIfNoEntry: false });
  if (!identity || !stat || unitIdentity(backup, stat) !== identity) {
    throw new Error(`Unverified unit backup at ${backup}. Inspect it before retrying.`);
  }
}

function uninstallSystemd(ctx: InstallContext, manifestFiles?: readonly ManifestEntry[]): void {
  const legacyUnit = 'kanban-api.service';
  if (manifestFiles) stopAndDisableSystemd(legacyUnit);
  const unit = 'orcy-api.service';
  stopAndDisableSystemd(unit);
  const unitDir = path.join(ctx.homeDir, '.config', 'systemd', 'user');
  const legacyPath = path.join(unitDir, legacyUnit);
  const legacyEntry = manifestFiles?.find(entry => entry.path === legacyPath && entry.action === 'created');
  const legacyBackup = `${legacyPath}.orcy-uninstall`;
  if (manifestFiles && !legacyEntry && fs.lstatSync(legacyBackup, { throwIfNoEntry: false })) {
    throw new Error(`Unverified legacy unit backup at ${legacyBackup}. Inspect it before retrying.`);
  }
  const units: Array<Pick<ManifestEntry, 'path' | 'hash'>> = [{ path: path.join(unitDir, unit) }];
  if (legacyEntry) units.push(legacyEntry);

  const staged: Array<{ original: string; backup: string; recordPath: string }> = [];
  try {
    for (const { path: original, hash } of units) {
      const backup = `${original}.orcy-uninstall`;
      const recordPath = `${backup}.json`;
      const current = fs.lstatSync(original, { bigint: true, throwIfNoEntry: false });
      const backupExists = fs.lstatSync(backup, { throwIfNoEntry: false });
      if (current && backupExists) {
        throw new Error(`Both ${original} and its uninstall backup ${backup} exist. Resolve the conflict and retry.`);
      }
      if (backupExists) {
        assertOwnedBackup(original, backup, recordPath);
        if (hash && hashFile(backup) !== hash) {
          throw new Error(`The unit backup at ${backup} does not match the install manifest. Inspect it before retrying.`);
        }
      } else {
        const recordedIdentity = readUnitStagingRecord(recordPath, original);
        if (!current) {
          // The prior invocation may have removed the backup before clearing the record.
          if (recordedIdentity) fs.unlinkSync(recordPath);
          continue;
        }
        if (hash && hashFile(original) !== hash) continue;
        const identity = unitIdentity(original, current);
        if (recordedIdentity && recordedIdentity !== identity) {
          throw new Error(`The staging record ${recordPath} does not match ${original}. Inspect it before retrying.`);
        }
        // Persist proof before moving the unit so a retry can verify the exact staged file.
        if (!recordedIdentity) atomicWriteJson(recordPath, JSON.stringify([1, original, identity]));
        fs.renameSync(original, backup);
      }
      staged.push({ original, backup, recordPath });
    }
    if (staged.length === 0) return;
    // Refresh the cache with all of the definitions to be removed out of the way.
    runTeardownCommand('systemctl', ['--user', 'daemon-reload']);
    for (const { original, backup, recordPath } of staged) {
      assertOwnedBackup(original, backup, recordPath);
      fs.unlinkSync(backup);
      fs.unlinkSync(recordPath);
    }
  } catch (error) {
    for (const { original, backup, recordPath } of staged) {
      try {
        if (!fs.lstatSync(backup, { throwIfNoEntry: false })) continue;
        assertOwnedBackup(original, backup, recordPath);
        if (fs.lstatSync(original, { throwIfNoEntry: false })) {
          throw new Error(`The original path ${original} is occupied.`, { cause: error });
        }
        fs.renameSync(backup, original);
        // The verified backup is home again; its staging record has served
        // its purpose. Dropping it lets a retry restage the (possibly since
        // edited) unit instead of failing on a stale identity. A failed
        // delete is harmless: the retained record still matches the
        // restored file, so a retry can restage it.
        try {
          fs.unlinkSync(recordPath);
        } catch {
          console.warn(`Could not remove staging record ${recordPath}.`);
        }
      } catch (restoreError) {
        console.error(`Could not restore ${backup}: ${restoreError}. Inspect the backup before retrying.`);
      }
    }
    throw error;
  }
}

function bootoutLaunchd(uid: string, label: string): void {
  const target = `gui/${uid}/${label}`;
  runTeardownCommand('launchctl', ['bootout', target], (status, stderr) => {
    // An unloaded job and a failed bootout can both report code 5.
    if (![3, 5, 113].includes(status) || !/^Boot-out failed: (?:3|5|113): /.test(stderr)) return false;
    const found = runTeardownCommand('launchctl', ['print', target], (printStatus, printError) =>
      printStatus === 113 &&
      printError === `Bad request.\nCould not find service "${label}" in domain for user gui: ${uid}`,
    );
    return !found;
  });
}

export function uninstallManagedService(ctx: InstallContext, manifestFiles?: readonly ManifestEntry[]): boolean {
  try {
    if (ctx.platform === 'linux') {
      uninstallSystemd(ctx, manifestFiles);
    } else if (ctx.platform === 'darwin') {
      const uid = execFileSync('id', ['-u'], { encoding: 'utf8' }).trim();
      if (!/^\d+$/.test(uid)) throw new Error('Could not determine the launchd user ID.');
      if (manifestFiles) bootoutLaunchd(uid, 'ai.kanban.api');
      bootoutLaunchd(uid, 'ai.orcy.api');
      fs.rmSync(path.join(ctx.homeDir, 'Library', 'LaunchAgents', 'ai.orcy.api.plist'), { force: true });
    } else {
      console.error('No supported service manager on this platform.');
      return false;
    }
    fs.rmSync(path.join(ctx.binDir, 'orcy-api-wrapper'), { force: true });
    return true;
  } catch (error) {
    console.error(`Could not remove Orcy service: ${error instanceof Error ? error.message : error}`);
    return false;
  }
}

// Migration and journal rollback use the existing best-effort policy.
export function uninstallService(ctx: InstallContext): boolean {
  if (ctx.platform === 'linux') {
    try {
      execSync('systemctl --user stop orcy-api', { stdio: 'ignore' });
      execSync('systemctl --user disable orcy-api', { stdio: 'ignore' });
      const unitPath = path.join(os.homedir(), '.config', 'systemd', 'user', 'orcy-api.service');
      if (fs.existsSync(unitPath)) fs.rmSync(unitPath);
      if (fs.existsSync(WRAPPER_SCRIPT)) fs.rmSync(WRAPPER_SCRIPT);
      execSync('systemctl --user daemon-reload', { stdio: 'ignore' });
      return true;
    } catch { return false; }
  }
  if (ctx.platform === 'darwin') {
    try {
      const uid = execSync('id -u', { encoding: 'utf-8' }).trim();
      try { execSync(`launchctl bootout gui/${uid}/ai.orcy.api`, { stdio: 'ignore' }); } catch {}
      const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', 'ai.orcy.api.plist');
      if (fs.existsSync(plistPath)) fs.rmSync(plistPath);
      if (fs.existsSync(WRAPPER_SCRIPT)) fs.rmSync(WRAPPER_SCRIPT);
      return true;
    } catch { return false; }
  }
  return false;
}
