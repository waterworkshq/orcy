import { beforeAll, test } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const preload = fileURLToPath(new URL('./fixtures/daemon-spawn.mjs', import.meta.url));
const run = (home: string, args: string[], extra: Record<string, string> = {}) => spawnSync(process.execPath, [cli, 'daemon', ...args], {
  encoding: 'utf8', env: { ...process.env, HOME: home, ORCY_DAEMON_DIR: join(home, 'data'), ...extra }, timeout: 22000,
});
const pidFile = (home: string) => join(home, '.orcy/run/daemon.pid');
const withHome = async (fn: (home: string) => void | Promise<void>) => {
  const home = mkdtempSync(join(tmpdir(), 'orcy-daemon-test-'));
  try { await fn(home); } finally { rmSync(home, { recursive: true, force: true }); }
};
const withEmptySnapshot = (fn: (home: string) => Promise<void>) => withHome(async (home) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sessions: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  mkdirSync(join(home, 'data'));
  writeFileSync(join(home, 'data/credentials.json'), JSON.stringify({
    daemonId: 'synthetic', daemonToken: 'synthetic', apiUrl: `http://127.0.0.1:${address.port}`,
    habitatIds: [], agents: [], registeredAt: 'test',
  }));
  try {
    await fn(home);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
const synthetic = (mode: string) => ({ NODE_OPTIONS: `--import=${preload}`, ORCY_TEST_SPAWN: mode });
const recordedChild = (home: string) => join(home, 'spawned-child.pid');
const launcherEnv = (home: string) => ({ ...process.env, HOME: home, ORCY_DAEMON_DIR: join(home, 'data'), NODE_OPTIONS: `--import=${preload}`, ORCY_TEST_RECORD_CHILD: recordedChild(home) });
async function requestDeadline<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([request, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('recovery request not reached')), 5000); })]);
  } finally { clearTimeout(timer!); }
}

beforeAll(() => {
  execFileSync('corepack', ['pnpm', '--filter', '@orcy/cli...', 'build'], { cwd: fileURLToPath(new URL('../../..', import.meta.url)), stdio: 'inherit' });
}, 60000);

test('missing credentials fail in the built child and leave no PID', () => withHome((home) => {
  const result = run(home, ['start', '--detach']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exited during startup/);
  assert.match(readFileSync(join(home, '.orcy/logs/daemon.log'), 'utf8'), /No credentials found/);
  assert.equal(existsSync(pidFile(home)), false);
  assert.match(run(home, ['status']).stdout, /stopped/);
  assert.match(run(home, ['start']).stderr, /No credentials found/);
}));

test('spawn failure and early exit are visible', () => withHome((home) => {
  for (const [mode, expected] of [['error', /could not be spawned/], ['exit', /code 23/]] as const) {
    const result = run(home, ['start', '--detach'], synthetic(mode));
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
    assert.equal(existsSync(pidFile(home)), false);
  }
}));

// A launcher that hears nothing from its child gives up at one 15 s deadline.
// Only "concurrent start and timeout preserve a tracked recovering child" waits
// it out; these three have the child release that same deadline from a file
// barrier once it is parked (fixtures/daemon-spawn.mjs), so each proves its
// transition without the shipped wait and fails unless the barrier fired it.
const released = (barrier: string) => existsSync(barrier) && readFileSync(barrier, 'utf8') === 'released';
const NOT_RELEASED = 'the startup deadline was not released from the child barrier';
test('an unreserved child is terminated at the deadline', () => withHome((home) => {
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  mkdirSync(join(home, '.orcy/run'), { recursive: true });
  writeFileSync(join(home, '.orcy/run/daemon.start.lock'), 'another-owner');
  // The synthetic child writes this file once it is up; it never reserves.
  const barrier = join(home, 'unreserved.barrier');
  const result = run(home, ['start', '--detach'], { ...synthetic('hang'), ORCY_TEST_DEADLINE_BARRIER: barrier });
  try {
    assert.ok(released(barrier), NOT_RELEASED);
    const pid = Number(readFileSync(join(home, 'synthetic-child.pid'), 'utf8'));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /timed out before recovery after 15 seconds/);
    assert.throws(() => process.kill(pid, 0));
    assert.equal(existsSync(pidFile(home)), false);
    assert.equal(readFileSync(join(home, '.orcy/run/daemon.start.lock'), 'utf8'), 'another-owner');
    assert.doesNotThrow(() => process.kill(unrelated.pid!, 0));
  } finally {
    unrelated.kill('SIGKILL');
  }
}), 22000);

