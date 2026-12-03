import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

// ---------------------------------------------------------------------------
// Workspace-local E2E runner: the selected API port must reach API startup,
// health readiness, and the Playwright invocation. Fixture is disposable: the
// copied runner sees only PATH stubs and a mocked http.get, so it can never
// start, probe, or signal a real developer process.
// ---------------------------------------------------------------------------

/**
 * Mock HTTP transport for the runner's readiness polls.
 *
 * - The API is healthy ONLY when the requested port matches the port the stub
 *   API child actually reported, so "some healthy service" cannot satisfy
 *   readiness for a port the runner never started.
 * - In the unrelated-default-port scenario, the selected API port is ALWAYS
 *   unhealthy (independent of the stub child's timing) and port 3000 answers
 *   200 as a healthy-but-unrelated service; the runner must never accept it.
 * - After the first rejected poll the clock jumps past the health timeout so
 *   the negative scenario fails fast instead of waiting 30s.
 */
const HTTP_PRELOAD = `
  const http = require('http');
  const fs = require('fs');
  const { EventEmitter } = require('events');
  const FIXTURE = process.env.FIXTURE;
  const SCENARIO = process.env.SCENARIO;
  const EXPECTED = Number(process.env.EXPECTED_API_PORT);
  http.get = (url, cb) => {
    const req = new EventEmitter();
    req.end = () => {
      let port = 0;
      try { port = Number(new URL(url).port); } catch {}
      fs.appendFileSync(FIXTURE + '/health-requests', url + '\\n');
      let healthy = false;
      if (port === 5173) {
        healthy = true; // UI readiness is not the port discriminator here
      } else if (port === EXPECTED && SCENARIO !== 'unrelated-default-port') {
        // Deterministic in both directions: only the scenario that marks 3000
        // healthy forces the selected port to stay down, regardless of when
        // the stub API child writes its marker.
        try { healthy = Number(fs.readFileSync(FIXTURE + '/api-child-port', 'utf8').trim()) === port; }
        catch { healthy = false; }
      }
      if (!healthy && SCENARIO === 'unrelated-default-port' && port === 3000) healthy = true;
      if (healthy) { cb({ statusCode: 200, resume() {} }); return; }
      if (SCENARIO === 'unrelated-default-port') {
        const realNow = Date.now;
        Date.now = () => realNow() + 31000;
      }
      setTimeout(() => req.emit('error', new Error('unavailable')), 0);
    };
    return req;
  };
`;

const PNPM_STUB = `#!/bin/sh
case "$*" in
  build:api) echo built > "$FIXTURE/build-started"; exit 0 ;;
  "exec tsx scripts/seed.ts") echo witness > "$DB_PATH"; echo "$DB_PATH" > "$FIXTURE/seed-db"; echo seeded > "$FIXTURE/seed-started"; exit 0 ;;
  "exec playwright test") echo "$PORT" > "$FIXTURE/playwright-port"; echo "$DB_PATH" > "$FIXTURE/playwright-db"; pwd > "$FIXTURE/playwright-cwd"; echo "$*" > "$FIXTURE/playwright-args"; echo ran > "$FIXTURE/playwright-started"; exit 0 ;;
  *) echo ui > "$FIXTURE/ui-started"; exit 0 ;;
esac
`;

const NODE_STUB = `#!/bin/sh
case "$*" in
  *install-browser.js*) exit 0 ;;
esac
echo "$DB_PATH" > "$FIXTURE/api-db"
echo "$PORT" > "$FIXTURE/api-child-port"
exit 0
`;

/** Bootstraps a disposable copy of the runner plus PATH stubs and the HTTP mock. */
async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), 'orcy-e2e-api-port-'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await mkdir(join(root, 'packages/ui'), { recursive: true });
  await copyFile(resolve('run-e2e.js'), join(root, 'run-e2e.js'));
  await writeFile(join(bin, 'pnpm'), PNPM_STUB, { mode: 0o755 });
  await writeFile(join(bin, 'node'), NODE_STUB, { mode: 0o755 });
  await writeFile(join(root, 'http.cjs'), HTTP_PRELOAD);
  return { root, bin };
}

