import fs from "node:fs";
import path from "node:path";
import type { InstallContext } from "./context.js";
import {
  JOURNAL_STEP_STATUSES,
  JOURNAL_VERSION,
  type Journal,
} from "./journal.js";
import { MANIFEST_ACTIONS, type Manifest } from "./manifest.js";

export type LedgerInspectResult =
  | { status: "missing" }
  | { status: "ok"; data: unknown }
  | { status: "error"; reason: string };

export type WizardJournalClassification =
  | { kind: "absent" }
  | { kind: "committed"; journal: Journal; manifest: Manifest }
  | { kind: "interrupted"; journal: Journal; manifest: Manifest | null; allowRollback: boolean }
  | { kind: "ambiguous"; journal: Journal; manifest: Manifest; reason: string }
  | { kind: "malformed"; reason: string; journalFile: string; manifestFile: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Check whether a path exists on disk using lstat (detects broken symlinks and inaccessible entries). */
export function hasPathEntry(filePath: string): boolean {
  try {
    return Boolean(fs.lstatSync(filePath, { throwIfNoEntry: false }));
  } catch {
    return true;
  }
}

/** Inspect and JSON-parse a ledger file without throwing on malformed or non-regular files. */
export function inspectLedgerFile(filePath: string): LedgerInspectResult {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { status: "error", reason: `cannot inspect file (${detail})` };
  }
  if (!stat) return { status: "missing" };
  if (!stat.isFile()) {
    return { status: "error", reason: "path is not a regular file" };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { status: "error", reason: `cannot read file (${detail})` };
  }
  try {
    return { status: "ok", data: JSON.parse(raw) };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { status: "error", reason: `contains invalid JSON (${detail})` };
  }
}

/** Validate the structural schema of an in-flight install journal. */
export function isValidJournal(data: unknown): data is Journal {
  if (!isPlainObject(data)) return false;
  if (data.version !== JOURNAL_VERSION) return false;
  if (data.id !== undefined && (typeof data.id !== "string" || data.id.length === 0)) return false;
  if (typeof data.startedAt !== "string") return false;
  if (!Array.isArray(data.components) || !data.components.every((c) => typeof c === "string")) {
    return false;
  }
  if (!Array.isArray(data.steps)) return false;
  return data.steps.every(
    (step, index) =>
      isPlainObject(step) &&
      step.step === index &&
      typeof step.ts === "string" &&
      typeof step.path === "string" &&
      typeof step.action === "string" &&
      (MANIFEST_ACTIONS as readonly string[]).includes(step.action) &&
      typeof step.status === "string" &&
      (JOURNAL_STEP_STATUSES as readonly string[]).includes(step.status) &&
      (step.hash === undefined || step.hash === null || typeof step.hash === "string") &&
      (step.phase === undefined || typeof step.phase === "string") &&
      (step.phasePayload === undefined || isPlainObject(step.phasePayload)),
  );
}

/** Validate the structural schema of a committed install manifest. */
export function isValidManifest(data: unknown): data is Manifest {
  return describeManifestIssue(data) === null;
}

export function describeManifestIssue(data: unknown): string | null {
  if (!isPlainObject(data)) return "is not a JSON object";
  if (data.version !== undefined && typeof data.version !== "number") {
    return "has a non-numeric version field";
  }
  if (data.installedAt !== undefined && typeof data.installedAt !== "string") {
    return "has a non-string installedAt field";
  }
  if (
    data.committedJournalId !== undefined &&
    (typeof data.committedJournalId !== "string" || data.committedJournalId.length === 0)
  ) {
    return "has an invalid committedJournalId field";
  }
  if (!Array.isArray(data.components) || !data.components.every((c) => typeof c === "string")) {
    return "has an invalid components field";
  }
  if (!Array.isArray(data.files)) {
    return "has a non-array files field";
  }
  const validEntries = data.files.every(
    (entry) =>
      isPlainObject(entry) &&
      typeof entry.path === "string" &&
      typeof entry.action === "string" &&
      (MANIFEST_ACTIONS as readonly string[]).includes(entry.action) &&
      (entry.hash === undefined || entry.hash === null || typeof entry.hash === "string") &&
      (entry.marker === undefined || typeof entry.marker === "string") &&
      (entry.backup === undefined || typeof entry.backup === "string") &&
      (entry.keys === undefined ||
        (Array.isArray(entry.keys) && entry.keys.every((k) => typeof k === "string"))),
  );
  if (!validEntries) return "has invalid entries in files";
  if (data.intent !== undefined && data.intent !== null) {
    const intent = data.intent;
    if (!isPlainObject(intent)) return "has a non-object intent field";
    for (const key of ["mcpClients", "patchFiles", "skillRoots"] as const) {
      const v = intent[key];
      if (!Array.isArray(v) || !v.every((item) => typeof item === "string")) {
        return `has an invalid intent.${key} field (expected an array of strings)`;
      }
    }
    if (intent.apiConfig !== undefined) {
      const api = intent.apiConfig;
      if (!isPlainObject(api)) return "has an invalid intent.apiConfig field (expected an object)";
      if (typeof api.port !== "number" || !Number.isFinite(api.port)) {
        return "has an invalid intent.apiConfig.port field (expected a number)";
      }
      if (typeof api.host !== "string") {
        return "has an invalid intent.apiConfig.host field (expected a string)";
      }
      if (typeof api.autostart !== "boolean") {
        return "has an invalid intent.apiConfig.autostart field (expected a boolean)";
      }
    }
  }
  return null;
}

