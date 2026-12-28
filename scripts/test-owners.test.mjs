// Regression tests for scripts/test-owners.mjs. Uses exported API on disposable fixtures only:
// never asserts on the enclosing checkout's test files, never runs target configs/scripts, and spawns only
// bounded `git` fixture commands (hooks disabled, SIGKILL on timeout). Owned temp root removed in after().

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import assert from "node:assert/strict";

import { formatHuman, parseArgs, reconcile } from "./test-owners.mjs";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "orcy-test-owners-unit-"));
after(() => {
  const r = path.resolve(TMP_ROOT);
  if (path.dirname(r) === path.resolve(os.tmpdir()) && path.basename(r).startsWith("orcy-test-owners-unit-")) {
    fs.rmSync(r, { recursive: true, force: true });
  }
});

function write(root, rel, content) {
  const dest = path.join(root, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, content);
}

function git(cwd, args) {
  const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd, encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  });
  if (r.status !== 0) throw new Error(`git fixture command failed (${args[0]}): ${r.error?.message ?? ""} ${r.stderr ?? ""}`.trim());
  return (r.stdout ?? "").trim();
}

const sha256File = (p) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const byPath = (r, p) => r.files.find((f) => f.path === p);

function workflow(extraWorkspaceLeg = "") {
  return `name: ci
on:
  pull_request:
  push:
jobs:
  test:
    name: \${{ matrix.name }} (Node \${{ matrix.node-version }})
    strategy:
      matrix:
        include:
          - name: API shard 1/2
            node-version: '24'
            shard: '1/2'
          - name: API shard 2/2
            node-version: '24'
            shard: '2/2'
    steps:
      - uses: actions/setup-node@v7
        with:
          node-version: \${{ matrix.node-version }}
      - name: Run API shard
        if: matrix.shard
        run: pnpm --filter @orcy/api test --shard=\${{ matrix.shard }}
  workspace-parts:
    name: workspace-part (\${{ matrix.name }})
    strategy:
      matrix:
        include:
          - name: ui
            covers: '@orcy/ui test'
            test: pnpm --filter @orcy/ui test
${extraWorkspaceLeg}    steps:
      - uses: actions/setup-node@v7
        with:
          node-version: '24'
      - name: Run leg tests
        run: \${{ matrix.test }}
`;
}

const MIG_WORKFLOW = `name: mig
on: [push, pull_request]
jobs:
  gate:
    name: Production migration gate (Node \${{ matrix.node-version }})
    strategy:
      matrix:
        node-version: ['24', '26']
        include:
          - node-version: '24.24.0'
            floor: true
          - node-version: '26.15.0'
            floor: true
    steps:
      - name: Production migration gate
        run: pnpm --filter @orcy/api test:production-migration
`;

function matrixCapWf(nA, nB, name) {
  return `name: mx
on: [push]
jobs:
  j:
    name: ${name}
    strategy:
      matrix:
        a: [${Array.from({ length: nA }, (_, i) => `'v${i}'`).join(", ")}]
        b: [${Array.from({ length: nB }, (_, i) => `'w${i}'`).join(", ")}]
    steps:
      - run: pnpm --filter @orcy/api run test:local
`;
}
function triggerTestWf(onBlock, name) {
  return `name: t
${onBlock}
jobs:
  j:
    name: ${name}
    steps:
      - run: pnpm --filter @orcy/api run test:local
`;
}

let seq = 0;
function makeFixture(overrides = {}) {
  const root = path.join(TMP_ROOT, `f${seq++}`);
  fs.mkdirSync(path.join(root, "packages"), { recursive: true });
  write(root, "package.json", JSON.stringify({ name: "orcy", scripts: { test: "corepack pnpm -r test" } }));
  write(root, "packages/api/package.json", JSON.stringify({
    name: "@orcy/api",
    scripts: {
      test: overrides.apiTest ?? "vitest run src/test --exclude src/test/mig.test.ts --exclude src/test/local.test.ts",
      "test:production-migration": "vitest run src/test/mig.test.ts",
      "test:local": "vitest run src/test/local.test.ts --maxWorkers=1",
    },
  }));
  write(root, "packages/api/vitest.config.ts", overrides.apiConfig ?? 'export default defineConfig({ test: { environment: "node", include: ["src/test/**/*.test.ts"] } });\n');
  write(root, "packages/ui/package.json", JSON.stringify({ name: "@orcy/ui", scripts: { test: "vitest run" } }));
  write(root, "packages/ui/vitest.config.ts", "export default defineConfig({ test: { environment: 'jsdom' } });\n");
  for (const f of ["mig.test.ts", "a.test.ts", "b.test.ts", "local.test.ts"]) write(root, `packages/api/src/test/${f}`, "// t\n");
  write(root, "packages/ui/test/ui.test.ts", "// ui\n");
  write(root, ".github/workflows/lint-and-tests.yml", overrides.workflowText ?? workflow(overrides.extraLeg ?? ""));
  write(root, ".github/workflows/production-migration.yml", MIG_WORKFLOW);
  for (const [rel, text] of Object.entries(overrides.extraWorkflows ?? {})) write(root, `.github/workflows/${rel}`, text);
  return root;
}

function branchListOn(bArr) {
  return "on:\n  pull_request:\n    branches:\n" + bArr.map((b) => `      - ${JSON.stringify(b)}\n`).join("");
}

function gateWfText(onBlock = '  pull_request:\n  push:\n') {
  return [
    'name: ci', 'on:', onBlock.replace(/\n$/, ''),
    "jobs:",
    "  workspace-parts:",
    "    name: workspace-part (${{ matrix.name }})",
    "    strategy:",
    "      matrix:",
    "        include:",
    "          - name: root scripts",
    "            covers: orcy test:scripts",
    "            test: node --test scripts/*.test.mjs",
    "          - name: ui",
    "            covers: '@orcy/ui test'",
    "            test: pnpm --filter @orcy/ui test",
    "          - name: habitat",
    "            covers: '@orcy/ui test:e2e:habitat-controls'",
    "            test: pnpm --filter @orcy/ui test:e2e:habitat-controls",
    "          - name: extraction",
    "            covers: '@orcy/api test:extraction-concurrency'",
    "            test: pnpm --filter @orcy/api run test:extraction-concurrency",
    "    steps:",
    "      - name: Run leg tests",
    "        run: ${{ matrix.test }}",
    "      - name: Covers ${{ matrix.covers }}",
    "        run: echo covers",
    "  workspace-tests:",
    "    name: Workspace tests (Node 24)",
    "    needs: workspace-parts",
    "    if: always()",
    "    steps:",
    "      - run: node scripts/workspace-gate.mjs",
    "",
  ].join('\n') + '\n';
}

function makeGateFixture(wf) {

    const root = makeFixture({ workflowText: wf });
    write(root, "package.json", JSON.stringify({ name: "orcy", scripts: { "test:scripts": "node --test scripts/*.test.mjs" } }));
    const pApi = JSON.parse(fs.readFileSync(path.join(root, "packages/api/package.json"), "utf8"));
    pApi.scripts["test:extraction-concurrency"] = "vitest run src/test/a.test.ts --maxWorkers=1";
    fs.writeFileSync(path.join(root, "packages/api/package.json"), JSON.stringify(pApi));
    const pUi = JSON.parse(fs.readFileSync(path.join(root, "packages/ui/package.json"), "utf8"));
    pUi.scripts["test:e2e:habitat-controls"] = "vitest run test/ui.test.ts";
    fs.writeFileSync(path.join(root, "packages/ui/package.json"), JSON.stringify(pUi));
    write(root, "scripts/smoke.test.mjs", "// s\n");
    return root;
}

function commitAllFixtures(root, msg) { git(root, ["add", "-A"]); git(root, ["commit", "-qm", msg]); return git(root, ["rev-parse", "HEAD"]); }

function initGitRepo(root) {
  git(root, ["init", "-q"]);
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "base"]);
  return git(root, ["rev-parse", "HEAD"]);
}

test("clean ownership: shard partition, 4-node migration matrix expected repeat, opt-in reason, no execution claim", () => {
  const r = reconcile({ root: makeFixture() });
  assert.deepEqual([r.summary.unowned, r.summary.unknown, r.summary.unexpectedOverlapFiles], [0, 0, 0]);
  const a = byPath(r, "packages/api/src/test/a.test.ts");
  const in1 = a.normalCiOwners.includes("API shard 1/2 (Node 24)");
  assert.ok(in1 !== a.normalCiOwners.includes("API shard 2/2 (Node 24)"));
  assert.equal(a.execution, "not-observed");
  assert.equal(a.caseCoverage, "unknown (not executed)");
  const mig = byPath(r, "packages/api/src/test/mig.test.ts");
  assert.equal(mig.category, "ci");
  assert.equal(mig.normalCiOwners.filter((o) => o.startsWith("Production migration gate")).length, 4);
  assert.ok(mig.overlaps.expected.length > 0 && mig.overlaps.unexpected.length === 0);
  const local = byPath(r, "packages/api/src/test/local.test.ts");
  assert.equal(local.category, "opt-in");
  assert.match(local.optInReason, /test:local/);
});

