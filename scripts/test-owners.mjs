#!/usr/bin/env node
/**
 * Local-first advisory reconciliation of test discovery, selection and CI ownership.
 *   node scripts/test-owners.mjs [--root <dir>] [--base <ref>] [--head <ref>] [--path <rel>...] [--json]
 * Static selectors only, scoped to this repo's shapes: never imports/runs a checkout's configs or scripts,
 * never runs tests/Vitest/Playwright/builds (read-only `git` only for --base/--head). Uses path.matchesGlob,
 * root `yaml` (typescript@7 is the Go binary — no JS AST API, so literal readers below),
 * production-migration-files.mjs and workspace-gate.mjs.
 * Per file: discoveredBy (config match) != selectedBy (local commands) != normalCiOwners (push/PR jobs/legs,
 * Vitest --shard via sha1 sort) != execution ("not-observed") / caseCoverage ("unknown (not executed)") —
 * skips and --passWithNoTests green exits never imply execution.
 * Scope ceiling — outside these shapes selectors are UNKNOWN, never guessed: Vitest literal
 * test.include/exclude/environment in `test: { ... }` (no root/dir/projects); Playwright top-level
 * testDir/testMatch/testIgnore + `config.<key> = [...]` (no project overrides); matrix primitive axes +
 * include bounded at 256 pre-expansion legs (no matrix.exclude); job/step `if` in {absent, matrix.<key>, false};
 * push/pull_request triggers by literal main branches (tag-only/non-main literal pushes skipped; globs/paths
 * uncertain unless an independent unconditional main trigger exists); unquoted
 * `vitest run`, `playwright test`, `node --test` or `pnpm [--filter <name|dir>] [exec] <test-script|runner>`
 * joined by `&&` (recursion depth <= 6). Expected CI overlap = distinct Node versions or one side being a
 * named intentional proof step on explicit files. Advisory exit 0 on completed audits EVEN WITH FINDINGS
 * (no --strict); exit 1 on bad args/root/ref.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { excludeArgs, readProductionMigrationFiles } from "./production-migration-files.mjs";
import { gate as workspaceGate } from "./workspace-gate.mjs";

const { parse: yamlParse } = createRequire(import.meta.url)("yaml");
const SELF = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const V_INC = ["**/*.{test,spec}.?(c|m)[jt]s?(x)"];
const V_EXC = ["**/node_modules/**", "**/.git/**"];
const P_MATCH = "**/*.@(spec|test).?(c|m)[jt]s?(x)";
const V_NAMES = ["vitest.config.ts", "vitest.config.mts", "vitest.config.js", "vitest.config.mjs"];
const P_NAMES = ["playwright.config.ts", "playwright.config.mts", "playwright.config.js", "playwright.config.mjs"];
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage", "test-results", "playwright-report"]);
const CANDIDATE_RE = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/i;
const USAGE = "Usage: node scripts/test-owners.mjs [--root <dir>] [--base <ref>] [--head <ref>] [--path <rel>...] [--json]";
const MAX_SELECTOR_BYTES = 2 * 1024 * 1024;
const MAX_BATCH_BYTES = 32 * 1024 * 1024;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NOFOLLOW_WRITE = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW;

const uniq = (xs) => [...new Set(xs)];
const isStrList = (v) => Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0);
const relJoin = (base, child) => {
  const n = path.posix.normalize(path.posix.join(base || ".", String(child)));
  return n === ".." || n.startsWith("../") ? null : n === "." ? "" : n.replace(/\/$/, "");
};
const isUnder = (dir, rel) => (!dir || rel.startsWith(`${dir}/`)) && rel !== dir;
const stripComment = (s) => s.replace(/\/\/.*$/, "");
const braceDelta = (s) => [...stripComment(s)].reduce((n, c) => n + (c === "{" ? 1 : c === "}" ? -1 : 0), 0);
const isCandidatePath = (rel) => CANDIDATE_RE.test(rel) || rel.endsWith(".visual.ts");
const isSelectorInput = (rel) => {
  const base = path.posix.basename(rel);
  return rel === "package.json" || /^packages\/[^/]+\/package\.json$/.test(rel) || /^\.github\/workflows\/[^/]+\.ya?ml$/.test(rel) ||
    /^vitest(\..+)?\.config\.[cm]?[jt]s$/.test(base) || /^playwright(\..+)?\.config\.[cm]?[jt]s$/.test(base);
};
const safeRelPath = (rel) => typeof rel === "string" && rel.length > 0 && !rel.startsWith("/") && !rel.startsWith("-") &&
  !rel.includes("\0") && !rel.includes("\\") && rel.split("/").every((s) => s !== "" && s !== "." && s !== "..");

/** Strict confined read from our private mirror only: never follows links, never swallows read errors. */
function readMirrorText(root, rel) {
  if (!safeRelPath(rel)) throw new Error(`unsafe relative path: ${rel}`);
  const fd = fs.openSync(path.join(root, rel), fs.constants.O_RDONLY | NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error("not a regular file in mirror");
    if (st.size > MAX_SELECTOR_BYTES) throw new Error(`exceeds ${MAX_SELECTOR_BYTES} byte bound`);
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}
const pushToMap = (map, k, v) => { if (!map.has(k)) map.set(k, []); map.get(k).push(v); };
const defaultConfigIn = (names, map, dir) => names.map((n) => (dir ? `${dir}/${n}` : n)).find((p) => map.has(p)) ?? null;
const ciNodeVersions = (g) => new Set(g.map((h) => h.ci.nodeVersion).filter(Boolean));
const INTENTIONAL_PROOF_STEPS = new Set(["Package-manager boundary guard", "Exercise jsdom at the Node floor"]);
const isIntentionalProofHit = (h) => h.groupType === "exec" && h.explicitTarget && INTENTIONAL_PROOF_STEPS.has(h.ci.stepName);

// --- Literal config readers (YAML parses quoted scalars; regex literals direct; fail closed) ---

function readScalar(text) {
  const s = text.trim().replace(/,$/, "").trim();
  if (!s) return null;
  if (s[0] === '"' || s[0] === "'") { try { const v = yamlParse(s); return typeof v === "string" ? v : null; } catch { return null; } }
  const m = /^\/((?:\\.|[^/\\])+)\/([a-z]*)$/.exec(s);
  if (!m) return null;
  try { return new RegExp(m[1], m[2]); } catch { return null; }
}

function readList(text, selfRef = null) {
  const t = text.trim().replace(/,$/, "").trim();
  if (!t.startsWith("[")) { const one = readScalar(t); return one === null ? null : { items: [one], append: false }; }
  const close = t.lastIndexOf("]");
  const tail = close === -1 ? "bad" : t.slice(close + 1).trim();
  if (close === -1 || (tail && tail !== ".flat()" && tail !== ".flat(Infinity)")) return null;
  let inner = t.slice(1, close).trim();
  let append = false;
  if (selfRef) {
    const m = new RegExp(`^${selfRef.replace(/\./g, "\\.")}(?:\\s+as\\s+[A-Za-z\\[\\]]+)?\\s*,\\s*`).exec(inner);
    if (m) { append = true; inner = inner.slice(m[0].length); } else if (inner.includes(selfRef)) return null;
  }
  if (!inner) return { items: [], append };
  const items = inner.split(",").map((p) => p.trim()).filter(Boolean).map(readScalar);
  return items.some((x) => x === null) ? null : { items, append };
}

function arrayText(lines, start, rhs) {
  let i = start;
  while (i < lines.length && !/^\s*\](?:\.flat\(\))?[,;]?\s*$/.test(lines[i])) i++;
  return i < lines.length ? { text: [rhs.trim(), ...lines.slice(start + 1, i + 1)].join("\n"), end: i } : null;
}

/** Literal string/regex/[...] token at the start of rhs (ignores trailing `,`, `});` etc. after the literal). */
function readValueAt(lines, i, rhs) {
  const t = rhs.trimStart();
  if (t.startsWith("[")) {
    const close = t.indexOf("]");
    if (close !== -1 && !/\n/.test(t.slice(0, close))) {
      const suffix = /^\s*\.flat\(\)/.test(t.slice(close + 1)) ? ".flat()" : "";
      const r = readList(t.slice(0, close + 1) + suffix);
      return r ? { ...r, end: i } : null;
    }
    const g = arrayText(lines, i, rhs);
    const r = g && readList(g.text);
    return r ? { ...r, end: g.end } : null;
  }
  const m = /^(\/(?:\\.|[^/\\])+\/[a-z]*|"[^"]*"|'[^']*')/.exec(t);
  const r = m && readList(m[1]);
  return r ? { ...r, end: i } : null;
}

function braceDepths(text) {
  const out = Array.from({ length: text.length });
  let d = 0, q = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]; out[i] = d;
    if (q) { if (c === q && text[i - 1] !== "\\") q = null; continue; }
    if (c === '"' || c === "'" || c === "`") { q = c; continue; }
    if (c === "{") d++; else if (c === "}") d--;
  }
  return out;
}

function vitestFieldMatches(text) {
  const depths = braceDepths(`{${text}`);
  return [...text.matchAll(/\b(include|exclude|environment|root|dir|projects)\s*:\s*/g)]
    .filter((m) => depths[m.index + 1] === 1)
    .map((m) => ({ key: m[1], rhs: text.slice(m.index + m[0].length) }));
}

