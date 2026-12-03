import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

test('seed completes against its selected database and propagates failures', { timeout: 30000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'orcy-seed-lifecycle-'));
  try {
    const db = join(root, 'seed.db');
    const run = (path) => spawnSync('pnpm', ['exec', 'tsx', 'scripts/seed.ts'], {
      cwd: resolve('.'), env: { ...process.env, DB_PATH: path }, encoding: 'utf8', timeout: 15000,
    });
    const success = run(db);
    assert.equal(success.error, undefined, success.error?.message);
    assert.equal(success.status, 0, success.stderr);
    assert.match(success.stdout, /Seed complete!/);
    assert.equal(existsSync(db), true);
    const failure = run(join(root, 'missing', 'seed.db'));
    assert.equal(failure.error, undefined, failure.error?.message);
    assert.notEqual(failure.status, 0);
    assert.match(failure.stderr, /Seed failed:/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
