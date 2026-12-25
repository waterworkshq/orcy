import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function reapFixtureProcesses(root) {
  for (let pass = 0; pass < 20; pass++) {
    const entries = (await readdir('/proc')).filter((entry) => /^\d+$/.test(entry));
    let killed = 0;
    for (let i = 0; i < entries.length; i += 64) {
      const batchKilled = await Promise.all(entries.slice(i, i + 64).map(async (entry) => {
        const pid = Number(entry);
        if (!Number.isInteger(pid) || pid <= 1) return 0;
        try {
          const environ = await readFile(`/proc/${pid}/environ`, 'utf8');
          if (!environ.split('\0').includes(`FIXTURE=${root}`)) return 0;
          process.kill(pid, 'SIGKILL');
          return 1;
        } catch {
          return 0;
        }
      }));
      killed += batchKilled.reduce((total, count) => total + count, 0);
    }
    if (!killed) return;
    await delay(25);
  }
}

// The copied runner only sees disposable commands and mocked HTTP; even its old
// pkill implementation can invoke only the inert stub in this fixture.
for (const scenario of ['build-failure', 'launch-failure', 'seed-failure', 'success', 'test-failure', 'cleanup-failure-test', 'cleanup-failure-success', 'cleanup-failure-interrupt', 'interrupt', 'ui-failure', 'cleanup-interrupt', 'api-ready-interrupt', 'ui-ready-interrupt', 'build-interrupt', 'build-parent-success', 'build-parent-failure', 'graceful-drain', 'grace-overflow', 'ipc-disconnect', 'ipc-send-failure', 'observer-hang', 'observer-error', 'interrupt-twice']) {
  test(`runner owns only its servers: ${scenario}`, { skip: process.platform !== 'linux', timeout: 15000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'orcy-e2e-ownership-'));
    const bin = join(root, 'bin');
    await mkdir(bin);
    await mkdir(join(root, 'packages/ui'), { recursive: true });
    await mkdir(join(root, 'home'));
    await mkdir(join(root, 'tmp'));
    await copyFile(resolve('run-e2e.js'), join(root, 'run-e2e.js'));
    const executable = async (name, body) => writeFile(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    if (scenario === 'observer-error') await executable('ps', 'echo probe >> "$FIXTURE/observer-errors"; exit 1');
    if (scenario === 'observer-hang') await executable('ps', 'echo $$ >> "$FIXTURE/observer-pids"; exec "$REAL_NODE" -e "setTimeout(() => {}, 2200)"');
    await executable('pkill', 'echo invoked >> "$FIXTURE/pkill"');
    await executable('pnpm', `case "$*" in
      build:api) case "$SCENARIO" in build-parent-*) touch "$FIXTURE/build-started"; while [ ! -f "$FIXTURE/release-build" ]; do sleep 0.05; done; [ "$SCENARIO" = build-parent-success ]; exit $? ;; esac; if [ "$SCENARIO" = build-interrupt ]; then touch "$FIXTURE/build-started"; exec sleep 10; fi; [ "$SCENARIO" != build-failure ] ;;
      "exec tsx scripts/seed.ts") touch "$FIXTURE/seed-started"; [ "$SCENARIO" != seed-failure ] && [ "$SCENARIO" != launch-failure ] && [ "$SCENARIO" != ipc-disconnect ] && [ "$SCENARIO" != ipc-send-failure ] ;;
      "exec playwright test") touch "$FIXTURE/playwright-started"; if [ "$SCENARIO" = test-failure ] || [ "$SCENARIO" = cleanup-failure-test ]; then exit 7; fi ;;
      *) if [ "$SCENARIO" = ui-failure ]; then touch "$FIXTURE/ui-failed"; exit 127; fi; exec "$REAL_NODE" "$FIXTURE/launcher.cjs" ui ;;
    esac`);
    await executable('node', `case "$*" in *install-browser.js*) touch "$FIXTURE/browser-started"; exit 0 ;; *) [ "$SCENARIO" != launch-failure ] || exit 127; exec "$REAL_NODE" "$FIXTURE/launcher.cjs" api ;; esac`);
    await writeFile(join(root, 'launcher.cjs'), `
      const { spawn } = require('child_process');
      const fs = require('fs');
      const leaf = \`process.on('SIGTERM', () => { require('fs').writeFileSync(process.env.FIXTURE + '/' + process.argv[1] + '-term', String(Date.now())); if (['graceful-drain','grace-overflow','ipc-disconnect','ipc-send-failure'].includes(process.env.SCENARIO)) setTimeout(() => { require('fs').writeFileSync(process.env.FIXTURE + '/' + process.argv[1] + '-drained', 'yes'); process.exit(0); }, 850); }); require('fs').writeFileSync(process.env.FIXTURE + '/' + process.argv[1] + '-ready', 'yes'); setInterval(() => {}, 1000)\`;
      const child = spawn(process.execPath, ['-e', leaf, process.argv[2]], { stdio: 'ignore' });
      fs.writeFileSync(process.env.FIXTURE + '/' + process.argv[2], String(child.pid));
      process.on('exit', () => fs.writeFileSync(process.env.FIXTURE + '/' + process.argv[2] + '-exited', 'yes'));
      child.unref();
    `);
    await writeFile(join(root, 'http.cjs'), `
      const http = require('http'); const fs = require('fs'); const { EventEmitter } = require('events');
      if (process.argv[1]?.endsWith('run-e2e.js') && process.env.SCENARIO.startsWith('cleanup-failure-')) fs.rmSync = () => { throw new Error('synthetic removal failure'); };
      const cp = require('child_process'); const originalSpawn = cp.spawn; const supervisors = [];
      if (process.argv[1]?.endsWith('run-e2e.js')) cp.spawn = (...args) => { const c = originalSpawn(...args); if (args[2]?.stdio?.includes('ipc')) { supervisors.push(c); if (process.env.SCENARIO === 'ipc-send-failure' && supervisors.length === 1) { const send = c.send.bind(c); c.send = (message, callback) => { c.disconnect(); return send(message, (err) => { fs.writeFileSync(process.env.FIXTURE + '/send-error', err?.code || 'none'); callback(err); }); }; } } return c; };
      http.get = (url, cb) => { const req = new EventEmitter(); req.end = () => {
        setTimeout(function respond() { const ui = url.includes('5173');
        if ((ui ? 'ui-ready-interrupt' : 'api-ready-interrupt') === process.env.SCENARIO) { fs.writeFileSync(process.env.FIXTURE + '/health-held', 'yes'); if (!fs.existsSync(process.env.FIXTURE + '/release-health')) return setTimeout(respond, 10); }
        if (ui && process.env.SCENARIO === 'ui-failure') { if (!fs.existsSync(process.env.FIXTURE + '/ui-failed')) return setTimeout(respond, 20); const now = Date.now; Date.now = () => now() + 31000; return req.emit('error', new Error('unavailable')); }
        if (ui && ['interrupt', 'interrupt-twice'].includes(process.env.SCENARIO)) return req.emit('error', new Error('wait'));
        if (!fs.existsSync(process.env.FIXTURE + '/' + (ui ? 'ui' : 'api') + '-ready') && process.env.SCENARIO !== 'launch-failure') return setTimeout(respond, 20);
        if (!ui && process.env.SCENARIO === 'ipc-disconnect' && supervisors[0]?.connected) { supervisors[0].disconnect(); fs.writeFileSync(process.env.FIXTURE + '/disconnected', 'yes'); }
        cb({statusCode: 200, resume() {}}); }, 100);
      }; return req; };
    `);
    const inherited = { ...process.env };
    for (const key of Object.keys(inherited)) {
      if (key.startsWith('ORCY_') || key.startsWith('DB_')) delete inherited[key];
    }
    const env = { ...inherited, HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), FIXTURE: root, SCENARIO: scenario, REAL_NODE: process.execPath,
      PATH: `${bin}:${process.env.PATH}`, ORCY_E2E_SHUTDOWN_GRACE_MS: scenario === 'observer-hang' ? '350' : scenario === 'grace-overflow' ? '2147483648' : ['graceful-drain', 'ipc-disconnect', 'ipc-send-failure'].includes(scenario) ? '3000' : '1200', NODE_OPTIONS: `--require=${join(root, 'http.cjs')}` };
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'vite'], { stdio: 'ignore' });
    const runner = spawn(process.execPath, [join(root, 'run-e2e.js')], { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    runner.stdout.on('data', (chunk) => { output += chunk.toString(); if (scenario === 'interrupt-twice' && output.includes('Received SIGINT') && !output.includes('second-signal-sent')) { output += 'second-signal-sent'; runner.kill('SIGINT'); } });
    if (scenario.endsWith('ready-interrupt')) runner.stdout.on('data', (chunk) => { if (chunk.toString().includes('Received SIGINT')) void writeFile(join(root, 'release-health'), 'yes'); });
    if (scenario === 'cleanup-interrupt' || scenario === 'cleanup-failure-interrupt') runner.stdout.on('data', (chunk) => { if (chunk.toString().includes('Cleaning up...')) runner.kill('SIGINT'); });
    const exit = new Promise((done, reject) => { runner.once('error', reject); runner.once('exit', (code, signal) => done({ code, signal })); });
    try {
      if (scenario.endsWith('ready-interrupt') || scenario === 'build-interrupt' || scenario.startsWith('build-parent-')) {
        const markers = scenario.endsWith('ready-interrupt')
          ? ['health-held', scenario === 'ui-ready-interrupt' ? 'ui-ready' : 'api-ready']
          : [scenario.startsWith('build-') ? 'build-started' : 'health-held'];
        const pending = new Set(markers);
        for (let i = 0; i < 100 && pending.size; i++) {
          for (const marker of pending) {
            try { await readFile(join(root, marker)); pending.delete(marker); } catch {}
          }
          if (pending.size) await delay(50);
        }
        assert.deepEqual([...pending], [], `missing ${[...pending].join(', ')}`);
        if (scenario === 'build-interrupt') process.kill(-runner.pid, 'SIGINT'); else runner.kill('SIGINT');
        if (scenario.startsWith('build-parent-')) await writeFile(join(root, 'release-build'), 'yes');
      }
      if (scenario === 'interrupt' || scenario === 'interrupt-twice') {
        for (let i = 0; i < 100; i++) {
          try { await readFile(join(root, 'ui-ready')); await readFile(join(root, 'ui-exited')); break; } catch { await delay(50); }
        }
        runner.kill('SIGINT');
      }
      let exitTimer;
      const result = await Promise.race([
        exit,
        new Promise((_, reject) => { exitTimer = setTimeout(() => reject(new Error(`runner did not exit: ${scenario}`)), 12000); }),
      ]).finally(() => clearTimeout(exitTimer));
      assert.equal(result.code, { 'build-failure': 1, 'launch-failure': 1, 'seed-failure': 1, success: 0, 'test-failure': 7, 'cleanup-failure-test': 7, 'cleanup-failure-success': 1, 'cleanup-failure-interrupt': 130, interrupt: 130, 'ui-failure': 1, 'cleanup-interrupt': 130, 'api-ready-interrupt': 130, 'ui-ready-interrupt': 130, 'build-interrupt': 130, 'build-parent-success': 130, 'build-parent-failure': 130, 'graceful-drain': 0, 'grace-overflow': 0, 'ipc-disconnect': 1, 'ipc-send-failure': 1, 'observer-hang': 0, 'observer-error': 0, 'interrupt-twice': 130 }[scenario]);
      if (scenario === 'interrupt-twice') assert.match(output, /Cleanup already in progress/);
      if (scenario === 'observer-error') {
        const count = (await readFile(join(root, 'observer-errors'), 'utf8')).trim().split(/\n/).length;
        assert.ok(count >= 2 && count <= 10, `unexpected probe count: ${count}`);
      }
      if (scenario === 'observer-hang') {
        const pids = (await readFile(join(root, 'observer-pids'), 'utf8')).trim().split(/\s+/).map(Number);
        assert.equal(pids.length, 2);
        for (const pid of pids) {
          let alive = true;
          for (let i = 0; i < 10; i++) {
            try { const stat = await readFile(`/proc/${pid}/stat`, 'utf8'); alive = stat.split(') ')[1][0] !== 'Z'; }
            catch (err) { if (err.code === 'ENOENT') alive = false; else throw err; }
            if (!alive) break;
            await delay(50);
          }
          assert.equal(alive, false, `observer ${pid} survived runner cleanup`);
        }
      }
      if (scenario === 'ipc-disconnect') assert.equal(await readFile(join(root, 'disconnected'), 'utf8'), 'yes');
      if (scenario === 'ipc-send-failure') assert.equal(await readFile(join(root, 'send-error'), 'utf8'), 'ERR_IPC_CHANNEL_CLOSED');
      if (scenario.startsWith('cleanup-failure-')) {
        assert.match(output, /Cleanup failed: synthetic removal failure/);
        assert.equal((await readdir(join(root, '.e2e-db'))).length, 1);
      } else {
        assert.deepEqual(await readdir(join(root, '.e2e-db')), [], 'owned database directory must be removed');
      }
      assert.equal(unrelated.exitCode, null);
      process.kill(unrelated.pid, 0);
      await assert.rejects(readFile(join(root, 'pkill')), { code: 'ENOENT' });
      if (scenario.startsWith('build-parent-')) await assert.rejects(readFile(join(root, 'browser-started')), { code: 'ENOENT' });
      if (scenario === 'api-ready-interrupt') await assert.rejects(readFile(join(root, 'seed-started')), { code: 'ENOENT' });
      if (scenario.endsWith('ready-interrupt')) await assert.rejects(readFile(join(root, 'playwright-started')), { code: 'ENOENT' });
      if (scenario === 'api-ready-interrupt') await assert.rejects(readFile(join(root, 'ui')), { code: 'ENOENT' });
      for (const name of ['build-failure', 'launch-failure', 'build-interrupt', 'build-parent-success', 'build-parent-failure'].includes(scenario) ? [] : ['seed-failure', 'ui-failure', 'api-ready-interrupt', 'ipc-disconnect', 'ipc-send-failure'].includes(scenario) ? ['api'] : ['api', 'ui']) {
        assert.equal(await readFile(join(root, `${name}-exited`), 'utf8'), 'yes');
        const termTime = Number(await readFile(join(root, `${name}-term`), 'utf8'));
        assert.ok(termTime > 0);
        if (['graceful-drain', 'grace-overflow', 'ipc-disconnect', 'ipc-send-failure'].includes(scenario)) {
          assert.equal(await readFile(join(root, `${name}-drained`), 'utf8'), 'yes');
          assert.ok(Date.now() - termTime < 2300, 'completed drain should not wait for the full grace period');
        } else {
          assert.ok(Date.now() - termTime >= (scenario === 'observer-hang' ? 250 : 1000), 'TERM-resistant descendant should reach the escalation bound');
        }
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
      try { await reapFixtureProcesses(root); } catch {}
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