test("duplicate CI leg on the same Node version is flagged as unexpected overlap", () => {
  const dupLeg = "          - name: ui duplicate\n            covers: '@orcy/ui test'\n            test: pnpm --filter @orcy/ui test\n";
  const r = reconcile({ root: makeFixture({ extraLeg: dupLeg }) });
  const ui = byPath(r, "packages/ui/test/ui.test.ts");
  assert.equal(ui.category, "ci");
  assert.ok(ui.overlaps.unexpected.length > 0);
  assert.ok(r.findings.some((f) => f.kind === "unexpected-overlap" && f.path === ui.path));
});

test("lost CI owner and selector-driven drift vs merge-base are reported in newFindings and transitions", () => {
  const root = makeFixture();
  const base = initGitRepo(root);
  git(root, ["checkout", "-qb", "feature"]);
  git(root, ["mv", "packages/api/src/test/b.test.ts", "packages/api/src/test/bHelper.ts"]);
  const pkgFile = path.join(root, "packages/api/package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
  pkg.scripts.test = "vitest run src/test --exclude src/test/mig.test.ts --exclude src/test/local.test.ts --exclude src/test/a.test.ts";
  fs.writeFileSync(pkgFile, JSON.stringify(pkg));
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "change"]);

  const r = reconcile({ root, base, head: "HEAD" });
  assert.equal(r.comparison.status, "ok");
  assert.equal(r.comparison.mergeBase, base);
  assert.ok(r.newFindings.some((f) => f.kind === "lost-ci-owner" && f.path === "packages/api/src/test/bHelper.ts"));
  assert.ok(r.newFindings.some((f) => f.path === "packages/api/src/test/a.test.ts" && f.kind === "zero-owners"));
  assert.ok(r.comparison.selectorChanges.length > 0);
});

test("UNKNOWN selectors and out-of-subset CI step if are reported as unknown, never unowned or executed", () => {
  const badConfig = makeFixture({ apiConfig: "export default defineConfig({ test: { include: [process.env.TEST_GLOB] } });\n" });
  const r1 = reconcile({ root: badConfig });
  assert.ok(r1.unknowns.some((u) => u.source === "packages/api/vitest.config.ts"));
  const row1 = byPath(r1, "packages/api/src/test/a.test.ts");
  assert.equal(row1.category, "unknown");
  assert.ok(!r1.findings.some((f) => f.path === row1.path && (f.kind === "zero-owners" || f.kind === "no-ci-owner")));

  const root = makeFixture();
  const wfFile = path.join(root, ".github/workflows/lint-and-tests.yml");
  fs.writeFileSync(wfFile, fs.readFileSync(wfFile, "utf8").replace("if: matrix.shard", "if: ${{ github.event_name == 'schedule' }}"));
  const r2 = reconcile({ root });
  const row2 = byPath(r2, "packages/api/src/test/a.test.ts");
  assert.equal(row2.category, "unknown");
  assert.equal(row2.execution, "not-observed");
});

test("safe git snapshot ignores .gitattributes export-ignore and export-subst when reading selectors", () => {
  const root = makeFixture();
  write(root, ".gitattributes", "packages/api/vitest.config.ts export-ignore export-subst\n.github/workflows/*.yml export-ignore\npackage.json export-subst\npackages/api/package.json export-subst\n");
  write(root, "package.json", `${fs.readFileSync(path.join(root, "package.json"), "utf8").slice(0, -1)},"x-marker":"$Format:%H$"}\n`);
  const sha = initGitRepo(root);
  const r = reconcile({ root, head: sha });
  assert.equal(r.unknowns.length, 0);
  assert.equal(byPath(r, "packages/api/src/test/a.test.ts").category, "ci");
  assert.equal(byPath(r, "packages/ui/test/ui.test.ts").category, "ci");
  assert.equal(byPath(r, "packages/api/src/test/mig.test.ts").category, "ci");
});

test("safe snapshots never follow or overwrite symlinks to disposable outside targets (git and worktree)", () => {
  const root = makeFixture();
  const outsideDir = path.join(TMP_ROOT, `outside-${seq}`);
  const decoyPkg = path.join(outsideDir, "decoy-package.json");
  const decoyTest = path.join(outsideDir, "decoy.test.ts");
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(decoyPkg, JSON.stringify({ name: "@orcy/decoy", scripts: { test: "vitest run" } }));
  fs.writeFileSync(decoyTest, "// outside target\n");
  const before = [sha256File(decoyPkg), sha256File(decoyTest)];
  const outsideNames = fs.readdirSync(outsideDir).sort();

  fs.rmSync(path.join(root, "packages/api/package.json"));
  fs.symlinkSync(decoyPkg, path.join(root, "packages/api/package.json"));
  fs.symlinkSync(decoyTest, path.join(root, "packages/api/src/test/linked.test.ts"));

  for (const r of [reconcile({ root }), reconcile({ root, head: initGitRepo(root) })]) {
    const linked = byPath(r, "packages/api/src/test/linked.test.ts");
    assert.equal(linked.category, "unknown");
    assert.equal(linked.execution, "not-observed");
    assert.ok(r.unknowns.some((u) => /symlink/.test(u.reason)));
    assert.ok(r.files.every((f) => f.package !== "@orcy/decoy"), "symlinked package.json content was not read");
  }
  assert.deepEqual([sha256File(decoyPkg), sha256File(decoyTest)], before, "outside target bytes changed");
  assert.deepEqual(fs.readdirSync(outsideDir).sort(), outsideNames, "unexpected writes in outside directory");
});

test("option-like refs, oversized selector blobs and unreadable inputs are explicit, never silently accepted", (t) => {
  const root = makeFixture();
  assert.throws(() => reconcile({ root, base: "--all" }), /option-like/i);
  assert.throws(() => reconcile({ root, head: "--output=/tmp/x" }), /option-like/i);
  assert.ok(parseArgs(["--base=--all"]).error);
  assert.ok(parseArgs(["--strict"]).error);
  const nonGit = path.join(TMP_ROOT, `nongit-${seq++}`);
  fs.mkdirSync(nonGit);
  assert.equal(reconcile({ root: nonGit, base: "main" }).comparison.status, "unknown");

  // Oversized git blob (> 2 MiB selector cap) in a small package -> explicit size unknown, not defaults
  const bigRoot = makeFixture();
  const huge = `// ${"x".repeat(2 * 1024 * 1024 + 64)}\nexport default defineConfig({ test: { include: ["test/**/*.test.ts"] } });\n`;
  write(bigRoot, "packages/big/package.json", JSON.stringify({ name: "@orcy/big", scripts: { test: "vitest run" } }));
  write(bigRoot, "packages/big/vitest.config.ts", huge);
  write(bigRoot, "packages/big/test/b.test.ts", "// b\n");
  const rb = reconcile({ root: bigRoot, head: initGitRepo(bigRoot) });
  assert.ok(rb.unknowns.some((u) => u.source === "packages/big/vitest.config.ts" && /size bound/.test(u.reason)));
  assert.equal(byPath(rb, "packages/big/test/b.test.ts").category, "unknown");

  if (typeof process.getuid !== "function" || process.getuid() === 0) { t.skip("mode-bit checks require non-root user"); return; }
  // Unreadable selector workflow file -> reported unknown, not skipped
  const unreadRoot = makeFixture();
  const wf = path.join(unreadRoot, ".github/workflows/lint-and-tests.yml");
  fs.chmodSync(wf, 0o000);
  try {
    const ru = reconcile({ root: unreadRoot });
    assert.ok(ru.unknowns.some((u) => /unreadable/.test(u.reason)));
  } finally { fs.chmodSync(wf, 0o600); }
  // Unreadable directory -> walkIncomplete marks non-owned candidates unknown, never silently clean
  const dirRoot = makeFixture();
  const sub = path.join(dirRoot, "packages/api/src/test/hidden");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, "h.test.ts"), "// h\n");
  fs.chmodSync(sub, 0o000);
  try {
    const rd = reconcile({ root: dirRoot });
    assert.ok(rd.unknowns.some((u) => /unreadable directory/.test(u.reason)));
  } finally { fs.chmodSync(sub, 0o700); }
});