/**
 * Verify that every `done` step in `journal` is recorded in `manifest.files`,
 * including exact runtime package.json hash agreement.
 */
export function hasMatchingCommittedSteps(
  ctx: InstallContext,
  journal: Journal,
  manifest: Manifest,
): boolean {
  const doneSteps = journal.steps.filter((s) => s.status === "done");
  if (doneSteps.length === 0) return false;
  const runtimeManifestPath = path.join(ctx.orcyHome, "package.json");
  return doneSteps.every((s) => {
    const runtimeManifest = s.path === runtimeManifestPath && s.action === "created";
    return manifest.files.some(
      (m) => m.path === s.path && m.action === s.action && (!runtimeManifest || m.hash === s.hash),
    );
  });
}

/**
 * Classify an on-disk journal against any existing install manifest before the
 * wizard decides whether to finalize, recover, or fail closed.
 */
export function classifyWizardJournal(
  ctx: InstallContext,
  journalFile: string,
  isViable: (journal: Journal) => boolean,
): WizardJournalClassification {
  const manifestFile = path.join(ctx.orcyHome, "install-manifest.json");
  const jInspect = inspectLedgerFile(journalFile);
  if (jInspect.status === "missing") {
    return { kind: "absent" };
  }
  if (jInspect.status === "error") {
    return {
      kind: "malformed",
      reason: `installation journal (${journalFile}) ${jInspect.reason}`,
      journalFile,
      manifestFile,
    };
  }
  if (!isValidJournal(jInspect.data)) {
    return {
      kind: "malformed",
      reason: `installation journal (${journalFile}) has invalid structure`,
      journalFile,
      manifestFile,
    };
  }
  const journal = jInspect.data;

  const mInspect = inspectLedgerFile(manifestFile);
  if (mInspect.status === "error") {
    return {
      kind: "malformed",
      reason: `install manifest (${manifestFile}) ${mInspect.reason}`,
      journalFile,
      manifestFile,
    };
  }
  if (mInspect.status === "missing") {
    return { kind: "interrupted", journal, manifest: null, allowRollback: true };
  }

  const manifestIssue = describeManifestIssue(mInspect.data);
  if (manifestIssue !== null) {
    return {
      kind: "malformed",
      reason: `install manifest (${manifestFile}) ${manifestIssue}`,
      journalFile,
      manifestFile,
    };
  }
  const manifest = mInspect.data as Manifest;

  const doneSteps = journal.steps.filter((s) => s.status === "done");
  const matchesManifestPathAction = (s: Journal["steps"][number]) =>
    manifest.files.some((m) => m.path === s.path && m.action === s.action);
  const hasOverlappingDonePathAction = doneSteps.some(matchesManifestPathAction);

  // For legacy pre-ID journals, only a completed {path, action} entry genuinely
  // absent from manifest.files positively proves uncommitted work (a hash
  // mismatch at an overlapping path alone does not). Even then, auto-rollback
  // requires zero overlap with prior manifest entries unless viable resume
  // avoids reversal altogether.
  if (typeof journal.id !== "string" || journal.id.length === 0) {
    const hasAbsentDonePathAction = doneSteps.some((s) => !matchesManifestPathAction(s));
    if (!hasAbsentDonePathAction) {
      return {
        kind: "ambiguous",
        journal,
        manifest,
        reason: `journal (${journalFile}) lacks a transaction id and has no uncommitted path/action entries absent from ${manifestFile}`,
      };
    }
    if (hasOverlappingDonePathAction && !isViable(journal)) {
      return {
        kind: "ambiguous",
        journal,
        manifest,
        reason: `journal (${journalFile}) lacks a transaction id and mixes uncommitted work with prior entries in ${manifestFile}, so automatic rollback is unsafe`,
      };
    }
    return {
      kind: "interrupted",
      journal,
      manifest,
      allowRollback: !hasOverlappingDonePathAction,
    };
  }

  if (manifest.committedJournalId === journal.id) {
    if (hasMatchingCommittedSteps(ctx, journal, manifest)) {
      return { kind: "committed", journal, manifest };
    }
    return {
      kind: "ambiguous",
      journal,
      manifest,
      reason: `manifest committedJournalId (${manifest.committedJournalId}) matches journal id, but completed journal entries are missing from ${manifestFile}`,
    };
  }

  return {
    kind: "interrupted",
    journal,
    manifest,
    allowRollback: !hasOverlappingDonePathAction,
  };
}
