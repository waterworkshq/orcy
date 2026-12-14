import { afterAll, beforeAll, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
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
  return {
    home,
    orcy,
    journal: path.join(orcy, "install-journal.json"),
    manifest: path.join(orcy, "install-manifest.json"),
    shim: path.join(orcy, "bin", "orcy"),
    apiEntry: path.join(orcy, "node_modules", "@orcy", "api", "dist", "index.js"),
    pkg: path.join(orcy, "package.json"),
    lock: path.join(home, ".orcy-install.lock"),
  };
}

type Home = ReturnType<typeof createHome>;

function runWizard(
  home: string,
  args: string[],
  release = "1.0.0",
  pause = "",
  extraEnv: Record<string, string> = {},
): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, ["--import", preload, entry, ...args], {
    cwd: home,
    env: {
      HOME: home,
      USERPROFILE: home,
      SHELL: "/bin/bash",
      FIXTURE_RELEASE: release,
      FIXTURE_PAUSE: pause,
      FIXTURE_BARRIER: path.join(home, pause || "noop"),
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (c) => { output += String(c); });
  child.stderr.on("data", (c) => { output += String(c); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("compiled wizard timed out: " + output));
    }, 15_000);
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ code, output }); });
  });
}

const step = (i: number, p: string, status = "done", extra: Record<string, unknown> = {}) => ({
  step: i,
  status,
  ts: "2026-12-09T00:00:00.000Z",
  path: p,
  action: "created",
  ...extra,
});

const writeJournal = (file: string, steps: unknown[], id?: string, components = ["cli"]) =>
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, ...(id !== undefined && { id }), startedAt: "2026-12-09T00:00:00.000Z", components, steps }),
  );

const snapshot = (files: string[]) => files.map((f) => fs.readFileSync(f));

it("clears a real commitJournal post-commit leftover without --recover", async () => {
  const s = createHome("real-committed-leftover");
  const interrupted = await runWizard(s.home, installArgs, "1.0.0", "fail-unlink");
  expect(interrupted.code).toBe(1);
  expect(interrupted.output).toContain("fixture interrupted after commit");
  expect(JSON.parse(fs.readFileSync(s.manifest, "utf8")).committedJournalId).toBe(
    JSON.parse(fs.readFileSync(s.journal, "utf8")).id,
  );

  const next = await runWizard(s.home, installArgs, "2.0.0");
  expect(next.code, next.output).toBe(0);
  expect(next.output).toContain("left a stale journal; clearing it.");
  expect(fs.existsSync(s.journal)).toBe(false);
  expect(fs.existsSync(s.lock)).toBe(false);
  expect(fs.readFileSync(s.apiEntry, "utf8")).toContain("2.0.0");
});

it.each([true, false])(
  "preserves a distinct later journal matching a committed shim (pending=%s)",
  async (withPending) => {
    const s = createHome(`distinct-later-${withPending}`);
    expect((await runWizard(s.home, installArgs, "1.0.0")).code).toBe(0);

    const steps = [step(0, s.shim)];
    if (withPending) steps.push(step(1, path.join(s.orcy, "unfinished"), "pending"));
    writeJournal(s.journal, steps, "distinct-later-id");

    const pinned = [s.manifest, s.journal, s.shim, s.pkg, s.apiEntry];
    const before = snapshot(pinned);
    const res = await runWizard(s.home, installArgs, "2.0.0");
    expect(res.code, res.output).toBe(1);
    expect(res.output).not.toContain("committed successfully");
    expect(res.output).toMatch(/stale installation journal/i);
    expect(snapshot(pinned)).toEqual(before);
    expect(fs.existsSync(s.lock)).toBe(false);
  },
);