function fixtureEnv({ root, bin }, scenario, extraEnv = {}) {
  const base = { ...process.env };
  delete base.PORT; // the scenario owns the port selection
  return {
    ...base,
    FIXTURE: root,
    SCENARIO: scenario.name,
    EXPECTED_API_PORT: String(scenario.expected),
    PATH: `${bin}:${process.env.PATH}`,
    NODE_OPTIONS: `--require=${join(root, 'http.cjs')}`,
    ...extraEnv,
  };
}

async function readTrimmed(path) {
  return (await readFile(path, 'utf8')).trim();
}

function runRunner(root, env, args) {
  const runner = spawn(process.execPath, [join(root, 'run-e2e.js'), ...args], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  runner.stdout.on('data', (chunk) => { output += chunk.toString(); });
  runner.stderr.on('data', (chunk) => { output += chunk.toString(); });
  const exit = new Promise((done, reject) => {
    runner.once('error', reject);
    runner.once('exit', (code, signal) => done({ code, signal }));
  });
  return { runner, exit, output: () => output };
}

const HEALTHY_SCENARIOS = [
  { name: 'explicit-nondefault', args: ['--api-port', '4123'], env: {}, expected: 4123 },
  { name: 'port-env', args: [], env: { PORT: '4124' }, expected: 4124 },
  { name: 'default-port', args: [], env: {}, expected: 3000 },
  { name: 'argv-wins-over-env', args: ['--api-port', '4126'], env: { PORT: '4127' }, expected: 4126 },
  { name: 'equals-spelling', args: ['--api-port=4128'], env: { PORT: '4129' }, expected: 4128 },
];

for (const scenario of HEALTHY_SCENARIOS) {
  test(`selected API port reaches startup, readiness, and Playwright: ${scenario.name}`, { skip: process.platform !== 'linux', timeout: 20000 }, async () => {
    const fixture = await makeFixture();
    const env = fixtureEnv(fixture, scenario, scenario.env);
    const { runner, exit, output } = runRunner(fixture.root, env, scenario.args);
    try {
      const result = await exit;
      assert.equal(result.code, 0, output());
      assert.equal(await readTrimmed(join(fixture.root, 'api-child-port')), String(scenario.expected));
      assert.equal(await readTrimmed(join(fixture.root, 'playwright-port')), String(scenario.expected));
      const db = await readTrimmed(join(fixture.root, 'api-db'));
      assert.equal(basename(db), 'kanban.db');
      assert.match(basename(dirname(db)), /^run-.+$/);
      assert.equal(dirname(dirname(db)), join(fixture.root, '.e2e-db'));
      await assert.rejects(readFile(db), { code: 'ENOENT' });
      for (const marker of ['api-db', 'seed-db', 'playwright-db']) assert.equal(await readTrimmed(join(fixture.root, marker)), db);
      assert.equal(await readTrimmed(join(fixture.root, 'playwright-cwd')), join(fixture.root, 'packages/ui'));
      assert.equal(await readTrimmed(join(fixture.root, 'playwright-args')), 'exec playwright test');
      // Every readiness poll targeted the selected API port — never another.
      const requests = (await readFile(join(fixture.root, 'health-requests'), 'utf8'))
        .trim().split('\n').filter((url) => url.endsWith('/health'));
      assert.ok(requests.length >= 1, 'expected at least one API health poll');
      for (const url of requests) {
        assert.equal(Number(new URL(url).port), scenario.expected, `unexpected readiness target: ${url}`);
      }
      // Pipeline progressed past readiness on the correct endpoint.
      assert.equal(await readFile(join(fixture.root, 'seed-started'), 'utf8'), 'seeded\n');
      assert.equal(await readFile(join(fixture.root, 'playwright-started'), 'utf8'), 'ran\n');
      assert.match(output(), new RegExp(`Waiting for API health check at http://127\\.0\\.0\\.1:${scenario.expected}/health`));
    } finally {
      if (runner.exitCode === null) runner.kill('SIGKILL');
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
}

test('repeated runs use and remove distinct databases without touching an existing database', { skip: process.platform !== 'linux', timeout: 20000 }, async () => {
  const fixture = await makeFixture();
  const scenario = { name: 'repeated', expected: 4123 };
  const env = fixtureEnv(fixture, scenario);
  const legacyDir = join(fixture.root, '.e2e-db');
  await mkdir(legacyDir);
  const legacy = join(legacyDir, 'kanban.db');
  await writeFile(legacy, 'preserve');
  try {
    const paths = [];
    for (let i = 0; i < 2; i++) {
      const { exit, output } = runRunner(fixture.root, env, ['--api-port', '4123']);
      assert.equal((await exit).code, 0, output());
      paths.push(await readTrimmed(join(fixture.root, 'seed-db')));
      await assert.rejects(readFile(paths[i]), { code: 'ENOENT' });
      await assert.rejects(readFile(dirname(paths[i])), { code: 'ENOENT' });
      assert.equal(await readFile(legacy, 'utf8'), 'preserve');
    }
    assert.notEqual(paths[0], paths[1]);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('a healthy unrelated default-port service cannot satisfy non-default readiness', { skip: process.platform !== 'linux', timeout: 20000 }, async () => {
  const scenario = { name: 'unrelated-default-port', expected: 4125 };
  const fixture = await makeFixture();
  const env = fixtureEnv(fixture, scenario);
  const { runner, exit, output } = runRunner(fixture.root, env, ['--api-port', '4125']);
  try {
    const result = await exit;
    assert.equal(result.code, 1, output());
    assert.match(output(), /Timed out after 30000ms waiting for http:\/\/127\.0\.0\.1:4125\/health/);
    // The API child was asked for the requested port; readiness then failed
    // rather than borrowing the healthy service on 3000.
    assert.equal(await readTrimmed(join(fixture.root, 'api-child-port')), '4125');
    const requests = (await readFile(join(fixture.root, 'health-requests'), 'utf8'))
      .trim().split('\n').filter((url) => url.endsWith('/health'));
    assert.ok(requests.length >= 1);
    for (const url of requests) {
      assert.equal(Number(new URL(url).port), 4125, `unexpected readiness target: ${url}`);
    }
    assert.ok(!requests.some((url) => url.includes(':3000/')), 'readiness must never poll an unrelated default port');
    // Pipeline must stop at readiness.
    for (const marker of ['seed-started', 'playwright-started', 'ui-started']) {
      await assert.rejects(readFile(join(fixture.root, marker)), { code: 'ENOENT' });
    }
  } finally {
    if (runner.exitCode === null) runner.kill('SIGKILL');
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('invalid --api-port values fail before any build or server start', { skip: process.platform !== 'linux', timeout: 20000 }, async () => {
  for (const [args, message, extraEnv] of [
    [['--api-port', 'abc'], /Invalid --api-port value: "abc"/],
    [['--api-port', '0'], /Invalid --api-port value: "0"/],
    [['--api-port', '65536'], /Invalid --api-port value: "65536"/],
    [['--api-port'], /Invalid --api-port value: \(missing\)/],
    // The UI dev server owns 5173; selecting it for the API collides and would
    // let the UI readiness poll be answered by the API.
    [['--api-port', '5173'], /Invalid API port 5173: it is reserved for the UI dev server/],
    [[], /Invalid API port 5173: it is reserved for the UI dev server/, { PORT: '5173' }],
    // The `=` spelling must be parsed, not silently ignored.
    [['--api-port=abc'], /Invalid --api-port value: "abc"/],
    [['--api-port='], /Invalid --api-port value: ""/],
  ]) {
    const fixture = await makeFixture();
    const scenario = { name: 'invalid-port', expected: 3000 };
    const { runner, exit, output } = runRunner(fixture.root, fixtureEnv(fixture, scenario, extraEnv), args);
    try {
      const result = await exit;
      assert.equal(result.code, 1, output());
      assert.match(output(), message);
      await assert.rejects(readFile(join(fixture.root, 'build-started')), { code: 'ENOENT' });
    } finally {
      if (runner.exitCode === null) runner.kill('SIGKILL');
      await rm(fixture.root, { recursive: true, force: true });
    }
  }
});

test('help documents the port option and its single precedence chain', () => {
  const result = spawnSync(process.execPath, [resolve('run-e2e.js'), '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--api-port <port>/);
  assert.match(result.stdout, /default: 3000, or PORT when exported/);
  assert.match(result.stdout, /must differ from the UI dev server port, 5173/);
  assert.match(result.stdout, /Playwright webServer configuration and the Vite/);
  assert.doesNotMatch(result.stdout, /Building API/);
});