test('timeout after reservation but before permission cannot enter recovery', () => withHome((home) => {
  mkdirSync(join(home, 'data'), { recursive: true });
  writeFileSync(join(home, 'data/credentials.json'), JSON.stringify({ daemonId: 'synthetic', daemonToken: 'synthetic', apiUrl: 'http://127.0.0.1:1', habitatIds: [], agents: [], registeredAt: 'test' }));
  // The child writes this file once it has reserved and is waiting for permission.
  const barrier = join(home, 'reserved.barrier');
  const result = run(home, ['start', '--detach'], { NODE_OPTIONS: `--import=${preload}`, ORCY_TEST_DELAY_RESERVED: '1', ORCY_TEST_RECORD_CHILD: recordedChild(home), ORCY_TEST_DEADLINE_BARRIER: barrier });
  const pid = Number(readFileSync(recordedChild(home), 'utf8'));
  assert.ok(released(barrier), NOT_RELEASED);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /timed out before recovery after 15 seconds/);
  assert.throws(() => process.kill(pid, 0));
  assert.equal(existsSync(pidFile(home)), false);
  assert.doesNotMatch(readFileSync(join(home, '.orcy/logs/daemon.log'), 'utf8'), /Daemon synthetic starting/);
}), 22000);

test('timeout while acquiring the startup lock releases only that child lock', () => withHome((home) => {
  // The child writes this file once its lock is published and before it parks mid-acquisition.
  const barrier = join(home, 'acquiring.barrier');
  const result = run(home, ['start', '--detach'], { NODE_OPTIONS: `--import=${preload}`, ORCY_TEST_DELAY_LOCK: '1', ORCY_TEST_RECORD_CHILD: recordedChild(home), ORCY_TEST_DEADLINE_BARRIER: barrier });
  const pid = Number(readFileSync(recordedChild(home), 'utf8'));
  assert.ok(released(barrier), NOT_RELEASED);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /timed out before recovery after 15 seconds/);
  assert.throws(() => process.kill(pid, 0));
  assert.equal(existsSync(join(home, '.orcy/run/daemon.start.lock')), false);
  assert.equal(readdirSync(join(home, '.orcy/run')).some((name) => name.startsWith('daemon.start.lock.')), false);
  const next = run(home, ['start']);
  assert.match(next.stderr, /No credentials found/);
}), 22000);

test('a stranded acquisition lock fails closed with an actionable message', () => withHome((home) => {
  mkdirSync(join(home, '.orcy/run/daemon.start.lock'), { recursive: true });
  const result = run(home, ['start', '--detach']);
  assert.equal(result.status, 1);
  assert.match(readFileSync(join(home, '.orcy/logs/daemon.log'), 'utf8'), /startup reservation is busy/);
  const foreground = run(home, ['start']);
  assert.equal(foreground.status, 1);
  assert.match(foreground.stderr, /startup reservation is busy/);
  assert.equal(existsSync(pidFile(home)), false);
  assert.equal(existsSync(join(home, '.orcy/run/daemon.start.lock')), true);
}));

test('candidate unlink errors do not change lock acquisition outcomes', () => withHome((home) => {
  const env = { NODE_OPTIONS: `--import=${preload}`, ORCY_TEST_FAIL_CANDIDATE_UNLINK: '1' };
  const first = run(home, ['start'], env);
  assert.equal(first.status, 1);
  assert.match(first.stderr, /No credentials found/);
  const lock = join(home, '.orcy/run/daemon.start.lock');
  assert.equal(existsSync(lock), false);

  writeFileSync(lock, 'another-owner');
  const second = run(home, ['start'], env);
  assert.equal(second.status, 1);
  assert.match(second.stderr, /startup reservation is busy/);
  assert.equal(readFileSync(lock, 'utf8'), 'another-owner');
}));