it.each<{
  label: string;
  setup: (s: Home) => void;
  pattern: RegExp;
}>([
  {
    label: "malformed valid-JSON manifest files object",
    setup: (s) => {
      const m = JSON.parse(fs.readFileSync(s.manifest, "utf8"));
      m.files = { bad: true };
      fs.writeFileSync(s.manifest, JSON.stringify(m));
      writeJournal(s.journal, [step(0, s.shim)], m.committedJournalId);
    },
    pattern: /malformed.*non-array files field/i,
  },
  {
    label: "ambiguous legacy shared-prefix ledgers without IDs",
    setup: (s) => {
      const m = JSON.parse(fs.readFileSync(s.manifest, "utf8"));
      delete m.committedJournalId;
      fs.writeFileSync(s.manifest, JSON.stringify(m));
      writeJournal(s.journal, [step(0, s.shim), step(1, path.join(s.orcy, "unfinished"), "pending")]);
    },
    pattern: /ambiguous installation journal/i,
  },
  {
    label: "legacy overlapping runtime hash mismatch with unresolved credentials",
    setup: (s) => {
      const m = JSON.parse(fs.readFileSync(s.manifest, "utf8"));
      delete m.committedJournalId;
      const pkgEntry = m.files.find((f: { path: string }) => f.path === s.pkg);
      pkgEntry.hash = null;
      fs.writeFileSync(s.manifest, JSON.stringify(m));
      const userPkg = JSON.stringify({ private: true, description: "user-owned" });
      fs.writeFileSync(s.pkg, userPkg);
      const userHash = createHash("sha256").update(userPkg).digest("hex");
      writeJournal(s.journal, [
        step(0, s.pkg, "done", { hash: userHash }),
        step(1, path.join(s.orcy, "credentials.json"), "pending", {
          phase: "credentials",
          phasePayload: { agentId: "orphan-legacy" },
        }),
      ]);
    },
    pattern: /ambiguous installation journal/i,
  },
  {
    label: "legacy mixed uncommitted plus overlapping prior entry when nonviable",
    setup: (s) => {
      const m = JSON.parse(fs.readFileSync(s.manifest, "utf8"));
      delete m.committedJournalId;
      fs.writeFileSync(s.manifest, JSON.stringify(m));
      writeJournal(s.journal, [
        step(0, s.shim),
        step(1, path.join(s.orcy, "uncommitted-but-missing")),
      ]);
    },
    pattern: /ambiguous installation journal/i,
  },
  {
    label: "journal with zero completed steps even if id matches committedJournalId",
    setup: (s) => {
      const m = JSON.parse(fs.readFileSync(s.manifest, "utf8"));
      writeJournal(s.journal, [step(0, path.join(s.orcy, "pending"), "pending")], m.committedJournalId);
    },
    pattern: /ambiguous installation journal/i,
  },
  {
    label: "corrupt JSON journal",
    setup: (s) => fs.writeFileSync(s.journal, "{bad"),
    pattern: /malformed.*invalid JSON/i,
  },
  {
    label: "malformed journal step entry",
    setup: (s) => fs.writeFileSync(s.journal, '{"version":1,"startedAt":"t","components":[],"steps":[null]}'),
    pattern: /malformed.*invalid structure/i,
  },
])("preserves both ledgers and artifacts on $label (even with --recover)", async ({ label, setup, pattern }) => {
  const s = createHome(label.replace(/[^a-z0-9]+/gi, "-"));
  expect((await runWizard(s.home, installArgs, "1.0.0")).code).toBe(0);
  setup(s);

  const pinned = [s.manifest, s.journal, s.shim, s.pkg, s.apiEntry];
  const before = snapshot(pinned);
  for (const args of [installArgs, [...installArgs, "--recover"]]) {
    const res = await runWizard(s.home, args, "2.0.0");
    expect(res.code, res.output).toBe(1);
    expect(res.output).not.toContain("manifest.files.some is not a function");
    expect(res.output).toMatch(pattern);
    expect(snapshot(pinned)).toEqual(before);
    expect(fs.existsSync(s.lock)).toBe(false);
  }
});

it.skipIf(process.platform === "win32")("preserves a broken journal symlink", async () => {
  const s = createHome("broken-symlink");
  expect((await runWizard(s.home, installArgs, "1.0.0")).code).toBe(0);
  fs.symlinkSync(path.join(s.orcy, "missing.json"), s.journal);
  const before = snapshot([s.manifest, s.shim, s.pkg, s.apiEntry]);

  const res = await runWizard(s.home, [...installArgs, "--recover"], "2.0.0");
  expect(res.code, res.output).toBe(1);
  expect(res.output).toMatch(/malformed.*not a regular file/i);
  expect(fs.lstatSync(s.journal).isSymbolicLink()).toBe(true);
  expect(snapshot([s.manifest, s.shim, s.pkg, s.apiEntry])).toEqual(before);
});

