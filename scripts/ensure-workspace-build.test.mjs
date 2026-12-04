// Run: node --test scripts/ (or pnpm test:scripts).
//
// The real `corepack` is never invoked: a fake one, first on PATH, records every
// build it is asked for as `<cwd>|<args>` and either writes the package's dist
// entry or fails for the package named by FAKE_BUILD_FAIL.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import ensureSharedBuild, { ensureWorkspaceBuild } from "./ensure-workspace-build.mjs";

const SCRIPT = fileURLToPath(new URL("./ensure-workspace-build.mjs", import.meta.url));
const SHARED_BUILD = (root) => `${root}|pnpm --filter @orcy/shared build --noEmitOnError`;

/** A throwaway repository root carrying the fake `corepack`. */
function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), "orcy-ensure-workspace-build-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(
    join(root, "bin", "corepack"),
    [
      "#!/bin/sh",
      `echo "$PWD|$*" >> ${join(root, "calls.log")}`,
      'name="${3#@orcy/}"',
      '[ "${FAKE_BUILD_FAIL:-}" != "$name" ] || exit 1',
      'mkdir -p "packages/$name/dist" && echo built > "packages/$name/dist/index.js"',
      "",
    ].join("\n"),
  );
  chmodSync(join(root, "bin", "corepack"), 0o755);
  return root;
}

/** Environment for a process that resolves `corepack` to the fake. */
function fakeEnv(root, extra = {}) {
  return { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, ...extra };
}

/** Runs `run` in this process with the fake on PATH. */
function withFakeCorepack(root, run, extra) {
  const prior = { PATH: process.env.PATH, FAKE_BUILD_FAIL: process.env.FAKE_BUILD_FAIL };
  Object.assign(process.env, fakeEnv(root, extra));
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const buildsRequested = (root) => {
  try {
    return readFileSync(join(root, "calls.log"), "utf8").trim().split("\n");
  } catch {
    return [];
  }
};

function markBuilt(root, name) {
  mkdirSync(join(root, "packages", name, "dist"), { recursive: true });
  writeFileSync(join(root, "packages", name, "dist", "index.js"), "export {};\n");
}

function inRepo(run) {
  const root = makeRepo();
  try {
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("builds only the packages whose dist entry is absent, in the given order", () => {
  inRepo((root) => {
    markBuilt(root, "shared");
    withFakeCorepack(root, () => ensureWorkspaceBuild(root, "shared", "daemon", "api"));
    assert.deepEqual(buildsRequested(root), [
      `${root}|pnpm --filter @orcy/daemon build --noEmitOnError`,
      `${root}|pnpm --filter @orcy/api build --noEmitOnError`,
    ]);
  });
});

test("builds nothing when every dist entry already exists", () => {
  inRepo((root) => {
    markBuilt(root, "shared");
    withFakeCorepack(root, () => ensureWorkspaceBuild(root, "shared"));
    assert.deepEqual(buildsRequested(root), []);
  });
});

test("a failed build throws and stops before the next package", () => {
  inRepo((root) => {
    withFakeCorepack(
      root,
      () => assert.throws(() => ensureWorkspaceBuild(root, "shared", "daemon"), /Command failed/),
      { FAKE_BUILD_FAIL: "shared" },
    );
    assert.deepEqual(buildsRequested(root), [SHARED_BUILD(root)]);
  });
});

test("the vitest global setup builds @orcy/shared for the consuming package", () => {
  inRepo((root) => {
    const project = { config: { root: join(root, "packages", "ui") } };
    withFakeCorepack(root, () => ensureSharedBuild(project));
    assert.deepEqual(buildsRequested(root), [SHARED_BUILD(root)]);
  });
});

test("running the script directly builds @orcy/shared of the repository it lives in", () => {
  inRepo((root) => {
    // The script resolves the repository root from its own location: a copy
    // under the throwaway root keeps the real checkout out of this test. It is
    // reached through a symlinked directory, the way a checkout under a
    // symlinked path (macOS /tmp) reaches it.
    const scripts = join(root, "scripts");
    mkdirSync(scripts);
    writeFileSync(join(scripts, "ensure-workspace-build.mjs"), readFileSync(SCRIPT));
    symlinkSync(scripts, join(root, "linked"), "junction");
    const run = spawnSync(process.execPath, [join(root, "linked", "ensure-workspace-build.mjs")], {
      env: fakeEnv(root),
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(buildsRequested(root), [SHARED_BUILD(root)]);
  });
});
