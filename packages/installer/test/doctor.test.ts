/**
 * Doctor liveness probe (P5.1). Verifies:
 *  (a) doctor runs against a fresh temp home without throwing.
 *  (b) A stale install-journal.json present in orcyHome() produces the
 *      WARN line (a present journal = an interrupted install).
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
import { doctor } from "../src/doctor.js";

describe("doctor liveness probe", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  it("runs against a fresh temp home without throwing", async () => {
    // No journal present (beforeEach in the harness already cleared orcyHome()).
    expect(fs.existsSync(path.join(orcyHome(), "install-journal.json"))).toBe(false);

    await expect(doctor()).resolves.toBeUndefined();

    const output = logSpy.mock.calls.map((args: unknown[]) => args.map(String).join(" ")).join("\n");
    // Fresh home has no journal → OK line, not WARN.
    expect(output).toContain("OK no stale install journal");
    expect(output).not.toContain("WARN stale install journal");
  });

  it("reports WARN when an install journal is present (interrupted install)", async () => {
    // Seed a stale journal at the canonical path used by journal.ts.
    const journalPath = path.join(orcyHome(), "install-journal.json");
    fs.writeFileSync(
      journalPath,
      JSON.stringify({ version: 1, startedAt: new Date().toISOString(), components: [], steps: [] }),
      "utf-8",
    );

    await expect(doctor()).resolves.toBeUndefined();

    const output = logSpy.mock.calls.map((args: unknown[]) => args.map(String).join(" ")).join("\n");
    expect(output).toContain("WARN stale install journal present (interrupted install)");
  });

  // Answer the two URLs by replacing the harness fetch stub: /health -> 200, /ready -> case status; null throws.
  async function runReady(readyStatus: number | null): Promise<{ output: string; calls: string[] }> {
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
    try { await doctor(); } finally { process.env.PATH = savedPath; setExecHook(null); }
    const output = logSpy.mock.calls.map((a: unknown[]) => a.map(String).join(" ")).join("\n");
    logSpy.mockClear();
    return { output, calls };
  }

  it("reports readiness from /ready (200 ready, 503 recovery-only, 404 unverified, other FAIL)", async () => {
    const cases: Array<[number, string, string]> = [
      [200, "OK API ready", "All checks passed"], [503, "FAIL API in recovery-only mode", "Some checks failed"],
      [404, "WARN API readiness could not be verified", "All checks passed"], [500, "FAIL API readiness", "Some checks failed"],
    ];
    for (const [status, line, summary] of cases) {
      const { output } = await runReady(status);
      expect(output, `ready=${status}`).toContain(line);
      expect(output, `ready=${status}`).toContain(summary);
    }
  });

  it("makes no readiness request when API is unreachable", async () => {
    const { output, calls } = await runReady(null);
    expect(output).toContain("FAIL API unreachable");
    expect(calls).toHaveLength(1); expect(calls[0]).toContain("/health");
  });
});