function readVitestConfig(source) {
  const lines = source.split("\n");
  const out = { include: V_INC, exclude: V_EXC, environment: "node", ok: true, unknown: [] };
  const fail = (msg) => { out.ok = false; out.unknown.push(msg); };
  const field = (key, rhs, i) => {
    if (key === "root" || key === "dir" || key === "projects") { fail(`test.${key} outside scope`); return i; }
    const r = readValueAt(lines, i, rhs);
    if (key === "environment") {
      if (r && !r.append && typeof r.items[0] === "string") out.environment = r.items[0]; else fail("environment non-literal");
    } else if (r && !r.append && isStrList(r.items) && !r.items.some((p) => p.startsWith("!"))) out[key] = r.items;
    else fail(`${key} must be a literal string array without ! globs`);
    return r ? r.end : i;
  };
  const start = lines.findIndex((l) => /\btest\s*:\s*\{/.test(stripComment(l)));
  if (start === -1) { if (/\btest\s*:/.test(source)) fail("test block not in `test: {` shape"); return out; }
  const afterOpen = stripComment(lines[start]).replace(/^.*?\btest\s*:\s*\{/, "{");
  const applyLine = (text, i) => {
    let end = i;
    for (const f of vitestFieldMatches(text)) end = Math.max(end, field(f.key, f.rhs, i));
    return end;
  };
  const afterBody = afterOpen.replace(/^\{\s*/, "");
  if (braceDelta(afterOpen) === 0) { applyLine(afterBody, start); return out; }
  const endOpen = applyLine(afterBody, start);
  let depth = 0;
  for (let k = start; k <= endOpen; k++) depth += braceDelta(lines[k]);
  for (let i = endOpen + 1; i < lines.length && depth > 0; i++) {
    if (depth === 1) {
      const end = applyLine(stripComment(lines[i]), i);
      if (end > i) { for (let k = i; k < end; k++) depth += braceDelta(lines[k]); i = end - 1; continue; }
      depth += braceDelta(lines[i]);
      continue;
    }
    depth += braceDelta(lines[i]);
  }
  return out;
}

function readPlaywrightConfig(source, configRel) {
  const lines = source.split("\n");
  const dir = path.posix.dirname(configRel) === "." ? "" : path.posix.dirname(configRel);
  const out = { configDir: dir, testDir: ".", testMatch: [P_MATCH], testIgnore: [], ok: true, unknown: [] };
  const fail = (key) => { out.ok = false; out.unknown.push(`${key} unsupported literal shape`); };
  const pIdx = lines.findIndex((l) => /(?:^|[{,\s])projects\s*:/.test(stripComment(l)));
  if (pIdx !== -1 && /test(?:Match|Ignore|Dir)\s*:/.test(lines.slice(pIdx).join("\n"))) fail("project-level testMatch/testIgnore/testDir");
  for (let i = 0; i < lines.length; i++) {
    const clean = stripComment(lines[i]);
    for (const m of clean.matchAll(/(?:^|[{,]\s*|\s)(testDir|testMatch|testIgnore)\s*:\s*/g)) {
      const rhs = clean.slice(m.index + m[0].length);
      if (m[1] === "testDir") { const r = readValueAt(lines, i, rhs); if (r && typeof r.items[0] === "string") out.testDir = r.items[0]; else fail("testDir"); continue; }
      const r = readValueAt(lines, i, rhs);
      if (r && !r.append) { out[m[1]] = r.items; if (r.end !== i) { i = r.end; break; } } else fail(m[1]);
    }
    const a = /^\s*config\.(testMatch|testIgnore)\s*=\s*(.+);\s*$/.exec(clean);
    if (a) { const r = readList(a[2], `config.${a[1]}`); if (r) out[a[1]] = r.append ? [...out[a[1]], ...r.items] : r.items; else fail(a[1]); continue; }
    const badA = /config\.(testMatch|testIgnore|testDir)\b\s*(?:=(?![=>])|\.push\s*\()/.exec(clean);
    if (badA) fail(badA[1]);
  }
  return out;
}

const vGlob = (rel, pats) => isStrList(pats) && !pats.some((p) => p.startsWith("!")) && pats.some((p) => path.matchesGlob(rel, p));

/** Vitest filterTestFiles: substring match on relative path against filter or cwd-resolved relative filter. */
function vitestFilterMatch(relPath, q, pkgDir) {
  const rel = relPath.toLowerCase();
  const raw = q.replace(/:\d+$/, "");
  const resolved = relJoin(pkgDir || ".", raw);
  const relQ = resolved === null ? raw.toLowerCase() : path.posix.relative(pkgDir || ".", resolved || ".").toLowerCase();
  return rel.includes(raw.toLowerCase()) || rel.includes(relQ);
}

function pwMatcher(patterns) {
  const list = Array.isArray(patterns) ? patterns : [patterns];
  if (!list.every((p) => typeof p === "string" || p instanceof RegExp)) return null;
  return (rel) => list.some((p) => {
    if (p instanceof RegExp) { p.lastIndex = 0; return p.test(rel); }
    return path.matchesGlob(rel, p.startsWith("**/") ? p : `**/${p}`);
  });
}

/** Vitest BaseSequencer.shard: sha1("/" + relToRoot) ascending, then calculateShardRange slice. */
function shardSlice(files, pkgDir, spec) {
  const m = /^(\d+)\/(\d+)$/.exec(String(spec));
  if (!m || +m[1] < 1 || +m[1] > +m[2]) return null;
  const [index, count] = [+m[1], +m[2]];
  const sorted = [...files].map((f) => ({ f, h: createHash("sha1").update(`/${path.posix.relative(pkgDir || ".", f)}`).digest("hex") })).sort((a, b) => (a.h < b.h ? -1 : a.h > b.h ? 1 : 0));
  const base = Math.floor(sorted.length / count);
  const rem = sorted.length % count;
  const size = base + (rem >= index ? 1 : 0);
  const start = rem >= index ? size * (index - 1) : rem * (base + 1) + (index - rem - 1) * base;
  return sorted.slice(start, start + size).map((d) => d.f);
}

// --- Command readers ---

function parsePnpm(words) {
  if (words[0] === "corepack" && words[1] === "pnpm") return parsePnpm(words.slice(1));
  if (words[0] !== "pnpm") return null;
  let i = 1;
  const filters = [];
  let recursive = false;
  while (i < words.length) {
    const t = words[i];
    if ((t === "--filter" || t === "-F") && words[i + 1]) { filters.push(words[++i]); i++; continue; }
    if (t.startsWith("--filter=")) { filters.push(t.slice(9)); i++; continue; }
    if (t === "-r" || t === "--recursive") { recursive = true; i++; continue; }
    break;
  }
  if (i >= words.length || words[i].startsWith("-")) return null;
  if (words[i] === "exec") return { filters, recursive, exec: words.slice(i + 1) };
  const runForm = words[i] === "run";
  const script = runForm ? words[i + 1] : words[i];
  return script ? { filters, recursive, script, extra: words.slice(runForm ? i + 2 : i + 1) } : null;
}

const NODE_PRELOAD_FLAGS = new Set(["--import", "--require", "-r", "--loader", "--experimental-loader", "--input-type", "--env-file", "--conditions", "-C"]);

function nodeTestIndex(w) {
  if (w[0] !== "node") return -1;
  for (let i = 1; i < w.length; i++) {
    const t = w[i];
    if (t === "--test") return i;
    if (NODE_PRELOAD_FLAGS.has(t)) { i++; continue; }
    if (t.includes("=") && NODE_PRELOAD_FLAGS.has(t.slice(0, t.indexOf("=")))) continue;
    if (!t.startsWith("-")) return -1;
  }
  return -1;
}

const runnerKind = (w) => {
  if (w[0] === "vitest" && (w[1] === "run" || w.includes("--run"))) return "vitest";
  if (w[0] === "playwright" && w[1] === "test") return "playwright";
  return nodeTestIndex(w) !== -1 ? "node" : null;
};

function hasNodeTestToken(seg) {
  const w = seg.split(/\s+/);
  for (let i = 0; i < w.length; i++) if (w[i] === "node" && nodeTestIndex(w.slice(i)) !== -1) return true;
  return false;
}

function badNodePreFlag(w, ti) {
  for (let i = 1; i < ti; i++) {
    const t = w[i];
    if (NODE_PRELOAD_FLAGS.has(t)) { i++; continue; }
    if (t.includes("=") && NODE_PRELOAD_FLAGS.has(t.slice(0, t.indexOf("=")))) continue;
    return t;
  }
  return null;
}

const isTestSegment = (seg) => {
  const w = seg.split(/\s+/);
  if (runnerKind(w)) return true;
  const p = parsePnpm(w);
  if (!p) return false;
  return p.exec ? Boolean(runnerKind(p.exec)) : Boolean(p.script && (p.script === "test" || p.script.startsWith("test")));
};

function parseVitest(argv) {
  const a = argv[0] === "run" ? argv.slice(1) : argv;
  const out = { config: null, exclude: [], shard: null, filters: [], serial: false, workers1: false, bad: null };
  const bad = (m) => { if (!out.bad) out.bad = m; };
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (t === "--") { out.filters.push(...a.slice(i + 1)); break; }
    if (t === "--run" || t === "--passWithNoTests") continue;
    if (!t.startsWith("-")) { out.filters.push(t); continue; }
    const eq = t.indexOf("=");
    const flag = eq === -1 ? t : t.slice(0, eq);
    const inline = eq === -1 ? undefined : t.slice(eq + 1);
    if (flag === "--no-file-parallelism" || flag === "--fileParallelism") {
      if (flag === "--no-file-parallelism" || inline === "false") out.serial = true;
      else if (inline === undefined && (a[i + 1] === "false" || a[i + 1] === "true")) { if (a[i + 1] === "false") out.serial = true; i++; }
      continue;
    }
    if (["--config", "-c", "--exclude", "--shard", "--maxWorkers", "-t", "--testNamePattern"].includes(flag)) {
      const val = inline !== undefined ? inline : a[++i];
      if (typeof val !== "string" || !val || val.startsWith("-")) { bad(`missing value for ${flag}`); continue; }
      if (flag === "--config" || flag === "-c") out.config = val;
      else if (flag === "--exclude") { if (val.startsWith("!")) bad(`negated --exclude '${val}' outside subset`); else out.exclude.push(val); }
      else if (flag === "--shard") out.shard = val;
      else if (flag === "--maxWorkers" && val === "1") out.workers1 = true;
      continue;
    }
    bad(`unmodeled vitest flag '${flag}'`);
    if (inline === undefined && a[i + 1] && !a[i + 1].startsWith("-")) i++;
  }
  return out;
}

function parsePlaywrightArgs(argv) {
  const a = argv[0] === "test" ? argv.slice(1) : argv;
  const out = { config: null, filters: [], bad: null };
  const bad = (m) => { if (!out.bad) out.bad = m; };
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (t === "--") { out.filters.push(...a.slice(i + 1)); break; }
    if (t === "--passWithNoTests") continue;
    if (!t.startsWith("-")) { out.filters.push(t); continue; }
    const eq = t.indexOf("=");
    const flag = eq === -1 ? t : t.slice(0, eq);
    const inline = eq === -1 ? undefined : t.slice(eq + 1);
    if (flag === "--config" || flag === "-c") {
      const val = inline !== undefined ? inline : a[++i];
      if (typeof val !== "string" || !val || val.startsWith("-")) bad(`missing value for ${flag}`);
      else out.config = val;
      continue;
    }
    bad(`unmodeled playwright flag '${flag}'`);
    if (inline === undefined && a[i + 1] && !a[i + 1].startsWith("-")) i++;
  }
  return out;
}

function parseNodeTestArgs(argv) {
  const a = argv[0] === "--test" ? argv.slice(1) : argv;
  const out = { patterns: [], bad: null };
  const bad = (m) => { if (!out.bad) out.bad = m; };
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (t === "--") { out.patterns.push(...a.slice(i + 1)); break; }
    if (t.startsWith("-")) {
      const flag = t.includes("=") ? t.slice(0, t.indexOf("=")) : t;
      bad(`unmodeled node --test flag '${flag}'`);
      if (!t.includes("=") && a[i + 1] && !a[i + 1].startsWith("-")) i++;
      continue;
    }
    if (t.endsWith("/")) { bad(`node --test directory argument '${t}' outside subset`); continue; }
    out.patterns.push(t);
  }
  return out;
}

// --- Snapshots: confined private mirror of regular files only (never follows or writes symlinks) ---

const GIT_ENV = {
  ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0",
  GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0",
};
const GIT_FLAGS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

function runGit(cwd, args, encoding = "utf8") {
  return spawnSync("git", [...GIT_FLAGS, ...args], {
    cwd, encoding, timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 128 * 1024 * 1024, env: GIT_ENV,
  });
}

function makeMirror() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orcy-test-owners-"));
  fs.chmodSync(tmp, 0o700);
  return {
    tmp,
    write(rel, content) {
      if (!safeRelPath(rel)) throw new Error(`unsafe relative path refused: ${rel}`);
      const dest = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      const fd = fs.openSync(dest, NOFOLLOW_WRITE, 0o600);
      try { fs.writeFileSync(fd, content); } finally { fs.closeSync(fd); }
    },
    cleanup() {
      const r = path.resolve(tmp);
      if (path.dirname(r) !== path.resolve(os.tmpdir()) || !path.basename(r).startsWith("orcy-test-owners-")) throw new Error(`unsafe temp cleanup refused: ${r}`);
      fs.rmSync(r, { recursive: true, force: true });
    },
  };
}

function writeMigrationMarkers(mirror, allPaths, symlinkPaths) {
  try {
    const pkg = JSON.parse(readMirrorText(mirror.tmp, "packages/api/package.json"));
    const script = pkg?.scripts?.["test:production-migration"];
    for (const f of typeof script === "string" ? script.split(/\s+/) : []) {
      const rel = `packages/api/${f}`;
      if (!f.startsWith("src/test/") || !allPaths.has(rel) || symlinkPaths.has(rel) || !safeRelPath(rel)) continue;
      try { mirror.write(rel, ""); } catch { /* already mirrored as a regular file — fine */ }
    }
  } catch { /* readProductionMigrationFiles below reports its own exact failure */ }
}

function resolveCommitSha(repoRoot, ref, label = "ref") {
  if (typeof ref !== "string" || !ref || ref.startsWith("-") || /[\0\n\r]/.test(ref)) throw new Error(`Invalid or option-like ${label}: ${String(ref)}`);
  const r = runGit(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  const out = String(r.stdout).trim();
  if (r.status !== 0 || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(out)) throw new Error(`Cannot resolve ${label} to a commit: ${ref}`);
  return out;
}

/** Commit snapshot via ls-tree modes + bounded git cat-file --batch; no archive, no tar, no links. */
function gitSnapshot(repoRoot, sha) {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) throw new Error(`refusing non-verified sha: ${sha}`);
  const ls = runGit(repoRoot, ["ls-tree", "-r", "-l", "-z", "--full-tree", sha]);
  if (ls.status !== 0 || ls.error) throw new Error(`git ls-tree failed for ${sha}: ${String(ls.stderr).slice(0, 200)}`);
  const files = [];
  const allPaths = new Set();
  const symlinkPaths = new Set();
  const symlinkDirs = [];
  const seedUnknowns = [];
  const fetchList = [];
  for (const rec of String(ls.stdout).split("\0").filter(Boolean)) {
    const tab = rec.indexOf("\t");
    if (tab < 1) throw new Error("unexpected git ls-tree record");
    const [mode, type, oid, sizeStr] = rec.slice(0, tab).trim().split(/\s+/);
    const rel = rec.slice(tab + 1);
    if (!safeRelPath(rel)) { seedUnknowns.push({ source: rel.slice(0, 80), reason: "unsafe path in git tree skipped" }); continue; }
    allPaths.add(rel);
    if (mode === "120000") {
      symlinkPaths.add(rel);
      if (isSelectorInput(rel) || isCandidatePath(rel)) { files.push(rel); seedUnknowns.push({ source: rel, reason: "symlink entry (mode 120000) not followed" }); }
      else if (rel === ".github" || rel.startsWith(".github/") || rel === "packages" || rel.startsWith("packages/") || rel === "scripts" || rel.startsWith("scripts/")) {
        symlinkDirs.push(rel);
        seedUnknowns.push({ source: rel, reason: "symlink path under selector/package root not followed (possible subtree)" });
      }
      continue;
    }
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) {
      seedUnknowns.push({ source: rel, reason: `unsupported non-regular git entry (${type} ${mode})` });
      continue;
    }
    files.push(rel);
    if (!isSelectorInput(rel)) continue;
    const size = Number(sizeStr);
    if (!Number.isInteger(size) || size < 0 || size > MAX_SELECTOR_BYTES) {
      seedUnknowns.push({ source: rel, reason: `selector exceeds size bound (${sizeStr} bytes > ${MAX_SELECTOR_BYTES})` });
      continue;
    }
    fetchList.push({ oid, size, rel });
  }

  const mirror = makeMirror();
  try {
    const accepted = [];
    let total = 0;
    for (const item of fetchList) {
      if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(item.oid)) throw new Error("non-hex blob id from ls-tree");
      if (total + item.size > MAX_BATCH_BYTES) { seedUnknowns.push({ source: item.rel, reason: `selector batch byte budget (${MAX_BATCH_BYTES}) exceeded` }); continue; }
      total += item.size;
      accepted.push(item);
    }
    if (accepted.length) {
      const oids = [...new Set(accepted.map((i) => i.oid))];
      const r = spawnSync("git", [...GIT_FLAGS, "cat-file", "--batch"], {
        cwd: repoRoot, input: Buffer.from(`${oids.join("\n")}\n`, "utf8"),
        maxBuffer: total + oids.length * 128 + 4096, timeout: 30_000, killSignal: "SIGKILL", env: GIT_ENV,
      });
      if (r.status !== 0 || r.error || !Buffer.isBuffer(r.stdout)) throw new Error(`git cat-file --batch failed: ${r.error?.message ?? r.stderr?.toString("utf8").slice(0, 200) ?? `status ${r.status}`}`);
      const buf = r.stdout;
      const byOid = new Map();
      let off = 0;
      for (const oid of oids) {
        const nl = buf.indexOf(10, off);
        if (nl === -1) throw new Error("truncated git cat-file --batch output");
        const parts = buf.subarray(off, nl).toString("utf8").split(" ");
        off = nl + 1;
        const size = Number(parts[2]);
        if (parts[0] !== oid || parts[1] !== "blob" || !Number.isInteger(size) || size < 0 || size > MAX_SELECTOR_BYTES || off + size >= buf.length || buf[off + size] !== 10) {
          throw new Error(`unexpected git cat-file --batch record for ${oid}`);
        }
        byOid.set(oid, buf.subarray(off, off + size));
        off += size + 1;
      }
      if (off !== buf.length) throw new Error("trailing bytes in git cat-file --batch output");
      for (const item of accepted) mirror.write(item.rel, byOid.get(item.oid));
    }
    writeMigrationMarkers(mirror, allPaths, symlinkPaths);
  } catch (e) {
    try { mirror.cleanup(); } catch { /* keep original error */ }
    throw e;
  }
  return { kind: "git", root: mirror.tmp, sha, files: files.sort(), allPaths, symlinkPaths, symlinkDirs, seedUnknowns, walkIncomplete: false, cleanup: mirror.cleanup };
}

