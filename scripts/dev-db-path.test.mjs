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

async function waitHealthy(port, timeoutMs, getOutput, child) {
  const tail = () => getOutput().slice(-4000);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.spawnError) throw new Error(`API spawn failed: ${child.spawnError.message}\n${tail()}`);
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`API exited before health (code ${child.exitCode}, signal ${child.signalCode})\n${tail()}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.status === 200) return;
    } catch {}
    await delay(250);
  }
  throw new Error(`API on port ${port} did not become healthy in ${timeoutMs}ms\n${tail()}`);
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

function assertNoMigrationArtifacts(root) {
  for (const dir of [root, join(root, 'packages/api')]) {
    assert.deepEqual(readdirSync(dir).filter((name) => /\.(?:migrating|orphaned|vacuuming)/.test(name)), [], dir);
  }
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

test('path-only resolver import stays free of native addon resolution', () => {
  const root = mkdtempSync(join(tmpdir(), 'orcy-1093-lazy-'));
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    copyFileSync(RESOLVER, join(root, 'scripts/dev-db-path.mjs'));
    // Shadow better-sqlite3 with a throwing package: a path-only import must not touch it
    // (an ancestor /tmp/node_modules may exist in some environments, so local shadow wins resolution).
    const shadow = join(root, 'packages/api/node_modules/better-sqlite3');
    mkdirSync(shadow, { recursive: true });
    writeFileSync(join(shadow, 'package.json'), JSON.stringify({ name: 'better-sqlite3', version: '0.0.0', main: 'index.js' }));
    writeFileSync(join(shadow, 'index.js'), "throw new Error('path-only import must not load better-sqlite3');\n");
    const moduleUrl = pathToFileURL(join(root, 'scripts/dev-db-path.mjs')).href;
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', 'const m = await import(process.argv[1]); process.stdout.write(m.canonicalDevDbPath)', moduleUrl],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, join(root, 'packages', 'api', 'orcy-dev.db'));
  } finally {
    rmSync(root, { recursive: true, force: true });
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
    mkdirSync(join(root, 'packages/api'), { recursive: true });
    copyFileSync(RESOLVER, join(root, 'scripts/dev-db-path.mjs'));
    copyFileSync(join(REPO_ROOT, 'packages/api/package.json'), join(root, 'packages/api/package.json'));
    symlinkSync(join(REPO_ROOT, 'packages/api/node_modules'), join(root, 'packages/api/node_modules'), 'dir');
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
        assertNoMigrationArtifacts(tree.root);
      },
    },
    {
      name: 'WAL data is folded into canonical and orphan canonical sidecars are removed',
      setup(tree) {
        const writer = new Database(tree.legacy);
        writer.pragma('journal_mode = WAL');
        writer.pragma('wal_autocheckpoint = 0');
        writer.exec('CREATE TABLE marker (value TEXT)');
        writer.prepare('INSERT INTO marker VALUES (?)').run('from-wal-marker');
        tree.writer = writer;
        writeFileSync(`${tree.canonical}-wal`, 'orphan-wal-bytes');
        writeFileSync(`${tree.canonical}-shm`, 'orphan-shm-bytes');
      },
      run(tree) {
        try {
          const result = run(tree, process.execPath, [join(tree.root, 'scripts/dev-db-path.mjs')]);
          assert.equal(result.status, 0, result.stderr);
          assert.equal(result.stdout.trim(), tree.canonical);
          const db = new Database(tree.canonical, { readonly: true });
          assert.equal(db.prepare('SELECT value FROM marker').get().value, 'from-wal-marker');
          assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
          db.close();
          assert.equal(existsSync(`${tree.canonical}-wal`), false);
          assert.equal(existsSync(`${tree.canonical}-shm`), false);
          for (const suffix of ['', '-wal', '-shm']) assert.equal(existsSync(`${tree.legacy}${suffix}`), false);
          assertNoMigrationArtifacts(tree.root);
        } finally {
          tree.writer?.close();
        }
      },
    },
    {
      name: 'stale crashed VACUUM temp file is cleaned before migration',
      setup(tree) {
        makeDb(tree.legacy, 'legacy-marker');
        writeFileSync(`${tree.canonical}.migrating.db`, 'garbage-partial-staging');
      },
      run(tree) {
        const result = run(tree, process.execPath, [join(tree.root, 'scripts/dev-db-path.mjs')]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(existsSync(`${tree.canonical}.migrating.db`), false);
        const db = new Database(tree.canonical, { readonly: true });
        assert.equal(db.prepare('SELECT value FROM marker').get().value, 'legacy-marker');
        assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
        db.close();
        for (const suffix of ['', '-wal', '-shm']) assert.equal(existsSync(`${tree.legacy}${suffix}`), false);
        assertNoMigrationArtifacts(tree.root);
      },
    },
    {
      name: 'hot WAL left by a killed writer is recovered into canonical',
      setup(tree) {
        const script = `import { createRequire } from 'node:module'; const Database = createRequire(${JSON.stringify(join(tree.root, 'packages/api/package.json'))})('better-sqlite3'); const db = new Database(${JSON.stringify(tree.legacy)}); db.pragma('journal_mode = WAL'); db.pragma('wal_autocheckpoint = 0'); db.exec('CREATE TABLE marker (value TEXT)'); db.prepare('INSERT INTO marker VALUES (?)').run('sigkill-hot-wal'); process.kill(process.pid, 'SIGKILL');`;
        spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
        assert.equal(existsSync(tree.legacy), true);
        assert.equal(existsSync(`${tree.legacy}-wal`), true, 'child SIGKILL must leave hot -wal');
      },
      run(tree) {
        const result = run(tree, process.execPath, [join(tree.root, 'scripts/dev-db-path.mjs')]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), tree.canonical);
        const db = new Database(tree.canonical, { readonly: true });
        assert.equal(db.prepare('SELECT value FROM marker').get().value, 'sigkill-hot-wal');
        assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
        db.close();
        for (const suffix of ['', '-wal', '-shm']) assert.equal(existsSync(`${tree.legacy}${suffix}`), false);
        assertNoMigrationArtifacts(tree.root);
      },
    },
    {
      name: 'both present keeps canonical and legacy files untouched and reports ignored legacy',
      setup(tree) {
        mkdirSync(join(tree.root, 'packages/api'), { recursive: true });
        makeDb(tree.canonical, 'canonical-marker');
        makeDb(tree.legacy, 'legacy-marker');
        writeFileSync(`${tree.legacy}-wal`, 'legacy-wal-left');
      },
      run(tree) {
        const result = run(tree, process.execPath, [join(tree.root, 'scripts/dev-db-path.mjs')]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), tree.canonical);
        assert.match(result.stderr, new RegExp(`ignor\\w* legacy development database.*${tree.legacy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
        assert.equal(existsSync(`${tree.canonical}-wal`), false);
        assert.equal(readFileSync(`${tree.legacy}-wal`, 'utf8'), 'legacy-wal-left');
        const canonical = new Database(tree.canonical, { readonly: true });
        assert.equal(canonical.prepare('SELECT value FROM marker').get().value, 'canonical-marker');
        canonical.close();
        const legacy = new Database(tree.legacy, { readonly: true });
        assert.equal(legacy.prepare('SELECT value FROM marker').get().value, 'legacy-marker');
        legacy.close();
        assertNoMigrationArtifacts(tree.root);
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
    await waitHealthy(port, 60000, () => output, child);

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
    const counts = rowCounts(tree.canonical);

    const direct = run(tree, join(tree.root, 'node_modules/.bin/tsx'), ['../scripts/seed.ts'], { cwd: join(tree.root, 'docs') });
    assert.notEqual(direct.status, 0);
    assert.match(direct.stderr, /already contains seeded agents/i);
    assert.ok(direct.stderr.includes(tree.canonical), direct.stderr);
    assert.deepEqual(rowCounts(tree.canonical), counts);
    assert.equal(existsSync(tree.legacy), false);

    const partial = new Database(tree.canonical);
    partial.exec('DELETE FROM agents');
    partial.close();
    const partialCounts = rowCounts(tree.canonical);
    const interrupted = run(tree, 'corepack', ['pnpm', 'db:seed']);
    assert.notEqual(interrupted.status, 0);
    assert.match(interrupted.stderr, /seeded habitat "Sprint 24"/i);
    assert.ok(interrupted.stderr.includes(tree.canonical), interrupted.stderr);
    assert.deepEqual(rowCounts(tree.canonical), partialCounts);
    assert.equal(existsSync(join(tree.home, '.orcy')), false, 'scratch HOME must stay free of ~/.orcy');
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }
});

