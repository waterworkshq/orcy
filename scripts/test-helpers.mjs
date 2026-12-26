#!/usr/bin/env node
/**
 * Export-only test-helper discovery CLI for agents and contributors.
 *
 * Usage:
 *   node scripts/test-helpers.mjs [query words...] [--json] [--limit N] [--roots <dir1,dir2>] [--root <dir>]
 *
 * Default scan roots (relative to resolved root):
 *   - packages/api/src/test/helpers     (group: "helpers",   importHintBase: "packages/api/src/test")
 *   - packages/api/src/test/factories   (group: "factories", importHintBase: "packages/api/src/test")
 *   - packages/installer/test/helpers   (group: "installer", importHintBase: "packages/installer/test")
 *   - packages/mcp/src/test             (group: "mcp",       importHintBase: "packages/mcp/src/test")
 *
 * Exclusion filter list (applied across all roots):
 *   - Test files (*.test.*, *.spec.*) are ALWAYS excluded.
 *   - *GlobalSetup*.ts (including wireGlobalSetup.ts)
 *   - compiledApi*.ts
 *   - *cases.ts / *Cases.ts
 *   - Files inside any `fixtures/` subdirectory under a scan root
 *   - *.d.ts declaration files
 *
 * Supported export syntax subset (comment/string/template-aware scanner; NO TypeScript compiler API):
 *   - Top-level `export function name`
 *   - Top-level `export async function name`
 *   - Top-level `export const name`
 *   - Top-level single-line `export { a, b as c }` and `export { a, b as c } from "./mod.js"`
 *     (skipping `type` specifiers). Pure pass-through re-exports from a barrel file (e.g.
 *     factories/index.ts) are skipped deterministically when the target module is in the scanned
 *     set and already exports the same symbol name, keeping the canonical file and line.
 *
 * Out of subset (deliberately skipped / not indexed):
 *   - `export type`, `export interface`, `export class`, `export default`, `export let` / `var`
 *   - `export * from ...`, multiline `export { ... }`, destructured `export const { a } = ...`
 *   - Non-top-level declarations inside blocks, functions, classes, comments, or strings
 *
 * JSDoc summary:
 *   Reads the JSDoc block immediately above a declaration (ending on line - 1) and returns its
 *   first non-empty content line with leading `*` and surrounding whitespace stripped (or "").
 *
 * importHint / importHintBase resolution rule:
 *   For default roots, `importHintBase` is the package's test directory and `importHint` is an
 *   ESM relative specifier starting with `./` and ending in `.js`. For custom `--roots` outside
 *   the default roots, `group` is `"helpers"`, `importHintBase` is the repo-relative scan root
 *   directory (or `"."`), and `importHint` is `./<rel>.js` relative to it.
 *   `path.resolve(rootDir, importHintBase, importHint.replace(/\.js$/, ".ts"))` resolves to `file`.
 *
 * Root resolution precedence:
 *   1. Explicit `--root <dir>` wins.
 *   2. Otherwise, if `--roots` is provided, entries resolve against `process.cwd()`.
 *   3. Otherwise, `process.cwd()` if it contains at least one default scan root; else the repo
 *      root inferred from this script's location (`..` from `scripts/`).
 *
 * Query matching:
 *   Query words match case-insensitively with AND semantics against
 *   `symbol + " " + summary + " " + moduleStem` (the file basename without extension, so module
 *   names like `checklistAttachFault` are discoverable without polluting queries with parent
 *   directory names like `helpers`).
 *
 * Exit codes:
 *   0 — success (including zero matches, which emits `[]` in `--json` mode).
 *   1 — invalid arguments / unknown flag / invalid `--limit` (usage printed to stderr).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_LIMIT = 30;
const MAX_SIGNATURE_LEN = 160;
const MAX_EXAMPLE_IMPORTERS = 2;

const DEFAULT_ROOTS = [
  {
    dir: "packages/api/src/test/helpers",
    group: "helpers",
    importHintBase: "packages/api/src/test",
  },
  {
    dir: "packages/api/src/test/factories",
    group: "factories",
    importHintBase: "packages/api/src/test",
  },
  {
    dir: "packages/installer/test/helpers",
    group: "installer",
    importHintBase: "packages/installer/test",
  },
  {
    dir: "packages/mcp/src/test",
    group: "mcp",
    importHintBase: "packages/mcp/src/test",
  },
];

// Single documented exclusion filter list for non-helper harness/setup/case/fixture files.
const TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const EXCLUDED_BASENAME_PATTERNS = [
  /\.d\.ts$/i,
  /globalsetup/i,
  /^compiledApi/i,
  /cases\.ts$/i,
];
const EXCLUDED_SUBDIR_NAMES = new Set(["fixtures", "node_modules", ".git", "dist"]);

const USAGE = [
  "Usage: node scripts/test-helpers.mjs [query words...] [--json] [--limit N] [--roots <dir1,dir2>] [--root <dir>]",
  "",
  "Options:",
  "  --json              Output pure JSON array on stdout (no summary banner).",
  `  --limit N           Maximum number of entries to return (positive integer, default ${DEFAULT_LIMIT}).`,
  "  --roots <d1,d2>     Comma-separated scan root directories overriding defaults.",
  "  --root <dir>        Explicit repo root override (highest precedence).",
].join("\n");

function toPosix(p) {
  return p.split(path.sep).join("/");
}

function parseArgs(argv) {
  let json = false;
  let limit = DEFAULT_LIMIT;
  let rootsArg = null;
  let rootArg = null;
  const query = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--limit" || arg.startsWith("--limit=")) {
      const raw = arg === "--limit" ? argv[++i] : arg.slice("--limit=".length);
      if (raw === undefined || !/^\d+$/.test(raw)) {
        return { error: `Invalid --limit value: ${raw ?? "(missing)"}. Expected a positive integer.` };
      }
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return { error: `Invalid --limit value: ${raw}. Expected a positive integer.` };
      }
      limit = parsed;
    } else if (arg === "--roots" || arg.startsWith("--roots=")) {
      const raw = arg === "--roots" ? argv[++i] : arg.slice("--roots=".length);
      if (raw === undefined || raw.trim() === "" || raw.trim().startsWith("-")) {
        return { error: "Missing value for --roots." };
      }
      const parts = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length === 0) {
        return { error: "Missing valid directory entries for --roots." };
      }
      rootsArg = parts;
    } else if (arg === "--root" || arg.startsWith("--root=")) {
      const raw = arg === "--root" ? argv[++i] : arg.slice("--root=".length);
      if (raw === undefined || raw.trim() === "" || raw.trim().startsWith("-")) {
        return { error: "Missing value for --root." };
      }
      rootArg = raw;
    } else if (arg.startsWith("-")) {
      return { error: `Unknown flag: ${arg}` };
    } else {
      query.push(arg);
    }
  }

  return { json, limit, rootsArg, rootArg, query };
}

function resolveRootDir(rootArg, rootsArg) {
  if (rootArg !== null) {
    return path.resolve(rootArg);
  }
  const cwd = process.cwd();
  if (rootsArg !== null) {
    return cwd;
  }
  const hasDefaultRoot = DEFAULT_ROOTS.some((r) => fs.existsSync(path.join(cwd, r.dir)));
  if (hasDefaultRoot) {
    return cwd;
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function matchDefaultRoot(rootDir, absDir) {
  const normAbs = path.resolve(absDir);
  for (const def of DEFAULT_ROOTS) {
    const defAbs = path.resolve(rootDir, def.dir);
    if (normAbs === defAbs) {
      return def;
    }
  }
  return null;
}

function resolveScanRoots(rootDir, rootsArg) {
  if (rootsArg === null) {
    return DEFAULT_ROOTS.map((def) => ({
      absDir: path.resolve(rootDir, def.dir),
      group: def.group,
      importHintBase: def.importHintBase,
      isDefault: true,
    }));
  }

  return rootsArg.map((entry) => {
    const absDir = path.resolve(rootDir, entry);
    const matched = matchDefaultRoot(rootDir, absDir);
    if (matched) {
      return {
        absDir,
        group: matched.group,
        importHintBase: matched.importHintBase,
        isDefault: true,
      };
    }
    const rel = toPosix(path.relative(rootDir, absDir));
    return {
      absDir,
      group: "helpers",
      importHintBase: rel === "" ? "." : rel,
      isDefault: false,
    };
  });
}

function isExcludedHelperFile(absFile, scanRootAbs) {
  const base = path.basename(absFile);
  if (TEST_FILE_RE.test(base)) return true;
  if (!base.endsWith(".ts")) return true;
  for (const re of EXCLUDED_BASENAME_PATTERNS) {
    if (re.test(base)) return true;
  }
  const relFromRoot = path.relative(scanRootAbs, absFile);
  const segments = relFromRoot.split(path.sep).slice(0, -1);
  for (const seg of segments) {
    if (EXCLUDED_SUBDIR_NAMES.has(seg)) return true;
  }
  return false;
}

function walkFiles(dir, predicate, results = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_SUBDIR_NAMES.has(entry.name)) continue;
      walkFiles(full, predicate, results);
    } else if (entry.isFile() && predicate(full)) {
      results.push(full);
    }
  }
  return results;
}

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "of",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

function canStartRegex(prevChar, prevWord) {
  if (!prevChar) return true;
  if ("([{:;,=!?&|~^+-*%<>".includes(prevChar)) return true;
  if (REGEX_PREV_KEYWORDS.has(prevWord)) return true;
  return false;
}

/**
 * Comment-, string-, template-, and regex-aware masker.
 * Produces `masked` of the exact same length as `source` with all newlines preserved,
 * blanking comment interiors and string/template bodies with spaces, plus extracted JSDoc blocks.
 */