test("job if and trigger paths: disabled jobs skipped, unknown conditions not counted, gate never synthesizes green", () => {
  // Non-test job with if: always() is ignored (real repo workspace-tests pattern)
  const alwaysWf = `${workflow()}  workspace-tests:\n    name: Workspace tests (Node 24)\n    needs: workspace-parts\n    if: always()\n    steps:\n      - run: node scripts/workspace-gate.mjs\n`;
  assert.ok(alwaysWf.includes("  workspace-tests:\n    name: Workspace tests (Node 24)\n") && alwaysWf.includes("    if: always()\n"), "alwaysWf fixture must really add non-test job with if: always()");
  const rAlways = reconcile({ root: makeFixture({ workflowText: alwaysWf }) });
  assert.equal(rAlways.unknowns.length, 0);

  const disabledRoot = makeFixture({ workflowText: workflow().replace("    steps:\n      - uses: actions/setup-node@v7\n        with:\n          node-version: ${{ matrix.node-version }}", "    if: false\n    steps:\n      - uses: actions/setup-node@v7\n        with:\n          node-version: ${{ matrix.node-version }}") });
  const rOff = reconcile({ root: disabledRoot });
  assert.ok(!rOff.unknowns.some((u) => /job if/.test(u.reason)), "if: false is deterministic skip, not unknown");
  assert.ok(byPath(rOff, "packages/api/src/test/a.test.ts").normalCiOwners.every((o) => !o.startsWith("API shard")), "disabled job not a CI owner");

  const condWf = workflow().replace("  test:\n    name:", "  test:\n    if: ${{ github.event_name == 'schedule' }}\n    name:");
  const rCond = reconcile({ root: makeFixture({ workflowText: condWf }) });
  assert.ok(rCond.unknowns.some((u) => /job if outside subset/.test(u.reason)));
  const condRow = byPath(rCond, "packages/api/src/test/a.test.ts");
  assert.equal(condRow.category, "unknown");
  assert.ok(condRow.normalCiOwners.every((o) => !o.startsWith("API shard")));

  const pathsWf = workflow().replace("on:\n  pull_request:\n  push:\n", "on:\n  pull_request:\n    paths: ['docs/**']\n");
  const rPaths = reconcile({ root: makeFixture({ workflowText: pathsWf }) });
  assert.ok(rPaths.unknowns.some((u) => /trigger paths/.test(u.reason)));
  assert.equal(byPath(rPaths, "packages/api/src/test/a.test.ts").category, "unknown");
  assert.ok(byPath(rPaths, "packages/api/src/test/a.test.ts").normalCiOwners.every((o) => !o.startsWith("API shard")));

  const gateWf = gateWfText();
  const okRoot = makeGateFixture(gateWf);
  const rOkGate = reconcile({ root: okRoot });
  assert.equal(rOkGate.workspaceGate.ok, true);
  assert.equal(rOkGate.workspaceGate.runsOnMainStatus, 'runs');
  const stepOffWf = gateWf.replace("      - name: Run leg tests\n", "      - name: Run leg tests\n        if: false\n");
  const rStepOff = reconcile({ root: makeGateFixture(stepOffWf) });
  assert.equal(rStepOff.workspaceGate.ok, false);
  assert.ok(rStepOff.workspaceGate.problems.some((p) => /Run leg tests/.test(p)));
  const jobOffWf = gateWf.replace("    name: workspace-part (${{ matrix.name }})\n", "    name: workspace-part (${{ matrix.name }})\n    if: false\n");
  assert.equal(reconcile({ root: makeGateFixture(jobOffWf) }).workspaceGate.ok, false);
});

test("uncertain CI selections scope unknown to affected scope: Playwright config, missing -c, quotes, matrix.exclude, opt-in", () => {
  // Bad Playwright config (project-level testMatch) -> Playwright-only file unknown, confirmed API shards stay ci
  const pwRoot = makeFixture();
  write(pwRoot, "packages/ui/vitest.config.ts", "export default defineConfig({ test: { exclude: ['e2e/**', 'node_modules/**'] } });\n");
  write(pwRoot, "packages/ui/playwright.bad.config.ts", "export default defineConfig({\n  testDir: './e2e',\n  projects: [{ testMatch: ['p.spec.ts'] }],\n});\n");
  write(pwRoot, "packages/ui/e2e/p.spec.ts", "// p\n");
  const rPw = reconcile({ root: pwRoot });
  assert.equal(byPath(rPw, "packages/ui/e2e/p.spec.ts").category, "unknown");
  assert.ok(!rPw.findings.some((f) => f.path === "packages/ui/e2e/p.spec.ts" && f.kind === "zero-owners"));
  assert.equal(byPath(rPw, "packages/api/src/test/a.test.ts").category, "ci");

  // Missing vitest -c target in CI exec step -> uncertain scope, not silently unowned
  const missCi = "name: extra\non: [push, pull_request]\njobs:\n  j:\n    name: extra vitest\n    steps:\n      - run: pnpm --filter @orcy/ui exec vitest run -c missing-vitest.ts\n";
  const missRoot = makeFixture({ extraWorkflows: { "extra-ci.yml": missCi } });
  write(missRoot, "packages/ui/vitest.config.ts", "export default defineConfig({ test: { exclude: ['e2e/**', 'node_modules/**'] } });\n");
  write(missRoot, "packages/ui/e2e/miss-pw.spec.ts", "// m\n");
  const rMiss = reconcile({ root: missRoot });
  assert.ok(rMiss.unknowns.some((u) => /vitest discovery unknown|vitest config|missing-vitest/.test(u.reason)));
  assert.equal(byPath(rMiss, "packages/ui/e2e/miss-pw.spec.ts").category, "unknown");

  // Quoted pnpm --filter in CI -> scoped to that package; unrelated confirmed CI files stay ci
  const quoteWf = "name: q\non: [push, pull_request]\njobs:\n  q:\n    name: qjob\n    steps:\n      - run: pnpm --filter '@orcy/ui' test:e2e:only\n";
  const qRoot = makeFixture({ extraWorkflows: { "quote-ci.yml": quoteWf } });
  const qp = JSON.parse(fs.readFileSync(path.join(qRoot, "packages/ui/package.json"), "utf8"));
  qp.scripts["test:e2e:only"] = "vitest run --config vitest.q.config.ts";
  fs.writeFileSync(path.join(qRoot, "packages/ui/package.json"), JSON.stringify(qp));
  write(qRoot, "packages/ui/vitest.q.config.ts", 'export default defineConfig({ test: { include: ["qonly.test.ts"] } });\n');
  write(qRoot, "packages/ui/vitest.config.ts", "export default defineConfig({ test: { exclude: ['qonly.test.ts', 'node_modules/**'] } });\n");
  write(qRoot, "packages/ui/qonly.test.ts", "// q\n");
  const rQ = reconcile({ root: qRoot });
  assert.ok(rQ.unknowns.some((u) => /quoted shell syntax/.test(u.reason)));
  assert.equal(byPath(rQ, "packages/ui/qonly.test.ts").category, "unknown");
  assert.equal(byPath(rQ, "packages/api/src/test/a.test.ts").category, "ci");

  // matrix.exclude on a CI job with filters -> scoped uncertainty, matrix unknown visible
  const mxWf = "name: m\non: [push, pull_request]\njobs:\n  m:\n    name: mjob\n    strategy:\n      matrix:\n        node: ['24']\n        exclude:\n          - node: '24'\n    steps:\n      - run: pnpm --filter @orcy/ui exec vitest run --config vitest.mx.config.ts\n";
  const mRoot = makeFixture({ extraWorkflows: { "mx-ci.yml": mxWf } });
  write(mRoot, "packages/ui/vitest.mx.config.ts", 'export default defineConfig({ test: { include: ["mxonly.test.ts"] } });\n');
  write(mRoot, "packages/ui/vitest.config.ts", "export default defineConfig({ test: { exclude: ['mxonly.test.ts', 'node_modules/**'] } });\n");
  write(mRoot, "packages/ui/mxonly.test.ts", "// m\n");
  const rMx = reconcile({ root: mRoot });
  assert.ok(rMx.unknowns.some((u) => /matrix shape/.test(u.reason)));
  assert.equal(byPath(rMx, "packages/ui/mxonly.test.ts").category, "unknown");

  // Opt-in file under path-filtered CI that selects it -> unknown (not opt-in claiming no CI leg runs it)
  const optWf = "name: p\non:\n  pull_request:\n    paths: ['docs/**']\njobs:\n  p:\n    name: pjob\n    steps:\n      - run: pnpm --filter @orcy/api run test:local\n";
  const rOpt = reconcile({ root: makeFixture({ extraWorkflows: { "paths-ci.yml": optWf } }) });
  const optRow = byPath(rOpt, "packages/api/src/test/local.test.ts");
  assert.equal(optRow.category, "unknown");
  assert.match(optRow.optInReason, /CI state uncertain/);
});

