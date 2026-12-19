import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import "./helpers/setup.js";
import { manifestPath } from "./helpers/setup.js";
import * as manifestModule from "../src/manifest.js";
import { appendStep, commitJournal, createJournal, journalExists, markStepDone } from "../src/journal.js";
import { listInstall } from "../src/lifecycle.js";
import { getContext } from "../src/context.js";

const { readManifest, record, findEntry } = manifestModule;
const MalformedManifestError = (
  manifestModule as unknown as { MalformedManifestError?: new (p: string, r: string) => Error }
).MalformedManifestError;

const broken: Array<[string, string, RegExp]> = [
  ["not JSON", "{", /invalid JSON/],
  ["files as an object", JSON.stringify({ version: 1, installedAt: "2026-01-01", components: [], files: {} }), /files/],
  ["an array at the root", "[]", /not a JSON object/],
  ["a missing files field", JSON.stringify({ components: [] }), /files/],
  ["a missing components field", JSON.stringify({ files: [] }), /components/],
];

describe("readManifest — malformed manifest refusal", () => {
  it("absent manifest still reads as null", () => {
    expect(readManifest()).toBeNull();
  });

  it.each(broken)("throws a typed error carrying path and reason for %s, file unchanged", (_label, content, reason) => {
    fs.writeFileSync(manifestPath(), content);
    let thrown: unknown;
    try {
      readManifest();
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(MalformedManifestError);
    expect((thrown as Error).message).toContain(manifestPath());
    expect((thrown as Error).message).toMatch(reason);
    expect((thrown as Error).message).toMatch(/repair it and run the command again/i);
    expect(fs.readFileSync(manifestPath(), "utf-8")).toBe(content);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an unreadable manifest (mode 0) throws the typed error with the path",
    () => {
      fs.writeFileSync(manifestPath(), JSON.stringify({ components: [], files: [] }));
      fs.chmodSync(manifestPath(), 0o000);
      try {
        expect(() => readManifest()).toThrow(MalformedManifestError);
        let thrown: unknown;
        try {
          readManifest();
        } catch (e) {
          thrown = e;
        }
        expect((thrown as Error).message).toContain(manifestPath());
      } finally {
        fs.chmodSync(manifestPath(), 0o600);
      }
    },
  );

  it("findEntry stays permissive on the journal-present wizard recovery path", () => {
    createJournal({ components: ["cli"] });
    fs.writeFileSync(manifestPath(), "{ not json");
    expect(findEntry("/tmp/x", "copied")).toBeUndefined();
  });

  it("record() refuses a damaged manifest instead of replacing it with a new ledger", () => {
    fs.writeFileSync(manifestPath(), "{");
    expect(() => record({ path: "/tmp/x", action: "created" })).toThrow(MalformedManifestError);
    expect(fs.readFileSync(manifestPath(), "utf-8")).toBe("{");
  });

  it("commitJournal keeps today's recovery: a journal commits over a non-JSON manifest", () => {
    createJournal({ components: ["cli"] });
    appendStep({ path: "/tmp/recovered", action: "created" });
    markStepDone(0);
    fs.writeFileSync(manifestPath(), "{ not json");
    const m = commitJournal();
    expect(m!.files).toEqual([{ path: "/tmp/recovered", action: "created" }]);
    expect(journalExists()).toBe(false);
  });

  it("list with no manifest and with a valid manifest behaves as today", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      listInstall(getContext());
      expect(log).toHaveBeenCalledWith(expect.stringContaining("No install manifest found"));
      fs.writeFileSync(
        manifestPath(),
        JSON.stringify({
          version: 1,
          installedAt: "2026-01-01",
          components: ["cli"],
          files: [{ path: "/tmp/a", action: "created" }],
        }),
      );
      listInstall(getContext());
      expect(log).toHaveBeenCalledWith("Installed: cli");
    } finally {
      log.mockRestore();
    }
  });
});
