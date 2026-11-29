#!/usr/bin/env node

const { execSync, spawn } = require('child_process');
const { resolve } = require('path');
const http = require('http');

const ROOT = __dirname;
const API_DIR = resolve(ROOT, 'packages/api');
const UI_DIR = resolve(ROOT, 'packages/ui');

const API_PORT = process.env.PORT || '3000';
const API_HEALTH_URL = `http://127.0.0.1:${API_PORT}/health`;
const UI_URL = 'http://localhost:5173';

const POLL_INTERVAL = 500;
const HEALTH_TIMEOUT = 30_000;

const children = [];

function log(msg) {
  console.log(`[run-e2e] ${msg}`);
}

function run(command, opts = {}) {
  execSync(command, { stdio: 'inherit', cwd: ROOT, ...opts });
}

function spawnProcess(command, args, opts = {}) {
  // The supervisor remains the group leader even if the shell/pnpm exits first.
  // It signals its own group, so a recycled PID can never target another run.
  const supervisor = `
    const { spawn } = require('child_process');
    const configuredGrace = Number(process.env.ORCY_E2E_SHUTDOWN_GRACE_MS);
    // Match the production runner's bound for the API's sequential drains.
    const grace = Number.isInteger(configuredGrace) && configuredGrace > 0 && configuredGrace <= 2147483647
      ? configuredGrace : 75000;
    process.on('SIGTERM', () => {});
    const child = spawn(process.argv[1], JSON.parse(process.argv[2]), { stdio: 'inherit', shell: true });
    child.on('error', (err) => console.error('[run-e2e] Server launch failed:', err.message));
    let stopping = false;
    function stop() {
      if (stopping) return;
      stopping = true;
      process.kill(-process.pid, 'SIGTERM');
      const deadline = setTimeout(() => process.kill(-process.pid, 'SIGKILL'), grace);
      let pollDelay = 100;
      function pollGroup() {
        // The observer stays in this group, so the deadline also stops a hung probe.
        const ps = spawn('ps', ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat='], {
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        let output = '';
        let failed = false;
        ps.stdout.on('data', (chunk) => { output += chunk; });
        ps.on('error', () => { failed = true; });
        ps.on('close', (code) => {
          if (!failed && code === 0) {
            let sawSupervisor = false;
            const live = output.split('\\n').some((line) => {
              const [pid, pgid, state] = line.trim().split(/\\s+/);
              if (Number(pid) === process.pid && Number(pgid) === process.pid) sawSupervisor = true;
              return Number(pgid) === process.pid && Number(pid) !== process.pid && Number(pid) !== ps.pid && state && !state.startsWith('Z');
            });
            if (sawSupervisor && !live) { clearTimeout(deadline); return process.exit(0); }
          }
          setTimeout(pollGroup, pollDelay);
          pollDelay = Math.min(pollDelay * 2, 1000);
        });
      }
      pollGroup();
    }
    process.on('message', stop);
    process.on('disconnect', stop);
  `;
  const child = spawn(process.execPath, ['-e', supervisor, command, JSON.stringify(args)], {
    ...opts, detached: true, stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  });
  children.push(child);
  child.on('error', (err) => log(`Server launch failed: ${err.message}`));
  return child;
}

let cleanupPromise;
function killAll() {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = Promise.all(children.map((child) => new Promise((resolve) => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', resolve);
    if (child.connected) {
      try {
        child.send('stop', (err) => { if (err && child.connected) child.disconnect(); });
      } catch {
        if (child.connected) child.disconnect();
      }
    }
  })));
  return cleanupPromise;
}

function waitForHealth(url, timeoutMs = HEALTH_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    function poll() {
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${url}`));
      }
      const req = http.get(url, (res) => {
        res.resume();
        if (res.statusCode === 200) return resolve();
        setTimeout(poll, POLL_INTERVAL);
      });
      req.on('error', () => setTimeout(poll, POLL_INTERVAL));
      req.end();
    }
    poll();
  });
}

function showHelp() {
  console.log(`Usage: node run-e2e.js [options]

Build the API, seed the database, start services, run Playwright E2E tests,
and clean up background processes.

Options:
  --help              Show this help message
  --api-port <port>   API server port (default: 3000)

Pipeline:
  1. Build the API (pnpm build:api)
  2. Install Playwright browsers
  3. Start the API server
  4. Wait for API health check
  5. Seed the database
  6. Start the Vite dev server
  7. Wait for dev server
  8. Run Playwright tests
  9. Kill background processes
  10. Exit with Playwright exit code
`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    showHelp();
    process.exit(0);
  }
  if (process.platform === 'win32') {
    log('This runner requires POSIX process groups and cannot run on Windows.');
    process.exit(1);
  }

  const portIndex = args.indexOf('--api-port');
  if (portIndex !== -1 && args[portIndex + 1]) {
    process.env.PORT = args[portIndex + 1];
  }

  const e2eDbDir = resolve(ROOT, '.e2e-db');
  process.env.DB_PATH = resolve(e2eDbDir, 'kanban.db');

  let interrupted = false;
  process.on('SIGINT', async () => {
    if (interrupted) {
      log('Cleanup already in progress; waiting for owned processes to exit.');
      return;
    }
    interrupted = true;
    log('Received SIGINT, cleaning up...');
    await killAll();
    process.exit(130);
  });

  let exitCode = 0;

  try {
    log('Building API...');
    run('pnpm build:api');
    await new Promise(setImmediate);
    if (interrupted) return;

    log('Installing Playwright browsers...');
    run('node packages/ui/install-browser.js');
    await new Promise(setImmediate);
    if (interrupted) return;

    log('Starting API server...');
    spawnProcess('node', ['packages/api/dist/index.js']);

    log(`Waiting for API health check at ${API_HEALTH_URL}...`);
    await waitForHealth(API_HEALTH_URL);
    if (interrupted) return;
    log('API is healthy.');

    log('Seeding database...');
    run('pnpm db:seed');
    await new Promise(setImmediate);
    if (interrupted) return;

    log('Starting Vite dev server...');
    spawnProcess('pnpm', ['--filter', 'ui', 'dev'], { cwd: ROOT });

    log(`Waiting for UI at ${UI_URL}...`);
    await waitForHealth(UI_URL);
    if (interrupted) return;
    log('UI is ready.');

    log('Running Playwright tests...');
    try {
      execSync('npx playwright test', {
        stdio: 'inherit',
        cwd: UI_DIR,
      });
    } catch (err) {
      if (err.signal === 'SIGINT') interrupted = true;
      exitCode = err.status || 1;
    }
    await new Promise(setImmediate);

    log(`Playwright finished with exit code ${exitCode}`);
  } catch (err) {
    if (err.signal === 'SIGINT') interrupted = true;
    log(`Fatal error: ${err.message}`);
    exitCode = 1;
  } finally {
    log('Cleaning up...');
    // Synchronous commands can leave a delivered SIGINT queued on the loop.
    await new Promise(setImmediate);
    await killAll();
    process.exit(interrupted ? 130 : exitCode);
  }
}

main();
