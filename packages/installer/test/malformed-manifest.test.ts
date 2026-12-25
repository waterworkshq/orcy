import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import "./helpers/setup.js";
import { manifestPath } from "./helpers/setup.js";
import * as manifestModule from "../src/manifest.js";
import { appendStep, commitJournal, createJournal, journalExists, journalPath, markStepDone } from "../src/journal.js";
import { listInstall } from "../src/lifecycle.js";
import { getContext } from "../src/context.js";
import { classifyWizardJournal, describeManifestIssue, isValidManifest } from "../src/ledger-validation.js";

const { readManifest, record, findEntry } = manifestModule;
const MalformedManifestError = (
  manifestModule as unknown as { MalformedManifestError?: new (p: string, r: string) => Error }
).MalformedManifestError;

const makeManifest = (intent?: unknown) => ({
  version: 2, installedAt: "2026-12-24T00:00:00.000Z", components: ["api"], files: [{ path: "/tmp/x", action: "created" }],
  ...(intent !== undefined ? { intent } : {}),
});
const malformedIntents: Array<[string, unknown, RegExp]> = [
  ["empty object", {}, /intent\.mcpClients/],
  ["non-object string", "nope", /non-object intent/],
  ["array intent", [], /non-object intent/],
  ["false intent", false, /non-object intent/],
  ["mcpClients string", { mcpClients: "claude-code", patchFiles: [], skillRoots: [] }, /intent\.mcpClients/],
  ["mcpClients non-string element", { mcpClients: ["claude-code", 42], patchFiles: [], skillRoots: [] }, /intent\.mcpClients/],
  ["missing patchFiles", { mcpClients: [] }, /intent\.patchFiles/],
  ["patchFiles null element", { mcpClients: [], patchFiles: [null], skillRoots: [] }, /intent\.patchFiles/],
  ["missing skillRoots", { mcpClients: [], patchFiles: [] }, /intent\.skillRoots/],
  ["skillRoots string", { mcpClients: [], patchFiles: [], skillRoots: "/skills" }, /intent\.skillRoots/],
  ["apiConfig string", { mcpClients: [], patchFiles: [], skillRoots: [], apiConfig: "localhost" }, /intent\.apiConfig/],
  ["apiConfig.port string", { mcpClients: [], patchFiles: [], skillRoots: [], apiConfig: { port: "4000", host: "127.0.0.1", autostart: true } }, /intent\.apiConfig\.port/],
  ["apiConfig.port NaN", { mcpClients: [], patchFiles: [], skillRoots: [], apiConfig: { port: NaN, host: "127.0.0.1", autostart: true } }, /intent\.apiConfig\.port/],
  ["apiConfig.host number", { mcpClients: [], patchFiles: [], skillRoots: [], apiConfig: { port: 4000, host: 4000, autostart: true } }, /intent\.apiConfig\.host/],
  ["apiConfig.autostart string", { mcpClients: [], patchFiles: [], skillRoots: [], apiConfig: { port: 4000, host: "127.0.0.1", autostart: "true" } }, /intent\.apiConfig\.autostart/],
];
const validIntents: Array<[string, Record<string, unknown>]> = [
  ["absent", {}],
  ["null", { intent: null }],
  ["wizard-shaped", { intent: { components: ["api"], mcpClients: ["claude-code"], patchFiles: ["/tmp/AGENTS.md"], skillRoots: ["/tmp/skills"], apiConfig: { port: 4000, host: "127.0.0.1", autostart: true } } }],
  ["minimal without components/apiConfig", { intent: { mcpClients: [], patchFiles: [], skillRoots: [] } }],
  ["unknown fields allowed", { intent: { mcpClients: [], patchFiles: [], skillRoots: [], futureField: { x: 1 }, apiConfig: { port: 4000, host: "h", autostart: false, futureApiField: "ok" } } }],
  ["unread components unchecked", { intent: { components: "ignored", mcpClients: [], patchFiles: [], skillRoots: [] } }],
];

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

describe("manifest intent validation", () => {
  const readMalformed = (content: string): Error => {
    fs.writeFileSync(manifestPath(), content);
    try { readManifest(); } catch (e) { return e as Error; }
    throw new Error("expected readManifest to throw");
  };

  it.each(malformedIntents)("refuses malformed intent through every entry point: %s", (_label, intentValue, reason) => {
    const base = makeManifest(intentValue);
    const issue = describeManifestIssue(base);
    expect(issue).not.toBeNull();
    expect(issue).toMatch(reason);
    expect(issue).not.toMatch(/TypeError/);
    expect(isValidManifest(base)).toBe(false);
    const content = JSON.stringify(base);
    const thrown = readMalformed(content);
    expect(thrown).toBeInstanceOf(MalformedManifestError);
    expect(thrown.message).toContain(manifestPath());
    expect(thrown.message).toMatch(reason);
    expect(thrown.message).toMatch(/repair it and run the command again/i);
    expect(fs.readFileSync(manifestPath(), "utf-8")).toBe(content);
  });

  it.each(validIntents)("accepts valid or legacy intent through every entry point: %s", (_label, extras) => {
    const base = { ...makeManifest(), ...extras };
    expect(describeManifestIssue(base)).toBeNull();
    expect(isValidManifest(base)).toBe(true);
    const content = JSON.stringify(base);
    fs.writeFileSync(manifestPath(), content);
    const read = readManifest();
    expect(read).not.toBeNull();
    expect((read as { intent?: unknown }).intent).toEqual(extras.intent);
    expect(fs.readFileSync(manifestPath(), "utf-8")).toBe(content);
  });

  it("classifyWizardJournal refuses malformed intent and leaves both ledgers untouched", () => {
    createJournal({ components: ["cli"] });
    const journalBytes = fs.readFileSync(journalPath(), "utf-8");
    const content = JSON.stringify(makeManifest({}));
    fs.writeFileSync(manifestPath(), content);
    const result = classifyWizardJournal(getContext(), journalPath(), () => true);
    if (result.kind !== "malformed") throw new Error(`expected malformed, got ${result.kind}`);
    expect(result.reason).toContain(manifestPath());
    expect(result.reason).toMatch(/intent\.mcpClients/);
    expect(fs.readFileSync(journalPath(), "utf-8")).toBe(journalBytes);
    expect(fs.readFileSync(manifestPath(), "utf-8")).toBe(content);
  });
});
