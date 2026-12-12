// Regression check for the pnpm overrides policy (pinned pnpm reads
// `pnpm.overrides`, not the npm-style top-level `overrides`): the manifest
// must declare the policy where the pinned pnpm consumes it, and every
// version the lockfile resolved for an overridden package must satisfy the
// declared floor. Run: node --test scripts/ (or pnpm test:scripts).
import semver from "semver";
import { parse } from "yaml";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

// Match package keys exactly, including scoped names. A peer suffix belongs
// to the snapshot identity, not to the resolved dependency version.
function lockedVersions(lockfile, selector, floor) {
  const parent = selector.match(/^((?:@[^/]+\/)?[\w.-]+)>(?!=)(.+)$/);
  if (parent) {
    const versions = [];
    for (const [key, snapshot] of Object.entries(lockfile.snapshots)) {
      if (!key.startsWith(parent[1] + "@")) continue;
      const version = snapshot.dependencies?.[parent[2]] ?? snapshot.optionalDependencies?.[parent[2]];
      assert.ok(version, `${key} has no locked dependency on ${parent[2]}`);
      versions.push(version.split("(")[0]);
    }
    return versions;
  }

  const split = selector.indexOf("@", 1);
  const name = split < 0 ? selector : selector.slice(0, split);
  const range = split < 0 ? null : selector.slice(split + 1);
  if (range !== null) assert.ok(semver.validRange(range), `Invalid selector: ${selector}`);
  return Object.keys(lockfile.packages)
    .filter((key) => key.startsWith(name + "@"))
    .map((key) => key.slice(name.length + 1).split("(")[0])
    // The replacement can itself be outside the vulnerable range. Unrelated
    // majors (for example undici 8 alongside undici 7) cannot prove a match.
    .filter((version) => !range || semver.satisfies(version, range) || semver.satisfies(version, floor));
}

function satisfiesFloor(version, floor) {
  return semver.satisfies(version, floor.startsWith("^") ? floor : ">=" + floor);
}

function checkOverride(lockfile, selector, floor) {
  const versions = lockedVersions(lockfile, selector, floor);
  assert.notEqual(versions.length, 0, `no locked versions found for ${selector} — name drifted?`);
  for (const version of versions) {
    assert.ok(satisfiesFloor(version, floor), `${selector} resolved ${version} below or outside ${floor}`);
  }
}

test("the resolution policy is declared under pnpm.overrides, not the ineffective top-level field", async () => {
  const manifest = JSON.parse(await readFile(`${root}/package.json`, "utf8"));
  assert.equal(
    manifest.overrides,
    undefined,
    "top-level `overrides` is npm syntax; pinned pnpm silently ignores it — declare the policy under `pnpm.overrides`",
  );
  assert.equal(typeof manifest.pnpm?.overrides, "object");
  assert.notEqual(Object.keys(manifest.pnpm.overrides).length, 0);
});

test("every locked version of an overridden package satisfies the declared floor", async () => {
  const manifest = JSON.parse(await readFile(`${root}/package.json`, "utf8"));
  const lockfile = parse(await readFile(`${root}/pnpm-lock.yaml`, "utf8"));
  assert.deepEqual(lockfile.overrides, manifest.pnpm.overrides);
  for (const [selector, floor] of Object.entries(manifest.pnpm.overrides)) {
    checkOverride(lockfile, selector, floor);
  }
});

test("a patched replacement cannot hide a vulnerable copy or a missing target major", () => {
  const packages = { "undici@8.13.0": {} };
  const check = () => checkOverride({ packages }, "undici@>=7.0.0 <7.30.1", "7.30.2");
  assert.throws(check, /no locked versions/);
  packages["undici@7.30.2"] = {};
  check();
  packages["undici@7.24.5"] = {};
  assert.throws(check, /7\.24\.5/);
  assert.throws(() => checkOverride({ packages }, "undici@7", "^7.30.1"), /7\.24\.5/);
});

test("a parent selector checks every matching snapshot and ignores other parents", () => {
  const snapshots = { "other@1.0.0": { dependencies: { glob: "13.0.7" } } };
  const check = () => checkOverride({ snapshots }, "@fastify/static>glob", "14.0.6");
  assert.throws(check, /no locked versions/);
  snapshots["@fastify/static@10.1.2"] = { dependencies: { glob: "14.0.6" } };
  check();
  snapshots["@fastify/static@10.1.1"] = { dependencies: { glob: "13.0.7" } };
  assert.throws(check, /13\.0\.7/);
  snapshots["@fastify/static@10.1.1"] = {};
  assert.throws(check, /no locked dependency/);
});

test("the floor checker detects the historical drift it exists to catch", () => {
  const packages = { "hono@4.12.10": {}, "esbuild@0.27.7": {}, "postcss-load-config@6.0.1": {} };
  assert.deepEqual(lockedVersions({ packages }, "hono"), ["4.12.10"]);
  assert.equal(lockedVersions({ packages }, "postcss").length, 0);
  assert.equal(satisfiesFloor("4.12.10", "^4.12.16"), false);
  assert.equal(satisfiesFloor("4.13.13", "^4.12.16"), true);
  assert.equal(satisfiesFloor("8.5.13", "^8.5.13"), true);
  // ^0.x floors are patch-bounded: a minor drift above the floor's minor is
  // a violation even though the major matches (npm caret semantics).
  assert.equal(satisfiesFloor("0.28.0", "^0.27.7"), false);
  assert.equal(satisfiesFloor("0.27.9", "^0.27.7"), true);
  assert.equal(satisfiesFloor("0.27.6", "^0.27.7"), false);
});