test("numeric setup-node version and config.testMatch overwrite vs self-reference append", () => {
  const numWf = "name: n\non: [push]\njobs:\n  n:\n    name: numnode\n    steps:\n      - uses: actions/setup-node@v7\n        with:\n          node-version: 24\n      - run: pnpm --filter @orcy/ui test\n";
  const rNum = reconcile({ root: makeFixture({ extraWorkflows: { "num-ci.yml": numWf } }) });
  assert.ok(rNum.unknowns.every((u) => !u.source.includes("num-ci.yml")), "numeric node-version 24 must not crash or become unknown");
  const uiRow = byPath(rNum, "packages/ui/test/ui.test.ts");
  assert.ok(uiRow.ciSelections.some((c) => c.leg === "numnode" && c.nodeVersion === "24"));

  const root = makeFixture();
  write(root, "packages/ui/e2e/only-one.spec.ts", "// 1\n");
  write(root, "packages/ui/e2e/other.spec.ts", "// 2\n");
  write(root, "packages/ui/e2e/base.spec.ts", "// b\n");
  write(root, "packages/ui/e2e/extra.spec.ts", "// e\n");
  write(root, "packages/ui/playwright.over.config.ts", "const config = defineConfig({ testDir: './e2e' });\nconfig.testMatch = ['only-one.spec.ts'];\nexport default config;\n");
  write(root, "packages/ui/playwright.app.config.ts", "const config = defineConfig({ testDir: './e2e', testMatch: ['base.spec.ts'] });\nconfig.testMatch = [config.testMatch as string[], 'extra.spec.ts'].flat();\nexport default config;\n");
  const r = reconcile({ root });
  assert.deepEqual(byPath(r, "packages/ui/e2e/only-one.spec.ts").discoveredBy.filter((d) => d.includes("playwright.over")), ["packages/ui/playwright.over.config.ts"]);
  assert.ok(!byPath(r, "packages/ui/e2e/other.spec.ts").discoveredBy.includes("packages/ui/playwright.over.config.ts"), "overwrite must not keep default testMatch");
  const appDisc = byPath(r, "packages/ui/e2e/base.spec.ts").discoveredBy;
  assert.ok(appDisc.includes("packages/ui/playwright.app.config.ts") && byPath(r, "packages/ui/e2e/extra.spec.ts").discoveredBy.includes("packages/ui/playwright.app.config.ts"));
});

test("vitest unmodeled flags, missing trailing --exclude and negated --exclude surface unknown instead of silent pool changes", () => {
  const r1 = reconcile({ root: makeFixture({ apiTest: "vitest run --reporter dot src/test --exclude src/test/mig.test.ts" }) });
  assert.ok(r1.unknowns.some((u) => /unmodeled vitest flag '--reporter'/.test(u.reason)));
  const row1 = byPath(r1, "packages/api/src/test/a.test.ts");
  assert.equal(row1.category, "unknown");
  assert.equal(byPath(r1, "packages/api/src/test/mig.test.ts").category, "ci", "migration files confirmed by separate clean workflow stay ci");

  const r2 = reconcile({ root: makeFixture({ apiTest: "vitest run src/test --exclude src/test/b.test.ts --exclude" }) });
  assert.ok(r2.unknowns.some((u) => /missing value for --exclude/.test(u.reason)));
  assert.equal(byPath(r2, "packages/api/src/test/a.test.ts").category, "unknown");

  const r3 = reconcile({ root: makeFixture({ apiTest: "vitest run src/test --exclude=!src/test/a.test.ts" }) });
  assert.ok(r3.unknowns.some((u) => /negated --exclude/.test(u.reason)));
  assert.equal(byPath(r3, "packages/api/src/test/a.test.ts").category, "unknown");
});

