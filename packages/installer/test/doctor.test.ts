/**
 * Doctor liveness probe (P5.1). Verifies:
 *  (a) doctor reports a fresh missing ~/.orcy/ as FAIL without throwing
 *      and keeps the optional-file WARN lines unchanged.
 *  (b) A stale install-journal.json present in orcyHome() produces the
 *      WARN line (a present journal = an interrupted install).
 *  (c) readiness and timeout outcomes feed the returned aggregate verdict,
 *      and the registered doctor command maps that verdict to exit status.
 *
 * Harness (test/helpers/setup.js) is imported FIRST so @orcy/shared's
 * ORCY_PATHS is redirected to a per-file temp dir; the real node:fs
 * operates on that temp dir; external execSync (systemctl/launchctl)
 * and fetch are stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import "./helpers/setup.js";
import { orcyHome, setExecHook } from "./helpers/setup.js";
import { doctor, DOCTOR_PROBE_TIMEOUT_MS } from "../src/doctor.js";

describe("doctor liveness probe", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  it("reports a fresh missing ~/.orcy/ as FAIL without throwing or changing WARN lines", async () => {
    fs.rmSync(orcyHome(), { recursive: true, force: true });
    expect(fs.existsSync(path.join(orcyHome(), "install-journal.json"))).toBe(false);

    await expect(doctor()).resolves.toBe(false);

    const output = logSpy.mock.calls.map((args: unknown[]) => args.map(String).join(" ")).join("\n");
    expect(output).toContain("FAIL ~/.orcy/ exists");
    expect(output).toContain("WARN ~/.orcy/.env exists");
    expect(output).toContain("WARN ~/.orcy/credentials.json exists");
    expect(output).toContain("WARN install manifest exists");
    expect(output).toContain("OK no stale install journal");
    expect(output).not.toContain("WARN stale install journal");
    expect(output).toContain("Some checks failed");
  });

  it("reports WARN when an install journal is present (interrupted install)", async () => {
    // Seed a stale journal at the canonical path used by journal.ts.
    const journalPath = path.join(orcyHome(), "install-journal.json");
    fs.writeFileSync(
      journalPath,
      JSON.stringify({ version: 1, startedAt: new Date().toISOString(), components: [], steps: [] }),
      "utf-8",
    );

    await expect(doctor()).resolves.toBe(false);

    const output = logSpy.mock.calls.map((args: unknown[]) => args.map(String).join(" ")).join("\n");
    expect(output).toContain("WARN stale install journal present (interrupted install)");
    expect(output).toContain("Some checks failed");
  });

  // Answer the two URLs by replacing the harness fetch stub: /health -> 200, /ready -> case status; null throws.
  async function runReady(readyStatus: number | null): Promise<{ output: string; calls: string[]; verdict: boolean | undefined }> {
    const bin = path.join(orcyHome(), "bin");
    fs.mkdirSync(bin, { recursive: true });
    for (const b of ["orcy", "orcy-api", "orcy-mcp"]) fs.writeFileSync(path.join(bin, b), "");
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath ?? ""}`;
    setExecHook((cmd) => (cmd.includes("systemctl") ? "active" : cmd.includes("launchctl") ? "state = running" : undefined));
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = typeof input === "string" ? input : ""; calls.push(url);
      if (readyStatus === null) throw new Error("unreachable");
      return new Response("{}", { status: url.endsWith("/ready") ? readyStatus : 200 });
    }) as typeof globalThis.fetch;
    let verdict: boolean | undefined;
    try { verdict = await doctor(); } finally { process.env.PATH = savedPath; setExecHook(null); }
    const output = logSpy.mock.calls.map((a: unknown[]) => a.map(String).join(" ")).join("\n");
    logSpy.mockClear();
    return { output, calls, verdict };
  }

  it("reports readiness from /ready (200 ready, 503 recovery-only, 404 unverified, other FAIL)", async () => {
    const cases: Array<[number, string, string, boolean]> = [
      [200, "OK API ready", "All checks passed", true], [503, "FAIL API in recovery-only mode", "Some checks failed", false],
      [404, "WARN API readiness could not be verified", "All checks passed", true], [500, "FAIL API readiness", "Some checks failed", false],
    ];
    for (const [status, line, summary, verdict] of cases) {
      const result = await runReady(status);
      expect(result.verdict, `ready=${status}`).toBe(verdict);
      expect(result.output, `ready=${status}`).toContain(line);
      expect(result.output, `ready=${status}`).toContain(summary);
    }
  });

  it("makes no readiness request when API is unreachable", async () => {
    const { output, calls, verdict } = await runReady(null);
    expect(output).toContain("FAIL API unreachable");
    expect(verdict).toBe(false);
    expect(calls).toHaveLength(1); expect(calls[0]).toContain("/health");
  });

  // Signal-aware stub: a hang mode never resolves unless the probe signal aborts it.
  async function runProbe(mode: "hang-health" | "hang-ready" | "slow-health", probeTimeoutMs: number): Promise<{ output: string; calls: string[]; verdict: boolean | undefined }> {
    const bin = path.join(orcyHome(), "bin");
    fs.mkdirSync(bin, { recursive: true });
    for (const b of ["orcy", "orcy-api", "orcy-mcp"]) fs.writeFileSync(path.join(bin, b), "");
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath ?? ""}`;
    setExecHook((cmd) => (cmd.includes("systemctl") ? "active" : cmd.includes("launchctl") ? "state = running" : undefined));
    const calls: string[] = [];
    globalThis.fetch = vi.fn((input: unknown, init?: { signal?: AbortSignal }) => {
      const url = typeof input === "string" ? input : ""; calls.push(url);
      const hang = (mode === "hang-health" && url.endsWith("/health")) || (mode === "hang-ready" && url.endsWith("/ready"));
      if (hang) return new Promise<Response>((_resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }); });
      if (mode === "slow-health" && url.endsWith("/health")) return new Promise<Response>((resolve, reject) => { const timer = setTimeout(() => resolve(new Response("{}", { status: 200 })), 20); init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal!.reason); }, { once: true }); });
      return Promise.resolve(new Response("{}", { status: 200 }));
    }) as typeof globalThis.fetch;
    let verdict: boolean | undefined;
    try { verdict = await doctor({ probeTimeoutMs }); } finally { process.env.PATH = savedPath; setExecHook(null); }
    const output = logSpy.mock.calls.map((a: unknown[]) => a.map(String).join(" ")).join("\n");
    logSpy.mockClear();
    return { output, calls, verdict };
  }

  it("times out a never-answering health probe and makes no readiness request", async () => {
    expect(DOCTOR_PROBE_TIMEOUT_MS).toBe(10_000);
    const { output, calls, verdict } = await runProbe("hang-health", 50);
    expect(verdict).toBe(false);
    expect(output).toContain("FAIL API health check timed out after 0.05 seconds");
    expect(calls).toHaveLength(1); expect(calls[0]).toContain("/health");
    expect(output).toContain("Some checks failed");
  });

  it("times out a never-answering readiness probe", async () => {
    const { output, verdict } = await runProbe("hang-ready", 50);
    expect(verdict).toBe(false);
    expect(output).toContain("FAIL API readiness check timed out after 0.05 seconds");
    expect(output).toContain("Some checks failed");
  });

  it("accepts a slow healthy answer inside the bound", async () => {
    const { output, verdict } = await runProbe("slow-health", 1000);
    expect(verdict).toBe(true);
    expect(output).toContain("OK API reachable");
    expect(output).toContain("All checks passed");
  });

  it("uses the exported default deadline for both probes when called without options", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    try {
      const { verdict } = await runReady(200);
      expect(verdict).toBe(true);
      expect(timeoutSpy).toHaveBeenCalledTimes(2);
      expect(timeoutSpy).toHaveBeenCalledWith(DOCTOR_PROBE_TIMEOUT_MS);
    } finally { timeoutSpy.mockRestore(); }
  });
});

describe("doctor command exit status", () => {
  const saved = { argv: process.argv, exitCode: process.exitCode };
  const savedPath = process.env.PATH;
  const savedFetch = globalThis.fetch;
  let lines: string[];

  beforeEach(() => {
    vi.resetModules();
    process.exitCode = 0;
    lines = [];
    const capture = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(capture);
  });

  afterEach(() => {
    process.argv = saved.argv;
    process.exitCode = saved.exitCode;
    if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
    globalThis.fetch = savedFetch;
    setExecHook(null);
    vi.doUnmock("../src/doctor.js");
    vi.resetModules();
    vi.restoreAllMocks();
  });

  function seed(opts: { home?: boolean; ready?: number; active?: boolean; files?: boolean } = {}) {
    const { home = true, ready = 200, active = true, files = false } = opts;
    if (!home) fs.rmSync(orcyHome(), { recursive: true, force: true });
    else {
      const bin = path.join(orcyHome(), "bin");
      fs.mkdirSync(bin, { recursive: true });
      for (const b of ["orcy", "orcy-api", "orcy-mcp"]) fs.writeFileSync(path.join(bin, b), "");
      if (files) for (const f of [".env", "credentials.json", "install-manifest.json"]) fs.writeFileSync(path.join(orcyHome(), f), "");
      process.env.PATH = `${bin}:${savedPath ?? ""}`;
    }
    setExecHook((cmd) => (cmd.includes("systemctl") ? (active ? "active" : "inactive") : cmd.includes("launchctl") ? (active ? "state = running" : "state = exited") : undefined));
    globalThis.fetch = vi.fn(async (input: unknown) => {
      const url = typeof input === "string" ? input : "";
      return new Response("{}", { status: url.endsWith("/ready") ? ready : 200 });
    }) as typeof globalThis.fetch;
  }

  const rows = [
    { name: "OK", opts: { files: true }, code: 0, summary: "All checks passed", lines: ["OK API ready"] },
    { name: "WARN-only (readiness 404)", opts: { ready: 404 }, code: 0, summary: "All checks passed", lines: ["WARN API readiness could not be verified", "WARN ~/.orcy/.env exists"] },
    { name: "mixed FAIL (readiness 503 + WARN)", opts: { ready: 503 }, code: 1, summary: "Some checks failed", lines: ["WARN ~/.orcy/.env exists", "FAIL API in recovery-only mode (pending migration) — not usable yet"] },
    { name: "missing ~/.orcy", opts: { home: false }, code: 1, summary: "Some checks failed", lines: ["FAIL ~/.orcy/ exists", "WARN ~/.orcy/.env exists"] },
    { name: "inactive service", opts: { files: true, active: false }, code: 1, summary: "Some checks failed", lines: ["FAIL service active"] },
  ];
  for (const row of rows) {
    it(`maps doctor verdict to exitCode for ${row.name}`, async () => {
      seed(row.opts);
      process.argv = [process.execPath, "/disposable/orcy-install", "doctor"];
      await import("../src/index.js");
      await vi.waitFor(() => expect(lines.join("\n")).toContain(row.summary));
      await new Promise((resolve) => setImmediate(resolve));
      expect(process.exitCode).toBe(row.code);
      const output = lines.join("\n");
      for (const line of row.lines) expect(output).toContain(line);
    });
  }

  it("lets a thrown doctor error reach main().catch and exits 1", async () => {
    vi.doMock("../src/doctor.js", () => ({ doctor: async () => { throw new Error("doctor boom"); } }));
    try {
      process.argv = [process.execPath, "/disposable/orcy-install", "doctor"];
      await import("../src/index.js");
      await vi.waitFor(() => expect(lines.join("\n")).toContain("doctor boom"));
      await new Promise((resolve) => setImmediate(resolve));
      expect(process.exitCode).toBe(1);
    } finally {
      vi.doUnmock("../src/doctor.js");
      vi.resetModules();
    }
  });
});