test('concurrent start and timeout preserve a tracked recovering child', () => withHome(async (home) => {
  let release!: (response: ServerResponse) => void;
  const request = new Promise<ServerResponse>((resolve) => { release = resolve; });
  const server = createServer((_req, res) => release(res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  mkdirSync(join(home, 'data'), { recursive: true });
  writeFileSync(join(home, 'data/credentials.json'), JSON.stringify({ daemonId: 'synthetic', daemonToken: 'synthetic', apiUrl: `http://127.0.0.1:${address.port}`, habitatIds: [], agents: [], registeredAt: 'test' }));
  const launcher = spawn(process.execPath, [cli, 'daemon', 'start', '--detach'], { env: launcherEnv(home) });
  let stderr = '';
  launcher.stderr.on('data', (chunk) => { stderr += chunk; });
  const exit = new Promise<number | null>((resolve) => launcher.once('exit', resolve));
  let pid = 0;
  try {
    const response = await requestDeadline(request);
    pid = Number(readFileSync(pidFile(home), 'utf8'));
    assert.match(run(home, ['status']).stdout, /starting/);
    const contender = run(home, ['start', '--detach']);
    assert.equal(contender.status, 1);
    assert.match(contender.stderr, /already starting/);
    assert.equal(Number(readFileSync(pidFile(home), 'utf8')), pid);
    const start = Date.now();
    assert.equal(await exit, 1);
    assert.ok(Date.now() - start >= 14000);
    assert.match(stderr, /still pending after 15 seconds/);
    assert.doesNotThrow(() => process.kill(pid, 0));
    assert.match(run(home, ['status']).stdout, /starting/);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ sessions: [] }));
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('child did not become ready')), 5000);
      const check = () => {
        if (run(home, ['status']).stdout.includes('running')) { clearTimeout(deadline); resolve(); }
        else setTimeout(check, 50);
      };
      check();
    });
    assert.match(run(home, ['stop']).stdout, /Sent stop signal to daemon/);
    pid = 0;
  } finally {
    if (!pid && launcher.exitCode === null && launcher.signalCode === null && existsSync(recordedChild(home))) pid = Number(readFileSync(recordedChild(home), 'utf8'));
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill('SIGKILL');
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}), 25000);

test('ready daemon remains manageable and an existing live PID is preserved', () => withEmptySnapshot(async (home) => {
  const result = await promisify(execFile)(process.execPath, [cli, 'daemon', 'start', '--detach'], {
    env: { ...process.env, HOME: home, ORCY_DAEMON_DIR: join(home, 'data') }, timeout: 22000,
  });
  assert.match(result.stdout, /Daemon started/);
  const pid = Number(readFileSync(pidFile(home), 'utf8'));
  let stopped = false;
  try {
    assert.match(readFileSync(join(home, '.orcy/logs/daemon.log'), 'utf8'), /No prior sessions to recover/);
    assert.match(run(home, ['status']).stdout, /running/);
    const alreadyRunning = run(home, ['start', '--detach'], { ORCY_MAX_CONCURRENT: '9cores', ORCY_POLL_INTERVAL: 'bad' });
    assert.equal(alreadyRunning.status, 0);
    assert.match(alreadyRunning.stdout, /already running/);
    assert.equal(Number(readFileSync(pidFile(home), 'utf8')), pid);
    assert.match(run(home, ['stop']).stdout, /Sent stop signal to daemon/);
    stopped = true;
  } finally { if (!stopped) { try { process.kill(pid, 'SIGKILL'); } catch {} } }
}));

test('foreground daemon starts and handles SIGTERM', () => withEmptySnapshot(async (home) => {
  const child = spawn(process.execPath, [cli, 'daemon', 'start'], {
    env: { ...process.env, HOME: home, ORCY_DAEMON_DIR: join(home, 'data') },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('foreground did not start')), 5000);
      child.once('error', reject);
      child.once('exit', () => reject(new Error('foreground exited before readiness')));
      child.stdout.on('data', (chunk) => {
        if (String(chunk).includes('Daemon running')) { clearTimeout(timer); resolve(); }
      });
    });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    assert.equal(await exited, 0);
    assert.equal(existsSync(pidFile(home)), false);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
}));

