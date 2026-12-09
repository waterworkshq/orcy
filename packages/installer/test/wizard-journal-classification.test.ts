import { afterAll, beforeAll, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "orcy-wizard-classify-"));
const installer = path.resolve(import.meta.dirname, "..");
const entry = path.join(root, "dist", "index.js");
const preload = path.join(import.meta.dirname, "helpers", "transaction-cli-preload.mjs");
const installArgs = ["--yes", "--components=cli"];

beforeAll(() => {
  fs.symlinkSync(path.join(installer, "node_modules"), path.join(root, "node_modules"), "junction");
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  execFileSync(path.join(installer, "node_modules", ".bin", "tsc"), ["--outDir", path.dirname(entry)], {
    cwd: installer,
    timeout: 30_000,
  });
}, 35_000);

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function createHome(label: string) {
  const home = path.join(root, label);
  fs.mkdirSync(home, { recursive: true });
  const orcy = path.join(home, ".orcy");
  const journal = path.join(orcy, "install-journal.json");
  const manifest = path.join(orcy, "install-manifest.json");
  const shim = path.join(orcy, "bin", "orcy");
  const apiEntry = path.join(orcy, "node_modules", "@orcy", "api", "dist", "index.js");
  const pkg = path.join(orcy, "package.json");
  const lock = path.join(home, ".orcy-install.lock");
  return { home, orcy, journal, manifest, shim, apiEntry, pkg, lock };
}

function runCompiledWizard(
  home: string,
  args: string[],
  release = "1.0.0",
  pause = "",
): Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }> {
  const barrier = path.join(home, pause || "noop");
  const child = spawn(process.execPath, ["--import", preload, entry, ...args], {
    cwd: home,
    env: {
      HOME: home,
      USERPROFILE: home,
      SHELL: "/bin/bash",
      FIXTURE_RELEASE: release,
      FIXTURE_PAUSE: pause,
      FIXTURE_BARRIER: barrier,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    output += String(chunk);
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("compiled wizard timed out: " + output));
    }, 15_000);
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, output });
    });
  });
}

const snapshot = (files: string[]) => files.map((file) => fs.readFileSync(file));

it("clears a genuinely committed leftover produced by commitJournal after post-commit unlink interruption", async () => {
  const s = createHome("real-committed-leftover");
  const interrupted = await runCompiledWizard(s.home, installArgs, "1.0.0", "fail-unlink");
  expect(interrupted.code).toBe(1);
  expect(interrupted.output).toContain("fixture interrupted after commit");
  expect(fs.existsSync(s.journal)).toBe(true);
  expect(fs.existsSync(s.manifest)).toBe(true);

  const journalBefore = JSON.parse(fs.readFileSync(s.journal, "utf8"));
  const manifestBefore = JSON.parse(fs.readFileSync(s.manifest, "utf8"));
  expect(manifestBefore.committedJournalId).toBe(journalBefore.id);

  const resumed = await runCompiledWizard(s.home, installArgs, "2.0.0");
  expect(resumed.code, resumed.output).toBe(0);
  expect(resumed.output).toContain(
    "A previous install committed successfully but left a stale journal; clearing it.",
  );
  expect(fs.existsSync(s.journal)).toBe(false);
  expect(fs.existsSync(s.lock)).toBe(false);
  expect(fs.readFileSync(s.apiEntry, "utf8")).toContain("2.0.0");
});

it.each([
  { name: "with pending step", withPending: true },
  { name: "without pending step", withPending: false },
])(
  "preserves a distinct later journal with matching completed shim prefix ($name)",
  async ({ withPending }) => {
    const s = createHome(`distinct-later-${withPending ? "pending" : "done"}`);
    const initial = await runCompiledWizard(s.home, installArgs, "1.0.0");
    expect(initial.code, initial.output).toBe(0);

    const manifest = JSON.parse(fs.readFileSync(s.manifest, "utf8"));
    expect(manifest.committedJournalId).toEqual(expect.any(String));

    const steps: Array<Record<string, unknown>> = [
      {
        step: 0,
        status: "done",
        ts: new Date().toISOString(),
        path: s.shim,
        action: "created",
      },
    ];
    if (withPending) {
      steps.push({
        step: 1,
        status: "pending",
        ts: new Date().toISOString(),
        path: path.join(s.orcy, "unfinished-step"),
        action: "created",
      });
    }
    fs.writeFileSync(
      s.journal,
      JSON.stringify({
        version: 1,
        id: "distinct-later-journal-id",
        startedAt: new Date().toISOString(),
        components: ["cli"],
        steps,
      }),
    );

    const pinned = [s.manifest, s.journal, s.shim, s.pkg, s.apiEntry];
    const before = snapshot(pinned);

    const result = await runCompiledWizard(s.home, installArgs, "2.0.0");
    expect(result.code, result.output).toBe(1);
    expect(result.output).not.toContain("committed successfully");
    expect(result.output).toMatch(/stale installation journal/i);
    expect(result.output).toContain("--recover");
    expect(snapshot(pinned)).toEqual(before);
    expect(fs.existsSync(s.lock)).toBe(false);
  },
);

