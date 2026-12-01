import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, execSync } from 'node:child_process';
import { ORCY_PATHS } from '@orcy/shared';
import type { InstallContext } from './context.js';
import { record } from './manifest.js';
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