it("allows viable --recover resume for a pre-ID journal with an uncommitted on-disk artifact", async () => {
  const s = createHome("legacy-clearly-interrupted");
  expect((await runWizard(s.home, installArgs, "1.0.0")).code).toBe(0);
  const m = JSON.parse(fs.readFileSync(s.manifest, "utf8"));
  delete m.committedJournalId;
  fs.writeFileSync(s.manifest, JSON.stringify(m));

  const newArtifact = path.join(s.orcy, "uncommitted-pre-id-artifact");
  fs.writeFileSync(newArtifact, "in-flight");
  writeJournal(s.journal, [step(0, newArtifact)]);

  const blocked = await runWizard(s.home, installArgs, "2.0.0");
  expect(blocked.code).toBe(1);
  expect(blocked.output).toMatch(/stale installation journal/i);
  expect(fs.existsSync(s.journal)).toBe(true);

  const resumed = await runWizard(s.home, [...installArgs, "--recover"], "2.0.0");
  expect(resumed.code, resumed.output).toBe(0);
  expect(resumed.output).toContain("resuming (viable)");
  expect(fs.existsSync(s.journal)).toBe(false);
  expect(fs.readFileSync(s.apiEntry, "utf8")).toContain("2.0.0");
});

it("blocks auto-rollback when a mixed pre-ID journal loses viability after classification", async () => {
  const s = createHome("mixed-loses-viability");
  expect((await runWizard(s.home, installArgs, "1.0.0")).code).toBe(0);
  const m = JSON.parse(fs.readFileSync(s.manifest, "utf8"));
  delete m.committedJournalId;
  fs.writeFileSync(s.manifest, JSON.stringify(m));

  const newArtifact = path.join(s.orcy, "vanishing-artifact");
  fs.writeFileSync(newArtifact, "transient");
  writeJournal(s.journal, [step(0, s.pkg), step(1, newArtifact)]);

  const pinned = [s.manifest, s.journal, s.pkg, s.apiEntry];
  const before = snapshot(pinned);
  const res = await runWizard(s.home, [...installArgs, "--recover"], "2.0.0", "", {
    FIXTURE_VANISH_AFTER_CHECK: newArtifact,
  });
  expect(res.code, res.output).toBe(1);
  expect(res.output).toMatch(/ambiguous installation journal/i);
  expect(snapshot(pinned)).toEqual(before);
});

it.each([true, false])(
  "refuses automatic rollback on nonviable overlapping entries while preserving orphan diagnostics (modernId=%s)",
  async (withId) => {
    const s = createHome(`nonviable-overlap-${withId}`);
    expect((await runWizard(s.home, installArgs, "1.0.0")).code).toBe(0);
    if (!withId) {
      const m = JSON.parse(fs.readFileSync(s.manifest, "utf8"));
      delete m.committedJournalId;
      fs.writeFileSync(s.manifest, JSON.stringify(m));
    }
    writeJournal(
      s.journal,
      [
        step(0, s.shim),
        step(1, path.join(s.orcy, "credentials.json"), "pending", {
          phase: "credentials",
          phasePayload: { agentId: "orphan-overlap-626" },
        }),
      ],
      withId ? "distinct-overlap-tx" : undefined,
    );

    const pinned = [s.manifest, s.journal, s.shim, s.pkg, s.apiEntry];
    const before = snapshot(pinned);
    const blocked = await runWizard(s.home, installArgs, "2.0.0");
    expect(blocked.code).toBe(1);
    expect(blocked.output).toMatch(withId ? /stale installation journal/i : /ambiguous installation journal/i);
    expect(blocked.output).toContain("orphan-overlap-626");
    expect(snapshot(pinned)).toEqual(before);

    const recover = await runWizard(s.home, [...installArgs, "--recover"], "2.0.0");
    expect(recover.code).toBe(1);
    expect(recover.output).toMatch(
      withId ? /overlaps committed manifest entries/i : /ambiguous installation journal/i,
    );
    expect(recover.output).toContain("orphan-overlap-626");
    expect(snapshot(pinned)).toEqual(before);
  },
);

