// Fixture-isolated tests for scripts/test-helpers.mjs (export-only test-helper
// discovery CLI). Exercises the CLI as a real child process via execFileSync.
// Run: node --test scripts/test-helpers.test.mjs (or pnpm test:scripts).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptAbsPath = path.resolve(
  fileURLToPath(new URL("./test-helpers.mjs", import.meta.url)),
);
const repoRoot = path.resolve(path.dirname(scriptAbsPath), "..");

function makeFixtureRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-helpers-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFixtureFile(root, relPath, content) {
  const abs = path.join(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return abs;
}

function runCli(args, cwd) {
  return execFileSync(process.execPath, [scriptAbsPath, ...args], {
    encoding: "utf8",
    cwd,
  });
}

function runCliRaw(args, cwd) {
  try {
    const stdout = execFileSync(process.execPath, [scriptAbsPath, ...args], {
      encoding: "utf8",
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? ""),
    };
  }
}

test("indexes exported value helpers with JSDoc and exact file/line while excluding .test.ts and .spec.ts", (t) => {
  const root = makeFixtureRoot(t);
  writeFixtureFile(
    root,
    "helpers/auth.ts",
    [
      "/**",
      " * Mint a signed human JWT token for route tests.",
      " * Extra detail line ignored in summary.",
      " */",
      "export function humanJwt(sub: string): string {",
      '  const fake = "export function stringDecoy() {}";',
      "  // export function commentDecoy() {}",
      "  return `${sub}:${fake}`;",
      "}",
      "",
      "export type IgnoredType = { id: string };",
      "export interface IgnoredInterface { id: string }",
      "",
      "const internalThing = 42;",
      "export { internalThing as exportedAlias };",
      "",
    ].join("\n"),
  );
  writeFixtureFile(
    root,
    "helpers/inline.test.ts",
    "export function secretInlineThing() { return 1; }\nfunction localHelper() { return 2; }\n",
  );
  writeFixtureFile(
    root,
    "helpers/other.spec.ts",
    "export function specOnlyThing() { return 3; }\n",
  );

  const out = runCli(["--root", root, "--roots", "helpers", "--json"], root);
  const rows = JSON.parse(out);
  const bySymbol = new Map(rows.map((r) => [r.symbol, r]));

  assert.equal(bySymbol.has("humanJwt"), true);
  assert.equal(bySymbol.has("exportedAlias"), true);
  assert.equal(bySymbol.has("secretInlineThing"), false);
  assert.equal(bySymbol.has("localHelper"), false);
  assert.equal(bySymbol.has("specOnlyThing"), false);
  assert.equal(bySymbol.has("stringDecoy"), false);
  assert.equal(bySymbol.has("commentDecoy"), false);
  assert.equal(bySymbol.has("IgnoredType"), false);
  assert.equal(bySymbol.has("IgnoredInterface"), false);

  const hj = bySymbol.get("humanJwt");
  assert.equal(hj.file, "helpers/auth.ts");
  assert.equal(hj.line, 5);
  assert.equal(hj.summary, "Mint a signed human JWT token for route tests.");
  assert.equal(hj.signature, "export function humanJwt(sub: string): string {");
});

test("exampleImporters includes aliased named imports and excludes comments, strings, type imports, and other modules", (t) => {
  const root = makeFixtureRoot(t);
  writeFixtureFile(
    root,
    "helpers/auth.ts",
    "/** Mint human JWT. */\nexport function humanJwt(): string { return 'tok'; }\n",
  );
  writeFixtureFile(
    root,
    "other/auth.ts",
    "/** Unrelated helper. */\nexport function humanJwt(): string { return 'other'; }\n",
  );
  writeFixtureFile(
    root,
    "aliased.test.ts",
    'import { humanJwt as hj } from "./helpers/auth.js";\nconsole.log(hj());\n',
  );
  writeFixtureFile(
    root,
    "multiline.test.ts",
    'import {\n  humanJwt,\n} from "./helpers/auth.js";\nconsole.log(humanJwt());\n',
  );
  writeFixtureFile(
    root,
    "commentOnly.test.ts",
    '// import { humanJwt } from "./helpers/auth.js";\n// humanJwt()\n',
  );
  writeFixtureFile(
    root,
    "stringOnly.test.ts",
    'const msg = "import { humanJwt } from \\"./helpers/auth.js\\" and humanJwt";\nexport const out = msg;\n',
  );
  writeFixtureFile(
    root,
    "wrongModule.test.ts",
    'import { humanJwt } from "./other/auth.js";\nconsole.log(humanJwt());\n',
  );
  writeFixtureFile(
    root,
    "typeOnly.test.ts",
    'import type { humanJwt } from "./helpers/auth.js";\nexport type T = typeof humanJwt;\n',
  );

  const out = runCli(["humanJwt", "--root", root, "--roots", "helpers", "--json"], root);
  const rows = JSON.parse(out);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].exampleImporters, ["aliased.test.ts", "multiline.test.ts"]);
});

