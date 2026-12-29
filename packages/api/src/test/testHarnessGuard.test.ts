/**
 * Shallow-CI-safe ratchet against new parallel auth/app scaffolding in API tests.
 *
 * Scanner: one regex pass matches quoted strings/templates before `//` and
 * `/* … *\/` comments and replaces comments with spaces keeping every newline, so
 * `https://…` URLs and `//` inside strings never eat code and line indices never
 * shift. Marker lookup reads `//` spans from raw lines (where the stripped copy is
 * blank) on the offending line or the immediately preceding line BEFORE matching
 * code. Check B blanks type-only `httpApp.js` imports (newlines kept) inside this
 * same predicate, so base generation and Checks A/B/C share one exact matcher.
 *
 * Subset & documented residuals:
 * - Check A parses static ESM default (`import D from`), namespace (`import * as N
 *   from`) and named `sign`/`sign as s` bindings from `"jsonwebtoken"` (plus combined
 *   default+named, skipping `type` imports/specifiers). `import jwt = require(...)`,
 *   `require("jsonwebtoken")` and dynamic `import("jsonwebtoken")` are outside subset.
 * - Only `<D|N>.sign(` and `<s>(` match: local alias copies (`const k = jwt`) and
 *   non-literal `import(spec)` specifiers for `httpApp.js` are not chased (dataflow).
 * - Token context in string/regex literals is not modelled: call/import-shaped text
 *   inside ordinary strings fails closed (this file is self-excluded by exact path
 *   for that reason); `//` or `/*` inside a regex literal can confuse comment
 *   stripping, and template `${…}` interiors are opaque (nested backticks not lexed).
 * - A multiline static `httpApp.js` import matches on its `from` line (marker goes
 *   there or immediately above). Importing `routeTestHarness` never exempts a direct
 *   `httpApp.js` import. Legacy baseline is shrinking-only (ratchet).
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";

type Kind = "jwt" | "httpApp";
interface Baseline { jwtSignLegacyFiles: string[]; httpAppLegacyFiles: string[]; helperFiles: string[] }

const TEST_DIR = path.resolve(import.meta.dirname);
const REPO_ROOT = path.resolve(TEST_DIR, "../../../..");
const SELF = "packages/api/src/test/testHarnessGuard.test.ts";
const EXPECTED_HELPERS = [
  "packages/api/src/test/helpers/httpAuth.ts",
  "packages/api/src/test/helpers/routeTestHarness.ts",
];
const EMPTY_BASELINE: Baseline = { jwtSignLegacyFiles: [], httpAppLegacyFiles: [], helperFiles: [...EXPECTED_HELPERS] };
const TOKENS = new Set(["auth-failure", "pure-unit", "alternate-runtime", "benchmark", "shim"]);
const HTTP_FROM_RE = /from\s+["'][^"']*httpApp\.js["']/;
const HTTP_DYN_RE = /import\s*\(\s*["'][^"']*httpApp\.js["']/;

const LEX_RE = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
function stripComments(source: string): string {
  return source.replace(LEX_RE, (m) => (m.charCodeAt(0) === 47 ? m.replace(/[^\n]/g, " ") : m));
}

function hasValidMarker(rawLines: string[], codeLines: string[], line: number): boolean {
  for (const idx of [line, line - 1]) {
    if (idx < 0) continue;
    const raw = rawLines[idx], code = codeLines[idx];
    for (let at = raw.indexOf("//"); at >= 0; at = raw.indexOf("//", at + 2)) {
      if (code[at] !== " ") continue; // `//` inside a string literal, not a comment
      const m = /^\/\/ harness-exception: ([a-z-]+) — (.*)$/.exec(raw.slice(at).trimEnd());
      if (m && TOKENS.has(m[1]) && m[2].replace(/\*\/\s*$/, "").replace(/\s/g, "").length >= 10) return true;
    }
  }
  return false;
}

function jwtBindings(code: string): { members: Set<string>; named: Set<string> } {
  const members = new Set<string>(), named = new Set<string>();
  for (const m of code.matchAll(/\bimport\s+((?:(?!\bimport\b|;)[\s\S])*?)\s+from\s*["']jsonwebtoken["']/g)) {
    const clause = m[1].trim();
    if (clause.startsWith("type ")) continue;
    for (const ns of clause.matchAll(/\*\s*as\s+([\w$]+)/g)) members.add(ns[1]);
    for (const part of (/\{([^}]*)\}/.exec(clause)?.[1] ?? "").split(",")) {
      const spec = part.trim();
      if (!spec || spec.startsWith("type ")) continue;
      const nm = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(spec);
      if (nm && nm[1] === "sign") named.add(nm[2] ?? nm[1]);
    }
    const def = clause.replace(/\*\s*as\s+[\w$]+/g, "").replace(/\{[^}]*\}/g, "").replace(/,\s*$/g, "").trim();
    if (/^[\w$]+$/.test(def) && def !== "type") members.add(def);
  }
  return { members, named };
}

function stripTypeOnlyHttpApp(code: string): string {
  const blank = (s: string): string => s.replace(/[^\n]/g, " ");
  return code
    .replace(/\bimport\s+type\b(?:(?!\bfrom\b)[\s\S])*?\bfrom\s*["'][^"']*httpApp\.js["']/g, blank)
    .replace(/\bimport\s*\{([^}]*)\}\s*from\s*["'][^"']*httpApp\.js["']/g, (m, specs: string) => {
      const items = specs.split(",").map((s) => s.trim()).filter(Boolean);
      return items.length > 0 && items.every((s) => /^type\s+[\w$]+(?:\s+as\s+[\w$]+)?$/.test(s)) ? blank(m) : m;
    });
}

const alt = (names: Set<string>): string => [...names].map((s) => s.replace(/\$/g, "\\$")).join("|");

/** Shared pure predicate used by tree checks, the shrinking ratchet and in-memory self-tests. */
export function findUnjustifiedHarnessUsage(fileText: string, relPath: string, baseline: Baseline, kind: Kind): string[] {
  const legacy = kind === "jwt" ? baseline.jwtSignLegacyFiles : baseline.httpAppLegacyFiles;
  if (legacy.includes(relPath)) return [];
  const code = kind === "httpApp" ? stripTypeOnlyHttpApp(stripComments(fileText)) : stripComments(fileText);
  const codeLines = code.split("\n"), rawLines = fileText.split("\n");
  let isOffending: (line: string) => boolean;
  if (kind === "jwt") {
    const { members, named } = jwtBindings(code);
    const res: RegExp[] = [];
    if (members.size > 0) res.push(new RegExp(`(?<![\\w$.])(?:${alt(members)})\\s*\\.\\s*sign\\s*\\(`));
    if (named.size > 0) res.push(new RegExp(`(?<![\\w$.])(?:${alt(named)})\\s*\\(`));
    isOffending = (line) => res.some((re) => re.test(line));
  } else {
    isOffending = (line) => HTTP_FROM_RE.test(line) || HTTP_DYN_RE.test(line);
  }
  const findings: string[] = [];
  for (let i = 0; i < codeLines.length; i += 1) {
    if (isOffending(codeLines[i]) && !hasValidMarker(rawLines, codeLines, i)) {
      const what = kind === "jwt"
        ? `jsonwebtoken signing (use httpAuth helpers in ${baseline.helperFiles[0]})`
        : `direct httpApp.js boot (use startRouteTestApp from ${baseline.helperFiles[1]}: ./helpers/routeTestHarness.js / ../helpers/routeTestHarness.js)`;
      findings.push(`${relPath}:${i + 1}: ${what} — or add adjacent // harness-exception: <token> — <reason>`);
    }
  }
  return findings;
}