it("preserves safe --recover resume (#267 ownership) and unresolved-registration protection", async () => {
  const s = createHome("safe-recover");
  expect((await runWizard(s.home, installArgs, "1.0.0")).code).toBe(0);

  const pkg = JSON.parse(fs.readFileSync(s.pkg, "utf8"));
  pkg.description = "user-owned";
  fs.writeFileSync(s.pkg, JSON.stringify(pkg, null, 2));
  writeJournal(s.journal, [step(0, s.pkg, "done", { hash: null }), step(1, s.shim)], "later-viable");

  const resumed = await runWizard(s.home, [...installArgs, "--recover"], "2.0.0");
  expect(resumed.code, resumed.output).toBe(0);
  expect(resumed.output).toContain("resuming (viable)");
  expect(JSON.parse(fs.readFileSync(s.pkg, "utf8")).description).toBe("user-owned");

  const partial = path.join(s.orcy, "partial-orphan");
  fs.writeFileSync(partial, "partial");
  writeJournal(
    s.journal,
    [
      step(0, partial),
      step(1, path.join(s.orcy, "credentials.json"), "pending", {
        phase: "credentials",
        phasePayload: { agentId: "orphan-626" },
      }),
    ],
    "later-orphan",
    ["cli", "mcp"],
  );

  const recovered = await runWizard(s.home, [...installArgs, "--recover"], "3.0.0");
  expect(recovered.code, recovered.output).toBe(0);
  expect(recovered.output).toContain("orphan-626");
  expect(recovered.output).toContain("rolling back (not viable)");
  expect(fs.existsSync(partial)).toBe(false);
  expect(fs.existsSync(s.journal)).toBe(false);
});

it.each([
  { label: "files-object", mutate: (m: any) => { m.files = { bad: true }; } },
  { label: "array", mutate: (_m: any) => [] },
  { label: "no-files", mutate: (m: any) => { delete m.files; } },
  { label: "invalid-json", mutate: (m: any) => m, raw: "{bad json" },
])("refuses a malformed manifest with no journal before opening one ($label)", async ({ label, mutate, raw }) => {
  const s = createHome(`no-journal-${label}`);
  expect((await runWizard(s.home, installArgs, "1.0.0")).code).toBe(0);
  expect((await runWizard(s.home, installArgs, "1.1.0")).code).toBe(0); // valid manifest still installs
  expect(fs.existsSync(s.journal)).toBe(false);
  const parsed = JSON.parse(fs.readFileSync(s.manifest, "utf8"));
  fs.writeFileSync(s.manifest, raw ?? JSON.stringify(mutate(parsed) ?? parsed));
  const pinned = [s.manifest, s.apiEntry];
  const before = snapshot(pinned);
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await runWizard(s.home, installArgs, "2.0.0");
    expect(res.code, res.output).toBe(1);
    expect(res.output).toContain(s.manifest);
    expect(res.output).toMatch(/malformed/i);
    expect(res.output).toMatch(/no journal|nothing was opened|preserved/i);
    expect(res.output).not.toContain("is not a function");
    expect(res.output).not.toMatch(/another orcy installer transaction/i);
    expect(fs.existsSync(s.journal)).toBe(false);
    expect(fs.existsSync(s.lock)).toBe(false);
    expect(snapshot(pinned)).toEqual(before);
  }
});

it("enforces the per-home lock and keeps standalone update semantics intact", async () => {
  const s = createHome("lock-and-update");
  expect((await runWizard(s.home, installArgs, "1.0.0")).code).toBe(0);
  writeJournal(s.journal, [step(0, s.shim)], "distinct-tx");
  fs.writeFileSync(s.lock, "999999\n");

  const locked = await runWizard(s.home, [...installArgs, "--recover"], "2.0.0");
  expect(locked.code).toBe(1);
  expect(locked.output).toMatch(/another orcy installer transaction/i);
  expect(fs.existsSync(s.journal)).toBe(true);

  fs.unlinkSync(s.lock);
  const upd = await runWizard(s.home, ["update"], "2.0.0");
  expect(upd.code).toBe(1);
  expect(upd.output).toMatch(/Update blocked: unresolved installation journal/);
  expect(fs.readFileSync(s.apiEntry, "utf8")).toContain("1.0.0");
});