test("supports multi-word AND query, pure JSON stdout, --limit, group, and resolvable .js importHint", (t) => {
  const root = makeFixtureRoot(t);
  writeFixtureFile(
    root,
    "packages/api/src/test/helpers/authTokens.ts",
    [
      "/** Signed human JWT header builder. */",
      "export async function makeHumanAuth(): Promise<string> { return 'ok'; }",
      "/** Unrelated cache reset helper. */",
      "export const resetCache = (): void => {};",
      "/** Second human JWT fixture builder. */",
      "export function makeSecondHumanJwt(): string { return 'ok'; }",
    ].join("\n"),
  );

  // Pure JSON stdout + multi-word AND query (case-insensitive)
  const out = runCli(["HUMAN", "jwt", "--root", root, "--json"], root);
  const rows = JSON.parse(out);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.group, "helpers");
    assert.equal(row.importHintBase, "packages/api/src/test");
    assert.equal(row.importHint, "./helpers/authTokens.js");
    const resolved = path.resolve(
      root,
      row.importHintBase,
      row.importHint.replace(/\.js$/, ".ts"),
    );
    assert.equal(fs.existsSync(resolved), true);
    assert.equal(resolved, path.resolve(root, row.file));
  }

  // --limit respected
  const limited = JSON.parse(
    runCli(["--root", root, "--limit", "1", "--json"], root),
  );
  assert.equal(limited.length, 1);

  // Explicit --roots overrides defaults relative to --root
  writeFixtureFile(
    root,
    "custom/extra.ts",
    "/** Custom root helper. */\nexport const customOne = 1;\n",
  );
  const custom = JSON.parse(
    runCli(["--root", root, "--roots", "custom", "--json"], root),
  );
  assert.equal(custom.length, 1);
  assert.equal(custom[0].group, "helpers");
  assert.equal(custom[0].importHintBase, "custom");
  assert.equal(custom[0].importHint, "./extra.js");
  assert.equal(
    fs.existsSync(
      path.resolve(root, custom[0].importHintBase, custom[0].importHint.replace(/\.js$/, ".ts")),
    ),
    true,
  );
});

test("zero matches exit 0 with [] in JSON and message in human mode; no query prints summary header", (t) => {
  const root = makeFixtureRoot(t);
  writeFixtureFile(
    root,
    "helpers/sample.ts",
    "/** Sample helper. */\nexport function alphaHelper(): void {}\n",
  );

  const jsonZero = runCliRaw(
    ["zzzNoMatchToken", "--root", root, "--roots", "helpers", "--json"],
    root,
  );
  assert.equal(jsonZero.status, 0);
  assert.equal(jsonZero.stdout.trim(), "[]");
  assert.deepEqual(JSON.parse(jsonZero.stdout), []);

  const humanZero = runCliRaw(
    ["zzzNoMatchToken", "--root", root, "--roots", "helpers"],
    root,
  );
  assert.equal(humanZero.status, 0);
  assert.match(humanZero.stdout, /No helpers matched/);

  const summary = runCliRaw(["--root", root, "--roots", "helpers"], root);
  assert.equal(summary.status, 0);
  assert.match(summary.stdout, /^Indexed 1 exported helpers from 1 files/);
});