it("preserves both ledgers and reports actionable error on malformed valid-JSON manifest files object", async () => {
  const s = createHome("malformed-manifest-files-obj");
  const initial = await runCompiledWizard(s.home, installArgs, "1.0.0");
  expect(initial.code, initial.output).toBe(0);

  const manifest = JSON.parse(fs.readFileSync(s.manifest, "utf8"));
  manifest.files = { broken: true };
  fs.writeFileSync(s.manifest, JSON.stringify(manifest));
  fs.writeFileSync(
    s.journal,
    JSON.stringify({
      version: 1,
      id: manifest.committedJournalId,
      startedAt: new Date().toISOString(),
      components: ["cli"],
      steps: [
        {
          step: 0,
          status: "done",
          ts: new Date().toISOString(),
          path: s.shim,
          action: "created",
        },
      ],
    }),
  );

  const pinned = [s.manifest, s.journal, s.shim, s.pkg, s.apiEntry];
  const before = snapshot(pinned);

  for (const args of [installArgs, [...installArgs, "--recover"]]) {
    const result = await runCompiledWizard(s.home, args, "2.0.0");
    expect(result.code, result.output).toBe(1);
    expect(result.output).not.toContain("manifest.files.some is not a function");
    expect(result.output).toMatch(/malformed.*ledger/i);
    expect(result.output).toContain("non-array files field");
    expect(result.output).toContain(s.journal);
    expect(result.output).toContain(s.manifest);
    expect(snapshot(pinned)).toEqual(before);
    expect(fs.existsSync(s.lock)).toBe(false);
  }
});

it("preserves both ledgers and installed artifacts on ambiguous legacy journal (even with --recover)", async () => {
  const s = createHome("legacy-ambiguous");
  const initial = await runCompiledWizard(s.home, installArgs, "1.0.0");
  expect(initial.code, initial.output).toBe(0);

  const manifest = JSON.parse(fs.readFileSync(s.manifest, "utf8"));
  delete manifest.committedJournalId;
  fs.writeFileSync(s.manifest, JSON.stringify(manifest));

  // Unidentified older journal containing both a matching shim step and a missing
  // step — automatic rollback would reverse the committed shim if allowed.
  fs.writeFileSync(
    s.journal,
    JSON.stringify({
      version: 1,
      startedAt: new Date().toISOString(),
      components: ["cli"],
      steps: [
        {
          step: 0,
          status: "done",
          ts: new Date().toISOString(),
          path: s.shim,
          action: "created",
        },
        {
          step: 1,
          status: "done",
          ts: new Date().toISOString(),
          path: path.join(s.orcy, "never-written"),
          action: "created",
        },
      ],
    }),
  );

  const pinned = [s.manifest, s.journal, s.shim, s.pkg, s.apiEntry];
  const before = snapshot(pinned);

  for (const args of [installArgs, [...installArgs, "--recover"]]) {
    const result = await runCompiledWizard(s.home, args, "2.0.0");
    expect(result.code, result.output).toBe(1);
    expect(result.output).toMatch(/ambiguous installation journal/i);
    expect(result.output).toContain(s.journal);
    expect(result.output).toContain(s.manifest);
    expect(snapshot(pinned)).toEqual(before);
    expect(fs.existsSync(s.lock)).toBe(false);
  }
});

it.each([
  { name: "corrupt JSON", content: "{bad" },
  { name: "invalid step entry", content: '{"version":1,"startedAt":"2026-12-09","components":[],"steps":[null]}' },
])("preserves malformed journal ($name) and manifest even with --recover", async ({ content }) => {
  const s = createHome(`malformed-journal-${content.length}`);
  const initial = await runCompiledWizard(s.home, installArgs, "1.0.0");
  expect(initial.code, initial.output).toBe(0);

  fs.writeFileSync(s.journal, content);
  const pinned = [s.manifest, s.journal, s.shim, s.pkg, s.apiEntry];
  const before = snapshot(pinned);

  for (const args of [installArgs, [...installArgs, "--recover"]]) {
    const result = await runCompiledWizard(s.home, args, "2.0.0");
    expect(result.code, result.output).toBe(1);
    expect(result.output).toMatch(/malformed.*ledger/i);
    expect(snapshot(pinned)).toEqual(before);
    expect(fs.existsSync(s.lock)).toBe(false);
  }
});

it.skipIf(process.platform === "win32")(
  "preserves a broken symlink at the journal path instead of treating it as absent",
  async () => {
    const s = createHome("broken-symlink-journal");
    const initial = await runCompiledWizard(s.home, installArgs, "1.0.0");
    expect(initial.code, initial.output).toBe(0);

    fs.symlinkSync(path.join(s.orcy, "missing-target.json"), s.journal);
    const pinned = [s.manifest, s.shim, s.pkg, s.apiEntry];
    const before = snapshot(pinned);

    const result = await runCompiledWizard(s.home, [...installArgs, "--recover"], "2.0.0");
    expect(result.code, result.output).toBe(1);
    expect(result.output).toMatch(/malformed.*ledger/i);
    expect(fs.lstatSync(s.journal).isSymbolicLink()).toBe(true);
    expect(snapshot(pinned)).toEqual(before);
  },
);