function getTreeScan(baseline: Baseline) {
  const start = performance.now();
  const all = readdirSync(TEST_DIR, { recursive: true, encoding: "utf8" })
    .filter((e) => typeof e === "string" && e.endsWith(".test.ts"))
    .map((e) => "packages/api/src/test/" + e.split(path.sep).join("/"))
    .sort();
  const scanned = all.filter((f) => f !== SELF);
  const contents = new Map(scanned.map((rel) => [rel, readFileSync(path.join(REPO_ROOT, rel), "utf8")]));
  const run = (kind: Kind): string[] => [...contents].flatMap(([rel, text]) => findUnjustifiedHarnessUsage(text, rel, baseline, kind));
  const jwt = run("jwt"), httpApp = run("httpApp");
  return { all, scanned, contents, jwt, httpApp, ms: performance.now() - start, baseline };
}
let cached: ReturnType<typeof getTreeScan> | undefined;
function treeScan(): ReturnType<typeof getTreeScan> {
  if (!cached) {
    const baseline = JSON.parse(readFileSync(path.join(TEST_DIR, "fixtures/test-harness-legacy-baseline.json"), "utf8")) as Baseline;
    cached = getTreeScan(baseline);
  }
  return cached;
}

function checkMarkerMatrix(kind: Kind, prelude: string, offending: string): void {
  const valid = "// harness-exception: auth-failure — forged token rejection is the subject";
  const pre = prelude ? `${prelude}\n` : "";
  const rel = `packages/api/src/test/synthetic-marker-${kind}.test.ts`;
  const cases: Array<{ name: string; text: string; count: number }> = [
    { name: "marker on offending line", text: `${pre}${offending} ${valid}\n`, count: 0 },
    { name: "marker immediately above", text: `${pre}${valid}\n${offending}\n`, count: 0 },
    { name: "same marker 5 lines away rejected", text: `${pre}${valid}\n\n\n\n\n${offending}\n`, count: 1 },
    { name: "marker 2 lines above across blank line rejected", text: `${pre}${valid}\n\n${offending}\n`, count: 1 },
    { name: "plain hyphen delimiter rejected", text: `${pre}// harness-exception: auth-failure - forged token reason text\n${offending}\n`, count: 1 },
    { name: "unknown token rejected", text: `${pre}// harness-exception: convenience — forged token reason text\n${offending}\n`, count: 1 },
    { name: "reason under 10 non-ws chars rejected", text: `${pre}// harness-exception: auth-failure — tiny\n${offending}\n`, count: 1 },
    { name: "spaces do not count toward 10 non-ws", text: `${pre}// harness-exception: auth-failure — a b c d e\n${offending}\n`, count: 1 },
    { name: "valid marker elsewhere does not excuse other lines", text: `${pre}${valid}\n\n${offending}\n${offending}\n`, count: 2 },
    ...["auth-failure", "pure-unit", "alternate-runtime", "benchmark", "shim"].map((t) => ({
      name: `token ${t} accepted`, text: `${pre}// harness-exception: ${t} — documented category reason text\n${offending}\n`, count: 0,
    })),
  ];
  for (const c of cases) {
    expect(findUnjustifiedHarnessUsage(c.text, rel, EMPTY_BASELINE, kind), `${kind}: ${c.name}`).toHaveLength(c.count);
  }
}

