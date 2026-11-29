import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// The copied runner only sees disposable commands and mocked HTTP; even its old
// pkill implementation can invoke only the inert stub in this fixture.
for (const scenario of ['build-failure', 'launch-failure', 'seed-failure', 'success', 'test-failure', 'interrupt', 'ui-failure', 'cleanup-interrupt']) {
  test(`runner owns only its servers: ${scenario}`, { skip: process.platform !== 'linux', timeout: 15000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'orcy-e2e-ownership-'));
    const bin = join(root, 'bin');
    await mkdir(bin);
    await mkdir(join(root, 'packages/ui'), { recursive: true });
    await copyFile(resolve('run-e2e.js'), join(root, 'run-e2e.js'));
    const executable = async (name, body) => writeFile(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    await executable('pkill', 'echo invoked >> "$FIXTURE/pkill"');
    await executable('pnpm', `case "$*" in
      build:api) [ "$SCENARIO" != build-failure ] ;;
      db:seed) [ "$SCENARIO" != seed-failure ] && [ "$SCENARIO" != launch-failure ] ;;
      *) if [ "$SCENARIO" = ui-failure ]; then touch "$FIXTURE/ui-failed"; exit 127; fi; exec "$REAL_NODE" "$FIXTURE/launcher.cjs" ui ;;
    esac`);
    await executable('node', `case "$*" in *install-browser.js*) exit 0 ;; *) [ "$SCENARIO" != launch-failure ] || exit 127; exec "$REAL_NODE" "$FIXTURE/launcher.cjs" api ;; esac`);
    await executable('npx', '[ "$SCENARIO" != test-failure ]');
    await writeFile(join(root, 'launcher.cjs'), `
      const { spawn } = require('child_process');
      const fs = require('fs');
      const leaf = \`process.on('SIGTERM', () => require('fs').writeFileSync(process.env.FIXTURE + '/' + process.argv[1] + '-term', 'yes')); require('fs').writeFileSync(process.env.FIXTURE + '/' + process.argv[1] + '-ready', 'yes'); setInterval(() => {}, 1000); setTimeout(() => process.exit(), 10000)\`;
      const child = spawn(process.execPath, ['-e', leaf, process.argv[2]], { stdio: 'ignore' });
      fs.writeFileSync(process.env.FIXTURE + '/' + process.argv[2], String(child.pid));
      process.on('exit', () => fs.writeFileSync(process.env.FIXTURE + '/' + process.argv[2] + '-exited', 'yes'));
      child.unref();
    `);
    await writeFile(join(root, 'http.cjs'), `
      const http = require('http'); const fs = require('fs'); const { EventEmitter } = require('events');
      http.get = (url, cb) => { const req = new EventEmitter(); req.end = () => {
        setTimeout(function respond() { const ui = url.includes('5173');
        if (ui && process.env.SCENARIO === 'ui-failure') { if (!fs.existsSync(process.env.FIXTURE + '/ui-failed')) return setTimeout(respond, 20); const now = Date.now; Date.now = () => now() + 31000; return req.emit('error', new Error('unavailable')); }
        if (ui && process.env.SCENARIO === 'interrupt') return req.emit('error', new Error('wait'));
        if (!fs.existsSync(process.env.FIXTURE + '/' + (ui ? 'ui' : 'api') + '-ready') && process.env.SCENARIO !== 'launch-failure') return setTimeout(respond, 20);
        cb({statusCode: 200, resume() {}}); }, 100);
      }; return req; };
    `);
    const env = { ...process.env, FIXTURE: root, SCENARIO: scenario, REAL_NODE: process.execPath,
      PATH: `${bin}:${process.env.PATH}`, NODE_OPTIONS: `--require=${join(root, 'http.cjs')}` };
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'vite'], { stdio: 'ignore' });
    const runner = spawn(process.execPath, [join(root, 'run-e2e.js')], { cwd: root, env, stdio: ['ignore', 'pipe', 'ignore'] });
    if (scenario === 'cleanup-interrupt') runner.stdout.on('data', (chunk) => { if (chunk.toString().includes('Cleaning up...')) runner.kill('SIGINT'); });
    const exit = new Promise((done, reject) => { runner.once('error', reject); runner.once('exit', (code, signal) => done({ code, signal })); });
    try {
      if (scenario === 'interrupt') {
        for (let i = 0; i < 100; i++) {
          try { await readFile(join(root, 'ui-ready')); await readFile(join(root, 'ui-exited')); break; } catch { await delay(50); }
        }
        runner.kill('SIGINT');
      }
      const result = await exit;
      assert.equal(result.code, { 'build-failure': 1, 'launch-failure': 1, 'seed-failure': 1, success: 0, 'test-failure': 1, interrupt: 130, 'ui-failure': 1, 'cleanup-interrupt': 130 }[scenario]);
      assert.equal(unrelated.exitCode, null);
      process.kill(unrelated.pid, 0);
      await assert.rejects(readFile(join(root, 'pkill')), { code: 'ENOENT' });
      for (const name of ['build-failure', 'launch-failure'].includes(scenario) ? [] : ['seed-failure', 'ui-failure'].includes(scenario) ? ['api'] : ['api', 'ui']) {
        assert.equal(await readFile(join(root, `${name}-exited`), 'utf8'), 'yes');
        assert.equal(await readFile(join(root, `${name}-term`), 'utf8'), 'yes');
        const pid = Number(await readFile(join(root, name), 'utf8'));
        // Linux can retain an already-dead orphan as a zombie until PID 1 reaps it.
        let alive = true;
        for (let i = 0; i < 40; i++) {
          try { const stat = await readFile(`/proc/${pid}/stat`, 'utf8'); alive = stat.split(') ')[1][0] !== 'Z'; }
          catch (err) { if (err.code === 'ENOENT') alive = false; else throw err; }
          if (!alive) break;
          await delay(50);
        }
        assert.equal(alive, false, `${name} descendant ${pid} survived`);
      }
    } finally {
      runner.kill('SIGKILL');
      unrelated.kill('SIGKILL');
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('Windows refusal happens before setup and still permits help', () => {
  for (const [args, expected] of [[[], 1], [['--help'], 0]]) {
    const script = `Object.defineProperty(process, 'platform', { value: 'win32' }); process.argv = ['node', 'run-e2e.js', ...${JSON.stringify(args)}]; require(${JSON.stringify(resolve('run-e2e.js'))});`;
    const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.equal(result.status, expected);
    assert.match(result.stdout, args.length ? /Usage:/ : /requires POSIX process groups/);
    assert.doesNotMatch(result.stdout, /Building API/);
  }
});