it("preserves safe --recover resume with #267 runtime ownership and unresolved-registration protection", async () => {
  const s = createHome("safe-recover-resume-and-orphan");
  const initial = await runCompiledWizard(s.home, installArgs, "1.0.0");
  expect(initial.code, initial.output).toBe(0);

  // 1. Safe viable resume: simulate interrupted later run after user edited package.json.
  const pkgData = JSON.parse(fs.readFileSync(s.pkg, "utf8"));
  pkgData.description = "user-owned-manifest";
  fs.writeFileSync(s.pkg, JSON.stringify(pkgData, null, 2));

  fs.writeFileSync(
    s.journal,
    JSON.stringify({
      version: 1,
      id: "later-viable-tx",
      startedAt: new Date().toISOString(),
      components: ["cli"],
      steps: [
        {
          step: 0,
          status: "done",
          ts: new Date().toISOString(),
          path: s.pkg,
          action: "created",
          hash: null,
        },
        {
          step: 1,
          status: "done",
          ts: new Date().toISOString(),
          path: s.shim,
          action: "created",
        },
      ],
    }),
  );

  const resumed = await runCompiledWizard(s.home, [...installArgs, "--recover"], "2.0.0");
  expect(resumed.code, resumed.output).toBe(0);
  expect(resumed.output).toContain("resuming (viable)");
  expect(fs.existsSync(s.journal)).toBe(false);
  const manifestAfterResume = JSON.parse(fs.readFileSync(s.manifest, "utf8"));
  const pkgEntry = manifestAfterResume.files.find(
    (f: { path: string; action: string }) => f.path === s.pkg && f.action === "created",
  );
  expect(pkgEntry.hash).toBeNull();
  expect(JSON.parse(fs.readFileSync(s.pkg, "utf8")).description).toBe("user-owned-manifest");

  // 2. Unresolved registration blocks resume, surfaces orphan agentId, rolls back partial step, and completes.
  const partialFile = path.join(s.orcy, "partial-orphan-test");
  fs.writeFileSync(partialFile, "partial");
  fs.writeFileSync(
    s.journal,
    JSON.stringify({
      version: 1,
      id: "later-orphan-tx",
      startedAt: new Date().toISOString(),
      components: ["cli", "mcp"],
      steps: [
        {
          step: 0,
          status: "done",
          ts: new Date().toISOString(),
          path: partialFile,
          action: "created",
        },
        {
          step: 1,
          status: "pending",
          ts: new Date().toISOString(),
          path: path.join(s.orcy, "credentials.json"),
          action: "created",
          phase: "credentials",
          phasePayload: { agentId: "orphan-agent-626" },
        },
      ],
    }),
  );

  const recoveredOrphan = await runCompiledWizard(s.home, [...installArgs, "--recover"], "3.0.0");
  expect(recoveredOrphan.code, recoveredOrphan.output).toBe(0);
  expect(recoveredOrphan.output).toContain("orphan-agent-626");
  expect(recoveredOrphan.output).toContain("rolling back (not viable)");
  expect(fs.existsSync(partialFile)).toBe(false);
  expect(fs.existsSync(s.journal)).toBe(false);
  expect(fs.readFileSync(s.apiEntry, "utf8")).toContain("3.0.0");
});

it("respects the per-home lock before classifying and keeps standalone update semantics intact", async () => {
  const s = createHome("lock-and-update");
  const initial = await runCompiledWizard(s.home, installArgs, "1.0.0");
  expect(initial.code, initial.output).toBe(0);

  fs.writeFileSync(
    s.journal,
    JSON.stringify({
      version: 1,
      id: "distinct-tx",
      startedAt: new Date().toISOString(),
      components: ["cli"],
      steps: [
        {
          step: 0,
          status: "done",
          ts: new Date().toISOString(),
          path: s.shim,
          action: "created",
        },
      ],
    }),
  );
  fs.writeFileSync(s.lock, "999999\n");

  const blockedByLock = await runCompiledWizard(s.home, [...installArgs, "--recover"], "2.0.0");
  expect(blockedByLock.code).toBe(1);
  expect(blockedByLock.output).toMatch(/another orcy installer transaction/i);
  expect(fs.existsSync(s.journal)).toBe(true);
  expect(fs.existsSync(s.lock)).toBe(true);

  // Release lock: standalone update still blocks on the unresolved journal without touching files.
  fs.unlinkSync(s.lock);
  const blockedUpdate = await runCompiledWizard(s.home, ["update"], "2.0.0");
  expect(blockedUpdate.code).toBe(1);
  expect(blockedUpdate.output).toMatch(/Update blocked: unresolved installation journal/);
  expect(fs.existsSync(s.journal)).toBe(true);
  expect(fs.readFileSync(s.apiEntry, "utf8")).toContain("1.0.0");
});