test('interrupting the launcher leaves the recovering child tracked and stoppable', () => withHome(async (home) => {
  let gotRequest!: () => void;
  const request = new Promise<void>((resolve) => { gotRequest = resolve; });
  const server = createServer(() => gotRequest());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  mkdirSync(join(home, 'data'), { recursive: true });
  writeFileSync(join(home, 'data/credentials.json'), JSON.stringify({ daemonId: 'synthetic', daemonToken: 'synthetic', apiUrl: `http://127.0.0.1:${address.port}`, habitatIds: [], agents: [], registeredAt: 'test' }));
  const launcher = spawn(process.execPath, [cli, 'daemon', 'start', '--detach'], { env: launcherEnv(home) });
  const exited = new Promise<NodeJS.Signals | null>((resolve) => launcher.once('exit', (_code, signal) => resolve(signal)));
  let pid = 0;
  try {
    await requestDeadline(request);
    pid = Number(readFileSync(pidFile(home), 'utf8'));
    launcher.kill('SIGTERM');
    assert.equal(await exited, 'SIGTERM');
    assert.match(run(home, ['status']).stdout, /starting/);
    assert.doesNotThrow(() => process.kill(pid, 0));
    assert.match(run(home, ['stop']).stdout, /Sent stop signal to daemon/);
    pid = 0;
  } finally {
    if (!pid && launcher.exitCode === null && launcher.signalCode === null && existsSync(recordedChild(home))) pid = Number(readFileSync(recordedChild(home), 'utf8'));
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill('SIGKILL');
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}));

test('a dead owner is replaced and old cleanup preserves a newer owner', () => withEmptySnapshot(async (home) => {
  const dead = spawnSync(process.execPath, ['-e', '']);
  assert.equal(dead.status, 0);
  mkdirSync(join(home, '.orcy/run'), { recursive: true });
  writeFileSync(pidFile(home), String(dead.pid));
  writeFileSync(join(home, '.orcy/run/daemon.starting'), String(dead.pid));
  const old = spawn(process.execPath, [cli, 'daemon', 'start'], {
    env: { ...process.env, HOME: home, ORCY_DAEMON_DIR: join(home, 'data'), ORCY_DAEMON_DETACHED_START: '1' },
  });
  const exited = new Promise<number | null>((resolve) => old.once('exit', resolve));
  const newer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('replacement did not start')), 5000);
      old.once('error', reject);
      old.stdout.on('data', (chunk) => {
        if (String(chunk).includes('Daemon running')) { clearTimeout(timer); resolve(); }
      });
    });
    assert.equal(Number(readFileSync(pidFile(home), 'utf8')), old.pid);
    assert.notEqual(old.pid, dead.pid);
    // Model a new owner having acquired the slot before the old process exits.
    writeFileSync(pidFile(home), String(newer.pid));
    writeFileSync(join(home, '.orcy/run/daemon.starting'), String(newer.pid));
    old.kill('SIGTERM');
    assert.equal(await exited, 0);
    assert.equal(readFileSync(pidFile(home), 'utf8'), String(newer.pid));
    assert.equal(readFileSync(join(home, '.orcy/run/daemon.starting'), 'utf8'), String(newer.pid));
  } finally {
    if (old.exitCode === null && old.signalCode === null) old.kill('SIGKILL');
    newer.kill('SIGKILL');
  }
}));