it("Check A rejects new jsonwebtoken signing outside legacy baseline and self-tests binding and marker rules", () => {
  const { jwt: treeJwt, baseline } = treeScan();
  expect(treeJwt).toEqual([]);
  const rel = "packages/api/src/test/synthetic-jwt.test.ts";
  expect(baseline.jwtSignLegacyFiles.length).toBeGreaterThan(0);
  expect(baseline.jwtSignLegacyFiles).not.toContain(rel);
  const jwt = (text: string, r = rel, b = EMPTY_BASELINE) => findUnjustifiedHarnessUsage(text, r, b, "jwt");
  expect(jwt('import jwt from "jsonwebtoken";\njwt.sign({ sub: "x" }, "s");\n')).toHaveLength(1);
  expect(jwt('import jwt from "jsonwebtoken";\njwt.sign({ sub: "x" }, "s");\n', baseline.jwtSignLegacyFiles[0], baseline)).toEqual([]);
  const cases: Array<[string, number]> = [
    ['import j from "jsonwebtoken";\nj . sign ({ sub: "x" }, "s");', 1],
    ['import * as ns from "jsonwebtoken";\nns.sign({}, "s");', 1],
    ['import jwt, { type SignOptions } from "jsonwebtoken";\njwt.sign({}, "s");', 1],
    ['import { sign as s } from "jsonwebtoken";\ns({ a: 1 }, "s");', 1],
    ['import { sign } from "jsonwebtoken";\nsign({ a: 1 }, "s");', 1],
    ['sign({ a: 1 }, "s");', 0],
    ['import { sign } from "node:crypto";\nsign(null, body, key);', 0],
    ['import crypto from "node:crypto";\ncrypto.sign(null, body, key);', 0],
    ['import type jwt from "jsonwebtoken";\ntype P = jwt.JwtPayload;', 0],
    ['// jwt.sign({}, "s")\n/* jwt.sign({}, "s") */', 0],
    ['const u = "https://example.test/callback";\nimport jwt from "jsonwebtoken";\njwt.sign({}, "s");', 1],
    ['import jwt from "jsonwebtoken";\nconst k = jwt;\nk.sign({}, "s");', 0],
    ['import jwt from "jsonwebtoken";\nconst obj = { jwt };\nobj.jwt.sign({}, "s");', 0],
  ];
  for (const [text, count] of cases) expect(jwt(text), text).toHaveLength(count);
  checkMarkerMatrix("jwt", 'import jwt from "jsonwebtoken";', 'jwt.sign({ sub: "x" }, "s");');
});

