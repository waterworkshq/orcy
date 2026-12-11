/**
 * Wizard rollback must not reverse service artifacts until teardown is
 * confirmed: a successful managed teardown, or a manager-confirmed absent
 * service. Denied or ambiguous teardown preserves the service definition,
 * wrapper, runtime and journal, and the wizard reports an incomplete
 * recovery instead of starting a fresh install over the retained state.
 *
 * MOCK BOUNDARY: imports ./helpers/setup.js FIRST (mocks @orcy/shared,
 * child_process, fetch, @clack/prompts). Manager failures are injected via
 * the exec hook throwing shaped errors ({status, stderr}) — the exact shape
 * `runTeardownCommand` in service-installer.ts inspects.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import "./helpers/setup.js";
import { orcyHome, tempHome, setExecHook, execLog } from "./helpers/setup.js";
import { getContext, type InstallContext } from "../src/context.js";
import { rollbackJournal, isJournalViable } from "../src/lifecycle.js";
import { wizard } from "../src/wizard.js";
import { journalPath, type Journal } from "../src/journal.js";
import { classifyWizardJournal } from "../src/ledger-validation.js";

function managerError(status: number, stderr: string): Error {
  return Object.assign(new Error(`exit ${status}`), { status, stderr });
}

interface ServiceFiles {
  wrapper: string;
  defn: string;
  apiEntry: string;
  runtimePkg: string;
}

function seedServiceFiles(platform: "linux" | "darwin"): ServiceFiles {
  const home = orcyHome();
  const wrapper = path.join(home, "bin", "orcy-api-wrapper");
  const defn =
    platform === "linux"
      ? path.join(tempHome(), ".config", "systemd", "user", "orcy-api.service")
      : path.join(tempHome(), "Library", "LaunchAgents", "ai.orcy.api.plist");
  const apiEntry = path.join(home, "node_modules", "@orcy", "api", "dist", "index.js");
  const runtimePkg = path.join(home, "package.json");
  for (const [file, content] of [
    [wrapper, "#!/bin/sh\n"],
    [defn, "service-definition\n"],
    [apiEntry, "api-entry\n"],
    [runtimePkg, '{"private":true,"dependencies":{}}\n'],
  ] as const) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, "utf-8");
  }
  return { wrapper, defn, apiEntry, runtimePkg };
}

function journalFor(files: ServiceFiles): Journal {
  const paths = [files.wrapper, files.defn, files.apiEntry, files.runtimePkg];
  return {
    version: 1,
    id: "tx-rollback-teardown",
    startedAt: "2024-01-01T00:00:00Z",
    components: ["cli"],
    steps: paths.map((p, i) => ({
      step: i,
      status: "done" as const,
      ts: "t",
      path: p,
      action: "created" as const,
    })),
  };
}

function ctxFor(platform: "linux" | "darwin"): InstallContext {
  return { ...getContext(), platform };
}

afterEach(() => setExecHook(null));

describe("rollbackJournal service-teardown gate", () => {
  it("linux: denied stop preserves every recorded file and reports all steps failed", () => {
    const files = seedServiceFiles("linux");
    setExecHook((cmd) => {
      if (cmd.includes("systemctl") && cmd.includes(" stop "))
        throw managerError(1, "Failed to stop orcy-api.service: Access denied");
      return undefined;
    });

    const result = rollbackJournal(ctxFor("linux"), journalFor(files));

    expect(result.reversed).toBe(0);
    expect(result.failed).toBe(4);
    for (const f of Object.values(files)) expect(fs.existsSync(f), f).toBe(true);
  });

  it("linux: ambiguous stop failure (another unit) preserves recorded files", () => {
    const files = seedServiceFiles("linux");
    setExecHook((cmd) => {
      if (cmd.includes("systemctl") && cmd.includes(" stop "))
        throw managerError(5, "Failed to stop unrelated.service: Unit unrelated.service not loaded.");
      return undefined;
    });

    const result = rollbackJournal(ctxFor("linux"), journalFor(files));

    expect(result.failed).toBe(4);
    expect(result.reversed).toBe(0);
    for (const f of Object.values(files)) expect(fs.existsSync(f), f).toBe(true);
  });

  it("linux: manager-confirmed absent service lets rollback proceed", () => {
    const files = seedServiceFiles("linux");
    setExecHook((cmd) => {
      if (cmd.includes(" stop "))
        throw managerError(5, "Failed to stop orcy-api.service: Unit orcy-api.service not loaded.");
      if (cmd.includes(" disable "))
        throw managerError(1, "Failed to disable unit: Unit file orcy-api.service does not exist.");
      return undefined;
    });

    const result = rollbackJournal(ctxFor("linux"), journalFor(files));

    expect(result.failed).toBe(0);
    expect(fs.existsSync(files.wrapper)).toBe(false);
    expect(fs.existsSync(files.defn)).toBe(false);
    expect(fs.existsSync(files.apiEntry)).toBe(false);
  });

  it("linux: daemon-reload failure after staging restores the unit; retry completes cleanly", () => {
    const files = seedServiceFiles("linux");
    setExecHook((cmd) => {
      if (cmd.includes("daemon-reload")) throw managerError(1, "Failed to reload: Access denied");
      return undefined;
    });

    const denied = rollbackJournal(ctxFor("linux"), journalFor(files));

    expect(denied.failed).toBe(4);
    // The staged unit was restored to its original path; wrapper/runtime kept.
    expect(fs.readFileSync(files.defn, "utf-8")).toBe("service-definition\n");
    expect(fs.existsSync(files.wrapper)).toBe(true);
    expect(fs.existsSync(files.apiEntry)).toBe(true);
    // No staging leftovers: the restored unit's record was dropped with it.
    expect(fs.readdirSync(path.dirname(files.defn))).toEqual(["orcy-api.service"]);

    // Editing the unit between attempts must not strand the retry on the
    // stale staging identity.
    fs.writeFileSync(files.defn, "edited-definition\n", "utf-8");

    setExecHook(null);
    const retried = rollbackJournal(ctxFor("linux"), journalFor(files));

    expect(retried.failed).toBe(0);
    expect(fs.existsSync(files.defn)).toBe(false);
    expect(fs.existsSync(files.wrapper)).toBe(false);
    // No staging leftovers beside the (now removed) unit.
    expect(fs.readdirSync(path.dirname(files.defn))).toEqual([]);
  });

  it("darwin: denied bootout with a failing absence probe preserves recorded files", () => {
    const files = seedServiceFiles("darwin");
    setExecHook((cmd) => {
      if (cmd.includes("bootout")) throw managerError(5, "Boot-out failed: 5: Input/output error");
      if (cmd.includes("print")) throw managerError(1, "Could not access the GUI domain");
      return undefined;
    });

    const result = rollbackJournal(ctxFor("darwin"), journalFor(files));

    expect(result.reversed).toBe(0);
    expect(result.failed).toBe(4);
    for (const f of Object.values(files)) expect(fs.existsSync(f), f).toBe(true);
  });

  it("darwin: ambiguous bootout failure preserves recorded files", () => {
    const files = seedServiceFiles("darwin");
    setExecHook((cmd) => {
      if (cmd.includes("bootout")) throw managerError(1, "weird failure");
      return undefined;
    });

    const result = rollbackJournal(ctxFor("darwin"), journalFor(files));

    expect(result.failed).toBe(4);
    for (const f of Object.values(files)) expect(fs.existsSync(f), f).toBe(true);
  });

  it("darwin: manager-confirmed absent service lets rollback proceed", () => {
    const files = seedServiceFiles("darwin");
    setExecHook((cmd) => {
      if (cmd.includes("bootout")) throw managerError(5, "Boot-out failed: 5: Input/output error");
      if (cmd.includes("print"))
        throw managerError(
          113,
          'Bad request.\nCould not find service "ai.orcy.api" in domain for user gui: 1000',
        );
      return undefined;
    });

    const result = rollbackJournal(ctxFor("darwin"), journalFor(files));

    expect(result.failed).toBe(0);
    expect(fs.existsSync(files.wrapper)).toBe(false);
    expect(fs.existsSync(files.defn)).toBe(false);
    expect(fs.existsSync(files.apiEntry)).toBe(false);
  });

  it("no service artifacts recorded: manager failure is never consulted", () => {
    const plain = path.join(orcyHome(), "plain-artifact.txt");
    fs.writeFileSync(plain, "plain", "utf-8");
    setExecHook((cmd) => {
      if (/systemctl|launchctl/.test(cmd)) throw managerError(1, "Access denied");
      return undefined;
    });
    const journal: Journal = {
      version: 1,
      startedAt: "2024-01-01T00:00:00Z",
      components: ["cli"],
      steps: [
        { step: 0, status: "done", ts: "t", path: plain, action: "created" },
        {
          step: 1,
          status: "done",
          ts: "t",
          path: path.join(orcyHome(), "missing-artifact.txt"),
          action: "created",
        },
      ],
    };

    const result = rollbackJournal(getContext(), journal);

    expect(result.failed).toBe(0);
    expect(fs.existsSync(plain)).toBe(false);
    expect(execLog().some((e) => /systemctl|launchctl/.test(e.cmd))).toBe(false);
  });
});

describe("wizard --recover with unconfirmed teardown", () => {
  const nonInteractive = {
    components: ["cli"] as string[],
    mcpClients: [] as string[],
    patchFiles: [] as string[],
    skillRoots: [] as string[],
    interactive: false,
  };

  function seedJournalFile(files: ServiceFiles): string {
    const journal = journalFor(files);
    // A recorded-but-missing artifact makes the journal non-viable → rollback.
    const withMissing: Journal = {
      ...journal,
      steps: [
        ...journal.steps,
        {
          step: journal.steps.length,
          status: "done",
          ts: "t",
          path: path.join(orcyHome(), "missing-recorded.txt"),
          action: "created",
        },
      ],
    };
    const raw = JSON.stringify(withMissing, null, 2);
    fs.writeFileSync(journalPath(), raw, "utf-8");
    return raw;
  }

  it("noninteractive: rejects, preserves files and the original journal, retry succeeds", async () => {
    const files = seedServiceFiles("linux");
    const journalRaw = seedJournalFile(files);
    setExecHook((cmd) => {
      if (cmd.includes("systemctl") && cmd.includes(" stop "))
        throw managerError(1, "Failed to stop orcy-api.service: Access denied");
      return undefined;
    });

    await expect(wizard({ ...nonInteractive, recover: true })).rejects.toThrow(/Rollback incomplete/);

    // Original journal byte-identical, every recorded file preserved, no fresh install.
    expect(fs.readFileSync(journalPath(), "utf-8")).toBe(journalRaw);
    for (const f of Object.values(files)) expect(fs.existsSync(f), f).toBe(true);
    expect(fs.existsSync(path.join(orcyHome(), "install-manifest.json"))).toBe(false);

    // Fault lifted: the same command retries safely from the retained state.
    setExecHook(null);
    await wizard({ ...nonInteractive, recover: true });

    expect(fs.existsSync(files.defn)).toBe(false);
    expect(fs.existsSync(files.wrapper)).toBe(false);
    expect(fs.existsSync(journalPath())).toBe(false);
    expect(fs.existsSync(path.join(orcyHome(), "install-manifest.json"))).toBe(true);
  });

  it("interactive rollback choice: rejects rather than installing over retained state", async () => {
    const files = seedServiceFiles("linux");
    const journalRaw = seedJournalFile(files);
    setExecHook((cmd) => {
      if (cmd.includes("systemctl") && cmd.includes(" stop "))
        throw managerError(1, "Failed to stop orcy-api.service: Access denied");
      return undefined;
    });

    await expect(
      wizard({
        components: ["cli"],
        mcpClients: [],
        patchFiles: [],
        skillRoots: [],
        interactive: true,
      }),
    ).rejects.toThrow(/Rollback incomplete/);

    expect(fs.readFileSync(journalPath(), "utf-8")).toBe(journalRaw);
    for (const f of Object.values(files)) expect(fs.existsSync(f), f).toBe(true);
    expect(fs.existsSync(path.join(orcyHome(), "install-manifest.json"))).toBe(false);
  });
});

/**
 * Locks the invariant that makes the fixed-path rollback teardown safe: a
 * committed manifest referencing the service definition also references the
 * wrapper (installService records the wrapper before the definition), so a
 * wrapper-only interrupted journal overlaps the manifest, classification
 * withholds rollback (`allowRollback: false`), and the wizard preserves
 * both ledgers instead of tearing down the prior installation's service.
 */