test('foreground startup rejects an existing owner before contacting recovery', () => withHome(async (home) => {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ sessions: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  mkdirSync(join(home, '.orcy/run'), { recursive: true });
  writeFileSync(pidFile(home), String(owner.pid));
  mkdirSync(join(home, 'data'), { recursive: true });
  writeFileSync(join(home, 'data/credentials.json'), JSON.stringify({ daemonId: 'synthetic', daemonToken: 'synthetic', apiUrl: `http://127.0.0.1:${address.port}`, habitatIds: [], agents: [], registeredAt: 'test' }));
  const foreground = spawn(process.execPath, [cli, 'daemon', 'start'], { env: { ...process.env, HOME: home, ORCY_DAEMON_DIR: join(home, 'data') } });
  try {
    const code = await new Promise<number | null>((resolve) => foreground.once('exit', resolve));
    assert.equal(code, 1);
    assert.equal(requests, 0);
    assert.equal(readFileSync(pidFile(home), 'utf8'), String(owner.pid));
    assert.doesNotThrow(() => process.kill(owner.pid!, 0));
  } finally {
    if (foreground.exitCode === null && foreground.signalCode === null) foreground.kill('SIGKILL');
    owner.kill('SIGKILL');
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}));

test.concurrent.each(['GET', 'PATCH'])('stalled recovery %s exits before foreground readiness', (fault) => withHome(async (home) => {
  let reachedStall!: () => void;
  const stalled = new Promise<void>((resolve) => { reachedStall = resolve; });
  const requests: string[] = [];
  const snapshot = {
    sessions: [{ id: 'old-session', agentId: 'old-agent', taskId: 'task', habitatId: 'habitat', status: 'running', workdir: '/fixture', pid: null }],
  };
  const server = createServer((req, res) => {
    const method = req.method!;
    requests.push(method);
    req.resume();
    if (method === fault) {
      // The GET stalls after headers inside JSON parsing. The PATCH stalls
      // before headers, so the client cannot know whether the write landed.
      if (method === 'GET') res.writeHead(200, { 'content-type': 'application/json' }).write('{"sessions":');
      reachedStall();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(snapshot));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  mkdirSync(join(home, 'data'));
  writeFileSync(join(home, 'data/credentials.json'), JSON.stringify({
    daemonId: 'synthetic', daemonToken: 'synthetic', apiUrl: `http://127.0.0.1:${address.port}`,
    habitatIds: ['habitat'], agents: [{ id: 'fixture-agent', name: 'fixture', type: 'claude-code' }], registeredAt: 'test',
  }));
  const child = spawn(process.execPath, [cli, 'daemon', 'start', '--poll-interval', '1'], {
    env: { ...process.env, HOME: home, ORCY_DAEMON_DIR: join(home, 'data') },
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 26_000);
  try {
    await requestDeadline(stalled);
    assert.match(run(home, ['status']).stdout, /starting/);
    assert.equal(await closed, 1, output);
    assert.match(output, /Daemon startup recovery failed/);
    assert.match(output, fault === 'GET' ? /timed out listing prior sessions/ : /session update request timed out \(old-session\)/);
    assert.doesNotMatch(output, /Daemon running|No prior sessions to recover|old-session: acknowledged/);
    assert.deepEqual(requests, fault === 'GET' ? ['GET'] : ['GET', 'PATCH']);
    assert.deepEqual(readdirSync(join(home, '.orcy/run')), []);
  } finally {
    clearTimeout(watchdog);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}), 30_000);

test.concurrent.each([
  { count: 4, responseMs: 5_500 },
  { count: 64, responseMs: 350 },
])('startup recovers $count responsive sessions before readiness', ({ count, responseMs }) => withHome(async (home) => {
  const sessions = Array.from({ length: count }, (_, i) => ({
    id: `prior-${i}`, agentId: 'old-agent', taskId: `task-${i}`, habitatId: 'habitat',
    status: 'running', workdir: '/fixture', pid: null,
  }));
  const acknowledged = new Set<string>();
  const server = createServer(async (req, res) => {
    if (req.method === 'PATCH') {
      req.resume();
      await delay(responseMs);
      if (res.destroyed) return;
      acknowledged.add(req.url!);
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sessions, maxConcurrent: count }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  mkdirSync(join(home, 'data'));
  writeFileSync(join(home, 'data/credentials.json'), JSON.stringify({
    daemonId: 'synthetic', daemonToken: 'synthetic', apiUrl: `http://127.0.0.1:${address.port}`,
    habitatIds: [], agents: [], registeredAt: 'test',
  }));
  const child = spawn(process.execPath, [cli, 'daemon', 'start'], {
    env: { ...process.env, HOME: home, ORCY_DAEMON_DIR: join(home, 'data') },
  });
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
  let output = '';
  child.stderr.on('data', (chunk) => { output += chunk; });
  const ready = new Promise<boolean>((resolve, reject) => {
    child.once('error', reject);
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes('Daemon running')) resolve(true);
    });
    void closed.then(() => resolve(false));
  });
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 34_000);
  try {
    assert.equal(await ready, true, `${acknowledged.size} acknowledged\n${output}`);
    assert.deepEqual(acknowledged, new Set(sessions.map(({ id }) => `/api/v1/daemon/sessions/${id}`)));
    assert.ok(output.includes(`Acknowledged recovery updates for ${count} session(s)`), output);
    child.kill('SIGTERM');
    assert.equal(await closed, 0);
    assert.equal(existsSync(pidFile(home)), false);
  } finally {
    clearTimeout(watchdog);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}), 38_000);

test.each([
  { local: '2', registered: 4, report: '2 (local: 2, registered: 4)' },
  { local: '7', registered: 3, report: '3 (local: 7, registered: 3)' },
  { local: '2sessions', registered: 4, report: '2 (local: 2, registered: 4)' },
  { local: '7', registered: 0, report: '0 (local: 7, registered: 0)' },
  { local: '7', registered: -2, report: '0 (local: 7, registered: -2)' },
  { local: '7', registered: 1.5, report: '2 (local: 7, registered: 1.5)' },
  { local: 'invalid', registered: 4, report: '0 (local: 0, registered: 4)', warning: true },
  { local: '7', registered: undefined, report: 'unknown (local: 7, registered: unavailable)' },
  { local: '6', registered: 3, report: '3 (local: 6, registered: 3)', malformedSessions: true },
  { local: '5', registered: 3, report: '3 (local: 5, registered: 3)', malformedEntries: true },
])('foreground start with $local and server quota $registered reports $report', ({ local, registered, report, warning, malformedSessions, malformedEntries }) => withHome(async (home) => {
  const requests: Array<{ method?: string; url?: string; token?: string | string[] }> = [];
  const orphan = {
    id: 'orphan-session', agentId: 'removed-agent', workdir: 'pending',
    taskId: 'task', habitatId: 'habitat', status: 'starting', pid: null,
  };
  const sessions = malformedEntries ? [null, { ...orphan, id: 42 }, orphan] : [orphan];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, token: req.headers['x-daemon-token'] });
    if (req.method === 'PATCH') {
      req.resume();
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      sessions: malformedSessions ? {} : sessions,
      maxConcurrent: registered,
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const credentials = JSON.stringify({
    daemonId: 'synthetic', daemonToken: 'synthetic', apiUrl: 'http://127.0.0.1:1',
    habitatIds: [], agents: [], registeredAt: 'test',
  });
  const credentialsFile = join(home, 'data/credentials.json');
  mkdirSync(join(home, 'data'));
  writeFileSync(credentialsFile, credentials);
  const child = spawn(process.execPath, [
    cli, 'daemon', 'start', '--api-url', `http://127.0.0.1:${address.port}`, '--max-concurrent', local,
  ], { env: { ...process.env, HOME: home, ORCY_DAEMON_DIR: join(home, 'data') } });
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  try {
    await requestDeadline(new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', () => reject(new Error(`foreground exited before readiness: ${stderr}`)));
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (stdout.includes('Daemon running')) resolve();
      });
    }));
    assert.ok(stdout.includes(`Effective polling cap: ${report}\n`), stdout);
    const expectedRequests = [{ method: 'GET', url: '/api/v1/daemon/sessions', token: 'synthetic' }];
    if (!malformedSessions) {
      assert.match(stdout, /orphan-session: acknowledged/);
      expectedRequests.push({ method: 'PATCH', url: '/api/v1/daemon/sessions/orphan-session', token: 'synthetic' });
    }
    assert.deepEqual(requests, expectedRequests);
    assert.equal(readFileSync(credentialsFile, 'utf8'), credentials);
    child.kill('SIGTERM');
    assert.equal(await closed, 0);
    assert.equal(stderr.includes('--max-concurrent did not parse as a number'), warning ?? false, stderr);
    assert.equal(existsSync(pidFile(home)), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}), 10000);

test('start still rejects a missing --max-concurrent value', () => withHome((home) => {
  const result = run(home, ['start', '--max-concurrent']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /option '--max-concurrent <n>' argument missing/);
  assert.equal(existsSync(pidFile(home)), false);
}));

async function waitForExit(pid: number): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { return; }
    await delay(25);
  }
  try { process.kill(pid, 'SIGKILL'); } catch {}
  throw new Error(`process ${pid} did not exit after stop`);
}