it("Check B rejects direct httpApp imports outside legacy baseline and enforces shrinking-only exemptions", () => {
  const { httpApp: treeHttp, baseline, contents } = treeScan();
  expect(treeHttp).toEqual([]);
  const rel = "packages/api/src/test/synthetic-http.test.ts";
  const http = (text: string, b = EMPTY_BASELINE) => findUnjustifiedHarnessUsage(text, rel, b, "httpApp");
  const cases: Array<[string, number]> = [
    ['import type { HttpRuntimeHandle } from "../httpApp.js";', 0],
    ['import { type HttpRuntimeHandle } from "../httpApp.js";', 0],
    ['import {\n  type HttpRuntimeHandle,\n} from "../httpApp.js";', 0],
    ['import { type HttpRuntimeHandle, createHttpApplication } from "../httpApp.js";', 1],
    ['import {} from "../httpApp.js";', 1],
    ['import { startRouteTestApp } from "./helpers/routeTestHarness.js";\nimport { createHttpApplication } from "../httpApp.js";', 1],
    ['// import { createHttpApplication } from "../httpApp.js";', 0],
  ];
  for (const [text, count] of cases) expect(http(text), text).toHaveLength(count);
  checkMarkerMatrix("httpApp", "", 'import { createHttpApplication } from "../httpApp.js";');
  expect(http('const m = await import("../httpApp.js");')).toHaveLength(1);
  expect(http('// harness-exception: shim — dynamic wire fixture module loading\nconst m = await import("../httpApp.js");')).toEqual([]);

  const rawOnly: Baseline = { ...baseline, jwtSignLegacyFiles: [], httpAppLegacyFiles: [] };
  const groups: Array<[string[], Kind]> = [[baseline.jwtSignLegacyFiles, "jwt"], [baseline.httpAppLegacyFiles, "httpApp"]];
  for (const [paths, kind] of groups) {
    for (const relPath of paths) {
      const text = contents.get(relPath) ?? readFileSync(path.join(REPO_ROOT, relPath), "utf8");
      expect(findUnjustifiedHarnessUsage(text, relPath, rawOnly, kind).length, `remove ${relPath} from legacy baseline JSON — exemptions must shrink`).toBeGreaterThan(0);
    }
  }
});

it("Check C validates baseline hygiene, exact self-exclusion, guard purity and under-200ms guard work", () => {
  const { all, scanned, contents, ms, baseline } = treeScan();
  expect(Object.keys(baseline).sort()).toEqual(["helperFiles", "httpAppLegacyFiles", "jwtSignLegacyFiles"]);
  expect(baseline.helperFiles).toEqual(EXPECTED_HELPERS);
  expect(EXPECTED_HELPERS.filter((h) => !existsSync(path.join(REPO_ROOT, h)))).toEqual([]);
  for (const list of [baseline.jwtSignLegacyFiles, baseline.httpAppLegacyFiles]) {
    expect(Array.isArray(list) && list.every((p) => typeof p === "string")).toBe(true);
    expect(list).toEqual([...new Set(list)].sort());
    expect(list.filter((p) => !p.startsWith("packages/api/src/test/") || !p.endsWith(".test.ts") || p.split("/").includes("..") || p === SELF || !existsSync(path.join(REPO_ROOT, p)))).toEqual([]);
  }
  expect(all.filter((f) => f === SELF)).toHaveLength(1);
  expect(scanned).toEqual(all.filter((f) => f !== SELF));
  expect(scanned).not.toContain(SELF);
  expect(contents.size).toBe(all.length - 1);
  expect(ms, `guard tree scan + predicate work took ${ms.toFixed(1)} ms (limit <200 ms)`).toBeLessThan(200);
  const guardSource = readFileSync(path.join(REPO_ROOT, SELF), "utf8");
  expect(guardSource).not.toContain(["child", "process"].join("_"));
});
