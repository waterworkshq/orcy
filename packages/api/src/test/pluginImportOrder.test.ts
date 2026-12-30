/**
 * Fresh-process compiled import-order regression checks for plugin catalog
 * validation and automation condition depth boundaries.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useCompiledApi } from "./compiledApiFixture.js";

const fixture = useCompiledApi();
const probePath = realpathSync(join(import.meta.dirname, "fixtures", "import-order-probe.mjs"));
const RESULT_PREFIX = "__ORCY_IMPORT_PROBE__:";
const activeChildren: ChildProcess[] = [];

afterEach(async () => {
  await Promise.all(
    activeChildren.splice(0).map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          child.once("exit", () => resolve());
          child.kill("SIGKILL");
        }),
    ),
  );
});

interface ProbeResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  body: Record<string, unknown>;
}

async function runImportProbe(args: string[]): Promise<ProbeResult> {
  const selfPath = realpathSync(import.meta.filename);
  if (probePath === selfPath) {
    throw new Error("Refusing to invoke test file as child probe");
  }
  const child = spawn(process.execPath, [probePath, fixture.distDir, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      ORCY_IMPORT_ORDER_PROBE_ACTIVE: "",
    },
  });
  activeChildren.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });

  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 20_000);
  try {
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("close", (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
      },
    );
    const markerLine = stdout
      .split(/\r?\n/)
      .findLast((line) => line.startsWith(RESULT_PREFIX));
    if (!markerLine) {
      throw new Error(
        `import-order-probe exited (${code}, signal=${signal}) without ${RESULT_PREFIX} summary; stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`,
      );
    }
    const body = JSON.parse(markerLine.slice(RESULT_PREFIX.length)) as Record<string, unknown>;
    return { code, signal, stderr, body };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
}

describe("compiled module initialization order", () => {
  it.each([
    ["plugins/contributionAdapters.js"],
    ["services/automationAuditProjection.js"],
    ["plugins/contributionAdapters.js", "plugins/pluginManager.js"],
    ["plugins/pluginManager.js", "plugins/contributionAdapters.js"],
    ["plugins/pluginHttpRoutes.js", "plugins/pluginManager.js"],
    ["services/scheduledTaskEditing.js"],
    ["services/scheduledTaskService.js"],
  ])("initializes cleanly in a fresh process: %j", async (...specifiers) => {
    const result = await runImportProbe([
      ...specifiers,
      ...(specifiers.length === 1 && specifiers[0] === "plugins/contributionAdapters.js"
        ? ["--forbid", "/plugins/pluginHttpRoutes.js", "--forbid", "/middleware/rateLimit.js", "--forbid", "/plugins/pluginManager.js"]
        : []),
    ]);
    expect(result.stderr).toBe("");
    expect(result.signal).toBeNull();
    expect(result.code).toBe(0);
    expect(result.body).toMatchObject({ ok: true, imported: specifiers });
    const summaries = result.body.summaries as Record<string, unknown>;
    if (specifiers.includes("plugins/contributionAdapters.js")) {
      expect(summaries.contributionKindCount).toBe(9);
    }
    if (specifiers.includes("plugins/pluginManager.js")) {
      expect(summaries.catalogKindCount).toBe(9);
    }
    if (specifiers.includes("plugins/pluginHttpRoutes.js")) {
      expect(summaries.reexportedValidators).toBe(true);
    }
  }, 30_000);

  it("keeps automation condition depth as a dependency-free leaf", async () => {
    const depthProbe = await runImportProbe([
      "models/automationConditionDepth.js",
      "--forbid",
      "/models/automationConditionSchema.js",
      "--forbid",
      "/services/automationEvaluator.js",
      "--forbid",
      "/zod/",
    ]);
    expect(depthProbe.stderr).toBe("");
    expect(depthProbe.signal).toBeNull();
    expect(depthProbe.code).toBe(0);
    expect(depthProbe.body).toMatchObject({
      ok: true,
      loadedCount: 1,
      summaries: { leafMaxDepth: 5 },
    });
  }, 30_000);

  it("keeps automation condition schema free of evaluator and plugin runtime imports", async () => {
    const schemaProbe = await runImportProbe([
      "models/automationConditionSchema.js",
      "--forbid",
      "/services/automationEvaluator.js",
      "--forbid",
      "/plugins/pluginManager.js",
    ]);
    expect(schemaProbe.stderr).toBe("");
    expect(schemaProbe.signal).toBeNull();
    expect(schemaProbe.code).toBe(0);
    expect(schemaProbe.body).toMatchObject({ ok: true });
  }, 30_000);

  it("re-exports MAX_CONDITION_DEPTH from automation evaluator", async () => {
    const evaluatorProbe = await runImportProbe(["services/automationEvaluator.js"]);
    expect(evaluatorProbe.stderr).toBe("");
    expect(evaluatorProbe.signal).toBeNull();
    expect(evaluatorProbe.code).toBe(0);
    expect(evaluatorProbe.body).toMatchObject({
      ok: true,
      summaries: { evaluatorMaxDepth: 5 },
    });
  }, 30_000);
});