/** Worktree snapshot via lstat walk (no link following) into a confined regular-file mirror. */
function worktreeSnapshot(rootDirAbs) {
  const realRoot = fs.realpathSync(rootDirAbs);
  if (!fs.statSync(realRoot).isDirectory()) throw new Error(`--root is not a directory: ${rootDirAbs}`);
  const mirror = makeMirror();
  const files = [];
  const allPaths = new Set();
  const symlinkPaths = new Set();
  const seedUnknowns = [];
  const symlinkDirs = [];
  let totalSelBytes = 0;
  let walkIncomplete = false;
  const walk = (dir, relDir) => {
    let names;
    try { names = fs.readdirSync(dir).sort(); } catch (e) {
      walkIncomplete = true;
      seedUnknowns.push({ source: relDir || ".", reason: `unreadable directory (${e.code ?? e.message}) — subtree not enumerated` });
      return;
    }
    for (const name of names) {
      if (SKIP_DIRS.has(name)) continue;
      const rel = relDir ? `${relDir}/${name}` : name;
      const full = path.join(dir, name);
      let st;
      try { st = fs.lstatSync(full); } catch (e) {
        seedUnknowns.push({ source: rel, reason: `lstat failed (${e.code ?? e.message})` });
        if (isSelectorInput(rel)) walkIncomplete = true;
        continue;
      }
      if (st.isSymbolicLink()) {
        symlinkPaths.add(rel);
        if (isSelectorInput(rel) || isCandidatePath(rel)) {
          files.push(rel);
          seedUnknowns.push({ source: rel, reason: "symlink input/candidate not followed" });
        } else if (rel === ".github" || rel.startsWith(".github/") || rel === "packages" || rel.startsWith("packages/") || rel === "scripts" || rel.startsWith("scripts/")) {
          symlinkDirs.push(rel);
          seedUnknowns.push({ source: rel, reason: "symlink path under selector/package root not followed (possible subtree)" });
        }
        continue;
      }
      if (st.isDirectory()) { walk(full, rel); continue; }
      if (!st.isFile()) {
        if (isSelectorInput(rel)) { seedUnknowns.push({ source: rel, reason: "non-regular selector input (FIFO/socket/device) refused" }); walkIncomplete = true; }
        else if (isCandidatePath(rel)) seedUnknowns.push({ source: rel, reason: "non-regular candidate file refused" });
        continue;
      }
      files.push(rel);
      allPaths.add(rel);
      if (!isSelectorInput(rel)) continue;
      try {
        const fd = fs.openSync(full, fs.constants.O_RDONLY | NOFOLLOW);
        let buf;
        try {
          const fst = fs.fstatSync(fd);
          if (!fst.isFile()) throw new Error("not a regular file");
          if (fst.size > MAX_SELECTOR_BYTES) throw new Error(`exceeds ${MAX_SELECTOR_BYTES} byte bound`);
          if (totalSelBytes + fst.size > MAX_BATCH_BYTES) throw new Error(`exceeds ${MAX_BATCH_BYTES} batch byte budget`);
          totalSelBytes += fst.size;
          buf = fs.readFileSync(fd);
        } finally { fs.closeSync(fd); }
        mirror.write(rel, buf);
      } catch (e) {
        seedUnknowns.push({ source: rel, reason: `selector read failed (${e.code ?? e.message})` });
      }
    }
  };
  try {
    walk(realRoot, "");
    writeMigrationMarkers(mirror, allPaths, symlinkPaths);
  } catch (e) {
    try { mirror.cleanup(); } catch { /* keep original error */ }
    throw e;
  }
  return { kind: "worktree", root: mirror.tmp, sha: null, files: files.sort(), allPaths, symlinkPaths, symlinkDirs, seedUnknowns, walkIncomplete, cleanup: mirror.cleanup };
}

// --- Matrix and step `if` subset ---

const MAX_MATRIX_LEGS = 256;

