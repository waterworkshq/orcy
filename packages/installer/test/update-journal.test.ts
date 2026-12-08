import { beforeEach, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import "./helpers/setup.js";
import { execLog, manifestPath, orcyHome, repoPin, setExecHook, tempHome } from "./helpers/setup.js";
import { getContext } from "../src/context.js";
import { appendStep, commitJournal, createJournal, journalPath, recordStep } from "../src/journal.js";
import { updateInstall } from "../src/lifecycle.js";
import { hashFile } from "../src/manifest.js";
import { wizard } from "../src/wizard.js";

const options = { components: ["cli"], interactive: false, patchFiles: [], skillRoots: [] };
const api = path.join(orcyHome(), "node_modules", "@orcy", "api", "dist", "index.js");
const shim = path.join(orcyHome(), "bin", "orcy-api");
const pkg = path.join(orcyHome(), "package.json");
const committedFiles = [api, shim, pkg, manifestPath()];
const snapshot = (files = committedFiles) => files.map((file) => fs.readFileSync(file));

function serveRelease(version: string) {
  setExecHook((cmd) => {
    if (cmd !== `corepack ${repoPin()} --version`) return;
    const source = path.join(orcyHome(), "src", "orcy", "packages", "api");
    fs.writeFileSync(path.join(source, "dist", "index.js"), `console.log("${version}");\n`);
    fs.writeFileSync(path.join(source, "package.json"), JSON.stringify({
      name: "@orcy/api",
      version,
      dependencies: { "fixture-dependency": version },
    }));
  });
}

beforeEach(async () => {
  serveRelease("1.0.0");
  await wizard(options);
});

it("blocks update before changing committed files or taking over an interrupted wizard journal", async () => {
  const interruptedArtifact = path.join(orcyHome(), "partial-install");
  fs.writeFileSync(interruptedArtifact, "belongs to the interrupted wizard");
  createJournal();
  recordStep({ path: interruptedArtifact, action: "created" });
  recordStep({ path: path.join(orcyHome(), "missing-artifact"), action: "created" });

  const untouched = [...committedFiles, journalPath(), interruptedArtifact];
  const before = snapshot(untouched);
  const { committedJournalId, ...previousManifest } = JSON.parse(before[3].toString());
  serveRelease("2.0.0");
  await expect(updateInstall(getContext())).rejects.toThrow(/installation journal.*--recover/s);
  expect(snapshot(untouched)).toEqual(before);

  serveRelease("1.0.0");
  await wizard({ ...options, recover: true });
  expect(fs.existsSync(interruptedArtifact)).toBe(false);
  expect(fs.existsSync(journalPath())).toBe(false);
  expect(snapshot([api, shim, pkg])).toEqual(before.slice(0, 3));
  const { committedJournalId: recoveredId, ...recoveredManifest } = JSON.parse(
    fs.readFileSync(manifestPath(), "utf8"),
  );
  expect(recoveredId).toEqual(expect.any(String));
  expect(recoveredId).not.toBe(committedJournalId);
  expect(recoveredManifest).toEqual(previousManifest);

  serveRelease("2.0.0");
  await updateInstall(getContext());
  expect(fs.readFileSync(api, "utf8")).toContain("2.0.0");
  expect(fs.readFileSync(pkg, "utf8")).toContain('"fixture-dependency": "2.0.0"');
  expect(fs.existsSync(shim)).toBe(true);
  expect(fs.existsSync(journalPath())).toBe(false);
});

it("clears a committed leftover before recording an ordinary update to the manifest", async () => {
  createJournal();
  const artifact = path.join(orcyHome(), "committed-artifact");
  fs.writeFileSync(artifact, "committed");
  recordStep({ path: artifact, action: "created" });
  // The wizard can finish when optional registration was refused.
  const optional = path.join(orcyHome(), "optional-registration");
  appendStep({ path: optional, action: "created", phase: "post" });
  const leftover = fs.readFileSync(journalPath());
  const committed = commitJournal();
  expect(committed?.committedJournalId).toBe(JSON.parse(leftover.toString()).id);
  expect(committed?.committedJournalId).toEqual(expect.any(String));
  expect(committed?.files).not.toContainEqual(expect.objectContaining({ path: optional }));
  fs.writeFileSync(journalPath(), leftover);

  serveRelease("2.0.0");
  await updateInstall(getContext());
  expect(fs.existsSync(journalPath())).toBe(false);
  expect(fs.readFileSync(artifact, "utf8")).toBe("committed");
  const manifest = JSON.parse(fs.readFileSync(manifestPath(), "utf8"));
  expect(manifest.files).toContainEqual({ path: artifact, action: "created" });
  expect(fs.readFileSync(api, "utf8")).toContain("2.0.0");
  expect(manifest.files).toContainEqual(expect.objectContaining({
    path: pkg,
    hash: hashFile(pkg),
  }));
});

it.each([false, true])("keeps an interrupted shim record matching an older manifest (legacy: %s)", async (legacy) => {
  const previous = JSON.parse(fs.readFileSync(manifestPath(), "utf8"));
  expect(previous.files).toContainEqual({ path: shim, action: "created" });
  createJournal({ components: ["cli"] });
  recordStep({ path: shim, action: "created" });
  if (legacy) {
    const journal = JSON.parse(fs.readFileSync(journalPath(), "utf8"));
    delete journal.id;
    delete previous.committedJournalId;
    fs.writeFileSync(journalPath(), JSON.stringify(journal));
    fs.writeFileSync(manifestPath(), JSON.stringify(previous));
  }
  const files = [...committedFiles, journalPath()];
  const before = snapshot(files);
  serveRelease("2.0.0");
  await expect(updateInstall(getContext())).rejects.toThrow(/unresolved installation journal/);
  expect(snapshot(files)).toEqual(before);
});

it("blocks update when a journal with the committed ID has a malformed step", async () => {
  const { committedJournalId } = JSON.parse(fs.readFileSync(manifestPath(), "utf8"));
  createJournal({ components: ["cli"] });
  const journal = JSON.parse(fs.readFileSync(journalPath(), "utf8"));
  journal.id = committedJournalId;
  journal.steps = [{ path: shim, action: "created", status: "done" }];
  fs.writeFileSync(journalPath(), JSON.stringify(journal));
  const files = [...committedFiles, journalPath()];
  const before = snapshot(files);
  await expect(updateInstall(getContext())).rejects.toThrow(/unresolved installation journal/);
  expect(snapshot(files)).toEqual(before);
});

it.each([
  ["malformed JSON", "{"],
  ["a malformed journal", '{"version":1,"startedAt":"2026-12-09","components":[],"steps":[null]}'],
])("preserves %s and blocks update", async (_label, journal) => {
  fs.writeFileSync(journalPath(), journal);
  const files = [...committedFiles, journalPath()];
  const before = snapshot(files);
  const commandsBefore = execLog().length;
  await expect(updateInstall(getContext())).rejects.toThrow(/installation journal.*--recover/s);
  expect(snapshot(files)).toEqual(before);
  expect(execLog()).toHaveLength(commandsBefore);
});

it("keeps a journal with unfinished work even if its completed entry matches the manifest", async () => {
  createJournal();
  recordStep({ path: pkg, action: "created", hash: hashFile(pkg) });
  appendStep({ path: path.join(orcyHome(), "unfinished"), action: "created" });
  const files = [...committedFiles, journalPath()];
  const before = snapshot(files);
  await expect(updateInstall(getContext())).rejects.toThrow(/installation journal.*--recover/s);
  expect(snapshot(files)).toEqual(before);
});

it("keeps a journal when the committed manifest is missing", async () => {
  createJournal();
  recordStep({ path: pkg, action: "created", hash: hashFile(pkg) });
  fs.unlinkSync(manifestPath());
  const files = [api, shim, pkg, journalPath()];
  const before = snapshot(files);
  await expect(updateInstall(getContext())).rejects.toThrow(/installation journal.*--recover/s);
  expect(snapshot(files)).toEqual(before);
  expect(fs.existsSync(manifestPath())).toBe(false);
});

it("requires more than a matching artifact path and action", async () => {
  createJournal();
  recordStep({ path: pkg, action: "created", hash: "a different hash" });
  const files = [...committedFiles, journalPath()];
  const before = snapshot(files);
  await expect(updateInstall(getContext())).rejects.toThrow(/installation journal.*--recover/s);
  expect(snapshot(files)).toEqual(before);
});

it("blocks update when the journal entry exists but is unreadable as a file", async () => {
  fs.mkdirSync(journalPath());
  const before = snapshot();
  await expect(updateInstall(getContext())).rejects.toThrow(/installation journal.*--recover/s);
  expect(snapshot()).toEqual(before);
  expect(fs.lstatSync(journalPath()).isDirectory()).toBe(true);
});

it("preserves a legacy journal before migration and allows retry after it is reconciled and archived", async () => {
  createJournal({ components: ["cli"] });
  recordStep({ path: path.join(orcyHome(), "partial-install"), action: "created" });
  const legacy = path.join(tempHome(), ".kanban");
  const files = [...committedFiles, journalPath()];
  const before = snapshot(files);
  fs.renameSync(orcyHome(), legacy);
  const legacyFiles = files.map((file) => path.join(legacy, path.relative(orcyHome(), file)));
  const commandsBefore = execLog().length;

  await expect(updateInstall(getContext())).rejects.toThrow(
    /legacy installation journal.*--recover only checks.*Back up.*reconcile.*archive.*retry/s,
  );
  expect(fs.existsSync(orcyHome())).toBe(false);
  expect(snapshot(legacyFiles)).toEqual(before);
  expect(execLog()).toHaveLength(commandsBefore);

  // The journal's only step refers to an absent artifact. Nothing needs
  // reversing, so the operator can archive the reconciled journal.
  const archive = path.join(tempHome(), "legacy-journal.archive.json");
  fs.renameSync(path.join(legacy, path.basename(journalPath())), archive);
  serveRelease("2.0.0");
  await updateInstall(getContext());
  expect(fs.existsSync(legacy)).toBe(false);
  expect(fs.existsSync(journalPath())).toBe(false);
  expect(fs.readFileSync(archive)).toEqual(before[before.length - 1]);
  expect(fs.readFileSync(api, "utf8")).toContain("2.0.0");
});