test('foreground and detached start honor env settings without flags and preserve heartbeat/apiUrl priority', () => withHome(async (home) => {
  const seenApiUrls: string[] = [];
  let claimCount = 0;
  let resolveClaims!: () => void;
  const claimsReached = new Promise<void>((resolve) => { resolveClaims = resolve; });
  const server = createServer((req, res) => {
    req.resume();
    seenApiUrls.push(`${req.method} ${req.url}`);
    if (req.url === '/api/v1/daemon/sessions' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ sessions: [], maxConcurrent: 20 }));
      return;
    }
    if (req.url === '/api/v1/daemon/tasks/claim-next') {
      claimCount++;
      if (claimCount === 3) resolveClaims();
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ nextCheckInSeconds: 30 }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  mkdirSync(join(home, 'data'));
  writeFileSync(join(home, 'data/credentials.json'), JSON.stringify({
    daemonId: 'env-daemon',
    daemonToken: 'env-token',
    apiUrl: `http://127.0.0.1:${address.port}`,
    habitatIds: ['hab-1'],
    agents: [
      { id: 'a1', name: 'agent-1', type: 'claude-code', apiKey: 'k1' },
      { id: 'a2', name: 'agent-2', type: 'claude-code', apiKey: 'k2' },
      { id: 'a3', name: 'agent-3', type: 'claude-code', apiKey: 'k3' },
      { id: 'a4', name: 'agent-4', type: 'claude-code', apiKey: 'k4' },
    ],
    registeredAt: 'test',
  }));
  const intervalsFile = join(home, 'intervals.log');
  const env = {
    ...process.env,
    HOME: home,
    ORCY_DAEMON_DIR: join(home, 'data'),
    ORCY_API_URL: 'http://127.0.0.1:1',
    ORCY_MAX_CONCURRENT: '3',
    ORCY_POLL_INTERVAL: '7',
    ORCY_SESSION_TIMEOUT: '123',
    ORCY_HEARTBEAT_INTERVAL: '99',
    NODE_OPTIONS: `--import=${preload}`,
    ORCY_TEST_RECORD_INTERVALS: intervalsFile,
  };

  // 1. Foreground without flags: verifies consumer claim count (3 of 4 agents), cap report, and consumer timers
  const fg = spawn(process.execPath, [cli, 'daemon', 'start'], { env });
  const fgClosed = new Promise<number | null>((resolve) => fg.once('close', resolve));
  let fgStdout = '';
  let fgStderr = '';
  fg.stderr.on('data', (chunk) => { fgStderr += chunk; });
  try {
    await requestDeadline(new Promise<void>((resolve, reject) => {
      fg.once('error', reject);
      fg.once('close', () => reject(new Error(`foreground exited early: ${fgStderr}`)));
      fg.stdout.on('data', (chunk) => {
        fgStdout += chunk;
        if (fgStdout.includes('Daemon running')) resolve();
      });
    }));
    await requestDeadline(claimsReached);
    fg.kill('SIGTERM');
    assert.equal(await fgClosed, 0);
    assert.equal(fgStderr, '');
    assert.ok(fgStdout.includes('Effective polling cap: 3 (local: 3, registered: 20)\n'), fgStdout);
    assert.equal(claimCount, 3);
    assert.deepEqual(readFileSync(intervalsFile, 'utf8').trim().split('\n').map(Number), [123000, 7000, 30000]);
    assert.equal(existsSync(pidFile(home)), false);

    // 2. Detached child without flags: inherits env and records matching cap and timers
    writeFileSync(intervalsFile, '');
    claimCount = 0;
    const det = await promisify(execFile)(process.execPath, [cli, 'daemon', 'start', '--detach'], { env, timeout: 10000 });
    assert.match(det.stdout, /Daemon started/);
    const pid = Number(readFileSync(pidFile(home), 'utf8'));
    try {
      const log = readFileSync(join(home, '.orcy/logs/daemon.log'), 'utf8');
      assert.ok(log.includes('Effective polling cap: 3 (local: 3, registered: 20)\n'), log);
      assert.deepEqual(readFileSync(intervalsFile, 'utf8').trim().split('\n').map(Number), [123000, 7000, 30000]);
      assert.ok(seenApiUrls.includes('GET /api/v1/daemon/sessions'));
    } finally {
      assert.match(run(home, ['stop']).stdout, /Sent stop signal to daemon/);
      await waitForExit(pid);
    }
    assert.equal(existsSync(pidFile(home)), false);
  } finally {
    if (fg.exitCode === null && fg.signalCode === null) fg.kill('SIGKILL');
    await fgClosed;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}));

