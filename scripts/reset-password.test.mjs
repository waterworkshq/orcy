import { test, before as beforeAll, after as afterAll } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = resolve('.');
const scriptPath = join(repoRoot, 'scripts/reset-password.ts');
const tsxCli = join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
const tsxLoader = join(repoRoot, 'node_modules/tsx/dist/loader.mjs');
const requireFromApi = createRequire(join(repoRoot, 'packages/api/package.json'));
const Database = requireFromApi('better-sqlite3');
const bcrypt = requireFromApi('bcryptjs');
const scratchBase = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir();

const BASE_ENV = Object.fromEntries(
  ['PATH', 'TMPDIR', 'LANG', 'SHELL'].filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]),
);

function envFor({ home, dbPath }) {
  const env = { ...BASE_ENV, HOME: home, NODE_ENV: 'development' };
  if (dbPath !== undefined) env.DB_PATH = dbPath;
  return env;
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function runCli(args, { env, input, cwd = repoRoot, timeout = 20000 }) {
  const result = spawnSync(process.execPath, ['--import', tsxLoader, scriptPath, ...args], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout,
    killSignal: 'SIGKILL',
  });
  assert.equal(result.error, undefined, result.error?.message);
  return result;
}

function seedDbFile(home, dbPath) {
  const dbModule = pathToFileURL(join(repoRoot, 'packages/api/src/db/index.ts')).href;
  const code = `import(${JSON.stringify(dbModule)}).then(async ({ initDb }) => { await initDb(); })`;
  const result = spawnSync(process.execPath, [tsxCli, '-e', code], {
    cwd: repoRoot,
    env: envFor({ home, dbPath }),
    encoding: 'utf8',
    timeout: 30000,
    killSignal: 'SIGKILL',
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `seed failed: ${result.stderr}`);
}

function readState(dbPath, username = 'admin') {
  const db = new Database(dbPath);
  try {
    const user = db
      .prepare('SELECT id, password_hash AS passwordHash, updated_at AS updatedAt FROM users WHERE username = ?')
      .get(username);
    const userCount = db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
    if (!user) return { user: null, userCount };
    const version = db.prepare('SELECT version FROM human_session_versions WHERE user_id = ?').get(user.id);
    return {
      user: {
        id: user.id,
        passwordHash: user.passwordHash,
        updatedAt: user.updatedAt,
        sessionVersion: version ? version.version : 0,
      },
      userCount,
    };
  } finally {
    db.close();
  }
}

let templateDir;
let templateDb;
let templateHome;

beforeAll(() => {
  templateDir = mkdtempSync(join(scratchBase, 'orcy-pwreset-template-'));
  templateHome = join(templateDir, 'home');
  mkdirSync(templateHome);
  templateDb = join(templateDir, 'template.db');
  seedDbFile(templateHome, templateDb);
  const db = new Database(templateDb);
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
});

afterAll(() => {
  if (templateDir) rmSync(templateDir, { recursive: true, force: true });
});

function makeCase({ seeded = true } = {}) {
  const root = mkdtempSync(join(scratchBase, 'orcy-pwreset-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const dbPath = join(root, 'target.db');
  if (seeded) copyFileSync(templateDb, dbPath);
  return {
    root,
    home,
    dbPath,
    defaultDbPath: join(home, '.orcy', 'orcy.db'),
    env: envFor({ home, dbPath }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const PY_PTY_HELPER = `
import json, os, pty, select, signal, subprocess, sys, time
cfg = json.loads(sys.stdin.read())
master, slave = pty.openpty()
proc = subprocess.Popen(cfg['argv'], stdin=slave, stderr=slave, stdout=subprocess.PIPE, close_fds=True)
os.close(slave)
os.set_blocking(master, False)
out = b''
deadline = time.monotonic() + cfg.get('timeout_ms', 15000) / 1000.0
wait_for = cfg.get('wait_for', '').encode()
acted = False
pending = b''

def drain():
    global out
    while True:
        try:
            chunk = os.read(master, 4096)
        except BlockingIOError:
            return
        except OSError:
            return
        if not chunk:
            return
        out += chunk

while time.monotonic() < deadline:
    drain()
    if not acted and wait_for and wait_for in out:
        acted = True
        if cfg.get('signal'):
            sig = cfg.get('signal')
            signum = getattr(signal, sig) if isinstance(sig, str) else signal.SIGINT
            try:
                proc.send_signal(signum)
            except ProcessLookupError:
                pass
        else:
            pending = cfg.get('input', '').encode()
    elif not acted and not wait_for:
        acted = True
        pending = cfg.get('input', '').encode()
    if pending:
        try:
            written = os.write(master, pending)
            pending = pending[written:]
        except BlockingIOError:
            pass
        except OSError:
            pending = b''
    if proc.poll() is not None:
        drain()
        break
    time.sleep(0.01)

timed_out = proc.poll() is None
if timed_out:
    proc.kill()
    proc.wait(timeout=5)
drain()
stdout = proc.stdout.read().decode('utf-8', 'replace')
os.close(master)
print(json.dumps({
    'exit': proc.returncode,
    'timed_out': timed_out,
    'master': out.decode('utf-8', 'replace'),
    'stdout': stdout,
}))
`;

function runPty({ args, input = '', signal = false, waitFor = 'New password:', timeoutMs = 15000 }, env) {
  const payload = JSON.stringify({
    argv: [process.execPath, '--import', tsxLoader, scriptPath, ...args],
    input,
    signal,
    wait_for: waitFor,
    timeout_ms: timeoutMs,
  });
  const result = spawnSync('python3', ['-c', PY_PTY_HELPER], {
    cwd: repoRoot,
    env,
    input: payload,
    encoding: 'utf8',
    timeout: timeoutMs + 5000,
    killSignal: 'SIGKILL',
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `pty helper failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

test('--password-stdin works before and after the username and around literal --', { timeout: 90000 }, async (t) => {
  const secret = 'stdinSecret42';
  const invocations = [
    ['--password-stdin', 'admin'],
    ['admin', '--password-stdin'],
    ['--', '--password-stdin', 'admin'],
    ['--password-stdin', '--', 'admin'],
    ['admin', '--', '--password-stdin'],
    ['--password-stdin', '--password-stdin', 'admin'],
  ];
  for (const args of invocations) {
    await t.test(args.join(' '), () => {
      const c = makeCase();
      try {
        const before = readState(c.dbPath);
        const result = runCli(args, { env: c.env, input: `${secret}\nEXTRA_IGNORED_LINE\n` });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /Password reset for user 'admin'\./);
        assert.equal(result.stdout.includes(secret), false);
        assert.equal(result.stderr.includes(secret), false);
        assert.equal(args.some((arg) => arg.includes(secret)), false);
        const after = readState(c.dbPath);
        assert.notEqual(after.user.passwordHash, before.user.passwordHash);
        assert.equal(bcrypt.compareSync(secret, after.user.passwordHash), true);
        assert.notEqual(after.user.updatedAt, before.user.updatedAt);
        assert.equal(after.user.sessionVersion, before.user.sessionVersion + 1);
      } finally {
        c.cleanup();
      }
    });
  }
});

test('--password-stdin accepts 1024-code-point lines including CRLF, EOF CR, cross-chunk CR, and astral input', { timeout: 120000 }, async () => {
  const ascii1024 = 'a'.repeat(1024);
  const emoji1024 = '🔐'.repeat(1024);
  const payloads = [
    { label: 'ASCII 1024 + CRLF', secret: ascii1024, input: `${ascii1024}\r\n` },
    { label: 'astral 1024 + LF', secret: emoji1024, input: `${emoji1024}\n` },
    { label: 'astral 1024 + CRLF', secret: emoji1024, input: `${emoji1024}\r\n` },
    { label: 'ASCII 1024 + CR EOF', secret: ascii1024, input: `${ascii1024}\r` },
  ];
  for (const row of payloads) {
    const c = makeCase();
    try {
      const before = readState(c.dbPath);
      const result = runCli(['--password-stdin', 'admin'], { env: c.env, input: row.input });
      assert.equal(result.status, 0, `${row.label}: ${result.stderr}`);
      assert.match(result.stdout, /Password reset for user 'admin'\./);
      assert.equal(result.stdout.includes(row.secret), false, row.label);
      assert.equal(result.stderr.includes(row.secret), false, row.label);
      const after = readState(c.dbPath);
      assert.equal(after.user.sessionVersion, before.user.sessionVersion + 1, row.label);
      assert.equal(bcrypt.compareSync(row.secret, after.user.passwordHash), true, row.label);
    } finally {
      c.cleanup();
    }
  }

  const c = makeCase();
  const secret = 'b'.repeat(1024);
  try {
    const before = readState(c.dbPath);
    const child = spawn(process.execPath, ['--import', tsxLoader, scriptPath, '--password-stdin', 'admin'], {
      cwd: repoRoot,
      env: c.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let exited = false;
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    const exitPromise = new Promise((resolveExit) => {
      child.on('exit', (code) => {
        exited = true;
        resolveExit(code);
      });
    });
    try {
      child.stdin.write(secret);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      child.stdin.write('\r');
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      child.stdin.write('\n');
      const code = await Promise.race([
        exitPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('cross-chunk CR child did not exit')), 12000)),
      ]);
      assert.equal(code, 0, stderr);
      assert.match(stdout, /Password reset for user 'admin'\./);
      assert.equal(stdout.includes(secret), false);
      assert.equal(stderr.includes(secret), false);
      const after = readState(c.dbPath);
      assert.equal(after.user.sessionVersion, before.user.sessionVersion + 1);
      assert.equal(bcrypt.compareSync(secret, after.user.passwordHash), true);
    } finally {
      if (!exited) child.kill('SIGKILL');
      child.stdin.destroy();
      await Promise.race([exitPromise, new Promise((resolveDelay) => setTimeout(resolveDelay, 2000))]);
    }
  } finally {
    c.cleanup();
  }
});

test('--password-stdin rejects 1025-code-point passwords before initDb without creating a database', { timeout: 60000 }, async () => {
  const ascii1025 = 'a'.repeat(1025);
  const emoji1025 = '🔐'.repeat(1025);
  const rows = [
    { label: 'ASCII 1025 + CRLF', input: `${ascii1025}\r\n`, probe: ascii1025.slice(0, 40) },
    { label: 'ASCII 1025 EOF', input: ascii1025, probe: ascii1025.slice(0, 40) },
    { label: 'ASCII 1025 + LF', input: `${ascii1025}\n`, probe: ascii1025.slice(0, 40) },
    { label: 'astral 1025 + LF', input: `${emoji1025}\n`, probe: emoji1025.slice(0, 40) },
  ];
  for (const row of rows) {
    const c = makeCase({ seeded: false });
    try {
      const result = runCli(['--password-stdin', 'admin'], { env: c.env, input: row.input });
      assert.notEqual(result.status, 0, row.label);
      assert.match(result.stderr, /New password is too long \(maximum 1024 characters\)\./, row.label);
      assert.equal(result.stdout.includes(row.probe), false, row.label);
      assert.equal(result.stderr.includes(row.probe), false, row.label);
      assert.equal(existsSync(c.dbPath), false, row.label);
      assert.equal(existsSync(c.defaultDbPath), false, row.label);
      assert.equal(existsSync(join(c.home, '.orcy')), false, row.label);
    } finally {
      c.cleanup();
    }
  }

  const c = makeCase({ seeded: false });
  try {
    const child = spawn(process.execPath, ['--import', tsxLoader, scriptPath, '--password-stdin', 'admin'], {
      cwd: repoRoot,
      env: c.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    let exited = false;
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    const exitPromise = new Promise((resolveExit) => {
      child.on('exit', (code) => {
        exited = true;
        resolveExit(code);
      });
    });
    try {
      child.stdin.write('a'.repeat(1025));
      const code = await Promise.race([
        exitPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('oversized open-pipe child did not exit before EOF')), 5000)),
      ]);
      assert.notEqual(code, 0);
      assert.match(stderr, /New password is too long \(maximum 1024 characters\)\./);
      assert.equal(existsSync(c.dbPath), false);
      assert.equal(existsSync(c.defaultDbPath), false);
      assert.equal(existsSync(join(c.home, '.orcy')), false);
    } finally {
      if (!exited) child.kill('SIGKILL');
      child.stdin.destroy();
      await Promise.race([exitPromise, new Promise((resolveDelay) => setTimeout(resolveDelay, 2000))]);
    }
  } finally {
    c.cleanup();
  }
});

test('interactive TTY counts the password cap in Unicode code points', { timeout: 60000 }, () => {
  const emoji1024 = '🔐'.repeat(1024);
  const accepted = makeCase();
  try {
    const before = readState(accepted.dbPath);
    const result = runPty({ args: ['admin'], input: `${emoji1024}\n`, timeoutMs: 20000 }, accepted.env);
    assert.equal(result.timed_out, false, result.master.slice(0, 200));
    assert.equal(result.exit, 0, result.master.slice(0, 200));
    assert.equal(result.master.includes(emoji1024), false);
    assert.equal(result.stdout.includes(emoji1024), false);
    const after = readState(accepted.dbPath);
    assert.equal(after.user.sessionVersion, before.user.sessionVersion + 1);
    assert.equal(bcrypt.compareSync(emoji1024, after.user.passwordHash), true);
  } finally {
    accepted.cleanup();
  }

  const rejected = makeCase();
  try {
    const before = readState(rejected.dbPath);
    const result = runPty({ args: ['admin'], input: `${'🔐'.repeat(1025)}\n`, timeoutMs: 20000 }, rejected.env);
    assert.equal(result.timed_out, false, result.master.slice(0, 200));
    assert.notEqual(result.exit, 0, result.master.slice(0, 200));
    assert.match(result.master, /New password is too long \(maximum 1024 characters\)\./);
    const after = readState(rejected.dbPath);
    assert.deepEqual(after.user, before.user);
    assert.equal(after.userCount, before.userCount);
  } finally {
    rejected.cleanup();
  }
});

test('refuses positional passwords loudly without echoing them or creating a database', { timeout: 60000 }, () => {
  const secret = 'positionalSecret99';
  const rows = [
    { args: ['admin', secret], dbPath: true },
    { args: ['admin', 'extra1', 'extra2'], dbPath: true, forbidden: ['extra1', 'extra2'] },
    { args: ['admin', secret], dbPath: false },
    { args: ['--password-stdin', 'admin', secret], dbPath: true },
  ];
  for (const row of rows) {
    const c = makeCase({ seeded: false });
    try {
      const env = row.dbPath ? c.env : envFor({ home: c.home });
      const result = runCli(row.args, { env, input: `${secret}\n` });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /passwords must not be passed as command arguments/i);
      for (const forbidden of [secret, ...(row.forbidden ?? [])]) {
        assert.equal(result.stdout.includes(forbidden), false);
        assert.equal(result.stderr.includes(forbidden), false);
      }
      assert.equal(existsSync(c.dbPath), false);
      assert.equal(existsSync(c.defaultDbPath), false);
    } finally {
      c.cleanup();
    }
  }
});

test('rejects non-TTY use without the flag, empty stdin, unknown flags, and missing usernames before initDb', { timeout: 90000 }, () => {
  const cases = [
    { args: ['admin'], input: '', stderr: [/interactive terminal/i, /--password-stdin/] },
    { args: ['admin'], input: undefined, stderr: [/interactive terminal/i, /--password-stdin/] },
    { args: ['--password-stdin', 'admin'], input: '', stderr: [/New password is required\./] },
    { args: ['--password-stdin', 'admin'], input: '\n', stderr: [/New password is required\./] },
    { args: ['--password-stdin', 'admin'], input: '\r\n', stderr: [/New password is required\./] },
    { args: ['--password-stdin', 'admin'], input: `${'x'.repeat(1025)}\n`, stderr: [/too long/i] },
    { args: ['--bogus', 'admin'], input: '', stderr: [/Unknown option/i] },
    { args: ['admin', '--unknown'], input: '', stderr: [/Unknown option/i] },
    { args: ['--', 'admin'], input: '', stderr: [/interactive terminal/i, /--password-stdin/] },
    { args: ['admin', '--'], input: '', stderr: [/interactive terminal/i, /--password-stdin/] },
    { args: [], input: '', stderr: [/Username is required\./] },
    { args: ['--'], input: '', stderr: [/Username is required\./] },
    { args: ['--password-stdin'], input: 'wouldBeSecret1\n', stderr: [/Username is required\./], forbidden: 'wouldBeSecret1' },
  ];
  for (const row of cases) {
    const c = makeCase({ seeded: false });
    try {
      const result = runCli(row.args, { env: c.env, input: row.input });
      assert.notEqual(result.status, 0, `${row.args.join(' ')} should fail`);
      for (const pattern of row.stderr) assert.match(result.stderr, pattern);
      if (row.forbidden) {
        assert.equal(result.stdout.includes(row.forbidden), false);
        assert.equal(result.stderr.includes(row.forbidden), false);
      }
      assert.equal(existsSync(c.dbPath), false, `${row.args.join(' ')} created DB_PATH`);
      assert.equal(existsSync(c.defaultDbPath), false, `${row.args.join(' ')} created default DB`);
      assert.equal(existsSync(join(c.home, '.orcy')), false, `${row.args.join(' ')} created ~/.orcy`);
    } finally {
      c.cleanup();
    }
  }
});

test('interactive TTY prompt is hidden, on stderr, and resets the password', { timeout: 30000 }, () => {
  const c = makeCase();
  try {
    const secret = 'ttySecret777';
    const before = readState(c.dbPath);
    const result = runPty({ args: ['admin'], input: `${secret}\n` }, c.env);
    assert.equal(result.timed_out, false, result.master);
    assert.equal(result.exit, 0, result.master);
    assert.match(result.master, /New password:/);
    assert.equal(result.master.includes(secret), false);
    assert.equal(result.stdout.includes(secret), false);
    assert.equal(result.stdout.includes('New password:'), false);
    assert.match(result.stdout, /Password reset for user 'admin'\./);
    const after = readState(c.dbPath);
    assert.notEqual(after.user.passwordHash, before.user.passwordHash);
    assert.equal(bcrypt.compareSync(secret, after.user.passwordHash), true);
    assert.notEqual(after.user.updatedAt, before.user.updatedAt);
    assert.equal(after.user.sessionVersion, before.user.sessionVersion + 1);
  } finally {
    c.cleanup();
  }
});

test('interactive TTY --password-stdin uses the hidden prompt and never echoes the password', { timeout: 30000 }, () => {
  const c = makeCase();
  try {
    const secret = 'ttyStdinFlagSecret1';
    const before = readState(c.dbPath);
    const result = runPty({ args: ['--password-stdin', 'admin'], input: `${secret}\n` }, c.env);
    assert.equal(result.timed_out, false, result.master);
    assert.equal(result.exit, 0, result.master);
    assert.match(result.master, /New password:/);
    assert.equal(result.master.includes(secret), false);
    assert.equal(result.stdout.includes(secret), false);
    assert.match(result.stdout, /Password reset for user 'admin'\./);
    const after = readState(c.dbPath);
    assert.notEqual(after.user.passwordHash, before.user.passwordHash);
    assert.equal(bcrypt.compareSync(secret, after.user.passwordHash), true);
  } finally {
    c.cleanup();
  }
});

test('interactive TTY ignores escape sequences and control keys instead of appending them', { timeout: 30000 }, () => {
  const c = makeCase();
  try {
    const secret = 'ttySafeSecret5';
    const before = readState(c.dbPath);
    const result = runPty({ args: ['admin'], input: `\x1b[3~\x1c\x1b[99~${secret}\n` }, c.env);
    assert.equal(result.timed_out, false, result.master);
    assert.equal(result.exit, 0, result.master);
    assert.match(result.master, /New password:/);
    assert.equal(result.master.includes(secret), false);
    const after = readState(c.dbPath);
    assert.notEqual(after.user.passwordHash, before.user.passwordHash);
    assert.equal(bcrypt.compareSync(secret, after.user.passwordHash), true);
  } finally {
    c.cleanup();
  }
});

test('interactive TTY backspace removes a whole astral character', { timeout: 30000 }, () => {
  const c = makeCase();
  try {
    const secret = 'ttyAstral6';
    const before = readState(c.dbPath);
    const result = runPty({ args: ['admin'], input: `😀\x7f${secret}\n` }, c.env);
    assert.equal(result.timed_out, false, result.master);
    assert.equal(result.exit, 0, result.master);
    assert.match(result.master, /New password:/);
    assert.equal(result.master.includes(secret), false);
    const after = readState(c.dbPath);
    assert.notEqual(after.user.passwordHash, before.user.passwordHash);
    assert.equal(bcrypt.compareSync(secret, after.user.passwordHash), true);
  } finally {
    c.cleanup();
  }
});

test('interactive TTY empty, short, and interrupted input fail safely without creating a database', { timeout: 60000 }, () => {
  const freshRows = [
    { args: ['admin'], input: '\n', error: /New password is required\./ },
    { args: ['admin'], input: 'ab\n', error: /at least 4 characters/ },
    { args: ['admin'], input: 'partialSecret12\x03', error: /New password is required\./, secret: 'partialSecret12' },
    { args: ['admin'], signal: true, error: /New password is required\./ },
    { args: ['admin'], signal: 'SIGTERM', error: /New password is required\./ },
    { args: ['admin'], input: `${'y'.repeat(1025)}\n`, error: /too long/i },
  ];
  for (const row of freshRows) {
    const c = makeCase({ seeded: false });
    try {
      const result = runPty({ args: row.args, input: row.input ?? '', signal: row.signal ?? false }, c.env);
      assert.equal(result.timed_out, false, result.master);
      assert.notEqual(result.exit, 0, result.master);
      assert.match(result.master, row.error);
      if (row.secret) assert.equal(result.master.includes(row.secret), false);
      assert.equal(existsSync(c.dbPath), false);
      assert.equal(existsSync(c.defaultDbPath), false);
    } finally {
      c.cleanup();
    }
  }
});

test('interactive TTY empty line leaves an existing account byte-identical', { timeout: 30000 }, () => {
  const seeded = makeCase();
  try {
    const before = readState(seeded.dbPath);
    const result = runPty({ args: ['admin'], input: '\n' }, seeded.env);
    assert.equal(result.timed_out, false, result.master);
    assert.notEqual(result.exit, 0);
    assert.match(result.master, /New password is required\./);
    const after = readState(seeded.dbPath);
    assert.equal(after.user.passwordHash, before.user.passwordHash);
    assert.equal(after.user.updatedAt, before.user.updatedAt);
    assert.equal(after.user.sessionVersion, before.user.sessionVersion);
  } finally {
    seeded.cleanup();
  }
});

test('failure paths leave password hash, updated_at, session version, and user count byte-identical', { timeout: 90000 }, () => {
  const cases = [
    {
      args: ['--password-stdin', 'admin'],
      input: 'ab\n',
      error: /at least 4 characters/,
      secret: 'ab',
    },
    {
      args: ['--password-stdin', 'admin'],
      input: '\n',
      error: /New password is required\./,
    },
    {
      args: ['--bogus', 'admin'],
      input: 'goodpass123\n',
      error: /Unknown option/i,
      secret: 'goodpass123',
    },
    {
      args: ['admin', 'positionalSecret99'],
      input: '',
      error: /passwords must not be passed as command arguments/i,
      secret: 'positionalSecret99',
    },
    {
      args: ['admin'],
      input: '',
      error: /interactive terminal/i,
    },
  ];
  for (const row of cases) {
    const c = makeCase();
    try {
      const before = readState(c.dbPath);
      const result = runCli(row.args, { env: c.env, input: row.input });
      assert.notEqual(result.status, 0, `${row.args.join(' ')} should fail`);
      assert.match(result.stderr, row.error);
      if (row.secret) {
        assert.equal(result.stdout.includes(row.secret), false);
        assert.equal(result.stderr.includes(row.secret), false);
      }
      const after = readState(c.dbPath);
      assert.deepEqual(after.user, before.user);
      assert.equal(after.userCount, before.userCount);
      assert.equal(after.user.sessionVersion, before.user.sessionVersion);
    } finally {
      c.cleanup();
    }
  }
});

test('unknown user failure leaves the existing account fields byte-identical', { timeout: 30000 }, () => {
  const c = makeCase();
  try {
    const before = readState(c.dbPath);
    const result = runCli(['ghost', '--password-stdin'], { env: c.env, input: 'goodpass123\n' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /User 'ghost' not found\./);
    assert.equal(result.stdout.includes('goodpass123'), false);
    assert.equal(result.stderr.includes('goodpass123'), false);
    const after = readState(c.dbPath);
    assert.deepEqual(after.user, before.user);
    assert.equal(after.userCount, before.userCount);
    assert.equal(after.user.sessionVersion, before.user.sessionVersion);
  } finally {
    c.cleanup();
  }
});

test('success advances the session version through the database trigger and changes the hash', { timeout: 60000 }, () => {
  const c = makeCase();
  try {
    const start = readState(c.dbPath);
    const first = runCli(['--password-stdin', 'admin'], { env: c.env, input: 'firstSecret1\n' });
    assert.equal(first.status, 0, first.stderr);
    const once = readState(c.dbPath);
    assert.equal(once.user.sessionVersion, start.user.sessionVersion + 1);
    assert.equal(bcrypt.compareSync('firstSecret1', once.user.passwordHash), true);
    const second = runCli(['admin', '--password-stdin'], { env: c.env, input: 'secondSecret2\n' });
    assert.equal(second.status, 0, second.stderr);
    const twice = readState(c.dbPath);
    assert.equal(twice.user.sessionVersion, once.user.sessionVersion + 1);
    assert.equal(bcrypt.compareSync('secondSecret2', twice.user.passwordHash), true);
    assert.equal(bcrypt.compareSync('firstSecret1', twice.user.passwordHash), false);
  } finally {
    c.cleanup();
  }
});

test('preserves DB_PATH and default-home database selection contracts', { timeout: 60000 }, () => {
  const homeCase = makeCase();
  try {
    mkdirSync(join(homeCase.home, '.orcy'), { recursive: true });
    seedDbFile(homeCase.home, homeCase.defaultDbPath);
    const before = readState(homeCase.defaultDbPath);
    const env = envFor({ home: homeCase.home });
    const result = runCli(['--password-stdin', 'admin'], { env, input: 'homeSecret123\n' });
    assert.equal(result.status, 0, result.stderr);
    const after = readState(homeCase.defaultDbPath);
    assert.equal(after.user.sessionVersion, before.user.sessionVersion + 1);
    assert.equal(bcrypt.compareSync('homeSecret123', after.user.passwordHash), true);
  } finally {
    homeCase.cleanup();
  }

  const explicitCase = makeCase();
  try {
    mkdirSync(join(explicitCase.home, '.orcy'), { recursive: true });
    copyFileSync(templateDb, explicitCase.defaultDbPath);
    const defaultHashBefore = sha256File(explicitCase.defaultDbPath);
    const explicitBefore = readState(explicitCase.dbPath);
    const result = runCli(['admin', '--password-stdin'], { env: explicitCase.env, input: 'explicitSecret4\n' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(sha256File(explicitCase.defaultDbPath), defaultHashBefore);
    const explicitAfter = readState(explicitCase.dbPath);
    assert.equal(explicitAfter.user.sessionVersion, explicitBefore.user.sessionVersion + 1);
    assert.equal(bcrypt.compareSync('explicitSecret4', explicitAfter.user.passwordHash), true);
  } finally {
    explicitCase.cleanup();
  }

  const relativeCase = makeCase();
  try {
    const relativeEnv = envFor({ home: relativeCase.home, dbPath: 'relative.db' });
    const before = readState(relativeCase.dbPath);
    const result = runCli(['--password-stdin', 'admin'], {
      env: relativeEnv,
      input: 'relativeSecret5\n',
      cwd: relativeCase.root,
    });
    assert.equal(result.status, 0, result.stderr);
    const after = readState(join(relativeCase.root, 'relative.db'));
    assert.equal(after.user.sessionVersion, before.user.sessionVersion + 1);
    assert.equal(bcrypt.compareSync('relativeSecret5', after.user.passwordHash), true);
  } finally {
    relativeCase.cleanup();
  }
});

test('keeps the password out of /proc/<pid>/cmdline and finishes after one line on an open pipe', { timeout: 30000 }, async () => {
  const c = makeCase();
  const secret = 'pipeSecret88';
  try {
    const child = spawn(process.execPath, ['--import', tsxLoader, scriptPath, '--password-stdin', 'admin'], {
      cwd: repoRoot,
      env: c.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let exited = false;
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    const exitPromise = new Promise((resolveExit) => {
      child.on('exit', (code) => {
        exited = true;
        resolveExit(code);
      });
    });
    try {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 700));
      let cmdline = '';
      try {
        cmdline = readFileSync(`/proc/${child.pid}/cmdline`, 'utf8');
      } catch {
        cmdline = '';
      }
      assert.equal(cmdline.includes(secret), false);
      assert.equal(exited, false, 'child should wait for a line on stdin');
      child.stdin.write(`${secret}\n`);
      const code = await Promise.race([
        exitPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('child did not exit after one line')), 12000)),
      ]);
      assert.equal(code, 0, stderr);
      assert.equal(stdout.includes(secret), false);
      assert.equal(stderr.includes(secret), false);
      assert.match(stdout, /Password reset for user 'admin'\./);
      const after = readState(c.dbPath);
      assert.equal(bcrypt.compareSync(secret, after.user.passwordHash), true);
    } finally {
      if (!exited) child.kill('SIGKILL');
      child.stdin.destroy();
      await Promise.race([exitPromise, new Promise((resolveDelay) => setTimeout(resolveDelay, 2000))]);
    }
  } finally {
    c.cleanup();
  }
});

const NO_DB_LOADER_SOURCE = `
import fs from 'node:fs';
let out = '';
export function initialize(data) { out = data.out; }
export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (url.endsWith('/packages/api/src/db/index.ts') || url.endsWith('/packages/api/src/db/index.js')
      || url.endsWith('/packages/api/src/lib/reset-password.ts') || url.endsWith('/packages/api/src/lib/reset-password.js')) {
    fs.appendFileSync(out, JSON.stringify({ type: 'module', url }) + '\\n');
  }
  return result;
}
`;

const NO_DB_PRELOAD_SOURCE = `
import fs from 'node:fs';
import { register } from 'node:module';
const out = process.env.ORCY_RESET_PROBE_OUT;
const origDlopen = process.dlopen;
process.dlopen = function (mod, filename, ...rest) {
  fs.appendFileSync(out, JSON.stringify({ type: 'dlopen', filename: String(filename) }) + '\\n');
  return origDlopen.call(this, mod, filename, ...rest);
};
register(process.env.ORCY_RESET_PROBE_LOADER, { data: { out } });
process.on('exit', () => {
  fs.appendFileSync(out, JSON.stringify({ type: 'exit' }) + '\\n');
});
`;

function readDbProbe(reportPath) {
  assert.equal(existsSync(reportPath), true, 'probe report must exist');
  const events = readFileSync(reportPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return {
    dbModuleLoaded: events.some((e) => e.type === 'module' && e.url.includes('/packages/api/src/db/index.')),
    resetModuleLoaded: events.some((e) => e.type === 'module' && e.url.includes('/packages/api/src/lib/reset-password.')),
    nativeBindingLoads: events.filter((e) => e.type === 'dlopen').length,
    reachedExit: events.some((e) => e.type === 'exit'),
  };
}

test('rejected inputs never load the database module or native SQLite binding', { timeout: 90000 }, () => {
  const preloadPath = join(templateDir, 'no-db-preload.mjs');
  const loaderPath = join(templateDir, 'no-db-loader.mjs');
  writeFileSync(preloadPath, NO_DB_PRELOAD_SOURCE);
  writeFileSync(loaderPath, NO_DB_LOADER_SOURCE);
  const preloadUrl = pathToFileURL(preloadPath).href;
  const loaderUrl = pathToFileURL(loaderPath).href;

  const tracedEnv = (c) => ({
    ...c.env,
    NODE_OPTIONS: `--import ${preloadUrl}`,
    ORCY_RESET_PROBE_OUT: join(c.root, 'probe.jsonl'),
    ORCY_RESET_PROBE_LOADER: loaderUrl,
  });
  const assertNoDbWork = (c) => {
    const probe = readDbProbe(join(c.root, 'probe.jsonl'));
    assert.equal(probe.reachedExit, true, 'probe observed normal process exit');
    assert.equal(probe.dbModuleLoaded, false, 'failure path must not load packages/api/src/db/index.ts');
    assert.equal(probe.resetModuleLoaded, false, 'failure path must not load lib/reset-password');
    assert.equal(probe.nativeBindingLoads, 0, 'failure path must not load native DB bindings');
    return probe;
  };

  const freshRows = [
    { label: 'unknown flag', args: ['--bogus', 'admin'], input: '', error: /Unknown option/i },
    { label: 'positional password', args: ['admin', 'positionalSecret99'], input: '', error: /passwords must not be passed as command arguments/i, secret: 'positionalSecret99' },
    { label: 'missing username', args: ['--password-stdin'], input: 'wouldBeSecret1\n', error: /Username is required\./, secret: 'wouldBeSecret1' },
    { label: 'non-TTY without flag', args: ['admin'], input: '', error: /interactive terminal/i },
    { label: 'empty stdin', args: ['--password-stdin', 'admin'], input: '', error: /New password is required\./ },
    { label: 'short stdin', args: ['--password-stdin', 'admin'], input: 'ab\n', error: /at least 4 characters/ },
    { label: 'oversized stdin', args: ['--password-stdin', 'admin'], input: `${'x'.repeat(1025)}\n`, error: /too long/i },
  ];
  for (const row of freshRows) {
    const c = makeCase({ seeded: false });
    try {
      const result = runCli(row.args, { env: tracedEnv(c), input: row.input });
      assert.notEqual(result.status, 0, row.label);
      assert.match(result.stderr, row.error, row.label);
      if (row.secret) {
        assert.equal(result.stdout.includes(row.secret), false, row.label);
        assert.equal(result.stderr.includes(row.secret), false, row.label);
      }
      assert.equal(existsSync(c.dbPath), false, row.label);
      assert.equal(existsSync(c.defaultDbPath), false, row.label);
      assert.equal(existsSync(join(c.home, '.orcy')), false, row.label);
      assertNoDbWork(c);
    } finally {
      c.cleanup();
    }
  }

  const ttyFresh = makeCase({ seeded: false });
  try {
    const pty = runPty({ args: ['admin'], input: '\n' }, tracedEnv(ttyFresh));
    assert.equal(pty.timed_out, false, pty.master);
    assert.notEqual(pty.exit, 0, pty.master);
    assert.match(pty.master, /New password is required\./);
    assert.equal(existsSync(ttyFresh.dbPath), false);
    assert.equal(existsSync(ttyFresh.defaultDbPath), false);
    assertNoDbWork(ttyFresh);
  } finally {
    ttyFresh.cleanup();
  }

  const seededRows = [
    { label: 'seeded short stdin', args: ['--password-stdin', 'admin'], input: 'ab\n', error: /at least 4 characters/ },
    { label: 'seeded unknown flag', args: ['--bogus', 'admin'], input: '', error: /Unknown option/i },
  ];
  for (const row of seededRows) {
    const c = makeCase();
    try {
      const before = readState(c.dbPath);
      const result = runCli(row.args, { env: tracedEnv(c), input: row.input });
      assert.notEqual(result.status, 0, row.label);
      assert.match(result.stderr, row.error, row.label);
      const after = readState(c.dbPath);
      assert.deepEqual(after.user, before.user, row.label);
      assert.equal(after.userCount, before.userCount, row.label);
      assertNoDbWork(c);
    } finally {
      c.cleanup();
    }
  }

  // Positive control: valid input must reach DB code so a broken probe cannot pass silently.
  const positive = makeCase();
  try {
    const before = readState(positive.dbPath);
    const result = runCli(['--password-stdin', 'admin'], { env: tracedEnv(positive), input: 'controlPass123\n' });
    assert.equal(result.status, 0, result.stderr);
    const probe = readDbProbe(join(positive.root, 'probe.jsonl'));
    assert.equal(probe.reachedExit, true);
    assert.equal(probe.dbModuleLoaded, true, 'positive control proves DB module load is detected');
    assert.equal(probe.resetModuleLoaded, true);
    assert.ok(probe.nativeBindingLoads > 0, 'positive control proves native SQLite load is detected');
    const after = readState(positive.dbPath);
    assert.equal(after.user.sessionVersion, before.user.sessionVersion + 1);
    assert.equal(bcrypt.compareSync('controlPass123', after.user.passwordHash), true);
  } finally {
    positive.cleanup();
  }
});
