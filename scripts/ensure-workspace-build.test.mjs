// Run: node --test scripts/ (or pnpm test:scripts).
//
// The real `corepack` is never invoked: a fake one, first on PATH, records every
// build it is asked for as `<cwd>|<args>` and either writes the package's dist
// entry or fails for the package named by FAKE_BUILD_FAIL.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import ensureSharedBuild, { ensureWorkspaceBuild } from "./ensure-workspace-build.mjs";

const SCRIPT = fileURLToPath(new URL("./ensure-workspace-build.mjs", import.meta.url));
const SHARED_BUILD = (root) => `${root}|pnpm --filter @orcy/shared build --noEmitOnError`;

/** A throwaway repository root carrying the fake `corepack`. */
function makeRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orcy-ensure-workspace-build-")));
  mkdirSync(join(root, "bin"));
  writeFileSync(
    join(root, "bin", "corepack"),
    [
      "#!/bin/sh",
      'echo "$PWD|$*" >> "$PWD/calls.log"',
      'name="${3#@orcy/}"',
      '[ "${FAKE_BUILD_FAIL:-}" != "$name" ] || exit 1',
      'mkdir -p "packages/$name/dist" && echo built > "packages/$name/dist/index.js" || exit 1',
      'if [ "$name" = "shared" ]; then',
      '  mkdir -p "packages/$name/dist/types" || exit 1',
      '  echo built > "packages/$name/dist/types/index.js" || exit 1',
      '  touch "packages/$name/dist/index.d.ts" "packages/$name/dist/types/index.d.ts"',
      'fi',
      'if [ "$name" = "cli" ]; then',
      '  mkdir -p "packages/$name/dist/commands" || exit 1',
      '  touch "packages/$name/dist/index.d.ts" "packages/$name/dist/commands/habitat.js" "packages/$name/dist/commands/habitat.d.ts"',
      'fi',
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
  const source = join(root, "packages", name, "src");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "index.ts"), "export {};\n");
  mkdirSync(join(root, "packages", name, "dist"), { recursive: true });
  writeFileSync(join(root, "packages", name, "dist", "index.js"), "export {};\n");
  if (name === "shared") {
    const dist = join(root, "packages", name, "dist");
    mkdirSync(join(dist, "types"));
    for (const entry of ["index.d.ts", "types/index.js", "types/index.d.ts"]) {
      writeFileSync(join(dist, entry), "export {};\n");
    }
  }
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

test("a cold build followed by a warm check requests the shared build once", () => {
  inRepo((root) => {
    const source = join(root, "packages/shared/src");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "index.ts"), "export {};\n");
    withFakeCorepack(root, () => {
      ensureWorkspaceBuild(root, "shared");
      ensureWorkspaceBuild(root, "shared");
    });
    assert.deepEqual(buildsRequested(root), [SHARED_BUILD(root)]);
  });
});

test("rebuilds a package whose required JS entry is empty", () => {
  for (const name of ["shared", "installer"]) {
    inRepo((root) => {
      markBuilt(root, name);
      writeFileSync(join(root, "packages", name, "dist", "index.js"), "");
      withFakeCorepack(root, () => ensureWorkspaceBuild(root, name));
      assert.deepEqual(buildsRequested(root), [
        `${root}|pnpm --filter @orcy/${name} build --noEmitOnError`,
      ]);
    });
  }
});

test("does not rebuild for legitimately empty declarations or module outputs", () => {
  inRepo((root) => {
    markBuilt(root, "shared");
    const shared = join(root, "packages/shared");
    writeFileSync(join(shared, "dist", "index.d.ts"), "");
    writeFileSync(join(shared, "dist", "types", "index.d.ts"), "");
    writeFileSync(join(shared, "src", "comment-only.ts"), "");
    writeFileSync(join(shared, "dist", "comment-only.js"), "");
    writeFileSync(join(shared, "dist", "comment-only.d.ts"), "");
    withFakeCorepack(root, () => ensureWorkspaceBuild(root, "shared"));
    assert.deepEqual(buildsRequested(root), []);
  });
});