describe("ledger-overlap gate for wrapper-only journals", () => {
  function seedCommittedManifest(files: ServiceFiles): string {
    const manifestPath = path.join(orcyHome(), "install-manifest.json");
    const raw = JSON.stringify({
      version: 1,
      installedAt: "2024-01-01T00:00:00Z",
      committedJournalId: "prior-tx",
      components: ["api"],
      files: [
        { path: files.wrapper, action: "created" },
        { path: files.defn, action: "created" },
        { path: files.apiEntry, action: "created" },
      ],
    });
    fs.writeFileSync(manifestPath, raw, "utf-8");
    return raw;
  }

  function seedWrapperOnlyJournal(files: ServiceFiles): string {
    const journal: Journal = {
      version: 1,
      id: "tx-wrapper-only",
      startedAt: "2024-01-01T00:00:00Z",
      components: ["api"],
      steps: [
        { step: 0, status: "done", ts: "t", path: files.wrapper, action: "created" },
        {
          step: 1,
          status: "done",
          ts: "t",
          path: path.join(orcyHome(), "missing-recorded.txt"),
          action: "created",
        },
      ],
    };
    const raw = JSON.stringify(journal, null, 2);
    fs.writeFileSync(journalPath(), raw, "utf-8");
    return raw;
  }

  it("classification withholds rollback when the journal overlaps the committed manifest", () => {
    const files = seedServiceFiles("linux");
    seedCommittedManifest(files);
    seedWrapperOnlyJournal(files);

    const classification = classifyWizardJournal(getContext(), journalPath(), isJournalViable);

    expect(classification.kind).toBe("interrupted");
    if (classification.kind === "interrupted") {
      expect(classification.allowRollback).toBe(false);
    }
  });

  it("wizard --recover preserves the prior service instead of rolling back", async () => {
    const files = seedServiceFiles("linux");
    const manifestRaw = seedCommittedManifest(files);
    const journalRaw = seedWrapperOnlyJournal(files);

    await expect(
      wizard({
        components: ["cli"],
        mcpClients: [] as string[],
        patchFiles: [] as string[],
        skillRoots: [] as string[],
        interactive: false,
        recover: true,
      }),
    ).rejects.toThrow(/rollback blocked/);

    expect(fs.readFileSync(journalPath(), "utf-8")).toBe(journalRaw);
    expect(fs.readFileSync(path.join(orcyHome(), "install-manifest.json"), "utf-8")).toBe(manifestRaw);
    for (const f of Object.values(files)) expect(fs.existsSync(f), f).toBe(true);
  });
});