function scanSource(source) {
  const len = source.length;
  const out = new Array(len);
  const jsdocs = [];

  // Stack of active modes: "code" | "template"
  // When inside `${ ... }` in a template, push a numeric brace count onto templateBraceStack.
  const templateBraceStack = [];
  let mode = "code";
  let line = 1;
  let prevChar = "";
  let prevWord = "";
  let wordBuf = "";

  const flushWord = () => {
    if (wordBuf) {
      prevWord = wordBuf;
      wordBuf = "";
    }
  };

  let i = 0;
  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : "";

    if (mode === "template") {
      if (ch === "\\") {
        out[i] = " ";
        i++;
        if (i < len) {
          out[i] = source[i] === "\n" ? "\n" : " ";
          if (source[i] === "\n") line++;
          i++;
        }
        continue;
      }
      if (ch === "`") {
        out[i] = "`";
        mode = "code";
        prevChar = "`";
        prevWord = "";
        i++;
        continue;
      }
      if (ch === "$" && next === "{") {
        out[i] = " ";
        out[i + 1] = " ";
        templateBraceStack.push(1);
        mode = "code";
        prevChar = "{";
        prevWord = "";
        i += 2;
        continue;
      }
      out[i] = ch === "\n" ? "\n" : " ";
      if (ch === "\n") line++;
      i++;
      continue;
    }

    // mode === "code"
    if (ch === "/" && next === "/") {
      flushWord();
      out[i] = " ";
      out[i + 1] = " ";
      i += 2;
      while (i < len && source[i] !== "\n") {
        out[i] = " ";
        i++;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      flushWord();
      const isJsDoc = i + 2 < len && source[i + 2] === "*" && source[i + 3] !== "/";
      const startIdx = i;
      const startLine = line;
      out[i] = " ";
      out[i + 1] = " ";
      i += 2;
      while (i < len) {
        const c = source[i];
        const n = i + 1 < len ? source[i + 1] : "";
        if (c === "*" && n === "/") {
          out[i] = " ";
          out[i + 1] = " ";
          i += 2;
          break;
        }
        out[i] = c === "\n" ? "\n" : " ";
        if (c === "\n") line++;
        i++;
      }
      if (isJsDoc) {
        jsdocs.push({
          startLine,
          endLine: line,
          raw: source.slice(startIdx, i),
        });
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      flushWord();
      const quote = ch;
      out[i] = quote;
      i++;
      while (i < len) {
        const c = source[i];
        if (c === "\\") {
          out[i] = " ";
          i++;
          if (i < len) {
            out[i] = source[i] === "\n" ? "\n" : " ";
            if (source[i] === "\n") line++;
            i++;
          }
          continue;
        }
        if (c === quote) {
          out[i] = quote;
          i++;
          break;
        }
        out[i] = c === "\n" ? "\n" : " ";
        if (c === "\n") line++;
        i++;
      }
      prevChar = quote;
      prevWord = "";
      continue;
    }

    if (ch === "`") {
      flushWord();
      out[i] = "`";
      mode = "template";
      i++;
      continue;
    }

    if (ch === "/") flushWord();
    if (ch === "/" && canStartRegex(prevChar, prevWord)) {
      flushWord();
      out[i] = "/";
      i++;
      let inClass = false;
      while (i < len) {
        const c = source[i];
        if (c === "\n") {
          out[i] = "\n";
          line++;
          i++;
          break;
        }
        if (c === "\\") {
          out[i] = " ";
          i++;
          if (i < len) {
            out[i] = source[i] === "\n" ? "\n" : " ";
            if (source[i] === "\n") line++;
            i++;
          }
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          out[i] = "/";
          i++;
          while (i < len && /[a-z]/i.test(source[i])) {
            out[i] = " ";
            i++;
          }
          break;
        }
        out[i] = " ";
        i++;
      }
      prevChar = "/";
      prevWord = "";
      continue;
    }

    out[i] = ch;
    if (ch === "\n") {
      flushWord();
      line++;
    } else if (/[A-Za-z0-9_$]/.test(ch)) {
      wordBuf += ch;
      prevChar = ch;
    } else if (!/\s/.test(ch)) {
      flushWord();
      if (ch === "{" && templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1]++;
      } else if (ch === "}" && templateBraceStack.length > 0) {
        const top = templateBraceStack[templateBraceStack.length - 1] - 1;
        if (top === 0) {
          templateBraceStack.pop();
          mode = "template";
        } else {
          templateBraceStack[templateBraceStack.length - 1] = top;
        }
      }
      prevChar = ch;
    } else {
      flushWord();
    }
    i++;
  }

  return { masked: out.join(""), jsdocs };
}

