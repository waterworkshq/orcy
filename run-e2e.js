#!/usr/bin/env node

const { execSync, spawn } = require('child_process');
const { resolve, join } = require('path');
const http = require('http');
const { mkdirSync, mkdtempSync, rmSync } = require('fs');

const ROOT = __dirname;
const API_DIR = resolve(ROOT, 'packages/api');
const UI_DIR = resolve(ROOT, 'packages/ui');

const DEFAULT_API_PORT = 3000;
const UI_PORT = 5173;
const UI_URL = `http://localhost:${UI_PORT}/app/`;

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

function parseApiPort(value) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return undefined;
  const port = Number(text);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

/**
 * Resolve the API port once, before anything starts: an explicit `--api-port`
 * wins, then an exported `PORT`, then the default. The result is exported back
 * as `PORT` so the API child, the Playwright webServer configuration and the
 * Vite API/SSE proxy all resolve the same endpoint through the shared
 * precedence chain in `packages/ui/e2e.harness.endpoints.ts`.
 *
 * The UI dev server has a fixed port, so selecting it for the API cannot work:
 * the two servers would collide and the UI readiness poll would be answered by
 * the API. Reject that collision before the build rather than letting it fail
 * later in a confusing way.
 */
function resolveApiPort(args, env) {
  // Accept both the documented `--api-port <port>` spelling and the common
  // `--api-port=<port>` form; silently ignoring the latter would let every
  // surface target a port the caller did not request.
  const flagIndex = args.findIndex(
    (arg) => arg === '--api-port' || arg.startsWith('--api-port='),
  );
  let port;
  if (flagIndex !== -1) {
    const flag = args[flagIndex];
    const raw = flag === '--api-port' ? args[flagIndex + 1] : flag.slice('--api-port='.length);
    port = parseApiPort(raw);
    if (port === undefined) {
      throw new Error(
        `Invalid --api-port value: ${raw === undefined ? '(missing)' : JSON.stringify(raw)}. Expected an integer between 1 and 65535.`,
      );
    }
  } else {
    port = parseApiPort(env.PORT) ?? DEFAULT_API_PORT;
  }
  if (port === UI_PORT) {
    throw new Error(
      `Invalid API port ${port}: it is reserved for the UI dev server (${UI_URL}). Choose another port.`,
    );
  }
  return port;
}

function showHelp() {
  console.log(`Usage: node run-e2e.js [options]

Build the API, seed the database, start services, run Playwright E2E tests,
and clean up background processes.

Options:
  --help              Show this help message
  --api-port <port>   API server port (default: 3000, or PORT when exported;
                      must differ from the UI dev server port, 5173)

The selected port is used consistently for the API server, its /health
readiness check, the Playwright webServer configuration and the Vite
dev/preview /api and /sse proxies.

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

  let apiPort;
  try {
    apiPort = resolveApiPort(args, process.env);
  } catch (err) {
    log(err.message);
    process.exit(1);
  }
  // Export the selection once so every child (API, Vite) and the Playwright
  // config, which reads the same `PORT` chain, target the intended endpoint.
  process.env.PORT = String(apiPort);
  const apiHealthUrl = `http://127.0.0.1:${apiPort}/health`;

  const e2eDbDir = resolve(ROOT, '.e2e-db');
  let runDbDir;
  let cleanupRunPromise;
  function cleanupRun() {
    if (!cleanupRunPromise) cleanupRunPromise = killAll().then(() => {
      if (runDbDir) rmSync(runDbDir, { recursive: true, force: true });
    });
    return cleanupRunPromise;
  }

  let interrupted = false;
  process.on('SIGINT', async () => {
    if (interrupted) {
      log('Cleanup already in progress; waiting for owned processes to exit.');
      return;
    }
    interrupted = true;
    log('Received SIGINT, cleaning up...');
    try { await cleanupRun(); } catch (err) { log(`Cleanup failed: ${err.message}`); }
    process.exit(130);
  });

  let exitCode = 0;

  try {
    mkdirSync(e2eDbDir, { recursive: true });
    runDbDir = mkdtempSync(join(e2eDbDir, 'run-'));
    process.env.DB_PATH = join(runDbDir, 'kanban.db');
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

    log(`Waiting for API health check at ${apiHealthUrl}...`);
    await waitForHealth(apiHealthUrl);
    if (interrupted) return;
    log('API is healthy.');

    log('Seeding database...');
    run('pnpm exec tsx scripts/seed.ts');
    await new Promise(setImmediate);
    if (interrupted) return;

    log('Starting Vite dev server...');
    spawnProcess('pnpm', ['--filter', 'ui', 'dev', '--base', '/app/', '--strictPort'], { cwd: ROOT });

    log(`Waiting for UI at ${UI_URL}...`);
    await waitForHealth(UI_URL);
    if (interrupted) return;
    log('UI is ready.');

    log('Running Playwright tests...');
    try {
      execSync('pnpm exec playwright test', {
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
    try { await cleanupRun(); } catch (err) { log(`Cleanup failed: ${err.message}`); if (exitCode === 0) exitCode = 1; }
    process.exit(interrupted ? 130 : exitCode);
  }
}

main();