test('detached start applies mixed flag/env/default precedence and lets valid flags override bad env', () => withEmptySnapshot(async (home) => {
  const intervalsFile = join(home, 'intervals.log');
  const baseEnv = {
    ...process.env,
    HOME: home,
    ORCY_DAEMON_DIR: join(home, 'data'),
    NODE_OPTIONS: `--import=${preload}`,
    ORCY_TEST_RECORD_INTERVALS: intervalsFile,
  };

  // Mixed: flag (--max-concurrent 2) + env (ORCY_POLL_INTERVAL=11) + default (timeout=600)
  const mixedRes = await promisify(execFile)(process.execPath, [cli, 'daemon', 'start', '--detach', '--max-concurrent', '2'], {
    env: { ...baseEnv, ORCY_POLL_INTERVAL: '11' },
    timeout: 10000,
  });
  assert.match(mixedRes.stdout, /Daemon started/);
  let pid = Number(readFileSync(pidFile(home), 'utf8'));
  try {
    const log = readFileSync(join(home, '.orcy/logs/daemon.log'), 'utf8');
    assert.ok(log.includes('Effective polling cap: unknown (local: 2, registered: unavailable)\n'), log);
    assert.deepEqual(readFileSync(intervalsFile, 'utf8').trim().split('\n').map(Number), [600000, 11000, 30000]);
  } finally {
    run(home, ['stop']);
    await waitForExit(pid);
  }

  // Override bad lower-precedence env for all three settings
  writeFileSync(intervalsFile, '');
  writeFileSync(join(home, '.orcy/logs/daemon.log'), '');
  const overrideRes = await promisify(execFile)(
    process.execPath,
    [cli, 'daemon', 'start', '--detach', '--max-concurrent', '5', '--poll-interval', '7', '--timeout', '45'],
    {
      env: {
        ...baseEnv,
        ORCY_MAX_CONCURRENT: '9cores',
        ORCY_POLL_INTERVAL: '0',
        ORCY_SESSION_TIMEOUT: 'bad',
      },
      timeout: 10000,
    },
  );
  assert.match(overrideRes.stdout, /Daemon started/);
  pid = Number(readFileSync(pidFile(home), 'utf8'));
  try {
    const log = readFileSync(join(home, '.orcy/logs/daemon.log'), 'utf8');
    assert.doesNotMatch(log, /did not parse as a number/);
    assert.ok(log.includes('Effective polling cap: unknown (local: 5, registered: unavailable)\n'), log);
    assert.deepEqual(readFileSync(intervalsFile, 'utf8').trim().split('\n').map(Number), [45000, 7000, 30000]);
  } finally {
    run(home, ['stop']);
    await waitForExit(pid);
  }
}));

