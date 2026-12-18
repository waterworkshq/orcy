// Raw argv → main() → update command in-process (no spawn), as in
// update-service-replay.test.ts. The Node version update sees comes from the
// setup helper's replacement of node-support's version source.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import "./helpers/setup.js";
import { execLog, manifestPath, setNodeVersion, tempHome } from "./helpers/setup.js";
import { wizard } from "../src/wizard.js";
import { JOURNAL_VERSION, journalPath } from "../src/journal.js";

const saved = { argv: process.argv, exitCode: process.exitCode };
let lines: string[];

beforeEach(() => {
  vi.resetModules();
  process.exitCode = 0;
  lines = [];
  const capture = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(capture);
});

afterEach(() => {
  fs.rmSync(path.join(tempHome(), ".orcy-install.lock"), { force: true });
  process.argv = saved.argv;
  process.exitCode = saved.exitCode;
  vi.restoreAllMocks();
});

async function runUpdateCli(): Promise<void> {
  process.argv = [process.execPath, "/disposable/orcy-install", "update"];
  await import("../src/index.js");
}

const unsupported = (v: string) =>
  `Unsupported Node.js version: ${v}. Orcy supports Node.js 24 (LTS) from 24.24.0 and 26 (Current) from 26.15.0.`;

describe("orcy-install update — Node preflight", () => {
  it.each(["v27.0.0", "v24.23.9", "v26.14.9"])(
    "refuses %s before any download, package or service step, exit 1",
    async (version) => {
      await wizard({ components: ["cli"], interactive: false, patchFiles: [], skillRoots: [] });
      const manifestBefore = fs.readFileSync(manifestPath());
      // Seed the committed-stale journal resolveJournalBeforeUpdate would
      // unlink, so "refuses before journal resolution" can actually fail.
      const manifest = JSON.parse(manifestBefore.toString()) as {
        committedJournalId: string;
        installedAt: string;
        components: string[];
        files: Array<Record<string, unknown>>;
      };
      fs.writeFileSync(
        journalPath(),
        JSON.stringify({
          version: JOURNAL_VERSION,
          id: manifest.committedJournalId,
          startedAt: manifest.installedAt,
          components: manifest.components,
          steps: manifest.files.map((f, i) => ({ ...f, step: i, ts: manifest.installedAt, status: "done" })),
        }),
      );
      const journalBefore = fs.readFileSync(journalPath());
      // One row also holds the transaction lock: the refusal must still win.
      if (version === "v27.0.0") fs.writeFileSync(path.join(tempHome(), ".orcy-install.lock"), "held\n");
      const commandsBefore = execLog().length;
      lines.length = 0;
      setNodeVersion(version);

      await runUpdateCli();
      await vi.waitFor(() => expect(process.exitCode).toBe(1));

      expect(lines.join("\n")).toContain(unsupported(version));
      expect(execLog()).toHaveLength(commandsBefore);
      expect(fs.readFileSync(manifestPath())).toEqual(manifestBefore);
      expect(fs.readFileSync(journalPath())).toEqual(journalBefore);
    },
  );

  it.each(["v24.24.0", "v24.25.0", "v26.15.0", "v26.16.0"])(
    "proceeds as today on supported %s",
    async (version) => {
      await wizard({ components: ["cli"], interactive: false, patchFiles: [], skillRoots: [] });
      lines.length = 0;
      setNodeVersion(version);

      await runUpdateCli();
      await vi.waitFor(() => expect(lines).toContain("    Update complete"));
      expect(process.exitCode).toBe(0);
    },
  );
});
