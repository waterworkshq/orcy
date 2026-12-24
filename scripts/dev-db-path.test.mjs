import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureWorkspaceBuild } from './ensure-workspace-build.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const Database = createRequire(resolve(REPO_ROOT, 'packages/api/package.json'))('better-sqlite3');
const RESOLVER = join(REPO_ROOT, 'scripts/dev-db-path.mjs');
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

function freePort() {
  return new Promise((done, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

function makeEnv(home, port) {
  const value = {
    ...process.env,
    HOME: home,
    COREPACK_HOME: process.env.COREPACK_HOME ?? join(homedir(), '.cache', 'node', 'corepack'),
  };
  delete value.DB_PATH;
  delete value.PORT;
  delete value.ORCY_HOME;
  if (port) value.PORT = String(port);
  return value;
}

/** Real-file scratch copy: package.json files are regular files; only read-only source/node_modules subdirs are linked. */
function makeTree() {
  const root = mkdtempSync(join(tmpdir(), 'orcy-1093-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'docs'));
  mkdirSync(join(root, 'packages/api'), { recursive: true });
  for (const name of ['package.json', 'pnpm-workspace.yaml']) copyFileSync(join(REPO_ROOT, name), join(root, name));
  for (const name of ['seed.ts', 'dev-db-path.mjs']) {
    if (existsSync(join(REPO_ROOT, 'scripts', name))) copyFileSync(join(REPO_ROOT, 'scripts', name), join(root, 'scripts', name));
  }
  copyFileSync(join(REPO_ROOT, 'packages/api/package.json'), join(root, 'packages/api/package.json'));
  symlinkSync(join(REPO_ROOT, 'node_modules'), join(root, 'node_modules'), 'dir');
  for (const name of ['src', 'node_modules', 'drizzle', 'tsconfig.json']) {
    symlinkSync(join(REPO_ROOT, 'packages/api', name), join(root, 'packages/api', name), 'dir');
  }
  return { root, home, env: (port) => makeEnv(home, port), canonical: join(root, 'packages/api/orcy-dev.db'), legacy: join(root, 'orcy-dev.db') };
}

async function waitHealthy(child, port, output, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.spawnError) throw new Error(`API spawn failed: ${child.spawnError.message}\n${output()}`);
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`API exited before health (code ${child.exitCode}, signal ${child.signalCode})\n${output()}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.status === 200) return;
    } catch {}
    await delay(250);
  }
  throw new Error(`API on port ${port} did not become healthy in ${timeoutMs}ms\n${output()}`);
}

/** FDs of every process in the detached process group that point at a dev database file. */
function groupDbFds(pgid) {
  const targets = [];
  for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(fields[2]) !== pgid) continue;
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        try {
          const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
          if (target.includes('orcy-dev.db')) targets.push({ pid, target });
        } catch {}
      }
    } catch {}
  }
  return targets;
}

async function stopGroup(child) {
  if (!child.pid || child.exitCode !== null) return;
  const exited = new Promise((done) => child.once('exit', done));
  try { process.kill(-child.pid, 'SIGTERM'); } catch {}
  await Promise.race([exited, delay(5000)]);
  if (child.exitCode === null) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    await Promise.race([exited, delay(2000)]);
  }
}

function run(tree, command, args, { cwd = tree.root, timeout = 30000, port } = {}) {
  return spawnSync(command, args, { cwd, env: tree.env(port), encoding: 'utf8', timeout });
}

function makeDb(path, marker) {
  const db = new Database(path);
  db.exec('CREATE TABLE marker (value TEXT)');
  db.prepare('INSERT INTO marker VALUES (?)').run(marker);
  db.close();
}

function rowCounts(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return Object.fromEntries(['habitats', 'missions', 'tasks', 'agents'].map((table) => [
      table,
      db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count,
    ]));
  } finally {
    db.close();
  }
}

test('resolver anchors the canonical development database to the repository root, not cwd', { timeout: 30000 }, async () => {
  assert.equal(existsSync(RESOLVER), true, 'scripts/dev-db-path.mjs must exist');
  const resolver = await import(pathToFileURL(RESOLVER).href);
  assert.equal(resolver.canonicalDevDbPath, join(REPO_ROOT, 'packages/api/orcy-dev.db'));
  const tree = makeTree();
  try {
    assert.equal(existsSync(join(tree.root, 'scripts/dev-db-path.mjs')), true);
    const result = run(tree, process.execPath, [join(tree.root, 'scripts/dev-db-path.mjs')], { cwd: join(tree.root, 'docs') });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), tree.canonical);
    symlinkSync(join(tree.root, 'scripts/dev-db-path.mjs'), join(tree.root, 'scripts/dev-db-path-link.mjs'));
    const viaLink = run(tree, process.execPath, [join(tree.root, 'scripts/dev-db-path-link.mjs')], { cwd: join(tree.root, 'docs') });
    assert.equal(viaLink.status, 0, viaLink.stderr);
    assert.equal(viaLink.stdout.trim(), tree.canonical);
    assert.equal(lstatSync(join(tree.root, 'packages/api/package.json')).isSymbolicLink(), false);
    assert.equal(lstatSync(join(tree.root, 'packages/api/package.json')).isFile(), true);
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }
});

test('root script wiring routes dev, dev:api and db:seed through the canonical resolver', () => {
  const scripts = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).scripts;
  assert.doesNotMatch(JSON.stringify(scripts), /DB_PATH=\.\/orcy-dev\.db/);
  assert.match(scripts['dev:api'], /node scripts\/dev-db-path\.mjs/);
  assert.match(scripts['dev:api'], /test -n "\$DB_PATH"/);
  assert.match(scripts['dev:api'], /export DB_PATH/);
  assert.doesNotMatch(scripts['dev'], /DB_PATH=/);
  assert.match(scripts['dev'], /dev:api/);
  assert.match(scripts['dev'], /dev:ui/);
  assert.doesNotMatch(scripts['db:seed'], /DB_PATH=\.\/orcy-dev\.db/);
  assert.doesNotMatch(scripts['db:reset-password'], /DB_PATH=/);
});

test('migration disposition keeps or moves existing developer data without clobbering', async (t) => {
  assert.equal(existsSync(RESOLVER), true, 'scripts/dev-db-path.mjs must exist');
  const seedResolver = (root) => {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    copyFileSync(RESOLVER, join(root, 'scripts/dev-db-path.mjs'));
  };
  const cases = [
    {
      name: 'canonical missing + legacy present moves legacy data',
      setup(tree) { makeDb(tree.legacy, 'legacy-marker'); },
      run(tree) {
        const result = run(tree, process.execPath, [join(tree.root, 'scripts/dev-db-path.mjs')]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), tree.canonical);
        assert.equal(existsSync(tree.legacy), false);
        assert.equal(existsSync(`${tree.legacy}-wal`), false);
        const db = new Database(tree.canonical, { readonly: true });
        assert.equal(db.prepare('SELECT value FROM marker').get().value, 'legacy-marker');
        db.close();
      },
    },
    {
      name: 'sidecar files move with the legacy database',
      setup(tree) {
        writeFileSync(tree.legacy, 'legacy-main');
        writeFileSync(`${tree.legacy}-wal`, 'legacy-wal');
        writeFileSync(`${tree.legacy}-shm`, 'legacy-shm');
      },
      run(tree) {
        const result = run(tree, process.execPath, [join(tree.root, 'scripts/dev-db-path.mjs')]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(tree.canonical, 'utf8'), 'legacy-main');
        assert.equal(readFileSync(`${tree.canonical}-wal`, 'utf8'), 'legacy-wal');
        assert.equal(readFileSync(`${tree.canonical}-shm`, 'utf8'), 'legacy-shm');
        for (const suffix of ['', '-wal', '-shm']) assert.equal(existsSync(`${tree.legacy}${suffix}`), false);
        assert.equal(existsSync(`${tree.canonical}.migrating`), false);
      },
    },
    {
      name: 'canonical main present resumes stranded legacy sidecars',
      setup(tree) {
        mkdirSync(join(tree.root, 'packages/api'), { recursive: true });
        makeDb(tree.canonical, 'canonical-marker');
        writeFileSync(`${tree.legacy}-wal`, 'stranded-wal');
        writeFileSync(`${tree.legacy}-shm`, 'stranded-shm');
      },
      run(tree) {
        const result = run(tree, process.execPath, [join(tree.root, 'scripts/dev-db-path.mjs')]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(`${tree.canonical}-wal`, 'utf8'), 'stranded-wal');
        assert.equal(readFileSync(`${tree.canonical}-shm`, 'utf8'), 'stranded-shm');
        assert.equal(existsSync(`${tree.legacy}-wal`), false);
        assert.equal(existsSync(`${tree.legacy}-shm`), false);
      },
    },
    {
      name: 'orphan canonical sidecars are quarantined instead of pairing with moved main',
      setup(tree) {
        mkdirSync(join(tree.root, 'packages/api'), { recursive: true });
        makeDb(tree.legacy, 'legacy-marker');
        writeFileSync(`${tree.canonical}-wal`, 'stale-canonical-wal');
        writeFileSync(`${tree.canonical}-shm`, 'stale-canonical-shm');
      },
      run(tree) {
        const result = run(tree, process.execPath, [join(tree.root, 'scripts/dev-db-path.mjs')]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(existsSync(`${tree.canonical}-wal`), false);
        assert.equal(existsSync(`${tree.canonical}-shm`), false);
        assert.equal(readFileSync(`${tree.canonical}-wal.orphaned`, 'utf8'), 'stale-canonical-wal');
        assert.equal(readFileSync(`${tree.canonical}-shm.orphaned`, 'utf8'), 'stale-canonical-shm');
        const db = new Database(tree.canonical, { readonly: true });
        assert.equal(db.prepare('SELECT value FROM marker').get().value, 'legacy-marker');
        db.close();
      },
    },
    {
      name: 'orphan legacy sidecars without legacy main are quarantined, not moved onto a new DB',
      setup(tree) {
        mkdirSync(join(tree.root, 'packages/api'), { recursive: true });
        writeFileSync(`${tree.legacy}-wal`, 'orphan-legacy-wal');
        writeFileSync(`${tree.legacy}-shm`, 'orphan-legacy-shm');
      },
      run(tree) {
        const result = run(tree, process.execPath, [join(tree.root, 'scripts/dev-db-path.mjs')]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(existsSync(tree.canonical), false);
        assert.equal(existsSync(`${tree.canonical}-wal`), false);
        assert.equal(existsSync(`${tree.canonical}-shm`), false);
        assert.equal(readFileSync(`${tree.legacy}-wal.orphaned`, 'utf8'), 'orphan-legacy-wal');
        assert.equal(readFileSync(`${tree.legacy}-shm.orphaned`, 'utf8'), 'orphan-legacy-shm');
      },
    },
    {
      name: 'in-progress migration marker resumes sidecars without quarantining them',
      setup(tree) {
        mkdirSync(join(tree.root, 'packages/api'), { recursive: true });
        makeDb(tree.legacy, 'legacy-marker');
        writeFileSync(`${tree.canonical}.migrating`, 'in-progress');
        writeFileSync(`${tree.canonical}-wal`, 'resumed-wal');
      },
      run(tree) {
        const result = run(tree, process.execPath, [join(tree.root, 'scripts/dev-db-path.mjs')]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(`${tree.canonical}-wal`, 'utf8'), 'resumed-wal');
        assert.equal(existsSync(`${tree.canonical}.migrating`), false);
        assert.equal(existsSync(tree.legacy), false);
      },
    },
    {
      name: 'both present keeps canonical untouched and reports ignored legacy',
      setup(tree) {
        mkdirSync(join(tree.root, 'packages/api'), { recursive: true });
        makeDb(tree.canonical, 'canonical-marker');
        makeDb(tree.legacy, 'legacy-marker');
      },
      run(tree) {
        const result = run(tree, process.execPath, [join(tree.root, 'scripts/dev-db-path.mjs')]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), tree.canonical);
        assert.match(result.stderr, new RegExp(`ignor\\w* legacy development database.*${tree.legacy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
        const canonical = new Database(tree.canonical, { readonly: true });
        assert.equal(canonical.prepare('SELECT value FROM marker').get().value, 'canonical-marker');
        canonical.close();
        const legacy = new Database(tree.legacy, { readonly: true });
        assert.equal(legacy.prepare('SELECT value FROM marker').get().value, 'legacy-marker');
        legacy.close();
      },
    },
    {
      name: 'neither present prints canonical without creating a database',
      setup() {},
      run(tree) {
        const result = run(tree, process.execPath, [join(tree.root, 'scripts/dev-db-path.mjs')]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), tree.canonical);
        assert.equal(existsSync(tree.canonical), false);
        assert.equal(existsSync(tree.legacy), false);
      },
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, () => {
      const root = mkdtempSync(join(tmpdir(), 'orcy-1093-'));
      const home = join(root, 'home');
      mkdirSync(home, { recursive: true });
      const tree = {
        root, env: () => makeEnv(home),
        canonical: join(root, 'packages/api/orcy-dev.db'), legacy: join(root, 'orcy-dev.db'),
      };
      try {
        seedResolver(root);
        mkdirSync(join(root, 'packages/api'), { recursive: true });
        scenario.setup(tree);
        scenario.run(tree);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

test('real dev:api and db:seed share the canonical database, refuse re-seed, and serve seeded records', { skip: process.platform !== 'linux', timeout: 150000 }, async () => {
  const tree = makeTree();
  let child;
  try {
    ensureWorkspaceBuild(REPO_ROOT, 'shared', 'daemon');
    const port = await freePort();
    child = spawn('corepack', ['pnpm', 'dev:api'], {
      cwd: tree.root, env: tree.env(port), detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.once('error', (error) => { child.spawnError = error; });
    await waitHealthy(child, port, () => output);

    const fds = groupDbFds(child.pid);
    assert.ok(fds.some((entry) => entry.target === tree.canonical), `API must hold ${tree.canonical} open; saw ${JSON.stringify(fds)}\n${output}`);
    assert.equal(fds.some((entry) => entry.target.startsWith(tree.legacy)), false, `API must not hold legacy ${tree.legacy} open`);

    const seeded = run(tree, 'corepack', ['pnpm', 'db:seed'], { port });
    assert.equal(seeded.error, undefined, seeded.error?.message);
    assert.equal(seeded.status, 0, seeded.stderr + seeded.stdout);
    assert.match(seeded.stdout, /Seed complete!/);
    assert.ok(seeded.stdout.includes(`Using database: ${tree.canonical}`), seeded.stdout);
    assert.equal(existsSync(tree.canonical), true);
    assert.equal(existsSync(tree.legacy), false);
    assert.equal(existsSync(join(tree.home, '.orcy')), false, 'scratch HOME must stay free of ~/.orcy');
    const counts = rowCounts(tree.canonical);
    assert.deepEqual(counts, { habitats: 1, missions: 1, tasks: 10, agents: 2 });

    const login = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' }),
    });
    assert.equal(login.status, 200);
    const { token } = await login.json();
    const listed = await fetch(`http://127.0.0.1:${port}/api/habitats`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(listed.status, 200);
    const body = await listed.json();
    assert.ok(body.habitats.some((habitat) => habitat.name === 'Sprint 24'), JSON.stringify(body));

    const invocations = [
      ['second root seed', 'corepack', ['pnpm', 'db:seed'], tree.root],
      ['packages/api seed', 'corepack', ['pnpm', 'db:seed'], join(tree.root, 'packages/api')],
      ['root seed from outside cwd', 'corepack', ['pnpm', '--dir', tree.root, 'db:seed'], join(tree.root, 'docs')],
    ];
    for (const [label, command, args, cwd] of invocations) {
      const again = run(tree, command, args, { cwd, port });
      assert.notEqual(again.status, 0, `${label} must fail closed${again.stderr}`);
      assert.match(again.stderr, /already contains seeded agents/i, label);
      assert.ok(again.stderr.includes(tree.canonical), `${label} names ${tree.canonical}: ${again.stderr}`);
      assert.deepEqual(rowCounts(tree.canonical), counts, `${label} leaves counts unchanged`);
      assert.equal(existsSync(tree.legacy), false, `${label} creates no root database`);
    }
    assert.equal(existsSync(join(tree.home, '.orcy')), false, 'scratch HOME must stay free of ~/.orcy');
  } finally {
    if (child) await stopGroup(child);
    rmSync(tree.root, { recursive: true, force: true });
  }
});

test('dev:api fails closed before starting the API when resolver fails or prints nothing', { timeout: 60000 }, async (t) => {
  const cases = [
    ['resolver exits non-zero', "console.error('resolver boom'); process.exit(1);"],
    ['resolver prints empty stdout', 'process.exit(0);'],
  ];
  for (const [name, source] of cases) {
    await t.test(name, () => {
      const tree = makeTree();
      try {
        writeFileSync(join(tree.root, 'scripts/dev-db-path.mjs'), source);
        writeFileSync(join(tree.root, 'packages/api/package.json'), JSON.stringify({
          name: '@orcy/api', version: '1.0.0', private: true,
          scripts: { dev: 'node dev-started.cjs' },
        }));
        writeFileSync(join(tree.root, 'packages/api/dev-started.cjs'), "require('fs').writeFileSync('api-started', 'yes')\n");
        const result = run(tree, 'corepack', ['pnpm', 'dev:api'], { timeout: 15000 });
        assert.equal(result.error, undefined, result.error?.message);
        assert.notEqual(result.status, 0, result.stdout + result.stderr);
        assert.equal(existsSync(join(tree.root, 'packages/api/api-started')), false);
        assert.equal(existsSync(join(tree.home, '.orcy')), false);
      } finally {
        rmSync(tree.root, { recursive: true, force: true });
      }
    });
  }
});

test('packages/api db:seed succeeds against canonical and direct tsx respects caller cwd', { timeout: 60000 }, async () => {
  const tree = makeTree();
  try {
    const fromApi = run(tree, 'corepack', ['pnpm', 'db:seed'], { cwd: join(tree.root, 'packages/api') });
    assert.equal(fromApi.error, undefined, fromApi.error?.message);
    assert.equal(fromApi.status, 0, fromApi.stderr + fromApi.stdout);
    assert.ok(fromApi.stdout.includes(`Using database: ${tree.canonical}`), fromApi.stdout);
    assert.equal(existsSync(tree.canonical), true);
    assert.equal(existsSync(tree.legacy), false);
    assert.equal(existsSync(`${tree.canonical}.seed.lock`), false);
    const counts = rowCounts(tree.canonical);
    const snapshot = () => Object.fromEntries(['', '-wal', '-shm']
      .filter((suffix) => existsSync(`${tree.canonical}${suffix}`))
      .map((suffix) => [suffix, readFileSync(`${tree.canonical}${suffix}`)]));
    const beforeRefusal = snapshot();

    const direct = run(tree, join(tree.root, 'node_modules/.bin/tsx'), ['../scripts/seed.ts'], { cwd: join(tree.root, 'docs') });
    assert.notEqual(direct.status, 0);
    assert.match(direct.stderr, /already contains seeded agents/i);
    assert.ok(direct.stderr.includes(tree.canonical), direct.stderr);
    assert.deepEqual(rowCounts(tree.canonical), counts);
    assert.deepEqual(snapshot(), beforeRefusal, 'refused seed must not open/modify the database');
    assert.equal(existsSync(tree.legacy), false);

    const partial = new Database(tree.canonical);
    partial.exec('DELETE FROM agents');
    partial.close();
    const partialCounts = rowCounts(tree.canonical);
    const interrupted = run(tree, 'corepack', ['pnpm', 'db:seed']);
    assert.notEqual(interrupted.status, 0);
    assert.match(interrupted.stderr, /already contains seeded habitat/i);
    assert.ok(interrupted.stderr.includes(tree.canonical), interrupted.stderr);
    assert.deepEqual(rowCounts(tree.canonical), partialCounts);
    assert.equal(existsSync(`${tree.canonical}.seed.lock`), false);
    assert.equal(existsSync(join(tree.home, '.orcy')), false, 'scratch HOME must stay free of ~/.orcy');
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }
});

test('seed lock refuses a live lock and recovers a stale lock', { timeout: 60000 }, async () => {
  const tree = makeTree();
  try {
    const lock = `${tree.canonical}.seed.lock`;
    mkdirSync(join(tree.root, 'packages/api'), { recursive: true });
    writeFileSync(lock, `${process.pid}\n`);
    const blocked = run(tree, 'corepack', ['pnpm', 'db:seed']);
    assert.notEqual(blocked.status, 0, blocked.stdout + blocked.stderr);
    assert.match(blocked.stderr, /another seed is already running/i);
    assert.equal(existsSync(tree.canonical), false);
    assert.equal(readFileSync(lock, 'utf8').trim(), String(process.pid));

    writeFileSync(lock, '2147483647\n');
    const recovered = run(tree, 'corepack', ['pnpm', 'db:seed']);
    assert.equal(recovered.error, undefined, recovered.error?.message);
    assert.equal(recovered.status, 0, recovered.stderr + recovered.stdout);
    assert.equal(existsSync(tree.canonical), true);
    assert.equal(existsSync(lock), false);
    assert.equal(existsSync(tree.legacy), false);
    assert.equal(existsSync(join(tree.home, '.orcy')), false);
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }
});