export function expandMatrix(matrix, source, unknowns) {
  if (!matrix) return [{}];
  const keys = matrix && typeof matrix === "object" && !Array.isArray(matrix) ? Object.keys(matrix).filter((k) => k !== "include") : null;
  const badAxis = (k) => !Array.isArray(matrix[k]) || !matrix[k].every((v) => ["string", "number", "boolean"].includes(typeof v));
  const include = matrix?.include ?? [];
  const badInc = !Array.isArray(include) || include.some((x) => !x || typeof x !== "object" || Array.isArray(x));
  if (!keys || matrix.exclude || keys.some(badAxis) || badInc) {
    unknowns.push({ source, reason: "matrix shape (matrix.exclude / non-primitive axis / include) outside subset" });
    return [];
  }
  // Bound before flatMap allocates Cartesian products or iterates include rows (conservative: upper + include.length).
  let upper = keys.length ? 1 : 0;
  for (const k of keys) { upper *= matrix[k].length; if (upper > MAX_MATRIX_LEGS) break; }
  if (upper + include.length > MAX_MATRIX_LEGS) {
    unknowns.push({ source, reason: `matrix exceeds ${MAX_MATRIX_LEGS}-leg modeled cap` });
    return [];
  }
  let combos = keys.length ? [{}] : [];
  for (const k of keys) combos = combos.flatMap((c) => matrix[k].map((v) => ({ ...c, [k]: v })));
  const base = combos.map((c) => ({ ...c }));
  for (const inc of include) {
    const hit = keys.length ? base.flatMap((o, i) => (keys.every((k) => !(k in inc) || o[k] === inc[k]) ? [i] : [])) : [];
    if (!hit.length) combos.push({ ...inc });
    else for (const i of hit) combos[i] = { ...combos[i], ...inc };
  }
  return combos;
}

const renderMx = (text, ctx) => (typeof text === "string" ? text.replace(/\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}/g, (_, k) => (ctx[k] !== undefined && ctx[k] !== null ? String(ctx[k]) : "")) : text);

function stepIf(cond, ctx) {
  if (cond === undefined || cond === null || cond === "" || cond === true) return "allow";
  if (cond === false || cond === "false") return "skip";
  const mx = /^(?:\$\{\{\s*)?matrix\.([A-Za-z0-9_-]+)(?:\s*\}\})?$/.exec(cond);
  if (mx) return ctx[mx[1]] ? "allow" : "skip";
  return "unknown";
}

function hasTestPotential(run) {
  if (typeof run !== "string") return false;
  if (run.includes("matrix.test")) return true;
  return run.split("\n").some((l) => l.split("&&").some((s) => {
    const seg = s.trim();
    return isTestSegment(seg) || hasNodeTestToken(seg) || /\bvitest\b|\bplaywright\s+test\b/.test(seg) ||
      /(?:^|[\s;|])(?:corepack\s+)?pnpm\b[^;&|\n]*\s(?:run\s+)?(?:test(?::[\w:-]*)?|e2e[\w:-]*)(?=\s|$)/.test(seg);
  }));
}

function segmentGuard(seg) {
  if (!hasTestPotential(seg)) return "skip";
  if (/[|;<>]/.test(seg)) return "unsupported shell operator in test segment";
  const w0 = seg.split(/\s+/)[0] ?? "";
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w0) || w0 === "env") return "env prefix assignment in test command not modeled";
  if (!isTestSegment(seg)) return "test-potential segment outside supported command subset";
  return null;
}

const stepsOf = (j) => (Array.isArray(j?.steps) ? j.steps : []);

const needsListOf = (j) => (Array.isArray(j?.needs) ? j.needs : j?.needs ? [j.needs] : []);

function pushEvents(on) {
  if (typeof on === "string") return ["push", "pull_request"].includes(on) ? [on] : [];
  if (Array.isArray(on)) return on.filter((e) => e === "push" || e === "pull_request");
  return on && typeof on === "object" ? ["push", "pull_request"].filter((e) => Object.hasOwn(on, e)) : [];
}

/** Per-event main-branch trigger reach: "allow" (fires on main), "skip" (provably never on main), "unknown" (filter outside literal subset). */
function mainTriggerStatus(on, ev) {
  if (typeof on === "string" || Array.isArray(on)) return "allow";
  const cfg = on?.[ev];
  if (cfg === null || cfg === undefined) return "allow";
  if (typeof cfg !== "object" || Array.isArray(cfg)) return "unknown";
  const keys = Object.keys(cfg);
  if (keys.some((k) => k !== "branches" && !(ev === "push" && k === "tags"))) return "unknown";
  const b = cfg.branches;
  if (b === undefined) return ev === "push" && cfg.tags !== undefined ? "skip" : keys.length === 0 ? "allow" : "unknown";
  if (!Array.isArray(b) || !b.every((s) => typeof s === "string")) return "unknown";
  if (b.some((s) => s.includes("!") || s.includes("\\"))) return "unknown"; // negation or escaped selectors can exclude main even alongside literal 'main'
  if (b.includes("main")) return "allow"; // only positive patterns remain after negation check: union entries cannot exclude 'main'
  return b.some((s) => /[*?[\]{}()!+@\\]/.test(s)) ? "unknown" : "skip";
}

// --- Snapshot model ---