test("findingKey detail uniqueness, --path unknown visibility, selectorSummary accuracy, copy labels and exec overlap tightening", () => {
  const root = makeFixture();
  write(root, "packages/api/src/test/a.test.ts", Array.from({ length: 50 }, (_, i) => `// line ${i}`).join("\n") + "\n");
  const baseWf = workflow().replace("        if: matrix.shard\n", "        if: ${{ github.event_name == 'schedule' }}\n");
  fs.writeFileSync(path.join(root, ".github/workflows/lint-and-tests.yml"), baseWf);
  const base = initGitRepo(root);
  git(root, ["checkout", "-qb", "feature"]);

  // Copy an existing file (plus small edit to source so git reports C under -M -C) -> added, never renamed away
  fs.copyFileSync(path.join(root, "packages/api/src/test/a.test.ts"), path.join(root, "packages/api/src/test/copy.test.ts"));
  fs.appendFileSync(path.join(root, "packages/api/src/test/a.test.ts"), "// touch source\n");
  fs.writeFileSync(path.join(root, "packages/api/src/test/dang.test.ts"), "// d\n");
  const pkgFile = path.join(root, "packages/api/package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
  pkg.scripts["test:dang"] = "vitest run src/test/does-not-exist-anywhere.test.ts";
  fs.writeFileSync(pkgFile, JSON.stringify(pkg));

  // New distinct selector-unknown in a second workflow + `&&` step change + job.if + on.paths
  write(root, ".github/workflows/second.yml", "name: s\non: [push]\njobs:\n  s:\n    name: sjob\n    if: ${{ github.event_name == 'schedule' }}\n    steps:\n      - run: pnpm --filter @orcy/ui test\n");
  const wfPath = path.join(root, ".github/workflows/lint-and-tests.yml");
  const wf2 = fs.readFileSync(wfPath, "utf8")
    .replace("run: pnpm --filter @orcy/api test --shard=${{ matrix.shard }}", "run: pnpm build && pnpm --filter @orcy/api test --shard=${{ matrix.shard }}")
    .replace("  push:\n", "  push:\n    paths: ['packages/**']\n");
  fs.writeFileSync(wfPath, wf2);
  // Add a UI spec without touching any config -> selectorChanges must not report config drift from discovery count
  write(root, "packages/ui/e2e/added-without-config-change.spec.ts", "// new spec\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "head"]);

  const r = reconcile({ root, base, head: "HEAD" });
  assert.ok(r.newFindings.some((f) => f.kind === "dangling-selector-target" && /does-not-exist-anywhere/.test(f.detail)), "new dangling finding not hidden by base unknown collision");
  assert.ok(r.newFindings.some((f) => f.kind === "selector-unknown" && f.detail.includes("second.yml")), "new selector-unknown not hidden by base selector-unknown");
  assert.ok(!r.comparison.selectorChanges.some((s) => s.startsWith("config ")), `no spurious config selectorChanges: ${r.comparison.selectorChanges}`);
  assert.ok(r.comparison.selectorChanges.some((s) => s.includes(".github/workflows/lint-and-tests.yml on")), "trigger on change tracked");
  assert.ok(r.comparison.selectorChanges.some((s) => s.includes("lint-and-tests.yml job test")), "job matrix/if/step change tracked");

  assert.ok(/^C\d*\t/m.test(git(root, ["diff", "--name-status", "-M", "-C", base, "HEAD"])), "fixture diff emits a git C copy record");
  const copyTr = r.transitions.find((t) => t.path === "packages/api/src/test/copy.test.ts");
  assert.ok(copyTr && copyTr.change === "added" && copyTr.oldPath === null, `copy must be added transition, got ${JSON.stringify(copyTr)}`);
  assert.ok(r.transitions.every((t) => !(t.oldPath === "packages/api/src/test/a.test.ts" && t.change === "renamed")));

  const filtered = reconcile({ root, paths: ["packages/api/src/test/local.test.ts"] });
  assert.equal(filtered.files.length, 1);
  assert.ok(filtered.unknowns.length > 0);
  assert.ok(filtered.findings.some((f) => f.path === null && f.kind === "selector-unknown"), "--path keeps global selector-unknown findings");
  assert.ok(formatHuman(filtered).includes("Selector unknowns ("), "human output lists unknowns with --path");

  // exec overlap tightening: two non-proof exec commands covering one file on same Node -> unexpected; named proof step -> expected
  const execRoot = makeFixture();
  write(execRoot, ".github/workflows/proofs.yml", `name: proofs
on: [push]
jobs:
  p:
    name: proof runs
    steps:
      - name: Ad hoc exec A
        run: pnpm --filter @orcy/api exec vitest run src/test/a.test.ts
      - name: Ad hoc exec B
        run: pnpm --filter @orcy/api exec vitest run ./src/test/a.test.ts
`);
  const rExec = reconcile({ root: execRoot });
  assert.ok(byPath(rExec, "packages/api/src/test/a.test.ts").overlaps.unexpected.length > 0, "two distinct ad-hoc exec commands at same Node flagged unexpected");
  assert.ok(byPath(rExec, "packages/api/src/test/a.test.ts").normalCiOwners.length >= 2);
});

test("matrix.<key> truthiness conditions and negated --filter uncertainty scoping do not blanket unrelated scopes", () => {
  const wf = workflow().replace("          - name: API shard 1/2\n            node-version: '24'\n            shard: '1/2'", "          - name: API shard 1/2\n            node-version: '24'\n            shard: '1/2'\n          - name: workspace only leg\n            node-version: '24'\n            workspace: true");
  const wf2 = wf.replace("      - name: Run API shard\n", "      - name: Workspace extra\n        if: matrix.workspace\n        run: pnpm --filter @orcy/api run test:local\n      - name: Run API shard\n");
  const r1 = reconcile({ root: makeFixture({ workflowText: wf2 }) });
  assert.ok(!r1.unknowns.some((u) => u.reason.includes("matrix.workspace")), "matrix.workspace condition is modeled");
  assert.ok(byPath(r1, "packages/api/src/test/local.test.ts").normalCiOwners.some((o) => o.includes("workspace only leg")));

  const qNeg = "name: n\non: [push]\njobs:\n  q:\n    name: qneg\n    steps:\n      - run: pnpm -r --filter '!@orcy/api' --filter '!orcy' run test:orphan\n";
  const root = makeFixture({ extraWorkflows: { "qneg.yml": qNeg } });
  write(root, "scripts/local-only.test.mjs", "// root script local-only\n");
  const pkgRoot = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  pkgRoot.scripts["test:local-scripts"] = "node --test scripts/local-only.test.mjs";
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(pkgRoot));
  const apiPkg = JSON.parse(fs.readFileSync(path.join(root, "packages/api/package.json"), "utf8"));
  apiPkg.scripts["test:local-api-only"] = "vitest run --config vitest.local-only.config.ts";
  fs.writeFileSync(path.join(root, "packages/api/package.json"), JSON.stringify(apiPkg));
  write(root, "packages/api/vitest.local-only.config.ts", 'export default defineConfig({ test: { include: ["src/local-only-api.test.ts"] } });\n');
  write(root, "packages/api/src/local-only-api.test.ts", "// api local only\n");
  write(root, "packages/ui/vitest.config.ts", "export default defineConfig({ test: { exclude: ['orphan/**', 'node_modules/**'] } });\n");
  write(root, "packages/ui/orphan/orphan-ui.test.ts", "// ui orphan\n");

  const r = reconcile({ root });
  assert.ok(r.unknowns.some((u) => /quoted shell syntax/.test(u.reason)));
  assert.equal(byPath(r, "scripts/local-only.test.mjs").category, "opt-in", "root orcy-excluded script is NOT blanketed unknown");
  assert.equal(byPath(r, "packages/api/src/local-only-api.test.ts").category, "opt-in", "@orcy/api-excluded file is NOT blanketed unknown");
  assert.equal(byPath(r, "packages/ui/orphan/orphan-ui.test.ts").category, "unknown", "non-excluded @orcy/ui file IS in the uncertain scope");
});

test("matrix leg cap (256) bounds before expansion: 256 legs modeled, excess yields scoped unknown and never green gate", () => {
  const r256 = reconcile({ root: makeFixture({ extraWorkflows: { "mx256.yml": matrixCapWf(16, 16, "cap-exact-256") } }) });
  assert.ok(!r256.unknowns.some((u) => /256-leg modeled cap/.test(u.reason)), "exactly 256 legs is within cap");
  assert.ok(byPath(r256, "packages/api/src/test/local.test.ts").normalCiOwners.some((o) => o.includes("cap-exact-256")));

  const rOver = reconcile({ root: makeFixture({ extraWorkflows: { "mx400.yml": matrixCapWf(20, 20, "cap-over-400") } }) });
  assert.ok(rOver.unknowns.some((u) => /matrix exceeds 256-leg modeled cap/.test(u.reason)), "cap unknown recorded");
  const rowA = byPath(rOver, "packages/api/src/test/local.test.ts");
  assert.equal(rowA.category, "unknown", "affected package file without other clean CI becomes unknown, not ci from excess job");
  assert.ok(rowA.normalCiOwners.every((o) => !o.includes("cap-over-400")), "excess job never contributes confirmed CI owners");
  assert.equal(byPath(rOver, "packages/ui/test/ui.test.ts").category, "ci", "unrelated confirmed package stays ci");

  // workspaceGate synthesis with oversized workspace-part matrix must fail closed, never synthesize green
  const baseGateWf = `name: ci
on: [push, pull_request]
jobs:
  workspace-parts:
    name: workspace-part (\${{ matrix.name }})
    strategy:
      matrix:
        x: [${Array.from({ length: 20 }, (_, i) => `'x${i}'`).join(", ")}]
        y: [${Array.from({ length: 20 }, (_, i) => `'y${i}'`).join(", ")}]
        include:
          - name: root scripts
            covers: orcy test:scripts
            test: node --test scripts/*.test.mjs
    steps:
      - name: Run leg tests
        run: echo not-test
  workspace-tests:
    name: Workspace tests (Node 24)
    needs: workspace-parts
    if: always()
    steps:
      - run: node scripts/workspace-gate.mjs
`;
  const rGate = reconcile({ root: makeFixture({ workflowText: baseGateWf }) });
  assert.equal(rGate.workspaceGate.ok, false);
  assert.ok(rGate.workspaceGate.problems.some((p) => /matrix not statically expandable/.test(p)));
});

test("trigger main-branch subset: non-main literal branches and tag-only pushes skipped; unfamiliar filters uncertain unless independent main trigger", () => {
  const rNonMain = reconcile({ root: makeFixture({ extraWorkflows: { "dev-only.yml": triggerTestWf("on:\n  push:\n    branches: [develop, staging]\n  pull_request:\n    branches: [develop]\n", "dev-only-leg") } }) });
  assert.ok(rNonMain.unknowns.every((u) => !u.source.includes("dev-only.yml")), "literal non-main branches are deterministic skip, not unknown");
  assert.ok(byPath(rNonMain, "packages/api/src/test/local.test.ts").normalCiOwners.every((o) => !o.includes("dev-only-leg")));
  assert.equal(byPath(rNonMain, "packages/api/src/test/local.test.ts").category, "opt-in", "file not claimed owned by non-main workflow");

  const rTagOnly = reconcile({ root: makeFixture({ extraWorkflows: { "tags.yml": triggerTestWf("on:\n  push:\n    tags: ['v*']\n", "tag-only-leg") } }) });
  assert.ok(rTagOnly.unknowns.every((u) => !u.source.includes("tags.yml")), "tag-only push produces no trigger unknown");
  assert.ok(byPath(rTagOnly, "packages/api/src/test/local.test.ts").normalCiOwners.every((o) => !o.includes("tag-only-leg")));

  for (const [fname, onBlock] of [
    ["br-pat.yml", "on:\n  pull_request:\n    branches: ['release/*']\n"],
    ["br-ign.yml", "on:\n  pull_request:\n    branches-ignore: [main]\n"],
  ]) {
    const r = reconcile({ root: makeFixture({ extraWorkflows: { [fname]: triggerTestWf(onBlock, "restricted-leg") } }) });
    assert.ok(r.unknowns.some((u) => u.source.includes(fname) && /outside literal main subset/.test(u.reason)), `${fname} reported unknown`);
    const row = byPath(r, "packages/api/src/test/local.test.ts");
    assert.ok(row.normalCiOwners.every((o) => !o.includes("restricted-leg")), `${fname} not credited as confirmed owner`);
    assert.equal(row.category, "unknown", `${fname} restricted-only selection leaves file uncertain`);
  }

  // Independent supported main trigger alongside tag-only push or non-main pull_request -> credited on main, no trigger unknown
  const rIndep = reconcile({ root: makeFixture({ extraWorkflows: { "indep.yml": triggerTestWf("on:\n  push:\n    tags: ['v*']\n  pull_request:\n    branches: [main]\n", "indep-leg") } }) });
  assert.ok(rIndep.unknowns.every((u) => !u.source.includes("indep.yml")));
  assert.ok(byPath(rIndep, "packages/api/src/test/local.test.ts").normalCiOwners.some((o) => o.includes("indep-leg")));
  assert.equal(byPath(rIndep, "packages/api/src/test/local.test.ts").category, "ci");

  // Main has branches: [main] already covered by makeFixture clean baseline; literal ['main', 'feat-*'] union also reaches main
  const rUnion = reconcile({ root: makeFixture({ extraWorkflows: { "union.yml": triggerTestWf("on:\n  push:\n    branches: [main, 'feat-*']\n", "union-leg") } }) });
  assert.ok(rUnion.unknowns.every((u) => !u.source.includes("union.yml")), "exact 'main' entry reaches main despite other glob entries in union list");
  assert.ok(byPath(rUnion, "packages/api/src/test/local.test.ts").normalCiOwners.some((o) => o.includes("union-leg")));
  // paths filter on pull_request WITH an independent unconditional push-to-main trigger is credited (brief clause)
  const rMixed = reconcile({ root: makeFixture({ extraWorkflows: { "mixed.yml": triggerTestWf("on:\n  pull_request:\n    paths: ['docs/**']\n  push:\n    branches: [main]\n", "mixed-leg") } }) });
  assert.ok(rMixed.unknowns.every((u) => !u.source.includes("mixed.yml")));
  assert.ok(byPath(rMixed, "packages/api/src/test/local.test.ts").normalCiOwners.some((o) => o.includes("mixed-leg")));

  // Negation/escape patterns fail closed to unknown BEFORE crediting literal 'main' (no glob parser)
  for (const [tag, list] of [
    ["neg-exact", ["main", "!main"]],
    ["neg-glob", ["main", "!ma*"]],
    ["only-neg", ["!main"]],
    ["extglob-plus", ["+(main)"]],
    ["extglob-at", ["@(main)"]],
    ["brace", ["{main,develop}"]],
    ["escaped", ["m\\ain"]],
    ["escaped-with-main", ["main", "m\\ain"]],
  ]) {
    const r = reconcile({ root: makeFixture({ extraWorkflows: { [`${tag}.yml`]: triggerTestWf(branchListOn(list), `${tag}-leg`) } }) });
    assert.ok(r.unknowns.some((u) => u.source.includes(`${tag}.yml`) && /outside literal main subset/.test(u.reason)), `${tag}: expected trigger unknown for ${JSON.stringify(list)}`);
    const row = byPath(r, "packages/api/src/test/local.test.ts");
    assert.ok(row.normalCiOwners.every((o) => !o.includes(`${tag}-leg`)), `${tag}: must not be credited as confirmed owner`);
    assert.equal(row.category, "unknown", `${tag}: row must be unknown, not opt-in/unowned/ci`);
  }

  // Negated pull_request branches but independent unconditional push [main] on SAME workflow -> still credited via push main trigger
  const rNegIndep = reconcile({ root: makeFixture({ extraWorkflows: { "neg-indep.yml": triggerTestWf("on:\n  pull_request:\n    branches: [main, '!ma*']\n  push:\n    branches: [main]\n", "neg-indep-leg") } }) });
  assert.ok(rNegIndep.unknowns.every((u) => !u.source.includes("neg-indep.yml")), "independent unconditional push [main] keeps workflow credited");
  assert.ok(byPath(rNegIndep, "packages/api/src/test/local.test.ts").normalCiOwners.some((o) => o.includes("neg-indep-leg")));

  // workspaceGate reporting distinguishes structural check from whether it runs on main
  const wgRuns = reconcile({ root: makeGateFixture(gateWfText()) });
  assert.equal(wgRuns.workspaceGate.runsOnMain, true);
  assert.equal(wgRuns.workspaceGate.runsOnMainStatus, "runs");
  assert.equal(wgRuns.workspaceGate.scope, "structural-leg-check");
  assert.ok(formatHuman(wgRuns).includes("structural leg check only; main-branch trigger: runs"));

  const wgNoMain = reconcile({ root: makeGateFixture(gateWfText("  pull_request:\n    branches: [develop]\n  push:\n    branches: [develop]\n")) });
  assert.equal(wgNoMain.workspaceGate.applicable, true, "structurally invokes workspace-gate");
  assert.equal(wgNoMain.workspaceGate.ok, true, "structural leg coverage is consistent");
  assert.equal(wgNoMain.workspaceGate.runsOnMain, false, "never runs on main for develop-only literal branches");
  assert.equal(wgNoMain.workspaceGate.runsOnMainStatus, "does-not-run");
  assert.ok(formatHuman(wgNoMain).includes("main-branch trigger: does-not-run"));
  assert.ok(wgNoMain.files.every((f) => !f.normalCiOwners.some((o) => o.includes("workspace-part"))), "branch-only lint workflow must not contribute CI owners");

  const wgUncMain = reconcile({ root: makeGateFixture(gateWfText("  pull_request:\n    branches: ['rel/*']\n")) });
  assert.equal(wgUncMain.workspaceGate.ok, true, "structural check independent of trigger uncertainty");
  assert.equal(wgUncMain.workspaceGate.runsOnMain, null);
  assert.equal(wgUncMain.workspaceGate.runsOnMainStatus, "uncertain");
  assert.ok(formatHuman(wgUncMain).includes("main-branch trigger: uncertain"));
});

function ciRunWf(runText, { name = "edge-leg", jobExtra = "" } = {}) {
  const body = runText.split("\n").map((l) => `          ${l}`).join("\n");
  return `name: edge\non: [push, pull_request]\njobs:\n  e:\n    name: ${name}\n${jobExtra}    steps:\n      - name: edge step\n        run: |\n${body}\n`;
}

function setApiScript(root, name, val) {
  const f = path.join(root, "packages/api/package.json");
  const p = JSON.parse(fs.readFileSync(f, "utf8"));
  p.scripts[name] = val;
  fs.writeFileSync(f, JSON.stringify(p));
}

function writeRootLocalOnly(root, rel = "scripts/root-local-only.test.mjs") {
  write(root, rel, "// root local only\n");
  const f = path.join(root, "package.json");
  const p = JSON.parse(fs.readFileSync(f, "utf8"));
  p.scripts["test:root-local-only"] = `node --test ${rel}`;
  fs.writeFileSync(f, JSON.stringify(p));
}

function makeUiOrphan(root) {
  write(root, "packages/ui/vitest.config.ts", "export default defineConfig({ test: { exclude: ['orphan/**', 'node_modules/**'] } });\n");
  write(root, "packages/ui/orphan/orphan-u.test.ts", "// ui orphan\n");
  return "packages/ui/orphan/orphan-u.test.ts";
}

test("table: unsupported CI shell continuations/operators/prefixes, pnpm -- and non-test scripts abstain; app --test and build-only are not candidates", () => {
  const A = "packages/api/src/test/local.test.ts";
  const rows = [
    { id: "line-continuation", run: "pnpm --filter @orcy/api run test:local \\\n  --maxWorkers=1", re: /shell line continuation/, expectUnknown: true },
    { id: "or-true", run: "pnpm --filter @orcy/api run test:local || true", re: /unsupported shell operator/, expectUnknown: true },
    { id: "pipe-tee", run: "pnpm --filter @orcy/api run test:local | tee out.log", re: /unsupported shell operator/, expectUnknown: true },
    { id: "semicolon-set", run: "set -e; pnpm --filter @orcy/api run test:local", re: /unsupported shell operator/, expectUnknown: true },
    { id: "redirect", run: "pnpm --filter @orcy/api run test:local > out.log", re: /unsupported shell operator/, expectUnknown: true },
    { id: "env-prefix", run: "CI=true pnpm --filter @orcy/api run test:local", re: /env prefix assignment/, expectUnknown: true },
    { id: "non-test-e2e-script", run: "pnpm --filter @orcy/api run e2e", re: /outside supported command subset/, expectUnknown: true, setup: (root) => setApiScript(root, "e2e", "vitest run src/test/local.test.ts") },
    { id: "pnpm-dashdash", run: "pnpm --filter @orcy/api run test:local -- --shard=1/2", re: /ambiguous pnpm '--'/, expectUnknown: true },
    { id: "app-node-test", run: "node scripts/tool.mjs --test", re: null, expectUnknown: false, setup: (root) => write(root, "scripts/tool.mjs", "// app\n") },
    { id: "build-only", run: "pnpm --filter '@orcy/api...' build", re: null, expectUnknown: false },
  ];
  for (const row of rows) {
    const root = makeFixture({ extraWorkflows: { "edge.yml": ciRunWf(row.run) } });
    row.setup?.(root);
    const r = reconcile({ root });
    const edgeUnknowns = r.unknowns.filter((u) => u.source.includes("edge.yml"));
    if (row.re) assert.ok(edgeUnknowns.some((u) => row.re.test(u.reason)), `${row.id}: expected ${row.re} in ${JSON.stringify(edgeUnknowns)}`);
    else assert.equal(edgeUnknowns.length, 0, `${row.id}: non-candidate must add no unknowns: ${JSON.stringify(edgeUnknowns)}`);
    const rowA = byPath(r, A);
    assert.ok(rowA.normalCiOwners.every((o) => !o.includes("edge-leg")), `${row.id}: edge job never a confirmed owner`);
    assert.equal(rowA.category, row.expectUnknown ? "unknown" : "opt-in", `${row.id}: category got ${rowA.category}`);
  }
});

test("table: Playwright and node --test unmodeled flags/directory args fail closed to unknown", () => {
  const rows = [
    { id: "pw-project", run: "pnpm --filter @orcy/ui exec playwright test -c playwright.pw.config.ts --project chromium", re: /unmodeled playwright flag '--project'/ },
    { id: "pw-grep-inline", run: "pnpm --filter @orcy/ui exec playwright test -c playwright.pw.config.ts --grep=@smoke", re: /unmodeled playwright flag '--grep'/ },
    { id: "pw-dangling-config", run: "pnpm --filter @orcy/ui exec playwright test -c", re: /missing value for -c/ },
    { id: "pw-workers", run: "pnpm --filter @orcy/ui exec playwright test -c playwright.pw.config.ts --workers 1", re: /unmodeled playwright flag '--workers'/ },
  ];
  for (const row of rows) {
    const root = makeFixture();
    write(root, "packages/ui/playwright.pw.config.ts", "export default defineConfig({ testDir: './e2e', testMatch: ['pw-only.spec.ts'] });\n");
    write(root, "packages/ui/vitest.config.ts", "export default defineConfig({ test: { exclude: ['e2e/**', 'node_modules/**'] } });\n");
    const target = "packages/ui/e2e/pw-only.spec.ts";
    write(root, target, "// pw\n");
    assert.equal(byPath(reconcile({ root }), target).category, "opt-in", `${row.id}: baseline is opt-in from local PW config`);
    write(root, ".github/workflows/pw-edge.yml", ciRunWf(row.run));
    const r = reconcile({ root });
    assert.ok(r.unknowns.some((u) => u.source.includes("pw-edge.yml") && row.re.test(u.reason)), `${row.id}: expected ${row.re}`);
    assert.equal(byPath(r, target).category, "unknown", `${row.id}: target must be unknown`);
  }

  const nodeRows = [
    { id: "node-reporter", run: "node --test --test-reporter spec scripts/*.test.mjs", re: /unmodeled node --test flag '--test-reporter'/ },
    { id: "node-import", run: "node --test --import tsx scripts/*.test.mjs", re: /unmodeled node --test flag '--import'/ },
    { id: "node-dir-arg", run: "node --test scripts/", re: /directory argument 'scripts\/'/ },
  ];
  for (const row of nodeRows) {
    const root = makeFixture();
    writeRootLocalOnly(root);
    assert.equal(byPath(reconcile({ root }), "scripts/root-local-only.test.mjs").category, "opt-in");
    write(root, ".github/workflows/node-edge.yml", ciRunWf(row.run));
    const r = reconcile({ root });
    assert.ok(r.unknowns.some((u) => u.source.includes("node-edge.yml") && row.re.test(u.reason)), `${row.id}: expected ${row.re} in ${JSON.stringify(r.unknowns.filter((u) => u.source.includes("node-edge.yml")))}`);
    assert.equal(byPath(r, "scripts/root-local-only.test.mjs").category, "unknown", `${row.id}: unconfirmed root file becomes unknown`);
  }
});

test("table: noteCiUnknown scopes to ctx.pkgDir, falls back on unresolved/dep filters, and ignores build steps in matrix-fail text", () => {
  const A = "packages/api/src/test/local.test.ts";

  // Inner quoted exec failure loses --filter in inner line -> falls back to ctx.pkgDir (packages/ui), not root ""
  {
    const root = makeFixture({ extraWorkflows: { "inner-q.yml": ciRunWf('pnpm --filter @orcy/ui exec vitest run "src/a.test.ts"') } });
    const orphan = makeUiOrphan(root);
    const r = reconcile({ root });
    assert.equal(byPath(r, orphan).category, "unknown", "UI orphan in failing package becomes unknown");
    assert.equal(byPath(r, A).category, "opt-in", "unrelated API package is NOT blanketed unknown by inner CI failure");
  }

  // Unquoted CI step invoking a quoted script inside packages/ui/package.json -> inner seg lacks --filter -> pkgDirFallback applies
  {
    const root = makeFixture({ extraWorkflows: { "inner-s.yml": ciRunWf("pnpm --filter @orcy/ui run test:qscript") } });
    const pkgF = path.join(root, "packages/ui/package.json");
    const uj = JSON.parse(fs.readFileSync(pkgF, "utf8"));
    uj.scripts["test:qscript"] = 'vitest run "src/q-target.test.ts"';
    fs.writeFileSync(pkgF, JSON.stringify(uj));
    const orphan = makeUiOrphan(root);
    const r = reconcile({ root });
    assert.ok(r.unknowns.some((u) => u.source.includes("inner-s.yml") && /quoted shell syntax/.test(u.reason)), "inner quoted script body unknown recorded");
    assert.equal(byPath(r, orphan).category, "unknown", "UI package scope uncertain");
    assert.equal(byPath(r, A).category, "opt-in", "API package NOT blanketed when inner script body lacks --filter (pkgDirFallback)");
  }

  // Unresolved glob filter alongside resolved filter -> fallback across all workspace packages (not narrowed to packages/ui)
  {
    const root = makeFixture({ extraWorkflows: { "mix-f.yml": ciRunWf("pnpm --filter @orcy/ui --filter @orcy/* exec vitest run") } });
    const orphan = makeUiOrphan(root);
    const r = reconcile({ root });
    assert.equal(byPath(r, orphan).category, "unknown");
    assert.equal(byPath(r, A).category, "unknown", "unresolved @orcy/* must not narrow uncertainty to only packages/ui");
  }

  // Dependency filter trailing ... rejected, never stripped and credited
  {
    const root = makeFixture({ extraWorkflows: { "dots.yml": ciRunWf("pnpm --filter @orcy/api... run test:local") } });
    const r = reconcile({ root });
    assert.ok(r.unknowns.some((u) => u.source.includes("dots.yml") || /filter/.test(u.reason)));
    assert.equal(byPath(r, A).category, "unknown");
    assert.ok(byPath(r, A).normalCiOwners.every((o) => !o.includes("edge-leg")));
  }

  // Matrix failure text uses ONLY test-potential steps (build step --filter must not narrow uncertainty away from root test step)
  {
    const wf = `name: mfail\non: [push]\njobs:\n  m:\n    name: mf-job\n    strategy:\n      matrix:\n        node: ['24']\n        exclude:\n          - node: '24'\n    steps:\n      - run: pnpm --filter @orcy/shared build\n      - run: node --test scripts/*.test.mjs\n`;
    const root = makeFixture({ extraWorkflows: { "mfail.yml": wf } });
    writeRootLocalOnly(root);
    const r = reconcile({ root });
    assert.ok(r.unknowns.some((u) => /matrix shape/.test(u.reason)));
    assert.equal(byPath(r, "scripts/root-local-only.test.mjs").category, "unknown", "root test step without --filter marks root scope uncertain");
    assert.equal(byPath(r, "packages/ui/test/ui.test.ts").category, "ci", "confirmed UI file stays ci");
  }
});

test("table: config reader edge shapes, symlink candidate in intact CI, malformed steps, missing nodeVersion overlap and setup-node drift", () => {
  // Vitest same-line fields and deps.include depth
  {
    const r1 = reconcile({ root: makeFixture({ apiConfig: 'export default defineConfig({\n  test: {\n    environment: "node", exclude: ["src/test/b.test.ts"],\n  },\n});\n' }) });
    assert.ok(byPath(r1, "packages/api/src/test/a.test.ts").discoveredBy.includes("packages/api/vitest.config.ts"));
    assert.ok(!byPath(r1, "packages/api/src/test/b.test.ts").discoveredBy.includes("packages/api/vitest.config.ts"), "second key exclude on same line not dropped");
    const r2 = reconcile({ root: makeFixture({ apiConfig: 'export default defineConfig({ test: { deps: { include: ["src/test/onlyB.test.ts"] }, exclude: ["src/test/b.test.ts"] } });\n' }) });
    assert.ok(byPath(r2, "packages/api/src/test/a.test.ts").discoveredBy.includes("packages/api/vitest.config.ts"), "deps.include not misread as test.include");
    assert.ok(!byPath(r2, "packages/api/src/test/b.test.ts").discoveredBy.includes("packages/api/vitest.config.ts"));
  }

  // Playwright config.<key> assignment shapes table
  {
    const shapes = [
      { id: "trailing-comment-ok", body: "config.testMatch = ['one.spec.ts']; // temp note\n", ok: true },
      { id: "missing-semicolon-fails", body: "config.testMatch = ['one.spec.ts']\n", ok: false },
      { id: "push-fails", body: "config.testMatch.push('one.spec.ts');\n", ok: false },
      { id: "testdir-assign-fails", body: "config.testDir = './other';\n", ok: false },
    ];
    for (const sh of shapes) {
      const root = makeFixture();
      write(root, "packages/ui/vitest.config.ts", "export default defineConfig({ test: { exclude: ['e2e/**', 'node_modules/**'] } });\n");
      write(root, "packages/ui/playwright.shape.config.ts", `const config = defineConfig({ testDir: './e2e', testMatch: ['base.spec.ts'] });\n${sh.body}export default config;\n`);
      write(root, "packages/ui/e2e/one.spec.ts", "// 1\n");
      write(root, "packages/ui/e2e/base.spec.ts", "// b\n");
      const r = reconcile({ root });
      if (sh.ok) {
        assert.ok(r.unknowns.every((u) => !u.source.includes("playwright.shape.config.ts")), `${sh.id}: comment after ; is supported`);
        assert.ok(byPath(r, "packages/ui/e2e/one.spec.ts").discoveredBy.includes("packages/ui/playwright.shape.config.ts"));
      } else {
        assert.ok(r.unknowns.some((u) => u.source.includes("playwright.shape.config.ts") && /unsupported literal shape/.test(u.reason)), `${sh.id}: expected fail unknown`);
      }
    }
  }

  // Symlinked candidate inside intact CI glob (package.json regular!) is unknown, not category ci; symlinked dir under packages reported
  {
    const root = makeFixture();
    const outsideDir = fs.mkdtempSync(path.join(TMP_ROOT, "outside-link-"));
    fs.writeFileSync(path.join(outsideDir, "decoy.test.ts"), "// decoy\n");
    const linkPath = path.join(root, "packages/api/src/test/a.test.ts");
    fs.rmSync(linkPath);
    fs.symlinkSync(path.join(outsideDir, "decoy.test.ts"), linkPath);
    const dirLink = path.join(root, "packages", "linked-pkg");
    fs.symlinkSync(outsideDir, dirLink);
    const r = reconcile({ root });
    assert.equal(byPath(r, "packages/api/src/test/a.test.ts").category, "unknown");
    assert.ok(r.unknowns.some((u) => u.source.includes("linked-pkg")));
    assert.equal(fs.readFileSync(path.join(outsideDir, "decoy.test.ts"), "utf8"), "// decoy\n", "target never written through");
  }

  // Malformed job.steps non-array never crashes
  {
    const wf = "name: badsteps\non: [push]\njobs:\n  b:\n    name: badsteps\n    steps: todo-not-array\n";
    const r = reconcile({ root: makeFixture({ extraWorkflows: { "badsteps.yml": wf } }) });
    assert.ok(r.unknowns.some((u) => /job.steps is not an array/.test(u.reason)));
    assert.ok(r.findings.some((f) => f.kind === "selector-unknown" && f.detail.includes("badsteps.yml")));
  }

  // Overlap across groups where one group mixes Node 24 and unknown (null) nodeVersion must NOT be expected disjoint
  {
    const wf = `name: ov\non: [push]\njobs:\n  j1:\n    name: known24\n    steps:\n      - uses: actions/setup-node@v7\n        with:\n          node-version: '24'\n      - run: pnpm --filter @orcy/api run test:local\n  j2:\n    name: unknown-node\n    steps:\n      - uses: actions/setup-node@v7\n        with:\n          node-version: \${{ github.event_name }}\n      - run: pnpm --filter @orcy/api run test:local\n  j3:\n    name: known26-other-cmd\n    steps:\n      - uses: actions/setup-node@v7\n        with:\n          node-version: '26'\n      - run: pnpm --filter @orcy/api exec vitest run src/test/local.test.ts\n`;
    const r = reconcile({ root: makeFixture({ extraWorkflows: { "ov.yml": wf } }) });
    const row = byPath(r, "packages/api/src/test/local.test.ts");
    assert.ok(row.overlaps.expected.every((s) => !s.includes("disjoint Node versions")), `expected no disjoint claim with unknown Node: ${JSON.stringify(row.overlaps)}`);
    assert.ok(row.overlaps.unexpected.length > 0, "mixed known/unknown Node overlap marked unexpected");
  }

  // selectorSummary tracks setup-node with.node-version edits even without run changes
  {
    const root = makeFixture();
    const base = initGitRepo(root);
    const wfFile = path.join(root, ".github/workflows/lint-and-tests.yml");
    fs.writeFileSync(wfFile, fs.readFileSync(wfFile, "utf8").replace("node-version: '24'", "node-version: '22'"));
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "bump-node"]);
    const r = reconcile({ root, base, head: "HEAD" });
    assert.ok(r.comparison.selectorChanges.some((s) => s.includes("lint-and-tests.yml job")), `setup-node node-version edit tracked: ${r.comparison.selectorChanges}`);
  }
});