test("rebuilds shared when the main entry exists but the types subpath is missing", () => {
  inRepo((root) => {
    markBuilt(root, "shared");
    const missingEntry = join(root, "packages/shared/dist/types/index.js");
    unlinkSync(missingEntry);
    withFakeCorepack(root, () => ensureWorkspaceBuild(root));
    assert.deepEqual(buildsRequested(root), [SHARED_BUILD(root)]);
    assert.doesNotThrow(() => readFileSync(missingEntry));
  });
});

test("rebuilds API and Daemon output when only the main entries exist", () => {
  inRepo((root) => {
    markBuilt(root, "api");
    markBuilt(root, "daemon");
    withFakeCorepack(root, () => ensureWorkspaceBuild(root, "daemon", "api"));
    assert.deepEqual(buildsRequested(root), [
      `${root}|pnpm --filter @orcy/daemon build --noEmitOnError`,
      `${root}|pnpm --filter @orcy/api build --noEmitOnError`,
    ]);
  });
});

test("reuses emitted API modules and rebuilds when a transitive module is missing", () => {
  inRepo((root) => {
    markBuilt(root, "api");
    const api = join(root, "packages/api");
    const source = join(api, "src");
    const dist = join(api, "dist");
    mkdirSync(join(source, "services"));
    mkdirSync(join(source, "test"));
    mkdirSync(join(dist, "services"));
    for (const entry of ["services/runtime.ts", "service.test.ts", "ambient.d.ts", "test/helper.ts"]) {
      writeFileSync(join(source, entry), "export {};\n");
    }
    for (const entry of ["index.d.ts", "services/runtime.d.ts", "services/runtime.js"]) {
      writeFileSync(join(dist, entry), "export {};\n");
    }

    withFakeCorepack(root, () => ensureWorkspaceBuild(root, "api"));
    assert.deepEqual(buildsRequested(root), []);
    unlinkSync(join(dist, "services/runtime.js"));
    withFakeCorepack(root, () => ensureWorkspaceBuild(root, "api"));
    assert.deepEqual(buildsRequested(root), [
      `${root}|pnpm --filter @orcy/api build --noEmitOnError`,
    ]);
  });
});

test("reuses emitted CLI modules and rebuilds when a command module is missing", () => {
  const cliBuild = (root) => `${root}|pnpm --filter @orcy/cli build --noEmitOnError`;
  for (const { state, output, verifyRestored } of [
    { state: "cold output", output: "none", verifyRestored: false },
    { state: "partial output", output: "partial", verifyRestored: false },
    { state: "complete output", output: "complete", verifyRestored: false },
    { state: "partial module restored", output: "partial", verifyRestored: true },
  ]) {
    inRepo((root) => {
      const source = join(root, "packages/cli/src");
      const dist = join(root, "packages/cli/dist");
      if (output !== "none") {
        markBuilt(root, "cli");
        writeFileSync(join(dist, "index.d.ts"), "export {};\n");
      }
      mkdirSync(join(source, "commands"), { recursive: true });
      writeFileSync(join(source, "index.ts"), "export {};\n");
      writeFileSync(join(source, "commands/habitat.ts"), "export {};\n");
      if (output === "complete") {
        mkdirSync(join(dist, "commands"), { recursive: true });
        for (const entry of ["commands/habitat.js", "commands/habitat.d.ts"]) {
          writeFileSync(join(dist, entry), "export {};\n");
        }
      }

      withFakeCorepack(root, () => {
        ensureWorkspaceBuild(root, "cli");
        if (verifyRestored) ensureWorkspaceBuild(root, "cli");
      });
      const expected = output === "complete" ? [] : [cliBuild(root)];
      assert.deepEqual(buildsRequested(root), expected, state);
    });
  }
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