test("unknown flags and invalid --limit exit non-zero with usage on stderr", (t) => {
  const root = makeFixtureRoot(t);

  for (const badArgs of [
    ["--unknown-flag"],
    ["--kind", "helpers"],
    ["--limit", "0"],
    ["--limit", "-2"],
    ["--limit", "abc"],
    ["--roots"],
    ["--roots", "--json"],
    ["--roots=--json"],
    ["--root"],
    ["--root", "--json"],
    ["--root=--json"],
  ]) {
    const res = runCliRaw(badArgs, root);
    assert.notEqual(res.status, 0, `expected non-zero exit for ${badArgs.join(" ")}`);
    assert.match(res.stderr, /Usage:/);
  }
});

test("skips pure barrel duplicates, odd syntax files, and documented excluded patterns", (t) => {
  const root = makeFixtureRoot(t);
  writeFixtureFile(
    root,
    "helpers/target.ts",
    "/** Canonical target. */\nexport function makeThing(): number { return 1; }\n",
  );
  writeFixtureFile(
    root,
    "helpers/index.ts",
    'export { makeThing } from "./target.js";\n',
  );
  writeFixtureFile(
    root,
    "barrelConsumer.test.ts",
    'import { makeThing } from "./helpers/index.js";\nconsole.log(makeThing());\n',
  );
  writeFixtureFile(
    root,
    "helpers/oddSyntax.ts",
    "export { 123invalid };\nexport const stillFound = 7;\nexport function afterAdjacentRegex() { return/foo'bar{/; }\nexport const postRegex = 9;\nexport function broken( { {\n",
  );
  writeFixtureFile(
    root,
    "helpers/unclosed.ts",
    "export function unclosed() {\n  const s = \"unterminated\n",
  );
  writeFixtureFile(
    root,
    "helpers/wireGlobalSetup.ts",
    "export function setupLeak() {}\n",
  );
  writeFixtureFile(
    root,
    "helpers/compiledApiFixture.ts",
    "export function compiledLeak() {}\n",
  );
  writeFixtureFile(
    root,
    "helpers/matrixCases.ts",
    "export const casesLeak = [];\n",
  );
  writeFixtureFile(
    root,
    "helpers/fixtures/worker.ts",
    "export function workerLeak() {}\n",
  );

  const out = runCli(["--root", root, "--roots", "helpers", "--json"], root);
  const rows = JSON.parse(out);
  const symbols = rows.map((r) => r.symbol);

  assert.equal(rows.filter((r) => r.symbol === "makeThing").length, 1);
  assert.equal(rows.find((r) => r.symbol === "makeThing").file, "helpers/target.ts");
  assert.deepEqual(rows.find((r) => r.symbol === "makeThing").exampleImporters, [
    "barrelConsumer.test.ts",
  ]);
  assert.equal(symbols.includes("stillFound"), true);
  assert.equal(symbols.includes("postRegex"), true);
  assert.equal(symbols.includes("setupLeak"), false);
  assert.equal(symbols.includes("compiledLeak"), false);
  assert.equal(symbols.includes("casesLeak"), false);
  assert.equal(symbols.includes("workerLeak"), false);
});

test("bounded real-repo scan excludes .test.ts, indexes installer helpers, and resolves importHints", () => {
  const out = runCli(["--root", repoRoot, "--json", "--limit", "10000"], repoRoot);
  const rows = JSON.parse(out);

  assert.ok(rows.length > 0, "expected non-empty index on real repo");
  assert.equal(
    rows.filter((r) => r.file.endsWith(".test.ts") || r.file.endsWith(".spec.ts")).length,
    0,
  );
  assert.ok(
    rows.some((r) => r.file.startsWith("packages/installer/test/helpers/")),
    "expected at least one installer helper",
  );
  assert.ok(rows.some((r) => r.group === "factories"), "expected factories group entries");
  assert.ok(rows.some((r) => r.group === "mcp"), "expected mcp group entries");

  for (const row of rows) {
    assert.ok(row.importHint.startsWith("./"), `importHint must start with ./: ${row.importHint}`);
    assert.ok(row.importHint.endsWith(".js"), `importHint must end with .js: ${row.importHint}`);
    const resolved = path.resolve(
      repoRoot,
      row.importHintBase,
      row.importHint.replace(/\.js$/, ".ts"),
    );
    assert.equal(fs.existsSync(resolved), true, `missing resolved file: ${resolved}`);
    assert.equal(resolved, path.resolve(repoRoot, row.file));
  }
});