test("table: #1253 acceptance fixtures — shallow checkout, deleted transition, new package, forgotten directory, nested suite", () => {
  const cases = [
    {
      name: "shallow checkout gives unknown comparison with complete head audit",
      run: () => {
        const root = makeFixture();
        const base = initGitRepo(root);
        write(root, "packages/api/src/test/second.test.ts", "// 2\n");
        commitAllFixtures(root, "second");
        const shallowDir = path.join(TMP_ROOT, `shallow-clone-${seq++}`);
        git(TMP_ROOT, ["clone", "-q", "--depth", "1", `file://${root}`, shallowDir]);
        const r = reconcile({ root: shallowDir, base });
        assert.equal(r.comparison.status, "unknown");
        assert.equal(r.comparison.shallowRepository, true);
        assert.equal(r.transitions, undefined);
        assert.ok(r.summary.totalCandidates > 0 && /shallow/i.test(r.comparison.reason));
      },
    },
    {
      name: "deleted test file reports deleted transition",
      run: () => {
        const root = makeFixture();
        const base = initGitRepo(root);
        git(root, ["rm", "-q", "packages/api/src/test/b.test.ts"]);
        git(root, ["commit", "-qm", "del"]);
        const r = reconcile({ root, base, head: "HEAD" });
        const t = r.transitions.find((x) => x.path === "packages/api/src/test/b.test.ts");
        assert.ok(t && t.change === "deleted" && t.headCategory === "deleted", JSON.stringify(t));
        assert.ok(!r.newFindings.some((f) => f.kind === "lost-ci-owner" && f.path === t.path));
      },
    },
    {
      name: "new workspace package added and owned by CI reports added ci",
      run: () => {
        const root = makeFixture();
        const base = initGitRepo(root);
        write(root, "packages/web/package.json", JSON.stringify({ name: "@orcy/web", scripts: { test: "vitest run" } }));
        write(root, "packages/web/vitest.config.ts", 'export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });\n');
        write(root, "packages/web/test/new.test.ts", "// w\n");
        write(root, ".github/workflows/web-ci.yml", "name: web\non: [push, pull_request]\njobs:\n  w:\n    name: web leg\n    steps:\n      - run: pnpm --filter @orcy/web test\n");
        commitAllFixtures(root, "web");
        const r = reconcile({ root, base, head: "HEAD" });
        const row = byPath(r, "packages/web/test/new.test.ts");
        assert.equal(row.category, "ci");
        assert.equal(row.package, "@orcy/web");
        assert.ok(r.transitions.some((x) => x.path === row.path && x.change === "added" && x.headCategory === "ci"));
      },
    },
    {
      name: "forgotten directory outside config include reports unowned zero-owners new finding",
      run: () => {
        const root = makeFixture();
        const base = initGitRepo(root);
        const p = "packages/api/orphan-dir/forgotten.test.ts";
        write(root, p, "// forgotten\n");
        commitAllFixtures(root, "forgot");
        const r = reconcile({ root, base, head: "HEAD" });
        assert.equal(byPath(r, p).category, "unowned");
        assert.ok(r.newFindings.some((f) => f.path === p && f.kind === "zero-owners"));
        assert.ok(r.transitions.some((x) => x.path === p && x.change === "added" && x.headCategory === "unowned"));
      },
    },
    {
      name: "nested suite inside include glob is discovered and CI owned",
      run: () => {
        const root = makeFixture();
        const base = initGitRepo(root);
        const p = "packages/api/src/test/nested/deep/newNested.test.ts";
        write(root, p, "// nested\n");
        commitAllFixtures(root, "nested");
        const r = reconcile({ root, base, head: "HEAD" });
        const row = byPath(r, p);
        assert.equal(row.category, "ci");
        assert.ok(row.discoveredBy.includes("packages/api/vitest.config.ts"));
        assert.ok(r.transitions.some((x) => x.path === p && x.change === "added" && x.headCategory === "ci"));
      },
    },
  ];
  for (const c of cases) {
    try { c.run(); } catch (e) { e.message = `${c.name}: ${e.message}`; throw e; }
  }
});
