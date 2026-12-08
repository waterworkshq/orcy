import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import "./helpers/setup.js";
import { orcyHome, repoPin, setExecHook } from "./helpers/setup.js";
import { getContext } from "../src/context.js";
import { readJournal } from "../src/journal.js";
import { rollbackJournal, uninstallAll, updateInstall } from "../src/lifecycle.js";
import { findEntry, hashFile, readManifest, record, writeManifest } from "../src/manifest.js";
import { wizard } from "../src/wizard.js";

const pkgPath = path.join(orcyHome(), "package.json");
const userFields = { description: "My local runtime", scripts: { check: "custom-check" } };
const install = (recover = false) =>
  wizard({ components: ["cli"], patchFiles: [], skillRoots: [], interactive: false, recover });

function readPackage() {
  return JSON.parse(fs.readFileSync(pkgPath, "utf8"));
}

function addUserFields() {
  const pkg = readPackage();
  Object.assign(pkg, userFields);
  pkg.dependencies["user-dep"] = "3.0.0";
  fs.writeFileSync(pkgPath, JSON.stringify(pkg));
}

function runtimeRecord() {
  return findEntry(pkgPath, "created");
}

describe("runtime package.json ownership", () => {
  let version: string;
  let failAfterNormalize: boolean;
  let editDuringFailure: boolean;

  beforeEach(() => {
    version = "1.0.0";
    failAfterNormalize = false;
    editDuringFailure = false;
    setExecHook((cmd) => {
      if (cmd === `corepack ${repoPin()} --version`) {
        // The archive harness just extracted this release. Supply its runtime dependency.
        const apiPkg = path.join(orcyHome(), "src", "orcy", "packages", "api", "package.json");
        const pkg = JSON.parse(fs.readFileSync(apiPkg, "utf8"));
        pkg.dependencies = { "managed-dep": version };
        fs.writeFileSync(apiPkg, JSON.stringify(pkg));
      }
      if (cmd === `corepack ${repoPin()} install --prod`) {
        const pkg = readPackage();
        // Simulate pnpm's manifest normalization and materialize its resolved fixture.
        fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
        if (failAfterNormalize) {
          if (editDuringFailure) addUserFields();
          throw new Error("synthetic package-manager interruption");
        }
        const dep = path.join(orcyHome(), "node_modules", "managed-dep");
        fs.mkdirSync(dep, { recursive: true });
        fs.writeFileSync(path.join(dep, "package.json"), JSON.stringify({
          name: "managed-dep",
          version: pkg.dependencies["managed-dep"],
        }));
      }
    });
  });

  afterEach(() => setExecHook(null));

  it("retains user edits after repeated archive updates and uninstall", async () => {
    await install();
    expect(runtimeRecord()?.hash).toBe(hashFile(pkgPath));
    addUserFields();
    const ctx = getContext();
    for (version of ["2.0.0", "2.1.0"]) {
      await updateInstall(ctx);
      expect(readPackage()).toMatchObject({
        ...userFields,
        dependencies: { "managed-dep": version, "user-dep": "3.0.0" },
      });
      const installed = path.join(orcyHome(), "node_modules", "managed-dep", "package.json");
      expect(JSON.parse(fs.readFileSync(installed, "utf8")).version).toBe(version);
    }
    const preservedHash = runtimeRecord()?.hash;
    expect(await uninstallAll(ctx, { yes: true })).toMatchObject({ hadFailure: false });
    expect(fs.existsSync(pkgPath), "user package.json survives actual uninstall").toBe(true);
    expect(readPackage()).toMatchObject({
      ...userFields,
      dependencies: { "managed-dep": "2.1.0", "user-dep": "3.0.0" },
    });
    expect(preservedHash).toBeNull();
  });

  it("preserves a modified file on direct uninstall", async () => {
    await install();
    addUserFields();
    await uninstallAll(getContext(), { yes: true });
    expect(readPackage()).toMatchObject({
      ...userFields,
      dependencies: { "user-dep": "3.0.0" },
    });
  });

  it("refreshes the hash and removes an unchanged managed file after update", async () => {
    await install();
    const originalHash = hashFile(pkgPath);
    const other = path.join(orcyHome(), "unrelated-file");
    fs.writeFileSync(other, "unrelated");
    record({ path: other, action: "created", hash: hashFile(other) });
    version = "2.0.0";
    const ctx = getContext();
    await updateInstall(ctx);
    expect(hashFile(pkgPath)).not.toBe(originalHash);
    expect(runtimeRecord()?.hash).toBe(hashFile(pkgPath));
    expect(findEntry(other, "created")?.hash).toBe(hashFile(other));
    await uninstallAll(ctx, { yes: true });
    expect(fs.existsSync(pkgPath)).toBe(false);
    expect(fs.existsSync(other)).toBe(false);
  });

  it("keeps a preexisting untracked manifest through journal commit and uninstall", async () => {
    fs.writeFileSync(pkgPath, JSON.stringify({ ...userFields, dependencies: { "user-dep": "3.0.0" } }));
    await install();
    const preservedHash = runtimeRecord()?.hash;
    await uninstallAll(getContext(), { yes: true });
    expect(readPackage()).toMatchObject({
      ...userFields,
      dependencies: { "user-dep": "3.0.0", "managed-dep": "1.0.0" },
    });
    expect(preservedHash).toBeNull();
  });

  it.each(["direct uninstall", "update then uninstall"])(
    "preserves a hashless legacy record on %s",
    async (flow) => {
      await install();
      addUserFields();
      const manifest = readManifest()!;
      delete manifest.files.find((entry) => entry.path === pkgPath)!.hash;
      writeManifest(manifest);

      const ctx = getContext();
      if (flow === "update then uninstall") {
        version = "2.0.0";
        await updateInstall(ctx);
        expect(runtimeRecord()?.hash).toBeNull();
      }
      await uninstallAll(ctx, { yes: true });
      expect(readPackage()).toMatchObject(userFields);
    },
  );

  it("retains ownership when a failed update normalizes the file back to the original hash", async () => {
    await install();
    const originalHash = hashFile(pkgPath);
    fs.appendFileSync(pkgPath, "\n");
    const ctx = getContext();
    failAfterNormalize = true;
    await expect(updateInstall(ctx)).rejects.toThrow("Pinned pnpm failed");
    expect(hashFile(pkgPath)).toBe(originalHash);
    const preservedHash = runtimeRecord()?.hash;
    failAfterNormalize = false;
    await updateInstall(ctx);
    await uninstallAll(ctx, { yes: true });
    expect(fs.existsSync(pkgPath)).toBe(true);
    expect(preservedHash).toBeNull();
  });

  it.each(["update", "wizard"])("retains managed ownership after a failed %s and retry", async (flow) => {
    await install();
    const original = fs.readFileSync(pkgPath, "utf8");
    const ctx = getContext();
    version = "2.0.0";
    failAfterNormalize = true;
    const run = () => (flow === "update" ? updateInstall(ctx) : install(true));
    await expect(run()).rejects.toThrow("Pinned pnpm failed");
    expect(fs.readFileSync(pkgPath, "utf8")).toBe(original);
    failAfterNormalize = false;
    await run();
    expect(readPackage().dependencies["managed-dep"]).toBe(version);
    expect(runtimeRecord()?.hash).toBe(hashFile(pkgPath));
    await uninstallAll(ctx, { yes: true });
    expect(fs.existsSync(pkgPath)).toBe(false);
  });

  it("preserves an intervening edit when the package manager fails", async () => {
    await install();
    const ctx = getContext();
    version = "2.0.0";
    failAfterNormalize = true;
    editDuringFailure = true;
    await expect(updateInstall(ctx)).rejects.toThrow("Pinned pnpm failed");
    expect(readPackage()).toMatchObject(userFields);
    failAfterNormalize = false;
    await updateInstall(ctx);
    await uninstallAll(ctx, { yes: true });
    expect(readPackage()).toMatchObject({
      ...userFields,
      dependencies: { "managed-dep": "2.0.0", "user-dep": "3.0.0" },
    });
  });

  it("keeps a user-edited manifest when a journaled install fails and is retried", async () => {
    await install();
    // The failed wizard run normalizes the file back to the committed bytes.
    const originalHash = hashFile(pkgPath);
    fs.appendFileSync(pkgPath, "\n");
    failAfterNormalize = true;
    await expect(install()).rejects.toThrow("Pinned pnpm failed");
    expect(hashFile(pkgPath)).toBe(originalHash);
    expect(readJournal()?.steps.find((step) => step.path === pkgPath)).toMatchObject({
      hash: null,
    });
    expect(runtimeRecord()?.hash).toBeNull();
    failAfterNormalize = false;
    await install(true);
    const preservedHash = runtimeRecord()?.hash;
    await uninstallAll(getContext(), { yes: true });
    expect(fs.existsSync(pkgPath)).toBe(true);
    expect(preservedHash).toBeNull();
  });

  it.each([true, false])("reverses a journaled install with a preexisting manifest: %s", async (preexisting) => {
    if (preexisting) fs.writeFileSync(pkgPath, JSON.stringify(userFields));
    const ctx = getContext();
    // Shims run after the runtime manifest has been written and journaled.
    fs.writeFileSync(ctx.binDir, "file blocking shim directory");
    await expect(install()).rejects.toMatchObject({ code: "EEXIST" });
    const journal = readJournal()!;
    const step = journal.steps.find((step) => step.path === pkgPath);
    expect(step).toMatchObject({ status: "done", hash: preexisting ? null : hashFile(pkgPath) });
    expect(rollbackJournal(ctx, journal).failed).toBe(0);
    expect(fs.existsSync(pkgPath)).toBe(preexisting);
    if (preexisting) expect(readPackage()).toMatchObject(userFields);
  });

  it.each([false, true])("resumes a first install with an intervening edit: %s", async (edited) => {
    const ctx = getContext();
    fs.writeFileSync(ctx.binDir, "file blocking shim directory");
    await expect(install()).rejects.toMatchObject({ code: "EEXIST" });
    expect(readManifest()).toBeNull();
    expect(readJournal()?.steps.find((step) => step.path === pkgPath)).toMatchObject({
      status: "done",
      hash: hashFile(pkgPath),
    });
    if (edited) addUserFields();

    version = "2.0.0";
    await expect(install(true)).rejects.toMatchObject({ code: "EEXIST" });
    expect(readManifest()).toBeNull();
    expect(readJournal()?.steps.find((step) => step.path === pkgPath)).toMatchObject({
      status: "done",
      hash: edited ? null : hashFile(pkgPath),
    });

    fs.unlinkSync(ctx.binDir);
    version = "3.0.0";
    await install(true);
    expect(readPackage().dependencies["managed-dep"]).toBe(version);
    expect(runtimeRecord()?.hash).toBe(edited ? null : hashFile(pkgPath));
    await uninstallAll(ctx, { yes: true });
    expect(fs.existsSync(pkgPath)).toBe(edited);
    if (edited) {
      expect(readPackage()).toMatchObject({
        ...userFields,
        dependencies: { "managed-dep": version, "user-dep": "3.0.0" },
      });
    }
  });

  it("resumes a reinstall whose journal has a newer managed hash than the manifest", async () => {
    await install();
    const ctx = getContext();
    const committedHash = runtimeRecord()?.hash;
    fs.rmSync(ctx.binDir, { recursive: true });
    fs.writeFileSync(ctx.binDir, "file blocking shim directory");
    version = "2.0.0";
    await expect(install()).rejects.toMatchObject({ code: "EEXIST" });
    expect(runtimeRecord()?.hash).toBe(committedHash);
    expect(hashFile(pkgPath)).not.toBe(committedHash);
    expect(readJournal()?.steps.find((step) => step.path === pkgPath)).toMatchObject({
      status: "done",
      hash: hashFile(pkgPath),
    });

    fs.unlinkSync(ctx.binDir);
    await install(true);
    expect(runtimeRecord()?.hash).toBe(hashFile(pkgPath));
    await uninstallAll(ctx, { yes: true });
    expect(fs.existsSync(pkgPath)).toBe(false);
  });
});