function buildModel(snap) {
  const root = snap.root;
  const unknowns = [...snap.seedUnknowns];
  const addUnknown = (source, reason) => unknowns.push({ source, reason });
  const allFiles = snap.files.filter((f) => !f.split("/").slice(0, -1).some((d) => SKIP_DIRS.has(d)));
  const candidates = new Set(allFiles.filter(isCandidatePath));

  const pkgDirSet = new Set();
  if (allFiles.includes("package.json")) pkgDirSet.add("");
  for (const f of allFiles) if (/^packages\/[^/]+\/package\.json$/.test(f)) pkgDirSet.add(path.posix.dirname(f));
  const pkgDirs = [...pkgDirSet].sort();
  const manifests = new Map();
  const badPkgDirs = new Set();
  for (const dir of pkgDirs) {
    try {
      const j = JSON.parse(readMirrorText(root, dir ? `${dir}/package.json` : "package.json"));
      manifests.set(dir, { dirRel: dir, name: j.name || (dir ? path.posix.basename(dir) : "orcy"), scripts: j.scripts && typeof j.scripts === "object" ? j.scripts : {} });
    } catch (e) { badPkgDirs.add(dir); addUnknown(dir || ".", `package.json unreadable or invalid: ${e.message}`); }
  }
  const byName = new Map([...manifests.values()].map((m) => [m.name, m]));

  const vitestConfigs = new Map();
  const playwrightConfigs = new Map();
  for (const rel of allFiles) {
    const base = path.posix.basename(rel);
    if (/^vitest(\..+)?\.config\.[cm]?[jt]s$/.test(base)) {
      const pkgDir = path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel);
      let parsed;
      try { parsed = readVitestConfig(readMirrorText(root, rel)); }
      catch (e) { parsed = { include: V_INC, exclude: V_EXC, environment: "node", ok: false, unknown: [`config read failed: ${e.message}`] }; }
      for (const u of parsed.unknown) addUnknown(rel, u);
      vitestConfigs.set(rel, { ...parsed, pkgDir });
    } else if (/^playwright(\..+)?\.config\.[cm]?[jt]s$/.test(base)) {
      let parsed;
      try { parsed = readPlaywrightConfig(readMirrorText(root, rel), rel); }
      catch (e) { parsed = { configDir: path.posix.dirname(rel), testDir: ".", testMatch: [], testIgnore: [], ok: false, unknown: [`config read failed: ${e.message}`] }; }
      for (const u of parsed.unknown) addUnknown(rel, u);
      const testDirRel = relJoin(parsed.configDir, parsed.testDir);
      const match = pwMatcher(parsed.testMatch);
      const ignore = pwMatcher(parsed.testIgnore);
      const ok = parsed.ok && testDirRel !== null && match !== null && ignore !== null;
      if (parsed.ok && !ok) addUnknown(rel, "testDir/testMatch/testIgnore failed to compile");
      playwrightConfigs.set(rel, { ...parsed, ok, discovered: ok ? new Set(allFiles.filter((f) => isUnder(testDirRel, f) && match(f) && !ignore(f))) : new Set() });
    }
  }

  const poolCache = new Map();
  function vitestPool(configRel, pkgDir) {
    const key = `${configRel ?? "<default>"}::${pkgDir}`;
    if (!poolCache.has(key)) {
      const cfg = configRel ? vitestConfigs.get(configRel) : null;
      const files = (!cfg || cfg.ok)
        ? new Set(allFiles.filter((f) => isUnder(pkgDir, f) && vGlob(path.posix.relative(pkgDir || ".", f), cfg?.include ?? V_INC) && !vGlob(path.posix.relative(pkgDir || ".", f), cfg?.exclude ?? V_EXC)))
        : null;
      poolCache.set(key, { files, env: cfg?.environment ?? "node", label: configRel ?? `${pkgDir || "."}:vitest-defaults` });
    }
    return poolCache.get(key);
  }

  let migration = { ok: false, files: [], excludeArgs: [], error: null };
  try { const files = readProductionMigrationFiles(root); migration = { ok: true, files, excludeArgs: excludeArgs(files), error: null }; }
  catch (e) { migration.error = e instanceof Error ? e.message : String(e); addUnknown("packages/api/package.json#test:production-migration", migration.error); }

  function targetPkgs(p, cwd) {
    if (!p.filters.length) {
      if (p.recursive) return [...manifests.values()].filter((m) => m.dirRel !== "");
      return [manifests.get(cwd) ?? manifests.get("")].filter(Boolean);
    }
    if (p.filters.some((f) => f.includes("...") || /[*?{}]/.test(f))) {
      addUnknown("pnpm --filter", `dependency/glob filter outside exact package subset: ${p.filters.join(" ")}`);
      return null;
    }
    const negDirs = new Set();
    for (const f of p.filters.filter((x) => x.startsWith("!"))) {
      const clean = f.slice(1).replace(/^\.\//, "");
      const mp = byName.get(clean) ?? manifests.get(clean);
      negDirs.add(mp ? mp.dirRel : clean);
    }
    const found = new Map();
    let bad = false;
    for (const f of p.filters.filter((x) => !x.startsWith("!"))) {
      const clean = f.replace(/^\.\//, "");
      const m = byName.get(clean) ?? manifests.get(clean);
      if (m && m.dirRel !== "") found.set(m.dirRel, m); else { bad = true; addUnknown("pnpm --filter", `unsupported filter '${f}'`); }
    }
    return bad ? null : [...found.values()].filter((m) => !negDirs.has(m.dirRel));
  }

  const discoveredByFile = new Map();
  const selectedByFile = new Map();
  const ciHitsByFile = new Map();
  const uncertainCi = new Set();
  const uncertainDirs = [...snap.symlinkDirs];
  const dangling = new Map();
  const coveredPw = new Set();
  const vitestDirs = new Set();
  for (const [configRel, c] of [...vitestConfigs, ...playwrightConfigs]) {
    if (!c.ok) { const d = path.posix.dirname(configRel); uncertainDirs.push(d === "." ? "" : d); }
  }

  function addRunner({ pkgDir, script = null, runner, argv, origin, ci = null }) {
    const label = script ? `${manifests.get(pkgDir)?.name ?? pkgDir} ${script}` : origin;
    let selected = new Set();
    let runtime = runner === "playwright" ? "playwright" : "node:test";
    let groupKey = "";
    let unknownSel = false;
    let explicitTarget = false;
    let dedicatedReason = script && script !== "test" ? `dedicated script '${script}'` : null;

    if (runner === "vitest") {
      const p = parseVitest(argv);
      const configRel = p.config !== null ? relJoin(pkgDir, p.config) : defaultConfigIn(V_NAMES, vitestConfigs, pkgDir);
      const pool = p.config !== null && (!configRel || !vitestConfigs.has(configRel)) ? null : vitestPool(configRel, pkgDir);
      if (p.bad) { addUnknown(origin, p.bad); unknownSel = true; if (ci) uncertainDirs.push(pkgDir); }
      if (!pool || !pool.files) {
        addUnknown(origin, `vitest discovery unknown (config: ${configRel ?? "defaults"})`);
        unknownSel = true;
        if (ci) uncertainDirs.push(pkgDir);
        groupKey = `vmiss|${configRel}`;
      } else {
        runtime = `vitest (${pool.env})`;
        vitestDirs.add(pkgDir);
        const relOf = (f) => path.posix.relative(pkgDir || ".", f);
        const qMatch = (f, q) => vitestFilterMatch(relOf(f), q, pkgDir);
        let sel = [...pool.files].filter((f) => !vGlob(relOf(f), p.exclude) && (!p.filters.length || p.filters.some((q) => qMatch(f, q))));
        for (const q of p.filters) {
          if (!/[*?{}[\]]/.test(q) && /\.(?:test|spec)\./.test(q) && ![...pool.files].some((f) => qMatch(f, q))) dangling.set(`${label}|${q}`, `${label} names missing test file '${q}'`);
        }
        if (p.shard !== null) { const sl = shardSlice(sel, pkgDir, p.shard); if (!sl) { addUnknown(origin, `invalid --shard '${p.shard}'`); unknownSel = true; } else sel = sl; }
        selected = new Set(sel);
        groupKey = `s|${pkgDir}|${script ?? pool.label}|${pool.label}|${[...p.exclude].sort().join(",")}|${p.filters.join(",")}`;
      }
      explicitTarget = p.filters.length > 0 && p.filters.every((q) => /\.(?:test|spec)\./.test(q) && !/[*?{}[\]]/.test(q));
      const fl = [p.serial ? "--fileParallelism=false serial files" : "", p.workers1 ? "--maxWorkers=1 single worker" : ""].filter(Boolean);
      if (dedicatedReason && fl.length) dedicatedReason = `dedicated script '${script}' (${fl.join(", ")})`;
    } else if (runner === "playwright") {
      const p = parsePlaywrightArgs(argv);
      const configArg = p.config;
      const filters = p.filters;
      if (p.bad) { addUnknown(origin, p.bad); unknownSel = true; if (ci) uncertainDirs.push(pkgDir); }
      const configRel = configArg !== null ? relJoin(pkgDir, configArg) : defaultConfigIn(P_NAMES, playwrightConfigs, pkgDir);
      if (configRel && !ci) coveredPw.add(configRel);
      const cfg = configRel ? playwrightConfigs.get(configRel) : null;
      if (!cfg || !cfg.ok) { addUnknown(origin, `playwright config unavailable: ${configRel ?? "(none)"}`); unknownSel = true; if (ci) uncertainDirs.push(pkgDir); }
      else for (const f of cfg.discovered) if (!filters.length || filters.some((q) => f.includes(q))) selected.add(f);
      explicitTarget = filters.length > 0 && filters.every((q) => /\.(?:test|spec)\./.test(q) && !/[*?{}[\]]/.test(q));
      groupKey = `p|${pkgDir}|${configRel}|${filters.join(",")}`;
    } else {
      const p = parseNodeTestArgs(argv);
      if (p.bad) { addUnknown(origin, p.bad); unknownSel = true; if (ci) uncertainDirs.push(pkgDir); }
      const eff = p.patterns.length ? p.patterns : ["**/*.test.mjs"];
      selected = new Set(allFiles.filter((f) => isUnder(pkgDir, f) && eff.some((g) => path.matchesGlob(pkgDir ? f.slice(pkgDir.length + 1) : f, g))));
      groupKey = `n|${pkgDir}|${p.patterns.join(",")}`;
    }

    const groupType = script === "test" ? "test" : script ? "script" : "exec";
    const commandText = `${runner} ${argv.join(" ")}`;
    if (ci) {
      const ciInfo = { ...ci, selectionUnknown: Boolean(ci.selectionUnknown || unknownSel) };
      if (ciInfo.selectionUnknown) { for (const f of selected) uncertainCi.add(f); return; }
      const owner = ciInfo.aggregateCheckName && ciInfo.isWorkspacePartLeg ? `${ciInfo.aggregateCheckName} [leg: ${ciInfo.legName}]` : ciInfo.legName;
      for (const f of selected) pushToMap(ciHitsByFile, f, { ci: ciInfo, owner, script, runtime, groupKey, groupType, commandText, label, explicitTarget });
      return;
    }
    for (const f of selected) {
      pushToMap(selectedByFile, f, { script, label, kind: script ? "local-script" : "local-config", runtime, dedicatedReason });
      if (runner === "node") pushToMap(discoveredByFile, f, `node:test glob (${label})`);
    }
  }

  function noteCiUnknown(source, reason, text = "", pkgDirFallback = "") {
    addUnknown(source, reason);
    const str = String(text);
    if (str.includes("matrix.test") || /[;|]/.test(str)) { uncertainDirs.push(""); return; }
    const pos = new Set(), neg = new Set();
    let sawFilter = false, unresolved = false;
    const recursive = /(?:^|\s)(?:-r|--recursive)(?=\s|$)/.test(str);
    for (const m of str.matchAll(/(?:--filter|-F)(?:=|\s+)['"]?([^\s'"]+)/g)) {
      sawFilter = true;
      const raw = m[1];
      const negated = raw.startsWith("!");
      const clean = (negated ? raw.slice(1) : raw).replace(/^\.\//, "");
      if (clean.includes("...") || /[*?{}]/.test(clean)) { unresolved = true; continue; }
      const mp = byName.get(clean) ?? manifests.get(clean);
      if (mp) (negated ? neg : pos).add(mp.dirRel);
      else unresolved = true;
    }
    if (unresolved) {
      const pool = new Set(manifests.keys());
      if (!recursive) pool.add("");
      for (const d of pool) if ((!recursive || d !== "") && !neg.has(d)) uncertainDirs.push(d);
      return;
    }
    if (pos.size) uncertainDirs.push(...pos);
    else if (sawFilter) uncertainDirs.push(...[...manifests.keys()].filter((d) => !neg.has(d) && (!recursive || d !== "")));
    else uncertainDirs.push(pkgDirFallback || "");
  }

  function runLine(line, ctx) {
    const failLine = (reason) => { if (ctx.ci) noteCiUnknown(ctx.origin, reason, line, ctx.pkgDir); else addUnknown(ctx.origin, reason); };
    if (ctx.depth > 6) { failLine("script recursion depth > 6"); return; }
    if (/['"`]/.test(line)) { failLine(`quoted shell syntax in test command not modeled: ${line.slice(0, 60)}`); return; }
    const w = line.split(/\s+/).filter(Boolean);
    const rk = runnerKind(w);
    if (rk) {
      if (rk === "node") { const badPre = badNodePreFlag(w, nodeTestIndex(w)); if (badPre) { failLine(`unmodeled node option before --test '${badPre}'`); return; } }
      addRunner({ pkgDir: ctx.pkgDir, script: ctx.script, runner: rk, argv: [...(rk === "node" ? w.slice(nodeTestIndex(w)) : w.slice(1)), ...ctx.extra], origin: ctx.origin, ci: ctx.ci });
      return;
    }
    const p = parsePnpm(w);
    if (!p) { if (ctx.ci) noteCiUnknown(ctx.origin, `unmodeled pnpm test command: ${line.slice(0, 80)}`, line, ctx.pkgDir); return; }
    if (!p.exec && p.extra.includes("--")) { failLine("ambiguous pnpm '--' argument forwarding in test command outside subset"); return; }
    const targets = targetPkgs(p, ctx.pkgDir);
    if (!targets || !targets.length) { if (ctx.ci) noteCiUnknown(ctx.origin, "no resolvable target packages for CI command", line, ctx.pkgDir); return; }
    for (const t of targets) {
      if (p.exec) { runLine(p.exec.join(" "), { ...ctx, pkgDir: t.dirRel, script: null, extra: [], depth: ctx.depth + 1 }); continue; }
      const st = t.scripts[p.script];
      if (typeof st !== "string") { if (!p.recursive) failLine(`script '${p.script}' missing on ${t.name}`); continue; }
      const extra = [...p.extra, ...ctx.extra];
      const segs = st.split("&&").map((s) => s.trim()).filter((s) => (ctx.ci ? hasTestPotential(s) : isTestSegment(s)));
      segs.forEach((seg, i) => {
        if (ctx.ci) {
          const g = segmentGuard(seg);
          if (g) { noteCiUnknown(ctx.origin, g, seg, t.dirRel); return; }
        }
        runLine(seg, { ...ctx, pkgDir: t.dirRel, script: p.script, extra: i === segs.length - 1 ? extra : [], depth: ctx.depth + 1 });
      });
    }
  }

  // Local package test scripts (root `test` fans out to suites enumerated per package) and local PW configs
  for (const pkg of manifests.values()) {
    for (const [script, text] of Object.entries(pkg.scripts)) {
      if (typeof text !== "string" || script.endsWith(":watch") || (pkg.dirRel === "" && script === "test")) continue;
      const segs = text.split("&&").map((s) => s.trim()).filter((s) => isTestSegment(s));
      segs.forEach((seg) => runLine(seg, { pkgDir: pkg.dirRel, script, origin: `${pkg.name} script '${script}'`, ci: null, extra: [], depth: 0 }));
    }
  }
  for (const [configRel, cfg] of playwrightConfigs) {
    if (!cfg.ok || coveredPw.has(configRel)) continue;
    let ownerDir = "";
    for (const d of manifests.keys()) if (d && isUnder(d, configRel) && d.length > ownerDir.length) ownerDir = d;
    const rel = path.posix.relative(ownerDir || ".", configRel);
    const origin = `corepack pnpm --filter ${manifests.get(ownerDir)?.name ?? ownerDir} exec playwright test -c ${rel}`;
    addRunner({ pkgDir: ownerDir, runner: "playwright", argv: ["test", "-c", rel], origin });
  }

  const matrixLegsCache = new Map();
  const matrixLegsFor = (job, source, sinkUnknowns) => {
    if (!matrixLegsCache.has(job)) {
      const tmp = [];
      const legs = expandMatrix(job.strategy?.matrix, source, tmp);
      const entry = { legs, hadUnknown: tmp.length > 0 };
      matrixLegsCache.set(job, entry);
      if (sinkUnknowns) sinkUnknowns.push(...tmp);
      return entry;
    }
    return matrixLegsCache.get(job);
  };

  const parsedWfs = new Map();
  let workflowUnknown = false;
  for (const wfRel of allFiles.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)).sort()) {
    let wf = null;
    let raw = null;
    try { raw = readMirrorText(root, wfRel); wf = yamlParse(raw); }
    catch (e) { addUnknown(wfRel, `workflow unreadable or YAML parse error: ${e.message}`); }
    parsedWfs.set(wfRel, wf);
    if (!wf || typeof wf !== "object" || !wf.jobs) {
      if (raw === null || (raw.trim() !== "" && (!wf || typeof wf !== "object"))) workflowUnknown = true;
      continue;
    }
    if (typeof wf.jobs !== "object" || Array.isArray(wf.jobs)) { addUnknown(wfRel, "workflow jobs must be a mapping (outside subset)"); continue; }
    const events = pushEvents(wf.on);
    if (!events.length) continue;
    const tStates = events.map((ev) => mainTriggerStatus(wf.on, ev));
    if (!tStates.includes("allow") && !tStates.includes("unknown")) continue; // non-main literal branches / tag-only push: never runs on main
    const triggerUnknown = !tStates.includes("allow"); // uncertain filter and no independent unconditional main trigger
    if (triggerUnknown) addUnknown(wfRel, "trigger paths/paths-ignore/branches filter outside literal main subset");
    for (const [jobId, job] of Object.entries(wf.jobs)) {
      if (!job || typeof job !== "object") continue;
      if (job.steps !== undefined && job.steps !== null && !Array.isArray(job.steps)) addUnknown(`${wfRel}#${jobId}`, "job.steps is not an array (outside subset)");
      const jSteps = stepsOf(job);
      const { legs } = matrixLegsFor(job, `${wfRel}#${jobId}`, unknowns);
      const jobHasTest = jSteps.some((s) => s && hasTestPotential(s.run));
      if (job.strategy?.matrix && !legs.length && jobHasTest) {
        for (const s of jSteps) if (s && hasTestPotential(s.run)) noteCiUnknown(`${wfRel}#${jobId}`, `job matrix outside subset for job '${jobId}'`, s.run, "");
        continue;
      }
      const agg = Object.values(wf.jobs).find((j) => j && typeof j === "object" && needsListOf(j).includes(jobId) && typeof j.name === "string" && !j.name.includes("${{"));
      const setupNode = jSteps.find((s) => s?.with?.["node-version"] !== undefined);
      legs.forEach((ctx, legIndex) => {
        const jobCond = stepIf(job.if, ctx);
        if (jobCond === "skip") return; // disabled job leg never runs on CI
        const legName = renderMx(typeof job.name === "string" ? job.name : jobId, ctx);
        let nodeVersion = ctx["node-version"] != null ? String(ctx["node-version"]) : null;
        if (nodeVersion === null && setupNode && setupNode.with["node-version"] != null) { const nv = String(renderMx(setupNode.with["node-version"], ctx)); if (!nv.includes("${{")) nodeVersion = nv; }
        const ciBase = { legName, nodeVersion, jobLegKey: `${wfRel}::${jobId}::${legIndex}`, aggregateCheckName: agg ? renderMx(agg.name, ctx) : null, isWorkspacePartLeg: legName.startsWith("workspace-part (") };
        const jobIfUnknown = jobHasTest && jobCond === "unknown";
        if (jobIfUnknown) addUnknown(`${wfRel}#${legName}`, `job if outside subset: ${String(job.if)}`);
        jSteps.forEach((step, stepIdx) => {
          if (!step || typeof step !== "object" || typeof step.run !== "string" || stepIf(step.if, ctx) === "skip") return;
          const stepName = renderMx(step.name ?? `step#${stepIdx}`, ctx);
          const origin = `${wfRel} job '${legName}' step '${stepName}'`;
          const run = renderMx(step.run, ctx);
          const rawLines = run.split("\n");
          const mxSub = (seg) => seg.replace(/"?\$\{migration_excludes\[@\]\}"?/g, migration.excludeArgs.join(" "));
          const subMx = (seg) => (seg.includes("migration_excludes") ? mxSub(seg) : seg);
          if (rawLines.some((l) => l.trimEnd().endsWith("\\"))) {
            const testSegs = run.replace(/\\\r?\n/g, " ").split("\n").flatMap((l) => l.split("&&")).map((s) => subMx(s.trim())).filter((s) => hasTestPotential(s));
            if (testSegs.length) {
              for (const seg of testSegs) noteCiUnknown(origin, "shell line continuation (\\) in CI test run not modeled", seg, "");
              return;
            }
          }
          const hasMx = run.includes("migration_excludes");
          const canonicalMx = hasMx && run.includes("production-migration-files.mjs --exclude-lines") && migration.ok;
          const cond = stepIf(step.if, ctx);
          const exprUnknown = /\$\{\{/.test(run.replace(/\$\{\{\s*matrix\.[A-Za-z0-9_-]+\s*\}\}/g, ""));
          const shellUnknown = triggerUnknown || jobIfUnknown || cond === "unknown" || (hasMx && !canonicalMx) || exprUnknown;
          if (cond === "unknown") addUnknown(`${wfRel}#${legName}`, `step if outside subset: ${String(step.if)}`);
          if (hasMx && !canonicalMx) addUnknown(`${wfRel}#${legName}`, "migration_excludes not derived from production-migration-files.mjs");
          if (exprUnknown) addUnknown(`${wfRel}#${legName}`, "non-matrix GitHub expression in test command");
          for (const rawSeg of rawLines.flatMap((l) => l.split("&&"))) {
            const seg = subMx(rawSeg.trim());
            const g = segmentGuard(seg);
            if (g === "skip") continue;
            if (g) { noteCiUnknown(origin, g, seg, ""); continue; }
            runLine(seg, { pkgDir: "", script: null, origin, ci: { ...ciBase, stepName, selectionUnknown: shellUnknown }, extra: [], depth: 0 });
          }
        });
      });
    }
  }

  for (const [configRel, cfg] of vitestConfigs) if (cfg.ok) for (const f of vitestPool(configRel, cfg.pkgDir).files ?? []) pushToMap(discoveredByFile, f, configRel);
  for (const dir of vitestDirs) {
    if (dir && !defaultConfigIn(V_NAMES, vitestConfigs, dir)) for (const f of vitestPool(null, dir).files ?? []) pushToMap(discoveredByFile, f, `${dir}:vitest-defaults`);
  }
  for (const [configRel, cfg] of playwrightConfigs) for (const f of cfg.discovered) pushToMap(discoveredByFile, f, configRel);

  // Reuse workspace-gate on a synthetic green listing of this tree's legs
  const lintWf = parsedWfs.get(".github/workflows/lint-and-tests.yml");
  const gateRuns = Boolean(lintWf?.jobs && Object.values(lintWf.jobs).some((j) => stepsOf(j).some((s) => typeof s?.run === "string" && s.run.includes("scripts/workspace-gate.mjs"))));
  let wg = { applicable: false, ok: null, problems: [], reason: "lint-and-tests.yml does not invoke scripts/workspace-gate.mjs in this tree" };
  const lintEv = lintWf ? pushEvents(lintWf.on) : [];
  const lintSt = lintEv.map((ev) => mainTriggerStatus(lintWf.on, ev));
  if (gateRuns) {
    const synth = [];
    const wgErrors = [];
    for (const [jobId, job] of Object.entries(lintWf.jobs)) {
      if (!job || typeof job !== "object") continue;
      const { legs, hadUnknown: mxBad } = matrixLegsFor(job, `${jobId}`, null);
      if (mxBad && String(renderMx(job.name ?? jobId, {})).startsWith("workspace-part (")) wgErrors.push(`matrix not statically expandable for job '${jobId}'`);
      for (const ctx of legs) {
        const jobCond = stepIf(job.if, ctx);
        if (jobCond === "skip") continue; // disabled job is not in the run listing at all
        const legOk = jobCond === "allow";
        synth.push({
          name: renderMx(job.name ?? jobId, ctx), status: "completed", conclusion: legOk ? "success" : "skipped",
          steps: stepsOf(job).filter((s) => stepIf(s?.if, ctx) !== "skip").map((s) => ({ name: renderMx(s?.name ?? "", ctx), conclusion: stepIf(s?.if, ctx) === "allow" ? "success" : "skipped" })),
        });
      }
    }
    if (wgErrors.length) wg = { applicable: true, ok: false, problems: wgErrors.map((p) => `workspace-gate: ${p}`) };
    else {
      try { const g = workspaceGate(synth, root); wg = { applicable: true, ok: g.ok, problems: g.problems }; }
      catch (e) { wg = { applicable: true, ok: false, problems: [`workspace-gate error: ${e.message}`] }; }
    }
  }
  const mainTrigger = !gateRuns ? "not-applicable" : lintSt.includes("allow") ? "runs" : lintSt.length === 0 || !lintSt.includes("unknown") ? "does-not-run" : "uncertain";
  wg = {
    ...wg, scope: "structural-leg-check", runsOnMainStatus: mainTrigger,
    runsOnMain: mainTrigger === "runs" ? true : mainTrigger === "does-not-run" ? false : null,
    note: "ok/problems check only static leg coverage, names and gate structure — not proof the gate ran or that it runs on main CI",
  };

  return { workflows: parsedWfs, manifests, pkgDirs, badPkgDirs: [...badPkgDirs], workflowUnknown: workflowUnknown || snap.walkIncomplete, uncertainDirs, symlinkPaths: snap.symlinkPaths, unknowns, migration, candidates, discoveredByFile, selectedByFile, ciHitsByFile, uncertainCi, workspaceGate: wg, vitestConfigs, playwrightConfigs, dangling };
}

// --- Per-snapshot reconciliation and overlap classification ---

function buildSnapshotReport(model) {
  const files = [];
  const findings = [...model.dangling.values()].map((detail) => ({ kind: "dangling-selector-target", path: null, detail }));
  for (const rel of [...model.candidates].sort()) {
    let pkgDir = null;
    for (const dir of model.pkgDirs) if (dir && isUnder(dir, rel) && (!pkgDir || dir.length > pkgDir.length)) pkgDir = dir;
    const pkgName = pkgDir ? model.manifests.get(pkgDir)?.name ?? pkgDir : "(no workspace package)";
    const sels = model.selectedByFile.get(rel) ?? [];
    const hits = model.ciHitsByFile.get(rel) ?? [];
    const normalCiOwners = uniq(hits.map((h) => h.owner)).sort();

    const groups = new Map();
    for (const h of hits) { if (!groups.has(h.groupKey)) groups.set(h.groupKey, []); groups.get(h.groupKey).push(h); }
    const overlaps = { expected: [], unexpected: [] };
    for (const group of groups.values()) {
      if (group.length <= 1) continue;
      const vs = ciNodeVersions(group);
      const legs = new Set(group.map((h) => h.ci.jobLegKey));
      if (vs.size === group.length && legs.size === group.length && vs.size > 0) overlaps.expected.push(`runtime matrix repeat on Node ${[...vs].sort().join(", ")}`);
      else overlaps.unexpected.push(`command '${group[0].commandText}' repeats ${group.length} times across ${legs.size} CI leg(s) at overlapping Node versions`);
    }
    const gl = [...groups.values()];
    for (let i = 0; i < gl.length; i++) {
      for (let j = i + 1; j < gl.length; j++) {
        const va = ciNodeVersions(gl[i]);
        const vb = ciNodeVersions(gl[j]);
        const A = gl[i][0];
        const B = gl[j][0];
        if (va.size === gl[i].length && vb.size === gl[j].length && va.size > 0 && [...va].every((v) => !vb.has(v))) overlaps.expected.push(`'${A.commandText}' and '${B.commandText}' on disjoint Node versions`);
        else if (isIntentionalProofHit(A) !== isIntentionalProofHit(B)) overlaps.expected.push(`also selected by targeted proof step '${(isIntentionalProofHit(A) ? A : B).ci.stepName}'`);
        else overlaps.unexpected.push(`selected by distinct CI commands '${A.label}' and '${B.label}' at overlapping runtimes`);
      }
    }

    const scriptSels = sels.filter((s) => s.script);
    const configSels = sels.filter((s) => s.kind === "local-config");
    const isUncertain = model.workflowUnknown || model.uncertainCi.has(rel) ||
      model.uncertainDirs.some((d) => d === "" || isUnder(d, rel)) || model.badPkgDirs.some((d) => d === "" || isUnder(d, rel));

    let category = "ci";
    let optInReason = null;
    if (model.symlinkPaths.has(rel)) category = "unknown";
    else if (!normalCiOwners.length) {
      const ded = scriptSels.length > 0 && scriptSels.every((s) => s.dedicatedReason) && configSels.length === 0;
      const cfgOnly = scriptSels.length === 0 && configSels.length > 0;
      if (isUncertain) category = "unknown";
      else if (ded) category = "opt-in";
      else if (cfgOnly) category = "opt-in";
      else category = "unowned";
      if (category === "opt-in" && ded) {
        optInReason = `${uniq(scriptSels.map((s) => s.dedicatedReason)).join("; ")} — local opt-in only (no CI leg runs ${uniq(scriptSels.map((s) => `'${s.label}'`)).join(", ")})`;
      } else if (category === "opt-in" && cfgOnly) {
        optInReason = `local Playwright config only (not run by any CI workflow); local command: ${uniq(configSels.map((s) => s.label)).join(" | ")}`;
      } else if (category === "unknown" && (ded || cfgOnly)) {
        optInReason = ded ? `locally selected by dedicated script(s) ${uniq(scriptSels.map((s) => s.label)).join(", ")} — CI state uncertain, not confirmed opt-in` : "locally selected by Playwright config — CI state uncertain, not confirmed opt-in";
      }
    }

    const runtimes = uniq([...hits.map((h) => h.runtime), ...sels.map((s) => s.runtime)]).sort();
    files.push({
      path: rel, package: pkgName, packageDir: pkgDir, runtimes: runtimes.length ? runtimes : ["unknown"], category,
      discoveredBy: uniq(model.discoveredByFile.get(rel) ?? []).sort(), selectedBy: uniq(sels.map((s) => s.label)).sort(),
      normalCiOwners, optInReason, overlaps, execution: "not-observed", caseCoverage: "unknown (not executed)",
      ciSelections: hits.map((h) => ({ leg: h.ci.legName, owner: h.owner, script: h.script, step: h.ci.stepName ?? null, command: h.label, nodeVersion: h.ci.nodeVersion })),
    });

    if (category === "unowned") {
      const zero = sels.length === 0;
      findings.push({ kind: zero ? "zero-owners" : "no-ci-owner", path: rel, detail: zero ? `${rel} is selected by no command and has no CI owner` : `${rel} is selected locally by ${uniq(sels.map((s) => `'${s.label}'`)).join(", ")} but no CI workflow job/leg selects it` });
    } else if (category === "unknown") findings.push({ kind: "unknown-owner", path: rel, detail: `${rel} has unknown CI ownership because relevant selectors are unknown` });
    for (const u of overlaps.unexpected) findings.push({ kind: "unexpected-overlap", path: rel, detail: `${rel}: ${u}` });
  }

  const unknowns = [];
  const seenU = new Set();
  for (const u of model.unknowns) {
    if (seenU.has(`${u.source}\0${u.reason}`)) continue;
    seenU.add(`${u.source}\0${u.reason}`);
    unknowns.push(u);
    findings.push({ kind: "selector-unknown", path: null, detail: `${u.source}: ${u.reason}` });
  }
  if (model.workspaceGate.applicable && !model.workspaceGate.ok) {
    for (const p of model.workspaceGate.problems) findings.push({ kind: "workspace-gate-problem", path: null, detail: `workspace-gate: ${p}` });
  }
  const summary = { totalCandidates: files.length, ci: 0, optIn: 0, unowned: 0, unknown: 0, zeroOwnerFiles: 0, unexpectedOverlapFiles: 0, findings: findings.length };
  for (const f of files) {
    if (f.category === "ci") summary.ci++;
    else if (f.category === "opt-in") summary.optIn++;
    else if (f.category === "unowned") { summary.unowned++; if (!f.selectedBy.length) summary.zeroOwnerFiles++; }
    else summary.unknown++;
    if (f.overlaps.unexpected.length) summary.unexpectedOverlapFiles++;
  }
  return { summary, files, findings, unknowns, migrationSelector: { ok: model.migration.ok, files: model.migration.files, error: model.migration.error }, workspaceGate: model.workspaceGate };
}

// --- Selector drift and base/head comparison ---

function selectorSummary(model) {
  const out = {};
  for (const m of model.manifests.values()) out[`scripts ${m.dirRel || "root"}`] = JSON.stringify(m.scripts);
  for (const [rel, c] of model.vitestConfigs) out[`config ${rel}`] = JSON.stringify([c.include, c.exclude, c.environment, c.ok]);
  for (const [rel, c] of model.playwrightConfigs) out[`config ${rel}`] = JSON.stringify([c.testDir, c.testMatch.map(String), c.testIgnore.map(String), c.ok]);
  out["production-migration files"] = model.migration.ok ? JSON.stringify(model.migration.files) : `ERROR:${model.migration.error}`;
  for (const [rel, wf] of model.workflows) {
    if (!wf || typeof wf !== "object") { out[`workflow ${rel}`] = "UNREADABLE_OR_NON_OBJECT"; continue; }
    out[`${rel} on`] = JSON.stringify(wf.on ?? null);
    for (const [jobId, j] of (wf.jobs && typeof wf.jobs === "object" && !Array.isArray(wf.jobs) ? Object.entries(wf.jobs) : [])) {
      const steps = stepsOf(j).filter((s) => s && (hasTestPotential(s.run) || s.with?.["node-version"] !== undefined || s.run?.includes?.("migration_excludes") || (typeof s.if === "string" && /matrix\.[A-Za-z0-9_-]+/.test(s.if)))).map((s) => [s.name ?? null, s.if ?? null, s.run ?? null, s.with?.["node-version"] ?? null]);
      if (steps.length || j?.strategy?.matrix || j?.if) out[`${rel} job ${jobId}`] = JSON.stringify({ name: j?.name ?? null, if: j?.if ?? null, matrix: j?.strategy?.matrix ?? null, steps });
    }
  }
  return out;
}

const findingKey = (f) => `${f.kind}\0${f.path ?? ""}\0${f.detail ?? ""}`;
const sameOwners = (a, b) => a && b && a.category === b.category && JSON.stringify([a.normalCiOwners, a.selectedBy, a.overlaps.unexpected]) === JSON.stringify([b.normalCiOwners, b.selectedBy, b.overlaps.unexpected]);

function gitDiffEntries(rootDir, mergeBase, headShaOrNull) {
  const args = headShaOrNull ? ["diff", "-z", "--name-status", "-M", "-C", mergeBase, headShaOrNull, "--"] : ["diff", "-z", "--name-status", "-M", "-C", mergeBase, "--"];
  const r = runGit(rootDir, args);
  if (r.status !== 0) return { ok: false, entries: [], error: String(r.stderr).slice(0, 200) };
  const tok = String(r.stdout).split("\0");
  const entries = [];
  for (let i = 0; i < tok.length;) {
    const st = tok[i++];
    if (st) entries.push(st[0] === "R" || st[0] === "C" ? { status: st[0], from: tok[i++], path: tok[i++] } : { status: st[0], path: tok[i++] });
  }
  if (!headShaOrNull) {
    const u = runGit(rootDir, ["ls-files", "--others", "--exclude-standard", "-z", "--"]);
    const have = new Set(entries.map((e) => e.path));
    if (u.status === 0) for (const p of String(u.stdout).split("\0").filter(Boolean)) if (!have.has(p)) entries.push({ status: "A", path: p });
  }
  return { ok: true, entries, error: null };
}

export function reconcile(options = {}) {
  for (const [flag, v] of [["--base", options.base], ["--head", options.head]]) {
    if (v !== null && v !== undefined && (typeof v !== "string" || !v || v.startsWith("-") || /[\0\n\r]/.test(v))) {
      throw new Error(`Invalid or option-like ${flag} value: ${String(v)}`);
    }
  }
  const rootDir = path.resolve(options.root ?? DEFAULT_ROOT);
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) throw new Error(`--root directory does not exist: ${rootDir}`);
  const pathFilter = options.paths?.length ? new Set(options.paths.map((p) => path.posix.normalize(p))) : null;
  const cleanups = [];
  try {
    const headSnap = options.head ? gitSnapshot(rootDir, resolveCommitSha(rootDir, options.head, "--head")) : worktreeSnapshot(rootDir);
    cleanups.push(() => headSnap.cleanup());
    const headModel = buildModel(headSnap);
    const headReport = buildSnapshotReport(headModel);
    let headShaCache = headSnap.sha ?? null;
    const resolveHeadSha = () => headShaCache ?? (headShaCache = resolveCommitSha(rootDir, "HEAD", "HEAD"));
    let comparison = null;
    let transitions;
    let newFindings;
    let allHeadFindings = headReport.findings;

    if (options.base) {
      const isGit = runGit(rootDir, ["rev-parse", "--git-dir"]).status === 0;
      const shallow = isGit && String(runGit(rootDir, ["rev-parse", "--is-shallow-repository"]).stdout).trim() === "true";
      let mergeBase = null;
      let reason = null;
      if (!isGit) reason = `no git repository at ${rootDir} (absent history)`;
      else {
        try {
          const baseSha = resolveCommitSha(rootDir, options.base, "--base");
          const headSha = resolveHeadSha();
          const mb = runGit(rootDir, ["merge-base", "--", baseSha, headSha]);
          const mbOut = String(mb.stdout).trim();
          if (mb.status === 0 && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(mbOut.split("\n")[0])) mergeBase = mbOut.split("\n")[0];
        } catch (e) { reason = e.message; }
        if (!mergeBase && !reason) {
          reason = shallow
            ? `shallow checkout (truncated history): git merge-base ${options.base} unavailable — deepen history; head audit is complete`
            : `git merge-base ${options.base} unavailable (absent ref or unrelated history; not a clean pass)`;
        }
        if (!mergeBase && shallow && reason && !/shallow/i.test(reason)) reason = `shallow checkout (truncated history): ${reason}`;
      }
      if (!mergeBase) comparison = { status: "unknown", baseRef: options.base, mergeBase: null, shallowRepository: shallow, reason, transitionsComplete: false, selectorChanges: [] };
      else {
        const diff = gitDiffEntries(rootDir, mergeBase, headSnap.sha);
        const baseSnap = gitSnapshot(rootDir, mergeBase);
        cleanups.push(() => baseSnap.cleanup());
        const baseModel = buildModel(baseSnap);
        const baseReport = buildSnapshotReport(baseModel);
        const a = selectorSummary(baseModel);
        const b = selectorSummary(headModel);
        const selectorChanges = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter((k) => a[k] !== b[k])
          .map((k) => `${k} ${a[k] === undefined ? "added" : b[k] === undefined ? "removed" : "changed"}`);
        comparison = {
          status: diff.ok ? "ok" : "unknown", baseRef: options.base, mergeBase,
          headSha: resolveHeadSha(),
          shallowRepository: shallow, reason: diff.ok ? null : diff.error, transitionsComplete: diff.ok, selectorChanges, baseSummary: baseReport.summary,
        };

        if (diff.ok) {
        const bMap = new Map(baseReport.files.map((f) => [f.path, f]));
        const hMap = new Map(headReport.files.map((f) => [f.path, f]));
        const toOld = new Map();
        const fromNew = new Map();
        const changed = new Set();
        for (const e of diff.entries) { changed.add(e.path); if (e.status === "R" && e.from) { toOld.set(e.path, e.from); fromNew.set(e.from, e.path); } }
        transitions = [];
        const lostCiOwner = [];
        const emit = (bf, hf, oldP, newP, change) => {
          const headCategory = hf ? hf.category : (newP && headSnap.allPaths.has(newP) ? "not-a-test-candidate" : "deleted");
          transitions.push({ path: newP ?? oldP, oldPath: change === "renamed" || change === "deleted" ? oldP : null, change, baseCategory: bf ? bf.category : "absent", headCategory, baseCiOwners: bf?.normalCiOwners ?? [], headCiOwners: hf?.normalCiOwners ?? [] });
          if (bf?.category === "ci" && headCategory !== "ci" && headCategory !== "unknown" && change !== "deleted") {
            lostCiOwner.push({ kind: "lost-ci-owner", path: newP ?? oldP, detail: `${oldP}${newP && newP !== oldP ? ` -> ${newP}` : ""} lost normal CI owners (${bf.normalCiOwners.join(", ")})` });
          }
        };
        for (const [newP, hf] of hMap) {
          const oldP = toOld.get(newP) ?? newP;
          const bf = bMap.get(oldP);
          const change = toOld.has(newP) ? "renamed" : !bf ? "added" : changed.has(newP) || changed.has(oldP) ? "modified" : "selector-driven";
          if (change !== "selector-driven" || !sameOwners(bf, hf)) emit(bf, hf, oldP, newP, change);
        }
        for (const [oldP, bf] of bMap) {
          const newP = fromNew.get(oldP) ?? oldP;
          if (!hMap.has(newP)) emit(bf, null, oldP, fromNew.get(oldP) ?? null, fromNew.has(oldP) ? "renamed" : "deleted");
        }
        transitions.sort((x, y) => x.path.localeCompare(y.path));
        allHeadFindings = [...headReport.findings, ...lostCiOwner];
        const baseKeys = new Set(baseReport.findings.map(findingKey));
        newFindings = allHeadFindings.filter((f) => !baseKeys.has(findingKey(f)));
        }
      }
    }

    if (pathFilter) {
      if (transitions) transitions = transitions.filter((t) => pathFilter.has(t.path) || (t.oldPath && pathFilter.has(t.oldPath)));
      if (newFindings) newFindings = newFindings.filter((f) => !f.path || pathFilter.has(f.path));
      allHeadFindings = allHeadFindings.filter((f) => !f.path || pathFilter.has(f.path));
    }
    const outFiles = pathFilter ? headReport.files.filter((f) => pathFilter.has(f.path)) : headReport.files;
    let summary = { ...headReport.summary, findings: allHeadFindings.length };
    if (pathFilter) {
      summary = { totalCandidates: outFiles.length, ci: 0, optIn: 0, unowned: 0, unknown: 0, zeroOwnerFiles: 0, unexpectedOverlapFiles: 0, findings: allHeadFindings.length };
      for (const f of outFiles) {
        if (f.category === "ci") summary.ci++; else if (f.category === "opt-in") summary.optIn++; else if (f.category === "unowned") { summary.unowned++; if (!f.selectedBy.length) summary.zeroOwnerFiles++; } else summary.unknown++;
        if (f.overlaps.unexpected.length) summary.unexpectedOverlapFiles++;
      }
    }
    if (newFindings) summary.newFindings = newFindings.length;
    return {
      tool: "test-owners", advisory: true,
      basis: "static selector reconciliation — no tests, builds, configs or scripts from the target tree were executed",
      evidence: { execution: "not-observed", caseCoverage: "unknown (not executed)", exitPolicy: "advisory — exit 0 on completed audits even with findings" },
      head: { kind: headSnap.kind, label: headSnap.sha ?? null }, comparison, summary,
      migrationSelector: headReport.migrationSelector, workspaceGate: headReport.workspaceGate,
      unknowns: headReport.unknowns, findings: allHeadFindings,
      ...(transitions ? { transitions, newFindings } : {}),
      files: outFiles,
    };
  } finally {
    for (const fn of cleanups.toReversed()) { try { fn(); } catch { /* best-effort owned temp cleanup */ } }
  }
}

// --- CLI ---

export function parseArgs(argv) {
  const out = { root: DEFAULT_ROOT, base: null, head: null, paths: [], json: false, error: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") { out.json = true; continue; }
    const which = ["--root", "--base", "--head", "--path"].find((f) => arg === f || arg.startsWith(`${f}=`));
    if (!which) return { ...out, error: `Unknown argument: ${arg}` };
    const v = arg.startsWith(`${which}=`) ? arg.slice(which.length + 1) : argv[++i];
    if (!v || v.startsWith("-")) return { ...out, error: `Missing or invalid value for ${which}` };
    if (which === "--root") out.root = path.resolve(v);
    else if (which === "--base") out.base = v;
    else if (which === "--head") out.head = v;
    else out.paths.push(...v.split(",").map((s) => s.trim()).filter(Boolean));
  }
  return out;
}

export function formatHuman(report) {
  const s = report.summary;
  const lines = [
    "test-owners (advisory, static selectors — no tests executed; exit 0 even with findings)",
    `summary: ${s.totalCandidates} candidates — ci: ${s.ci}, opt-in: ${s.optIn}, unowned: ${s.unowned} (${s.zeroOwnerFiles} zero-owner), unknown: ${s.unknown}; unexpected-overlap files: ${s.unexpectedOverlapFiles}; findings: ${s.findings}${s.newFindings !== undefined ? ` (new vs base: ${s.newFindings})` : ""}`,
    "discovery != selection != execution != case coverage (execution not observed here; skips / --passWithNoTests never imply execution).",
    `migration selector: ${report.migrationSelector.ok ? `ok (${report.migrationSelector.files.length} files)` : `ERROR/UNKNOWN — ${report.migrationSelector.error}`}`,
    `workspace-gate: ${report.workspaceGate.applicable === false ? `n/a (${report.workspaceGate.reason})` : `${report.workspaceGate.ok ? "ok" : `PROBLEMS: ${report.workspaceGate.problems.join("; ")}`} — structural leg check only; main-branch trigger: ${report.workspaceGate.runsOnMainStatus}`}`,
  ];
  const capped = (arr, n, fmt) => {
    for (const x of arr.slice(0, n)) lines.push(fmt(x));
    if (arr.length > n) lines.push(`  ... ${arr.length - n} more omitted (use --json for full list)`);
  };
  if (report.unknowns?.length) {
    lines.push(`Selector unknowns (${report.unknowns.length} — audit incomplete in these areas, not clean):`);
    capped(report.unknowns, 15, (u) => `  ? ${u.source}: ${u.reason}`);
  }
  if (report.comparison) {
    const c = report.comparison;
    lines.push(c.status === "ok" ? `comparison: merge-base ${c.mergeBase.slice(0, 12)} -> ${String(c.headSha).slice(0, 12)}; ${report.transitions.length} transitions, ${c.selectorChanges.length} selector change(s)` : `comparison: UNKNOWN — ${c.reason} (head audit below is complete; not a clean pass)`);
    capped(c.selectorChanges, 40, (sc) => `  selector: ${sc}`);
  }
  const findingLines = (list, title) => { lines.push(`${title} (${list.length}):`); capped(list, 60, (f) => `  ! [${f.kind}] ${f.detail}`); if (!list.length) lines.push("  (none)"); };
  if (report.transitions) {
    lines.push(`Changed-path / selector transitions: ${report.transitions.length}`);
    capped(report.transitions, 100, (t) => {
      const p = t.oldPath && t.oldPath !== t.path ? `${t.oldPath} -> ${t.path}` : t.path;
      return `  [${t.change}] ${p}: ${t.baseCategory} -> ${t.headCategory}${t.headCategory === "ci" ? ` (${t.headCiOwners.join(", ")})` : ""}`;
    });
    findingLines(report.newFindings, "New findings vs base");
  } else {
    findingLines(report.findings, "Findings");
    const nonCi = report.files.filter((f) => f.category !== "ci");
    if (nonCi.length) {
      lines.push(`Non-CI-owned candidates (${nonCi.length} total, showing up to 40):`);
      capped(nonCi, 40, (f) => `  [${f.category}] ${f.path} — selected: ${f.selectedBy.join(", ") || "none"}${f.optInReason ? `; ${f.optInReason}` : ""}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) { process.stderr.write(`${parsed.error}\n${USAGE}\n`); process.exitCode = 1; return; }
  try {
    const report = reconcile({ root: parsed.root, base: parsed.base, head: parsed.head, paths: parsed.paths });
    process.stdout.write(parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatHuman(report));
    process.exitCode = 0;
  } catch (err) {
    process.stderr.write(`test-owners failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF)) main(process.argv.slice(2));