function extractJsDocSummary(rawJsDoc) {
  let inner = rawJsDoc.replace(/^\/\*\*/, "").replace(/\*\/$/, "");
  const lines = inner.split(/\r?\n/);
  for (const rawLine of lines) {
    const cleaned = rawLine.replace(/^\s*\*?\s?/, "").trim();
    if (!cleaned) continue;
    if (/^\*+$/.test(cleaned)) continue;
    return cleaned;
  }
  return "";
}

function truncateSignature(rawLine) {
  const trimmed = rawLine.trim();
  if (trimmed.length <= MAX_SIGNATURE_LEN) return trimmed;
  return `${trimmed.slice(0, MAX_SIGNATURE_LEN - 3)}...`;
}

function resolveTsTarget(fromDir, specifier) {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
  const candidate = path.resolve(fromDir, specifier);
  if (candidate.endsWith(".js")) {
    const tsPath = candidate.slice(0, -3) + ".ts";
    return tsPath;
  }
  if (candidate.endsWith(".ts")) return candidate;
  if (fs.existsSync(candidate + ".ts")) return candidate + ".ts";
  return candidate;
}

const EXPORT_FUNC_RE = /^\s*export\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/;
const EXPORT_CONST_RE = /^\s*export\s+const\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/;
const EXPORT_BRACE_RE = /^\s*export\s*\{([^}]+)\}(?:\s*from\s*(["'])[^"']*\2)?\s*;?\s*$/;

function parseReexportSpecifiers(inner) {
  const items = [];
  for (const part of inner.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (/^type\s+/.test(trimmed)) continue;
    const m = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/.exec(trimmed);
    if (!m) continue;
    items.push({
      localName: m[1],
      symbol: m[2] ?? m[1],
    });
  }
  return items;
}

function extractExportsFromFile(absPath, rootDir, group, importHintBase) {
  let raw;
  try {
    raw = fs.readFileSync(absPath, "utf8");
  } catch {
    return [];
  }

  let scanned;
  try {
    scanned = scanSource(raw);
  } catch {
    return [];
  }

  const rawLines = raw.split(/\r?\n/);
  const maskedLines = scanned.masked.split(/\r?\n/);
  const jsdocByEndLine = new Map();
  for (const doc of scanned.jsdocs) {
    jsdocByEndLine.set(doc.endLine, doc);
  }

  const relFile = toPosix(path.relative(rootDir, absPath));
  const modulePath = relFile.replace(/\.ts$/, "");
  const baseAbs = path.resolve(rootDir, importHintBase);
  let relFromBase = toPosix(path.relative(baseAbs, absPath)).replace(/\.ts$/, ".js");
  if (!relFromBase.startsWith("./") && !relFromBase.startsWith("../")) {
    relFromBase = `./${relFromBase}`;
  }

  const entries = [];
  let braceDepth = 0;

  for (let idx = 0; idx < maskedLines.length; idx++) {
    const maskedLine = maskedLines[idx];
    const rawLine = rawLines[idx] ?? "";
    const lineNum = idx + 1;

    if (braceDepth === 0) {
      try {
        const jsdoc = jsdocByEndLine.get(lineNum - 1);
        const summary = jsdoc ? extractJsDocSummary(jsdoc.raw) : "";
        const signature = truncateSignature(rawLine);

        const fnMatch = EXPORT_FUNC_RE.exec(maskedLine);
        if (fnMatch) {
          entries.push({
            absPath,
            symbol: fnMatch[1],
            file: relFile,
            line: lineNum,
            signature,
            summary,
            group,
            modulePath,
            importHint: relFromBase,
            importHintBase,
            reexportFrom: null,
            localName: fnMatch[1],
          });
        } else {
          const constMatch = EXPORT_CONST_RE.exec(maskedLine);
          if (constMatch) {
            entries.push({
              absPath,
              symbol: constMatch[1],
              file: relFile,
              line: lineNum,
              signature,
              summary,
              group,
              modulePath,
              importHint: relFromBase,
              importHintBase,
              reexportFrom: null,
              localName: constMatch[1],
            });
          } else {
            const braceMatch = EXPORT_BRACE_RE.exec(maskedLine);
            if (braceMatch) {
              const specs = parseReexportSpecifiers(braceMatch[1]);
              const rawFromMatch = /\bfrom\s*(["'])([^"']+)\1/.exec(rawLine);
              const reexportFrom = rawFromMatch ? rawFromMatch[2] : null;
              for (const spec of specs) {
                entries.push({
                  absPath,
                  symbol: spec.symbol,
                  file: relFile,
                  line: lineNum,
                  signature,
                  summary,
                  group,
                  modulePath,
                  importHint: relFromBase,
                  importHintBase,
                  reexportFrom,
                  localName: spec.localName,
                });
              }
            }
          }
        }
      } catch {
        // Never fail the whole index on one unparseable declaration.
      }
    }

    for (let c = 0; c < maskedLine.length; c++) {
      if (maskedLine[c] === "{") braceDepth++;
      else if (maskedLine[c] === "}") braceDepth = Math.max(0, braceDepth - 1);
    }
  }

  return entries;
}

function deduplicateBarrels(allEntries) {
  const canonicalSymbols = new Map();
  for (const entry of allEntries) {
    if (entry.reexportFrom !== null) continue;
    let set = canonicalSymbols.get(entry.absPath);
    if (!set) {
      set = new Set();
      canonicalSymbols.set(entry.absPath, set);
    }
    set.add(entry.symbol);
  }

  return allEntries.filter((entry) => {
    if (entry.reexportFrom === null) return true;
    const targetAbs = resolveTsTarget(path.dirname(entry.absPath), entry.reexportFrom);
    if (!targetAbs) return true;
    const targetSyms = canonicalSymbols.get(path.resolve(targetAbs));
    if (targetSyms && targetSyms.has(entry.localName) && entry.symbol === entry.localName) {
      return false;
    }
    return true;
  });
}

const NAMED_IMPORT_RE =
  /\bimport\s+(?!type\b)(?:[A-Za-z_$][A-Za-z0-9_$]*\s*,\s*)?\{([^}]*)\}\s*from\s*(["'])([^"']*)\2/g;

function collectTestSearchDirs(rootDir, scanRoots) {
  const dirs = new Set();
  const normRoot = path.resolve(rootDir);
  for (const sr of scanRoots) {
    const baseAbs = path.resolve(rootDir, sr.importHintBase);
    if (fs.existsSync(baseAbs)) {
      dirs.add(baseAbs);
    }
    if (!sr.isDefault) {
      const parent = path.dirname(baseAbs);
      if ((parent === normRoot || parent.startsWith(normRoot + path.sep)) && fs.existsSync(parent)) {
        dirs.add(parent);
      }
    }
  }
  // Drop directories strictly nested inside another selected directory to avoid double walks.
  const sorted = [...dirs].sort((a, b) => a.length - b.length);
  const minimal = [];
  for (const d of sorted) {
    const covered = minimal.some((p) => d === p || d.startsWith(p + path.sep));
    if (!covered) minimal.push(d);
  }
  return minimal;
}

function buildImportersIndex(rootDir, scanRoots, targetFiles) {
  const importers = new Map();
  if (targetFiles.size === 0) return importers;

  const searchDirs = collectTestSearchDirs(rootDir, scanRoots);
  const testFiles = new Set();
  for (const dir of searchDirs) {
    walkFiles(dir, (f) => f.endsWith(".test.ts")).forEach((f) => testFiles.add(path.resolve(f)));
  }

  for (const testFileAbs of testFiles) {
    let raw;
    try {
      raw = fs.readFileSync(testFileAbs, "utf8");
    } catch {
      continue;
    }
    let scanned;
    try {
      scanned = scanSource(raw);
    } catch {
      continue;
    }

    const relTestFile = toPosix(path.relative(rootDir, testFileAbs));
    const fromDir = path.dirname(testFileAbs);

    NAMED_IMPORT_RE.lastIndex = 0;
    let m;
    while ((m = NAMED_IMPORT_RE.exec(scanned.masked)) !== null) {
      const rawSlice = raw.slice(m.index, m.index + m[0].length);
      const specMatch = /\bfrom\s*(["'])([^"']+)\1\s*$/.exec(rawSlice);
      if (!specMatch) continue;
      const specifier = specMatch[2];
      const targetAbs = resolveTsTarget(fromDir, specifier);
      if (!targetAbs) continue;
      const normTarget = path.resolve(targetAbs);
      if (!targetFiles.has(normTarget)) continue;

      const rawBraceMatch = /\{([^}]*)\}/.exec(rawSlice);
      if (!rawBraceMatch) continue;
      const specs = parseReexportSpecifiers(rawBraceMatch[1]);
      for (const spec of specs) {
        const key = `${normTarget}::${spec.localName}`;
        let set = importers.get(key);
        if (!set) {
          set = new Set();
          importers.set(key, set);
        }
        set.add(relTestFile);
      }
    }
  }

  return importers;
}

function buildIndex(rootDir, scanRoots, queryWords, limit) {
  const seenFiles = new Set();
  const helperFiles = [];

  for (const sr of scanRoots) {
    if (!fs.existsSync(sr.absDir)) continue;
    const found = walkFiles(sr.absDir, (f) => !isExcludedHelperFile(f, sr.absDir));
    for (const f of found) {
      const norm = path.resolve(f);
      if (seenFiles.has(norm)) continue;
      seenFiles.add(norm);
      helperFiles.push({ absPath: norm, group: sr.group, importHintBase: sr.importHintBase });
    }
  }

  const rawEntries = [];
  for (const hf of helperFiles) {
    rawEntries.push(
      ...extractExportsFromFile(hf.absPath, rootDir, hf.group, hf.importHintBase),
    );
  }

  const entries = deduplicateBarrels(rawEntries).sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.symbol.localeCompare(b.symbol),
  );
  const matched = filterEntries(entries, queryWords);
  const limited = matched.slice(0, limit);

  const limitedKeys = new Set(limited.map((e) => `${path.resolve(e.absPath)}::${e.symbol}`));
  const targetFiles = new Set(limited.map((e) => path.resolve(e.absPath)));

  // Map dropped barrel re-export keys to their canonical target key (handling chains safely).
  const survivingEntries = new Set(entries);
  const barrelToCanonical = new Map();
  for (const entry of rawEntries) {
    if (survivingEntries.has(entry) || entry.reexportFrom === null) continue;
    const targetAbs = resolveTsTarget(path.dirname(entry.absPath), entry.reexportFrom);
    if (!targetAbs) continue;
    const barrelKey = `${path.resolve(entry.absPath)}::${entry.symbol}`;
    const canonicalKey = `${path.resolve(targetAbs)}::${entry.localName}`;
    barrelToCanonical.set(barrelKey, canonicalKey);
  }

  const resolvedBarrelToCanonical = new Map();
  for (const [barrelKey, initialCanonicalKey] of barrelToCanonical) {
    let canonicalKey = initialCanonicalKey;
    const seenKeys = new Set([barrelKey]);
    while (barrelToCanonical.has(canonicalKey) && !seenKeys.has(canonicalKey)) {
      seenKeys.add(canonicalKey);
      canonicalKey = barrelToCanonical.get(canonicalKey);
    }
    if (limitedKeys.has(canonicalKey)) {
      resolvedBarrelToCanonical.set(barrelKey, canonicalKey);
      targetFiles.add(barrelKey.slice(0, barrelKey.lastIndexOf("::")));
    }
  }

  // Only scan test files for helpers surviving the query filter and --limit.
  const rawImportersIndex =
    limited.length > 0 ? buildImportersIndex(rootDir, scanRoots, targetFiles) : new Map();
  const importersIndex = new Map();
  for (const [key, importerSet] of rawImportersIndex) {
    const canonicalKey = resolvedBarrelToCanonical.get(key) ?? key;
    let merged = importersIndex.get(canonicalKey);
    if (!merged) {
      merged = new Set();
      importersIndex.set(canonicalKey, merged);
    }
    for (const relTestFile of importerSet) {
      merged.add(relTestFile);
    }
  }

  const results = limited.map((e) => {
    const key = `${path.resolve(e.absPath)}::${e.symbol}`;
    const list = importersIndex.get(key);
    const exampleImporters = list
      ? [...list].sort((a, b) => a.localeCompare(b)).slice(0, MAX_EXAMPLE_IMPORTERS)
      : [];
    return {
      symbol: e.symbol,
      file: e.file,
      line: e.line,
      signature: e.signature,
      summary: e.summary,
      group: e.group,
      modulePath: e.modulePath,
      importHint: e.importHint,
      importHintBase: e.importHintBase,
      exampleImporters,
    };
  });

  return {
    results,
    totalCount: entries.length,
    matchedCount: matched.length,
    fileCount: helperFiles.length,
  };
}

function filterEntries(entries, queryWords) {
  if (queryWords.length === 0) return entries;
  const needles = queryWords.map((w) => w.toLowerCase());
  return entries.filter((entry) => {
    const moduleStem = path.posix.basename(entry.modulePath);
    const haystack = `${entry.symbol} ${entry.summary} ${moduleStem}`.toLowerCase();
    return needles.every((needle) => haystack.includes(needle));
  });
}

function formatHuman(entries) {
  return entries
    .map((e) => {
      const lines = [`[${e.group}] ${e.symbol} — ${e.file}:${e.line}`];
      if (e.summary) lines.push(`  summary: ${e.summary}`);
      lines.push(`  import:  ${e.importHint} (from ${e.importHintBase})`);
      if (e.exampleImporters.length > 0) {
        lines.push(`  used by: ${e.exampleImporters.join(", ")}`);
      }
      return lines.join("\n");
    })
    .join("\n\n");
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n\n${USAGE}\n`);
    process.exit(1);
  }

  const rootDir = resolveRootDir(parsed.rootArg, parsed.rootsArg);
  const scanRoots = resolveScanRoots(rootDir, parsed.rootsArg);
  const { results, totalCount, matchedCount, fileCount } = buildIndex(
    rootDir,
    scanRoots,
    parsed.query,
    parsed.limit,
  );

  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
    return;
  }

  if (parsed.query.length === 0) {
    process.stdout.write(`Indexed ${totalCount} exported helpers from ${fileCount} files\n`);
    if (results.length > 0) {
      process.stdout.write(`\n${formatHuman(results)}\n`);
    }
    return;
  }

  if (matchedCount === 0) {
    process.stdout.write(`No helpers matched "${parsed.query.join(" ")}".\n`);
    return;
  }

  process.stdout.write(`${formatHuman(results)}\n`);
}

main(process.argv.slice(2));