test('seed with relative canonical DB_PATH migrates legacy root data', { timeout: 60000 }, async () => {
  const tree = makeTree();
  try {
    makeDb(tree.legacy, 'legacy-marker');
    const env = { ...tree.env(), DB_PATH: 'packages/api/orcy-dev.db' };
    const result = spawnSync('corepack', ['pnpm', 'db:seed'], { cwd: tree.root, env, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.ok(result.stdout.includes('Using database: packages/api/orcy-dev.db'), result.stdout);
    assert.equal(existsSync(tree.legacy), false);
    assert.equal(existsSync(`${tree.canonical}.lock.db`), true);
    assert.deepEqual(rowCounts(tree.canonical), { habitats: 1, missions: 1, tasks: 10, agents: 2 });
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }
});

test('resolver CLI exits non-zero without printing a path when disposition throws', () => {
  const root = mkdtempSync(join(tmpdir(), 'orcy-1093-'));
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    mkdirSync(join(root, 'docs'), { recursive: true });
    mkdirSync(join(root, 'packages/api'), { recursive: true });
    copyFileSync(RESOLVER, join(root, 'scripts/dev-db-path.mjs'));
    copyFileSync(join(REPO_ROOT, 'packages/api/package.json'), join(root, 'packages/api/package.json'));
    symlinkSync(join(REPO_ROOT, 'packages/api/node_modules'), join(root, 'packages/api/node_modules'), 'dir');
    writeFileSync(join(root, 'orcy-dev.db'), 'not a sqlite database');
    const result = spawnSync(process.execPath, [join(root, 'scripts/dev-db-path.mjs')], { cwd: join(root, 'docs'), encoding: 'utf8' });
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /not a database|file is not a database|SQLITE/i);
    assert.equal(readFileSync(join(root, 'orcy-dev.db'), 'utf8'), 'not a sqlite database');
    assert.equal(existsSync(join(root, 'packages/api/orcy-dev.db.migrating.db')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent db:seed runs serialize on the lock database and only one writes', { timeout: 90000 }, async () => {
  const tree = makeTree();
  const spawnSeed = () => new Promise((done) => {
    const child = spawn('corepack', ['pnpm', 'db:seed'], { cwd: tree.root, env: tree.env(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.once('error', (error) => done({ code: null, out: `${out}${error.message}` }));
    child.once('exit', (code) => done({ code, out }));
  });
  try {
    const results = await Promise.all([spawnSeed(), spawnSeed()]);
    assert.equal(results.filter((r) => r.code === 0).length, 1, JSON.stringify(results));
    const loser = results.find((r) => r.code !== 0);
    assert.match(loser.out, /already contains seeded agents/i, loser.out);
    assert.ok(loser.out.includes(tree.canonical), loser.out);
    assert.deepEqual(rowCounts(tree.canonical), { habitats: 1, missions: 1, tasks: 10, agents: 2 });
    assert.equal(existsSync(tree.legacy), false);
    assert.equal(existsSync(join(tree.home, '.orcy')), false);
  } finally {
    rmSync(tree.root, { recursive: true, force: true });
  }
});
