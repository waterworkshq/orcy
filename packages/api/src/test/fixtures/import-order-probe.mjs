/**
 * Fresh-process compiled import-order probe (plain ESM).
 * Verifies that compiled API modules initialize cleanly without relying on a
 * prior database or plugin import, and checks optional module-load boundaries.
 */
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const RECURSION_ENV = "ORCY_IMPORT_ORDER_PROBE_ACTIVE";
const RESULT_PREFIX = "__ORCY_IMPORT_PROBE__:";
if (process.env[RECURSION_ENV] === "1") {
  process.stderr.write("import-order-probe: recursive invocation rejected\n");
  process.exit(125);
}
process.env[RECURSION_ENV] = "1";

const selfPath = realpathSync(fileURLToPath(import.meta.url));
const [rawDistDir, ...rawArgs] = process.argv.slice(2);
if (!rawDistDir || rawArgs.length === 0) {
  process.stderr.write("usage: import-order-probe.mjs <distDir> <relJs> [...] [--forbid <substr>]\n");
  process.exit(2);
}

const specifiers = [];
const forbidden = [];
for (let i = 0; i < rawArgs.length; i += 1) {
  if (rawArgs[i] === "--forbid" && rawArgs[i + 1]) {
    forbidden.push(rawArgs[i + 1]);
    i += 1;
  } else {
    specifiers.push(rawArgs[i]);
  }
}
if (specifiers.length === 0) {
  process.stderr.write("import-order-probe: no target specifiers provided\n");
  process.exit(2);
}

const distDir = realpathSync(rawDistDir);
const targets = specifiers.map((rel) => {
  if (isAbsolute(rel)) {
    throw new Error(`Expected relative dist specifier, got absolute path: ${rel}`);
  }
  const resolved = realpathSync(resolve(distDir, rel));
  if (resolved === selfPath) {
    throw new Error(`Self-invocation target rejected: ${resolved}`);
  }
  const relFromDist = relative(distDir, resolved);
  if (relFromDist.startsWith("..") || isAbsolute(relFromDist)) {
    throw new Error(`Target escapes distDir: ${rel} -> ${resolved}`);
  }
  return { rel, resolved, url: pathToFileURL(resolved).href };
});

const deadline = setTimeout(() => {
  process.stderr.write("import-order-probe: timeout after 15000ms\n");
  process.exit(124);
}, 15_000);

const loadedUrls = [];
const trackLoads = forbidden.length > 0;
let unregister = null;
if (trackLoads) {
  const { registerHooks } = await import("node:module");
  const handle = registerHooks({
    load(url, context, nextLoad) {
      loadedUrls.push(url);
      return nextLoad(url, context);
    },
  });
  unregister = () => {
    if (typeof handle === "function") handle();
    else if (handle && typeof handle.deregister === "function") handle.deregister();
  };
}

const imported = [];
const summaries = {};
let exitCode = 1;
let payload = { ok: false, imported, error: { name: "Error", message: "Probe did not complete" } };
try {
  for (const target of targets) {
    const mod = await import(target.url);
    imported.push(target.rel);
    if (target.rel === "plugins/contributionAdapters.js") {
      summaries.contributionKindCount = Array.isArray(mod.CONTRIBUTION_KIND_KEYS)
        ? mod.CONTRIBUTION_KIND_KEYS.length
        : -1;
    } else if (target.rel === "plugins/pluginManager.js") {
      summaries.catalogKindCount =
        mod.CATALOG && typeof mod.CATALOG === "object" ? Object.keys(mod.CATALOG).length : -1;
    } else if (target.rel === "plugins/pluginHttpRoutes.js") {
      summaries.reexportedValidators = [
        typeof mod.normalizePluginRouteMethod === "function",
        typeof mod.validatePluginRoutePath === "function",
        typeof mod.validatePluginRouteId === "function",
        typeof mod.legacyRouteHandlersFault === "function",
      ].every(Boolean);
    } else if (target.rel === "services/automationEvaluator.js") {
      summaries.evaluatorMaxDepth = mod.MAX_CONDITION_DEPTH;
    } else if (target.rel === "models/automationConditionDepth.js") {
      summaries.leafMaxDepth = mod.MAX_CONDITION_DEPTH;
    }
  }
  const violated = forbidden.filter((needle) => loadedUrls.some((url) => url.includes(needle)));
  const loadMeta = trackLoads ? { loadedCount: loadedUrls.length } : {};
  if (violated.length > 0) {
    payload = { ok: false, imported, summaries, violated, ...loadMeta };
    exitCode = 1;
  } else {
    payload = { ok: true, imported, summaries, ...loadMeta };
    exitCode = 0;
  }
} catch (err) {
  const error =
    err instanceof Error
      ? { name: err.name, message: err.message }
      : { name: typeof err, message: String(err) };
  payload = { ok: false, imported, failedAt: specifiers[imported.length], error };
  exitCode = 1;
} finally {
  if (unregister) unregister();
}
// Keep the ref'd deadline active until stdout accepts the marked summary, then
// exit explicitly so leaked ref'd handles from imported modules cannot hang.
process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(payload)}\n`, (err) => {
  clearTimeout(deadline);
  process.exit(err ? 1 : exitCode);
});