test('invalid effective env or flag settings fail cleanly before startup side effects', () => withHome((home) => {
  for (const [args, env, pattern] of [
    [['start'], { ORCY_MAX_CONCURRENT: '9cores' }, /ORCY_MAX_CONCURRENT/],
    [['start', '--detach'], { ORCY_MAX_CONCURRENT: '1.5' }, /ORCY_MAX_CONCURRENT/],
    [['start'], { ORCY_MAX_CONCURRENT: '-1' }, /ORCY_MAX_CONCURRENT/],
    [['start'], { ORCY_POLL_INTERVAL: '0' }, /ORCY_POLL_INTERVAL/],
    [['start', '--detach'], { ORCY_POLL_INTERVAL: 'bad' }, /ORCY_POLL_INTERVAL/],
    [['start', '--poll-interval', '-3'], { ORCY_POLL_INTERVAL: '10' }, /--poll-interval/],
    [['start'], { ORCY_SESSION_TIMEOUT: 'bad' }, /ORCY_SESSION_TIMEOUT/],
    [['start', '--detach', '--timeout', '0'], { ORCY_SESSION_TIMEOUT: '100' }, /--timeout/],
  ] as const) {
    const result = run(home, [...args], { ...env });
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
    assert.equal(existsSync(pidFile(home)), false);
    assert.equal(existsSync(join(home, '.orcy/run/daemon.start.lock')), false);
    assert.equal(existsSync(join(home, '.orcy/logs/daemon.log')), false);
  }
}));

test('ORCY_MAX_CONCURRENT=0 starts cleanly in no-claim mode', () => withEmptySnapshot(async (home) => {
  const result = await promisify(execFile)(process.execPath, [cli, 'daemon', 'start', '--detach'], {
    env: { ...process.env, HOME: home, ORCY_DAEMON_DIR: join(home, 'data'), ORCY_MAX_CONCURRENT: '0' },
    timeout: 10000,
  });
  assert.match(result.stdout, /Daemon started/);
  let pid = Number(readFileSync(pidFile(home), 'utf8'));
  try {
    const log = readFileSync(join(home, '.orcy/logs/daemon.log'), 'utf8');
    assert.ok(log.includes('Effective polling cap: 0 (local: 0, registered: unavailable)\n'), log);
  } finally {
    run(home, ['stop']);
    await waitForExit(pid);
  }
}));
